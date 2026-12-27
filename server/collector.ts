import { isIPv4 } from "node:net";
import { DISK_CRITICAL_PCT, DISK_WARN_PCT } from "../shared/disk";
import { HISTORY_LIMIT, hasReading } from "../shared/fleet-state";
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
import { agentLines, MARKER_LINE } from "./agent-stream";
import { NODES, NODE_IDS } from "./config";
import { planProbe, probeCommand, ProbeError, probeResult } from "./fabric-probe";
import { sampleLocalHost } from "./local-host";
import { redactSecrets } from "./redact";
import { readCapped, runSsh, sshCommandArgs } from "./ssh";

const AGENT_SOURCE = new URL("./agent.py", import.meta.url);
const PLAIN_AGENT_COMMAND = "python3 -u -";
const AGENT_COMMAND = `${PLAIN_AGENT_COMMAND} deflate`;
const TICK_MS = 250;
const LOCAL_HOST_SAMPLE_INTERVAL_MS = 1000;
const RECONNECT_DELAY_MS = 2500;
const HOST_PING_INTERVAL_MS = 8000;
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

/** Thrown when a node already has the maximum number of commands in flight. */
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
  private history = perNode<HistoryPoint[]>(() => []);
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
  private timers: Timer[] = [];
  private probes: FabricProbeResult[] = [];
  private initialProbePending = NODE_IDS.length === 2;
  private stopped = false;

  private constructor(
    private readonly onTick: (tick: FleetTick) => void,
    private readonly agentSource: string,
    private localHost: LocalHostSnapshot
  ) {}

  /** Connects to each configured node and starts emitting periodic ticks. */
  static async start(onTick: (tick: FleetTick) => void): Promise<FleetCollector> {
    const collector = new FleetCollector(
      onTick,
      await Bun.file(AGENT_SOURCE).text(),
      await sampleLocalHost()
    );
    for (const id of NODE_IDS) void collector.streamNode(id);
    collector.timers.push(
      setInterval(() => collector.flush(), TICK_MS),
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

  /** Runs the agent on a node for as long as the collector lives, reconnecting on failure. */
  private async streamNode(id: NodeId): Promise<void> {
    let agentCommand = AGENT_COMMAND;
    while (!this.stopped) {
      // The script arrives on stdin, so it never appears in the node's process list.
      const proc = Bun.spawn(sshCommandArgs(NODES[id].sshHost, agentCommand), {
        stdin: new Blob([this.agentSource]),
        stdout: "pipe",
        stderr: "pipe",
      });
      this.streams.set(id, proc);

      const [unreadable, stderr, exitCode] = await Promise.all([
        this.consumeTelemetry(id, proc.stdout).catch((err: Error) => {
          // SIGKILL, as in runSsh. The shared connection and its other commands stay up.
          proc.kill("SIGKILL");
          return `unreadable data: ${err.message}`;
        }),
        readCapped(proc.stderr, MAX_STREAM_STDERR_BYTES),
        proc.exited,
      ]);
      if (this.stopped) return;

      // Something else on the node may be writing to the same stdout. That breaks a compressed
      // stream but not plain lines, so the next connection uses those.
      agentCommand = unreadable ? PLAIN_AGENT_COMMAND : AGENT_COMMAND;

      const reason = unreadable || stderr.text.trim().split("\n").pop() || `exit code ${exitCode}`;
      const error = `SSH stream ended (${reason}). Reconnecting...`;
      if (this.nodes[id].connected || this.nodes[id].error !== error) {
        this.nodes[id].connected = false;
        this.nodes[id].error = error;
        this.dirtyNodes.add(id);
      }
      await Bun.sleep(RECONNECT_DELAY_MS);
    }
  }

  private async consumeTelemetry(id: NodeId, stdout: ReadableStream<Uint8Array>): Promise<void> {
    let compressed = false;
    let pinged = false;
    for await (const lines of agentLines(stdout)) {
      for (const line of lines) {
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
    }
  }

  /** Shows a container change at once. The agent sends it in order with its samples, so it is never older. */
  private updateContainers(id: NodeId, containers: ContainerInfo[]): void {
    const node = this.nodes[id];
    const json = JSON.stringify(containers);
    if (!node.connected || !Array.isArray(containers) || json === this.slowJson[id].containers) return;
    node.containers = containers;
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
    if (history.length > HISTORY_LIMIT) history.splice(0, history.length - HISTORY_LIMIT);

    // It runs once, so it waits for the interfaces it measures.
    if (
      this.initialProbePending &&
      NODE_IDS.every((key) => this.nodes[key].connected && hasReading(this.nodes[key], "interfaces"))
    ) {
      this.initialProbePending = false;
      this.runFabricProbe(NODE_IDS[0], NODE_IDS[1]).catch((err) => console.warn("Initial fabric probe failed:", err));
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
          title: `${n.label} SSH stream offline`,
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
  async execOnNode(id: NodeId, command: string, timeoutMs: number): Promise<ExecResult> {
    if (this.activeExecs[id] >= MAX_CONCURRENT_EXECS_PER_NODE) {
      throw new FleetBusyError(
        `${this.nodes[id].label} already has ${MAX_CONCURRENT_EXECS_PER_NODE} commands running`
      );
    }
    const { sshHost } = NODES[id];
    this.activeExecs[id]++;
    try {
      return { nodeId: id, sshHost, ...(await runSsh(sshHost, command, timeoutMs)) };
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
