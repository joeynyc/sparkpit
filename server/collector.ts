import { isIPv4 } from "node:net";
import { DISK_CRITICAL_PCT, DISK_WARN_PCT } from "../shared/disk";
import { expiredPoints, hasReading } from "../shared/fleet-state";
import type {
  AgentSource,
  AlertItem,
  ContainerInfo,
  ExecResult,
  FabricProbeResult,
  FleetStatePayload,
  FleetTick,
  HistoryPoint,
  LocalHostSnapshot,
  NodeId,
  NodeSnapshot,
  NodeTelemetry,
  NodeUpdate,
  SlowNodeField,
} from "../shared/types";
import { AgentLines, MARKER_LINE } from "./agent-stream";
import { NODES, NODE_IDS } from "./config";
import { planProbe, probeCommand, ProbeError, probeResult } from "./fabric-probe";
import { sampleLocalHost } from "./local-host";
import { redactSecrets } from "./redact";
import { type OnOutput, readCapped, retireSharedConnection, runSsh, sshCommandArgs } from "./ssh";

const AGENT_SOURCE = new URL("./agent.py", import.meta.url);
const PLAIN_AGENT_COMMAND = "python3 -u -";
const AGENT_COMMAND = `${PLAIN_AGENT_COMMAND} deflate`;
const TICK_MS = 250;
const LOCAL_HOST_SAMPLE_INTERVAL_MS = 1000;
const RECONNECT_DELAY_MS = 2500;
/** The delay doubles up to this while a node refuses the login: each try is logged there and can get this computer banned. */
const REFUSED_LOGIN_DELAY_MS = 30_000;
/** What ssh prints when a server, or a jump host, accepts none of the user's keys. */
const REFUSED_LOGIN = /Permission denied \(|Too many authentication failures/;
/** A stream that kept reporting this long was healthy, so it is reopened without the delay. */
const HEALTHY_STREAM_MS = 10_000;
/** The clock moved this far between two checks: this computer slept, and its connections are presumed dead. */
const SLEEP_GAP_MS = 10_000;
/** After a sleep, commands wait this long for their node to report again before they are tried anyway. */
const COMMAND_HOLD_MS = 10_000;
/**
 * An open stream that sends nothing for this long is not shown as live. Longer than the agent needs
 * when every command it runs hits its timeout (18 s), plus some seconds of stalled network.
 */
const SILENCE_LIMIT_MS = 30_000;
const HOST_PING_INTERVAL_MS = 8000;
/** How long one node's data may keep the server from the other nodes and the browsers. */
const MAX_TURN_MS = 10;
const MAX_CONCURRENT_EXECS_PER_NODE = 4;
const MAX_STREAM_STDERR_BYTES = 4096;
const SLOW_FIELDS = ["containers", "topProcesses", "ports"] as const satisfies readonly SlowNodeField[];

const SOURCE_LABELS: Record<AgentSource, string> = {
  gpu: "GPU",
  tLimit: "GPU thermal limit",
  interfaces: "Network interfaces",
  containers: "Containers",
  ports: "Listening ports",
  topProcesses: "Processes",
};

const GPU_HOT_C = 82;
const MEMORY_WARN_PCT = 90;

const GIB = 1024 ** 3;
// macOS ping takes -W in milliseconds, Linux in seconds.
const PING_TIMEOUT_ARGS = process.platform === "darwin" ? ["-W", "1000"] : ["-W", "1"];

/** Thrown when a node cannot take a command now. The command was not run. */
export class FleetBusyError extends Error {}

function perNode<T>(make: (id: NodeId) => T): Record<NodeId, T> {
  const result: Record<NodeId, T> = {};
  for (const id of NODE_IDS) result[id] = make(id);
  return result;
}

function sameLocalHost(a: LocalHostSnapshot, b: LocalHostSnapshot): boolean {
  return (
    a.hostname === b.hostname &&
    a.chip === b.chip &&
    a.osVersion === b.osVersion &&
    a.memTotalBytes === b.memTotalBytes &&
    a.memUsedBytes === b.memUsedBytes &&
    a.cpuUsagePct === b.cpuUsagePct
  );
}

function emptySnapshot(id: NodeId): NodeSnapshot {
  const { sshHost, label, role, accent } = NODES[id];
  return {
    id,
    sshHost,
    label,
    role,
    accent,
    connected: false,
    error: "Connecting over SSH...",
    hostRttMs: null,
    hostname: sshHost,
    uptimeSec: 0,
    loadAvg: [0, 0, 0],
    cpu: { usagePct: 0, perCorePct: [], freqMhz: [], iowaitPct: 0 },
    memory: {
      totalBytes: 0,
      usedBytes: 0,
      availableBytes: 0,
      cachedBytes: 0,
      swapUsedBytes: 0,
      gpuAllocatedBytes: 0,
    },
    gpu: {
      name: "GPU",
      driver: "",
      utilPct: 0,
      tempC: 0,
      tLimitMarginC: null,
      powerW: 0,
      clockGrMhz: 0,
      pstate: "",
      processes: [],
    },
    thermals: [],
    fansRpm: [0, 0],
    disk: {
      device: "",
      totalBytes: 0,
      usedBytes: 0,
      availBytes: 0,
      usedPct: 0,
      readBps: 0,
      writeBps: 0,
    },
    interfaces: [],
    containers: [],
    topProcesses: [],
    ports: [],
  };
}

async function pingOnce(ip: string): Promise<number | null> {
  try {
    const proc = Bun.spawn(["ping", "-c", "1", ...PING_TIMEOUT_ARGS, ip], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const match = (await new Response(proc.stdout).text()).match(/time=([0-9.]+)\s*ms/);
    return match ? Math.round(parseFloat(match[1]) * 100) / 100 : null;
  } catch {
    return null; // no ping binary on this host
  }
}

export class FleetCollector {
  private nodes = perNode(emptySnapshot);
  /** Points recorded since the last tick was sent. */
  private pendingPoints = perNode<HistoryPoint[]>(() => []);
  private dirtyNodes = new Set<NodeId>();
  private localHostChanged = false;
  private probesChanged = false;
  /** Serialized slow sections as of the latest sample, and as last carried by a tick. */
  private slowJson = perNode<Partial<Record<SlowNodeField, string>>>(() => ({}));
  private sentSlowJson = perNode<Partial<Record<SlowNodeField, string>>>(() => ({}));
  private activeExecs = perNode(() => 0);
  /** Pings started per node; only the newest one's result counts. */
  private pingRuns = perNode(() => 0);
  private streams = new Map<NodeId, Bun.Subprocess>();
  /** Raised to replace a node's stream: older loops end, and what they still read is dropped. */
  private streamRuns = perNode(() => 0);
  /** Nodes whose stream was ended by a sleep and is not reopened yet. */
  private replacing = new Set<NodeId>();
  // On the monotonic clock, so that setting the time cannot shorten a retry delay. It may stop
  // during sleep, which only makes a stream look shorter than it was.
  private streamStartedAt = perNode(() => 0);
  private lastSampleAt = perNode(() => 0);
  /**
   * Ticks since each node's stream last sent anything, or null while none is open. Ticks and not
   * time, because they stop while this computer sleeps or the server is blocked, when the node is
   * not the silent one.
   */
  private silentTicks = perNode<number | null>(() => null);
  /** Commands wait on these after a sleep; see COMMAND_HOLD_MS. */
  private holds = new Map<NodeId, { promise: Promise<void>; resolve: () => void }>();
  private lastCheckAt = Date.now();
  private timers: Timer[] = [];
  private probes: FabricProbeResult[] = [];
  private initialProbePending = NODE_IDS.length === 2;
  private stopped = false;

  private constructor(
    private readonly onTick: (tick: FleetTick) => void,
    private readonly agentSource: string,
    private localHost: LocalHostSnapshot,
    private readonly history: Record<NodeId, HistoryPoint[]>
  ) {}

  /** Connects to each configured node and starts emitting periodic ticks. New points are added to `history`. */
  static async start(
    onTick: (tick: FleetTick) => void,
    history: Record<NodeId, HistoryPoint[]> = perNode(() => [])
  ): Promise<FleetCollector> {
    const collector = new FleetCollector(
      onTick,
      await Bun.file(AGENT_SOURCE).text(),
      await sampleLocalHost(),
      history
    );
    for (const id of NODE_IDS) void collector.streamNode(id);
    collector.timers.push(
      setInterval(() => {
        collector.checkForSilence();
        collector.flush();
      }, TICK_MS),
      setInterval(async () => {
        const localHost = await sampleLocalHost();
        if (sameLocalHost(localHost, collector.localHost)) return;
        collector.localHost = localHost;
        collector.localHostChanged = true;
      }, LOCAL_HOST_SAMPLE_INTERVAL_MS),
      setInterval(() => {
        for (const id of NODE_IDS) void collector.pingNode(id);
      }, HOST_PING_INTERVAL_MS)
    );
    return collector;
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    for (const proc of this.streams.values()) proc.kill();
  }

  /**
   * Emits accumulated changes before a new client receives its snapshot.
   */
  flush(): void {
    this.checkForSleep();
    const hasPoints = Object.values(this.pendingPoints).some((points) => points.length > 0);
    if (!hasPoints && this.dirtyNodes.size === 0 && !this.localHostChanged && !this.probesChanged) return;

    const nodes: Partial<Record<NodeId, NodeUpdate>> = {};
    for (const id of this.dirtyNodes) {
      const snapshot = this.nodes[id];
      const { containers, topProcesses, ports, ...update } = snapshot;
      const sent = this.sentSlowJson[id];
      nodes[id] = update;
      for (const field of SLOW_FIELDS) {
        const current = this.slowJson[id][field];
        if (current === sent[field]) continue;
        Object.assign(update, { [field]: snapshot[field] });
        sent[field] = current;
      }
    }
    const tick: FleetTick = {
      nodes,
      points: this.pendingPoints,
      probes: this.probes,
      localHost: this.localHost,
      alerts: this.computeAlerts(),
    };
    this.pendingPoints = perNode<HistoryPoint[]>(() => []);
    this.dirtyNodes.clear();
    this.localHostChanged = false;
    this.probesChanged = false;
    this.onTick(tick);
  }

  getPayload(): FleetStatePayload {
    return {
      nodes: this.nodes,
      history: this.history,
      probes: this.probes,
      localHost: this.localHost,
      alerts: this.computeAlerts(),
    };
  }

  /**
   * Reconnects every node after this computer slept, because ssh takes up to 15 s to notice a dead
   * connection. Only the wall clock is sure to jump: the monotonic one may stop during sleep. If
   * the clock was set forward instead, the cost is one reconnect; backward does nothing.
   */
  private checkForSleep(): void {
    const now = Date.now();
    const slept = now - this.lastCheckAt > SLEEP_GAP_MS;
    this.lastCheckAt = now;
    if (slept) for (const id of NODE_IDS) void this.replaceStream(id);
  }

  /**
   * Shows nodes as offline whose agent hangs while ssh stays connected. The stream is left open: the
   * next reading brings the node back, and a restart would add one more stuck agent each time.
   */
  private checkForSilence(): void {
    for (const id of NODE_IDS) {
      const before = this.silentTicks[id];
      if (before === null) continue;
      const ticks = before + 1;
      this.silentTicks[id] = ticks;
      if (ticks * TICK_MS !== SILENCE_LIMIT_MS) continue;
      const seconds = SILENCE_LIMIT_MS / 1000;
      this.markOffline(
        id,
        this.lastSampleAt[id] >= this.streamStartedAt[id]
          ? `No readings for over ${seconds} s, but SSH is still connected. Something on this Spark may be stuck. Waiting for it...`
          : `No reading yet, over ${seconds} s after starting SSH. This Spark may be busy or stuck. Still waiting...`
      );
    }
  }

  private async replaceStream(id: NodeId): Promise<void> {
    this.streamRuns[id]++;
    this.silentTicks[id] = null;
    this.markOffline(id, "Connection reset after a pause or clock change. Reconnecting...");
    // SIGKILL, as in runSsh.
    this.streams.get(id)?.kill("SIGKILL");
    this.holdCommands(id);
    if (this.replacing.has(id)) return;
    this.replacing.add(id);
    // Streams of one node never start closer together than this, however often the clock jumps.
    const early = this.streamStartedAt[id] + RECONNECT_DELAY_MS - performance.now();
    if (early > 0) await Bun.sleep(early);
    await retireSharedConnection(NODES[id].sshHost);
    this.replacing.delete(id);
    void this.streamNode(id);
  }

  private holdCommands(id: NodeId): void {
    this.releaseCommands(id);
    const hold = Promise.withResolvers<void>();
    this.holds.set(id, hold);
    setTimeout(() => {
      if (this.holds.get(id) === hold) this.releaseCommands(id);
    }, COMMAND_HOLD_MS);
  }

  private releaseCommands(id: NodeId): void {
    this.holds.get(id)?.resolve();
    this.holds.delete(id);
  }

  private markOffline(id: NodeId, error: string): void {
    const node = this.nodes[id];
    if (!node.connected && node.error === error) return;
    node.connected = false;
    node.error = error;
    this.dirtyNodes.add(id);
  }

  /** Runs the agent on a node until the collector stops or the stream is replaced, reconnecting on failure. */
  private async streamNode(id: NodeId): Promise<void> {
    const run = this.streamRuns[id];
    let agentCommand = AGENT_COMMAND;
    let retryDelay = RECONNECT_DELAY_MS;
    while (!this.stopped && run === this.streamRuns[id]) {
      this.streamStartedAt[id] = performance.now();
      // The script arrives on stdin, so it never appears in the node's process list.
      const proc = Bun.spawn(sshCommandArgs(NODES[id].sshHost, agentCommand), {
        stdin: new Blob([this.agentSource]),
        stdout: "pipe",
        stderr: "pipe",
      });
      this.streams.set(id, proc);
      this.silentTicks[id] = 0;

      const [unreadable, stderr, exitCode] = await Promise.all([
        this.consumeTelemetry(id, proc.stdout).catch((err: Error) => {
          // SIGKILL, as in runSsh. The shared connection and its other commands stay up.
          proc.kill("SIGKILL");
          return `unreadable data: ${err.message}`;
        }),
        readCapped(proc.stderr, MAX_STREAM_STDERR_BYTES),
        proc.exited,
      ]);
      if (this.stopped || run !== this.streamRuns[id]) return;
      this.silentTicks[id] = null;

      // Something else on the node may be writing to the same stdout. That breaks a compressed
      // stream but not plain lines, so the next connection uses those.
      agentCommand = unreadable ? PLAIN_AGENT_COMMAND : AGENT_COMMAND;

      const reason = unreadable || stderr.text.trim().split("\n").pop() || `exit code ${exitCode}`;
      const reportedFor = this.lastSampleAt[id] - this.streamStartedAt[id]; // negative without a sample
      const refused = exitCode === 255 && reportedFor < 0 && REFUSED_LOGIN.test(stderr.text);
      if (!refused) retryDelay = RECONNECT_DELAY_MS;
      const next = refused ? `Trying again in ${retryDelay / 1000} s...` : "Reconnecting...";
      this.markOffline(id, `SSH stream ended (${reason}). ${next}`);
      if (reportedFor < HEALTHY_STREAM_MS) await Bun.sleep(retryDelay);
      if (refused) retryDelay = Math.min(retryDelay * 2, REFUSED_LOGIN_DELAY_MS);
    }
  }

  private async consumeTelemetry(id: NodeId, stdout: ReadableStream<Uint8Array>): Promise<void> {
    const run = this.streamRuns[id];
    let compressed = false;
    let pinged = false;
    const input = new AgentLines();
    let turnStart = 0;
    let turnEnd = 0;
    for await (const chunk of stdout) {
      this.checkForSleep();
      if (run !== this.streamRuns[id]) return; // read before the sleep, so no longer true
      // Any data counts, not only a whole sample: a large one can take long on a slow link.
      this.silentTicks[id] = 0;
      // Data that was already waiting arrives without a pause, so it belongs to the same turn.
      if (performance.now() - turnEnd > 1) turnStart = performance.now();
      input.add(chunk);
      for (let line = input.next(); line !== null; line = input.next()) {
        if (performance.now() - turnStart > MAX_TURN_MS) {
          await Bun.sleep(0);
          this.checkForSleep();
          if (this.stopped || run !== this.streamRuns[id]) return;
          turnStart = performance.now();
        }
        if (line === MARKER_LINE) {
          compressed = true;
          continue;
        }
        // Login banners and shell noise can precede the agent's JSON lines.
        if (!compressed && !line.startsWith("{")) continue;
        let telemetry: NodeTelemetry | Pick<NodeTelemetry, "containers">;
        try {
          telemetry = JSON.parse(line) as NodeTelemetry | Pick<NodeTelemetry, "containers">;
        } catch {
          // Lines that follow are matched against this one, so they would be wrong too.
          if (compressed) throw new Error("a damaged line");
          continue; // a line cut short by a dropped connection
        }
        if (!("cpu" in telemetry)) {
          this.updateContainers(id, telemetry.containers);
          continue;
        }
        this.ingest(id, telemetry);
        // Once per connection, as soon as there is an address, instead of waiting for the timer.
        if (!pinged && this.lanIp(id)) {
          pinged = true;
          void this.pingNode(id);
        }
      }
      turnEnd = performance.now();
    }
  }

  /** Shows a container change at once. The agent sends it in order with its samples, so it is never older. */
  private updateContainers(id: NodeId, containers: ContainerInfo[]): void {
    const node = this.nodes[id];
    const json = JSON.stringify(containers);
    // The agent sends a list only after reading it, so an "unread" or "old" mark no longer holds.
    const { containers: mark, ...stale } = node.stale ?? {};
    if (!node.connected || !Array.isArray(containers)) return;
    if (json === this.slowJson[id].containers && mark === undefined) return;
    node.containers = containers;
    node.stale = stale;
    this.slowJson[id].containers = json;
    this.dirtyNodes.add(id);
    this.flush();
  }

  private ingest(id: NodeId, telemetry: NodeTelemetry): void {
    const node: NodeSnapshot = {
      ...telemetry,
      // Explicit when empty: clients merge updates, so an absent key would keep the old one.
      stale: telemetry.stale ?? {},
      ...NODES[id],
      hostRttMs: this.nodes[id].hostRttMs,
      gpu: {
        ...telemetry.gpu,
        processes: telemetry.gpu.processes.map((p) => ({ ...p, cmdline: redactSecrets(p.cmdline) })),
      },
      topProcesses: telemetry.topProcesses.map((p) => ({ ...p, args: redactSecrets(p.args) })),
      connected: true,
      error: null,
    };
    this.nodes[id] = node;
    this.lastSampleAt[id] = performance.now();
    this.releaseCommands(id);
    this.dirtyNodes.add(id);
    for (const field of SLOW_FIELDS) this.slowJson[id][field] = JSON.stringify(node[field]);

    const point: HistoryPoint = {
      ts: Date.now(),
      gpuUtil: node.gpu.utilPct,
      gpuPowerW: node.gpu.powerW,
      gpuTempC: node.gpu.tempC,
      cpuUtil: node.cpu.usagePct,
      memUsedGb: Math.round((node.memory.usedBytes / GIB) * 100) / 100,
      fabricBps: node.interfaces.reduce(
        (sum, i) => (i.role === "lan" ? sum : sum + i.rxBps + i.txBps),
        0
      ),
    };
    if (telemetry.stale?.gpu === null) point.gpuMissing = true;
    this.pendingPoints[id].push(point);
    const history = this.history[id];
    history.push(point);
    const expired = expiredPoints(history);
    if (expired > 0) history.splice(0, expired);

    // It runs once, so it waits for the interfaces it measures.
    if (
      this.initialProbePending &&
      NODE_IDS.every((key) => this.nodes[key].connected && hasReading(this.nodes[key], "interfaces"))
    ) {
      this.initialProbePending = false;
      this.runFabricProbe(NODE_IDS[0], NODE_IDS[1]).catch(async (err) => {
        // Ctrl-C also ends the ssh running the probe, and that can be noticed before the quit itself.
        await Bun.sleep(TICK_MS);
        if (!this.stopped) console.warn("Initial fabric probe failed:", err);
      });
    }
  }

  private computeAlerts(): AlertItem[] {
    const alerts: AlertItem[] = [];
    for (const id of NODE_IDS) {
      const n = this.nodes[id];
      if (!n.connected) {
        alerts.push({
          id: `${id}-offline`,
          severity: "critical",
          kind: "offline",
          nodeId: id,
          title: `${n.label} telemetry offline`,
          detail: n.error ?? "Unable to reach node",
          metric: "OFFLINE",
        });
        continue;
      }
      if (n.disk.usedPct >= DISK_WARN_PCT) {
        const critical = n.disk.usedPct >= DISK_CRITICAL_PCT;
        alerts.push({
          id: `${id}-disk`,
          severity: critical ? "critical" : "warn",
          kind: "disk",
          nodeId: id,
          title: `${n.label} disk ${critical ? "critically full" : "filling up"}`,
          detail: `${(n.disk.availBytes / GIB).toFixed(1)} GB writable space left on / (${n.disk.device})`,
          metric: `${n.disk.usedPct.toFixed(1)}%`,
        });
      }
      if (n.gpu.tempC >= GPU_HOT_C) {
        alerts.push({
          id: `${id}-gpu-temp`,
          severity: "critical",
          kind: "thermal",
          nodeId: id,
          title: `${n.label} GPU running hot`,
          detail: `${n.gpu.name} die temperature at ${n.gpu.tempC}°C`,
          metric: `${n.gpu.tempC}°C`,
        });
      }
      const memPct = n.memory.totalBytes > 0 ? (n.memory.usedBytes / n.memory.totalBytes) * 100 : 0;
      if (memPct >= MEMORY_WARN_PCT) {
        alerts.push({
          id: `${id}-memory`,
          severity: "warn",
          kind: "memory",
          nodeId: id,
          title: `${n.label} memory pressure`,
          detail: `${(n.memory.availableBytes / GIB).toFixed(1)} GB memory available`,
          metric: `${memPct.toFixed(0)}%`,
        });
      }
      const stale = Object.entries(n.stale ?? {}) as [AgentSource, number | null][];
      if (stale.length > 0) {
        alerts.push({
          id: `${id}-stale`,
          severity: "warn",
          kind: "stale",
          nodeId: id,
          title: `${n.label} readings not current`,
          detail: stale
            .map(([source, age]) => `${SOURCE_LABELS[source]}: ${age === null ? "no data yet" : `${age} s old`}`)
            .join(" · "),
          metric: "STALE",
        });
      }
    }
    return alerts;
  }

  /** Callers validate `id`: it must be a configured node. */
  async execOnNode(
    id: NodeId,
    command: string,
    timeoutMs: number,
    onOutput?: OnOutput
  ): Promise<ExecResult> {
    this.checkForSleep();
    if (this.activeExecs[id] >= MAX_CONCURRENT_EXECS_PER_NODE) {
      throw new FleetBusyError(
        `${this.nodes[id].label} already has ${MAX_CONCURRENT_EXECS_PER_NODE} commands running`
      );
    }
    const { sshHost } = NODES[id];
    this.activeExecs[id]++;
    try {
      const hold = this.holds.get(id);
      if (hold) {
        const run = this.streamRuns[id];
        await hold.promise;
        this.checkForSleep();
        // Hours may have passed, so running it now could surprise.
        if (run !== this.streamRuns[id]) {
          throw new FleetBusyError(`${this.nodes[id].label} was still reconnecting at the next pause; the command was not run`);
        }
      }
      return { nodeId: id, sshHost, ...(await runSsh(sshHost, command, timeoutMs, onOutput)) };
    } finally {
      this.activeExecs[id]--;
    }
  }

  private lanIp(id: NodeId): string | null {
    const ip = this.nodes[id].interfaces.find((iface) => iface.role === "lan")?.ip;
    return ip && isIPv4(ip) ? ip : null;
  }

  private async pingNode(id: NodeId): Promise<void> {
    const run = ++this.pingRuns[id];
    const ip = this.lanIp(id);
    const rtt = ip ? await pingOnce(ip) : null;
    if (run !== this.pingRuns[id]) return; // a newer ping has started
    if (this.nodes[id].hostRttMs !== rtt) {
      this.nodes[id].hostRttMs = rtt;
      this.dirtyNodes.add(id);
    }
  }

  async runFabricProbe(sourceId: unknown, targetId: unknown): Promise<FabricProbeResult> {
    const { source, target, paths } = planProbe(this.nodes, sourceId, targetId);
    let stdout = "";
    if (paths.length) {
      const res = await this.execOnNode(source, probeCommand(paths), 12000);
      if (res.exitCode !== 0 || res.timedOut || res.truncated) {
        throw new ProbeError(502, `Probe command failed on ${source}`);
      }
      stdout = res.stdout;
    }
    const result = probeResult(source, target, paths, stdout);
    // At most one measurement per configured ordered pair, including the automatic probe.
    this.probes = this.probes.filter((p) => p.source !== source || p.target !== target);
    this.probes.push(result);
    this.probesChanged = true;
    this.flush();
    return result;
  }
}
