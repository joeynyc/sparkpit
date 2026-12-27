/**
 * Runs the real server against the fake nodes in demo/ (no hardware, no network)
 * and checks it through its public HTTP and WebSocket API at several fleet sizes.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync, inflateRawSync, constants as zlib } from "node:zlib";
import { applyTick } from "../shared/fleet-state";
import {
  EXEC_STREAM_TYPE,
  type ExecResult,
  type FabricProbeResult,
  type FleetStatePayload,
  type NodeId,
  type NodeTelemetry,
  type ServerMessage,
  type StorageReport,
} from "../shared/types";
import { execOnNodes, RefusedError, scanStorage } from "../src/api";

const REPO = path.resolve(import.meta.dir, "..");
const TOKEN = "fleet-integration-test-token-0123456789";
const TEST_TIMEOUT_MS = 40_000;

// lib.dom's WebSocket type shadows Bun's in this project; Bun's constructor also takes request headers.
const HeaderWebSocket = WebSocket as unknown as new (
  url: string,
  options: { headers: Record<string, string> }
) => WebSocket;

interface Fleet {
  port: number;
  ids: NodeId[];
  /** SSH hosts, in the order of `ids`. */
  hosts: string[];
  /** FAKE_STATE_DIR of the fake nodes. */
  stateDir: string;
  url(route: string): string;
  headers: Record<string, string>;
  api(route: string, body?: unknown, init?: RequestInit): Promise<Response>;
  /** Ends the server process, whose signal handler exits at once on SIGTERM. */
  stop(signal: "SIGTERM" | "SIGKILL"): void;
  /** Makes a node accept one-shot commands but not answer them until the returned function is called. */
  hold(index: number): () => void;
  state(): Promise<FleetStatePayload>;
  telemetry(sparse?: boolean): WebSocket;
  /** A terminal on the first node. `acks` announces a client that acknowledges output. */
  terminal(acks: boolean): WebSocket;
  /** Hosts that were handed a one-shot command containing `marker`. */
  received(marker: string): string[];
}

let stopFleet: (() => Promise<void>) | undefined;

afterEach(async () => {
  await stopFleet?.();
  stopFleet = undefined;
});

function freePort(): number {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null) });
  const port = Number(probe.url.port);
  probe.stop(true);
  return port;
}

/** Polls on the real clock: the server is another process, with no event this test could await instead. */
async function until<T>(what: string, check: () => Promise<T | false | undefined>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const offlineNodes = (state: FleetStatePayload) =>
  state.alerts.filter((alert) => alert.kind === "offline").map((alert) => alert.nodeId);
const connectedNodes = (state: FleetStatePayload) =>
  Object.values(state.nodes).filter((node) => node.connected).map((node) => node.id);

interface FleetOptions {
  /** Built files. A copy of the server then runs next to them instead of the repo's own build. */
  dist?: Record<string, string>;
  /** `stale` JSON the first node's samples carry from the start. */
  stale?: NodeTelemetry["stale"];
  /** Replaces the fake shell in terminals. */
  paneCommand?: string;
}

/** Starts the server on a free port with `size` fake nodes and waits until all of them report. */
async function startFleet(
  size: number,
  topology: "ring" | "mesh" | "switch",
  intervalMs = 200,
  { dist, stale, paneCommand }: FleetOptions = {}
): Promise<Fleet> {
  const stateDir = mkdtempSync(path.join(tmpdir(), "sparkpit-fleet-"));
  if (dist) {
    for (const dir of ["server", "shared"]) cpSync(path.join(REPO, dir), path.join(stateDir, dir), { recursive: true });
    for (const [name, content] of Object.entries(dist)) {
      const file = path.join(stateDir, "dist", name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }
  if (stale) writeFileSync(path.join(stateDir, "stale-demo-spark-1"), JSON.stringify(stale));
  const port = freePort();
  const ids = Array.from({ length: size }, (_, i) => `spark-${i}`);
  const hosts = ids.map((_, i) => `demo-spark-${i + 1}`);
  const config = path.join(stateDir, "fleet.json");
  writeFileSync(config, JSON.stringify({ nodes: Object.fromEntries(ids.map((id, i) => [id, { sshHost: hosts[i] }])) }));

  const demoBin = path.join(REPO, "demo/bin");
  const paneBin = path.join(stateDir, "bin");
  if (paneCommand) {
    mkdirSync(paneBin);
    writeFileSync(
      path.join(paneBin, "ssh"),
      `#!/bin/sh
if [ "$1" = -tt ]; then exec ${paneCommand}; fi
exec '${demoBin}/ssh' "$@"
`,
      { mode: 0o755 }
    );
  }

  // A developer's own SPARK<n>_HOST or SPARKPIT_* settings must not reach the server under test.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(SPARK\d+_|SPARKPIT_|FAKE_)/.test(key))
  );
  const server = Bun.spawn([process.execPath, "server/index.ts"], {
    cwd: dist ? stateDir : REPO,
    env: {
      ...inherited,
      // demo/bin shadows ssh and ping; its ssh wrapper needs `bun` on the path.
      PATH: [paneBin, demoBin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      SPARKPIT_CONFIG: config,
      SPARKPIT_PORT: String(port),
      SPARKPIT_TOKEN: TOKEN,
      XDG_CACHE_HOME: stateDir,
      FAKE_FLEET_SIZE: String(size),
      FAKE_TOPOLOGY: topology,
      FAKE_INTERVAL_MS: String(intervalMs),
      FAKE_STATE_DIR: stateDir,
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  stopFleet = async () => {
    server.kill();
    await Promise.race([server.exited, Bun.sleep(3000)]);
    server.kill("SIGKILL");
    await server.exited;
    rmSync(stateDir, { recursive: true, force: true });
  };

  const headers = { Cookie: `sparkpit_${port}=${TOKEN}` };
  const fleet: Fleet = {
    port,
    ids,
    hosts,
    stateDir,
    url: (route) => `http://127.0.0.1:${port}${route}`,
    headers,
    api: (route, body, init) =>
      fetch(fleet.url(route), {
        ...init,
        headers: { ...headers, ...init?.headers },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      }),
    stop: (signal) => server.kill(signal),
    hold(index) {
      const file = path.join(stateDir, `hold-${hosts[index]}`);
      writeFileSync(file, "");
      return () => rmSync(file, { force: true });
    },
    state: async () => (await (await fleet.api("/api/state")).json()) as FleetStatePayload,
    telemetry: (sparse = false) =>
      new HeaderWebSocket(`ws://127.0.0.1:${port}/ws/telemetry${sparse ? "?sparse=1" : ""}`, { headers }),
    terminal: (acks) =>
      new HeaderWebSocket(`ws://127.0.0.1:${port}/ws/terminal?node=${ids[0]}${acks ? "&ack=1" : ""}`, { headers }),
    received(marker) {
      const log = path.join(stateDir, "commands.log");
      if (!existsSync(log)) return [];
      return readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line): { host: string; command: string } => JSON.parse(line))
        .filter((entry) => entry.command.includes(marker))
        .map((entry) => entry.host);
    },
  };

  await until("every node to connect", async () => {
    if (server.exitCode !== null) throw new Error(`Server exited with code ${server.exitCode}`);
    const state = await fleet.state().catch(() => undefined); // not listening yet
    return state && ids.every((id) => state.nodes[id]?.connected && state.history[id]?.length);
  });
  return fleet;
}

/** Every node is connected, in roster order, with one LAN interface and timestamped history. */
async function expectFullState(fleet: Fleet, fabricPerNode: number): Promise<FleetStatePayload> {
  const state = await fleet.state();
  expect(Object.keys(state.nodes)).toEqual(fleet.ids);
  expect(Object.keys(state.history)).toEqual(fleet.ids);
  expect(offlineNodes(state)).toEqual([]);
  for (const [i, id] of fleet.ids.entries()) {
    const node = state.nodes[id];
    expect(node).toMatchObject({ id, sshHost: fleet.hosts[i], hostname: `spark-0${i + 1}`, connected: true, error: null });
    expect(node.interfaces.map((nic) => nic.role).sort()).toEqual([...Array(fabricPerNode).fill("fabric"), "lan"]);
    expect(node.containers.length).toBeGreaterThan(0);
    expect(node.ports.length).toBeGreaterThan(0);
    expect(state.history[id].length).toBeGreaterThan(0);
    for (const point of state.history[id]) {
      expect(Math.abs(Date.now() - point.ts)).toBeLessThan(TEST_TIMEOUT_MS);
    }
  }
  return state;
}

/** `init` carries full snapshots; ticks carry changed nodes and newly recorded points. */
async function expectTelemetryProtocol(fleet: Fleet): Promise<void> {
  const frames: ServerMessage[] = [];
  const socket = fleet.telemetry(true);
  socket.onmessage = (event) => frames.push(JSON.parse(String(event.data)) as ServerMessage);
  const withPoints = new Set<NodeId>();
  let sawSlimTick = false;
  let checked = 1;
  try {
    await until("ticks with points for every node and one without containers", async () => {
      for (; checked < frames.length; checked++) {
        const frame = frames[checked];
        if (frame.type !== "tick") throw new Error(`Frame ${checked} is "${frame.type}", expected a tick`);
        const { nodes, points } = frame.payload;
        for (const [id, update] of Object.entries(nodes)) {
          if (!update) continue;
          expect(fleet.ids).toContain(id);
          expect(typeof update.gpu.utilPct).toBe("number");
          expect(update.interfaces.length).toBeGreaterThan(0);
          if (!("containers" in update)) sawSlimTick = true;
        }
        for (const id of fleet.ids) {
          if (points[id]?.length) {
            expect(typeof points[id][0].ts).toBe("number");
            withPoints.add(id);
          }
        }
      }
      return sawSlimTick && withPoints.size === fleet.ids.length;
    });
  } finally {
    socket.close();
  }

  const [init] = frames;
  if (init.type !== "init") throw new Error(`First frame is "${init.type}", expected init`);
  expect(Object.keys(init.payload.nodes)).toEqual(fleet.ids);
  for (const id of fleet.ids) {
    const node = init.payload.nodes[id];
    expect(node.connected).toBe(true);
    for (const section of ["containers", "topProcesses", "ports"] as const) {
      expect(node[section].length).toBeGreaterThan(0);
    }
    expect(init.payload.history[id].length).toBeGreaterThan(0);
  }
}

/** A target list runs only on those nodes, no list means the whole fleet, and a bad list runs nowhere. */
async function expectExecTargeting(fleet: Fleet): Promise<void> {
  const { ids, hosts } = fleet;
  const last = ids.length - 1;
  const exec = (body: unknown) => fleet.api("/api/exec", body);
  const resultsOf = async (res: Response) => {
    const body: { results: ExecResult[] } = await res.json();
    return body.results;
  };

  const one = await exec({ command: "hostname # only-last", nodes: [ids[last]] });
  expect(one.status).toBe(200);
  expect(await resultsOf(one)).toMatchObject([
    { nodeId: ids[last], sshHost: hosts[last], exitCode: 0, stdout: `spark-0${last + 1}\n`, timedOut: false },
  ]);
  expect(fleet.received("only-last")).toEqual([hosts[last]]);

  const all = await exec({ command: "hostname # whole-fleet" });
  expect(all.status).toBe(200);
  expect(await resultsOf(all)).toMatchObject(
    ids.map((nodeId, i) => ({ nodeId, exitCode: 0, stdout: `spark-0${i + 1}\n` }))
  );
  expect(fleet.received("whole-fleet").sort()).toEqual(hosts);

  // One unknown ID spoils the whole request, even next to a valid one.
  for (const nodes of [["spark-9"], [ids[0], "spark-9"], ["demo-spark-1"]]) {
    const refused = await exec({ command: "hostname # nobody", nodes });
    expect(refused.status).toBe(400);
  }
  expect(fleet.received("nobody")).toEqual([]);
}

/** Last node to first: one fabric path on their shared network plus the LAN path, each measured. */
async function expectProbePaths(fleet: Fleet, state: FleetStatePayload): Promise<void> {
  const source = fleet.ids[fleet.ids.length - 1];
  const target = fleet.ids[0];
  const res = await fleet.api("/api/fabric/probe", { source, target });
  expect(res.status).toBe(200);
  const result = (await res.json()) as FabricProbeResult;
  expect(result).toMatchObject({ source, target });
  expect(typeof result.ts).toBe("number");
  expect(Array.isArray(result.paths)).toBe(true);
  expect(result.paths.map((p) => p.kind).sort()).toEqual(["fabric", "lan"]);
  for (const probed of result.paths) {
    const from = state.nodes[source].interfaces.find((nic) => nic.name === probed.sourceIface);
    const to = state.nodes[target].interfaces.find((nic) => nic.name === probed.targetIface);
    expect(from).toMatchObject({ role: probed.kind, subnet: probed.subnet });
    expect(to).toMatchObject(probed.kind === "fabric" ? { role: "fabric", subnet: probed.subnet } : { role: "lan" });
    expect(probed.lossPct).toBe(0);
    // The fake nodes answer in well under a millisecond.
    expect(probed.rttMs).toBeGreaterThan(0);
    expect(probed.rttMs).toBeLessThan(1);
  }
}

/** Asks for the streamed form of a command and returns a function that resolves to the next result, or null at the end. */
async function streamExec(fleet: Fleet, command: string, signal?: AbortSignal): Promise<() => Promise<ExecResult | null>> {
  const res = await fleet.api("/api/exec", { command }, { headers: { Accept: EXEC_STREAM_TYPE }, signal });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe(EXEC_STREAM_TYPE);
  if (!res.body) throw new Error("Streamed exec has no body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return async () => {
    while (!buffer.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) return null;
      buffer += decoder.decode(value, { stream: true });
    }
    const end = buffer.indexOf("\n");
    const result: ExecResult = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    return result;
  };
}

/** Starts commands on a held node until it is at its limit. They stay there until the hold is released. */
async function fillNode(fleet: Fleet, index: number): Promise<Promise<Response>[]> {
  const fillers = Array.from({ length: 4 }, () =>
    fleet.api("/api/exec", { command: "hostname # filler", nodes: [fleet.ids[index]] })
  );
  await until("the node to hold four commands", async () => fleet.received("filler").length === 4);
  return fillers;
}

test(
  "streamed exec: a slow node does not delay the others, and an unreachable one is its own result",
  async () => {
    const fleet = await startFleet(4, "ring");
    const release = fleet.hold(1);
    writeFileSync(path.join(fleet.stateDir, `drop-${fleet.hosts[2]}`), "");

    const next = await streamExec(fleet, "hostname # stream");
    // These arrive while node 1 is still running its command.
    const early = [await next(), await next(), await next()];
    expect(early.map((result) => result?.nodeId).sort()).toEqual([fleet.ids[0], fleet.ids[2], fleet.ids[3]]);
    const refused = early.find((result) => result?.nodeId === fleet.ids[2]);
    expect(refused?.outcome).toBe("unknown");
    expect(refused?.stderr).toContain("Connection timed out");

    release();
    expect(await next()).toMatchObject({ nodeId: fleet.ids[1], exitCode: 0, stdout: "spark-02\n" });
    expect(await next()).toBeNull();
  },
  TEST_TIMEOUT_MS
);

test(
  "a node at its command limit is reported as not run without losing the other results",
  async () => {
    const fleet = await startFleet(3, "ring");
    const release = fleet.hold(1);
    const fillers = await fillNode(fleet, 1);
    const [first, busy, last] = fleet.ids;
    const notRun = { nodeId: busy, exitCode: -1, outcome: "not-run", stderr: expect.stringContaining("already has 4 commands") };

    const next = await streamExec(fleet, "hostname # to-stream");
    const streamed = [await next(), await next(), await next()];
    expect(await next()).toBeNull();
    expect(streamed.find((result) => result?.nodeId === busy)).toMatchObject(notRun);
    expect(streamed.filter((result) => result?.exitCode === 0).map((result) => result?.nodeId).sort()).toEqual([first, last]);

    // The plain JSON form keeps request order.
    const plain = await fleet.api("/api/exec", { command: "hostname # to-plain" });
    expect(plain.status).toBe(200);
    expect(await plain.json()).toMatchObject({
      command: "hostname # to-plain",
      results: [{ nodeId: first, exitCode: 0 }, notRun, { nodeId: last, exitCode: 0 }],
    });

    // It is an error only when the command started nowhere.
    const nowhere = await fleet.api("/api/exec", { command: "hostname # to-busy", nodes: [busy] });
    expect(nowhere.status).toBe(429);
    expect(await nowhere.json()).toEqual({ error: expect.stringContaining("already has 4 commands") });
    expect(fleet.received("to-").sort()).toEqual([fleet.hosts[0], fleet.hosts[0], fleet.hosts[2], fleet.hosts[2]]);

    release();
    for (const filler of await Promise.all(fillers)) expect(filler.status).toBe(200);
  },
  TEST_TIMEOUT_MS
);

test(
  "a client that leaves mid-stream does not stop its commands",
  async () => {
    const fleet = await startFleet(2, "ring");
    const release = fleet.hold(1);
    const nodes = [fleet.ids[1]];
    for (let i = 1; i <= 4; i++) {
      const client = new AbortController();
      const next = await streamExec(fleet, "hostname # abandoned", client.signal);
      expect(await next()).toMatchObject({ nodeId: fleet.ids[0], exitCode: 0 });
      client.abort();
    }
    // Given time to notice the disconnects, the server still counts all four as running.
    await Bun.sleep(500);
    expect((await fleet.api("/api/exec", { command: "hostname", nodes })).status).toBe(429);

    release();
    await until("the abandoned commands to finish", async () =>
      (await fleet.api("/api/exec", { command: "hostname", nodes })).status === 200
    );
  },
  TEST_TIMEOUT_MS
);

test(
  "a response that is quiet for longer than Bun's idle timeout is not cut",
  async () => {
    const fleet = await startFleet(2, "ring");
    const release = fleet.hold(1);
    const next = await streamExec(fleet, "hostname");
    expect(await next()).toMatchObject({ nodeId: fleet.ids[0] });
    const last = next();
    const logs = fleet.api(`/api/containers/logs?node=${fleet.ids[1]}&name=web`);
    const scan = fleet.api(`/api/storage/analyze?node=${fleet.ids[1]}`);
    const cut = Promise.race([last, logs, scan]).then(() => "answered", () => "cut");

    // A real delay: the 10 s timer is Bun's own, in the server process, and is checked every few seconds.
    expect(await Promise.race([cut, Bun.sleep(14_000)])).toBeUndefined();
    release();
    expect(await last).toMatchObject({ nodeId: fleet.ids[1], exitCode: 0 });
    expect((await logs).status).toBe(200);
    expect(await (await scan).json()).toMatchObject({ timedOut: false, output: expect.stringContaining("DOCKER DISK") });
  },
  TEST_TIMEOUT_MS
);

test(
  "logs, scans and container actions say when ssh failed",
  async () => {
    const fleet = await startFleet(1, "ring");
    writeFileSync(path.join(fleet.stateDir, `drop-${fleet.hosts[0]}`), "");
    const node = fleet.ids[0];
    const failed = { exitCode: 255, outcome: "unknown", timedOut: false, truncated: false };
    const reason = expect.stringContaining("Connection timed out");

    const logs = await fleet.api(`/api/containers/logs?node=${node}&name=web`);
    expect(await logs.json()).toMatchObject({ ...failed, logs: reason });
    const scan = await fleet.api(`/api/storage/analyze?node=${node}`);
    expect(await scan.json()).toMatchObject({ ...failed, output: reason });
    const action = await fleet.api("/api/containers/action", { nodeId: node, name: "web", action: "restart" });
    expect(await action.json()).toMatchObject({ ...failed, stderr: reason });
  },
  TEST_TIMEOUT_MS
);

/** Points the page's own client, which asks for relative URLs, at a fleet. Returns the undo. */
function browse(fleet: Fleet): () => void {
  const realFetch = globalThis.fetch;
  const spy = spyOn(globalThis, "fetch").mockImplementation(((url: string, init?: RequestInit) =>
    realFetch(fleet.url(url), { ...init, headers: { ...init?.headers, ...fleet.headers } })) as typeof fetch);
  return () => spy.mockRestore();
}

test(
  "a disk scan reports what it found so far, then the same as a client that does not stream",
  async () => {
    const fleet = await startFleet(1, "ring");
    const node = fleet.ids[0];
    const plain: StorageReport = await (await fleet.api(`/api/storage/analyze?node=${node}`)).json();
    const release = fleet.hold(0);
    const leavePage = browse(fleet);
    const reports: StorageReport[] = [];
    try {
      for await (const report of scanStorage(node, new AbortController())) {
        reports.push(report);
        if (report.output.includes("/models")) release();
      }
    } finally {
      leavePage();
    }
    const found = reports.find((report) => report.output.includes("/models"));
    expect(found?.running).toBe(true);
    expect(found?.output).toContain("SO FAR");
    expect(reports.at(-1)).toMatchObject({ exitCode: 0, timedOut: false, output: plain.output });
    expect(reports.at(-1)?.running).toBeUndefined();
  },
  TEST_TIMEOUT_MS
);

test(
  "a disk scan whose client left runs to its end, unheard, and then makes room",
  async () => {
    const fleet = await startFleet(1, "ring");
    const release = fleet.hold(0);
    const route = `/api/storage/analyze?node=${fleet.ids[0]}`;
    const leavePage = browse(fleet);
    try {
      // Two leave before the first report, two after it.
      for (let i = 1; i <= 4; i++) {
        const request = new AbortController();
        const reports = scanStorage(fleet.ids[0], request);
        const first = reports.next();
        if (i > 2) expect((await first).value).toMatchObject({ running: true });
        else await until("the scan to reach the node", async () => fleet.received("du -h").length === i);
        const next = i > 2 ? reports.next() : first;
        request.abort();
        expect(await next.then(() => "a report", () => "ended")).toBe("ended");
      }
    } finally {
      leavePage();
    }
    // Given time to notice the disconnects, the server still counts all four as running.
    await Bun.sleep(500);
    expect((await fleet.api(route)).status).toBe(429);

    release();
    await until("the abandoned scans to finish", async () => (await fleet.api(route)).status === 200);
  },
  TEST_TIMEOUT_MS
);

for (const signal of ["SIGTERM", "SIGKILL"] as const) {
  test(
    `the page's client keeps what arrived when the server gets ${signal} mid-run`,
    async () => {
      const fleet = await startFleet(3, "ring");
      const release = fleet.hold(1);
      const leavePage = browse(fleet);
      const arrived: ExecResult[] = [];
      let error: unknown;
      try {
        for await (const batch of execOnNodes(fleet.ids, "hostname # cut")) {
          arrived.push(...batch);
          if (arrived.length < 2) continue;
          // The held node may be slower to start than the others are to finish.
          await until("every node to have the command", async () => fleet.received("cut").length === fleet.ids.length);
          fleet.stop(signal);
        }
      } catch (err) {
        error = err;
      } finally {
        leavePage();
        release();
      }
      // The held node did start the command, so its missing result must not pass for a refusal.
      expect(fleet.received("cut").sort()).toEqual(fleet.hosts);
      expect(arrived.map((result) => result.nodeId).sort()).toEqual([fleet.ids[0], fleet.ids[2]]);
      expect(error).not.toBeInstanceOf(RefusedError);
    },
    TEST_TIMEOUT_MS
  );
}

test(
  "one node: no fabric, and nothing to probe",
  async () => {
    const fleet = await startFleet(1, "ring");
    await expectFullState(fleet, 0);
    await expectTelemetryProtocol(fleet);
    await expectExecTargeting(fleet);

    const probe = await fleet.api("/api/fabric/probe", { source: "spark-0", target: "spark-0" });
    expect(probe.status).toBe(400);
  },
  TEST_TIMEOUT_MS
);

test(
  "readings that are not current raise an alert that clears when they recover",
  async () => {
    const fleet = await startFleet(1, "ring");
    const staleFile = path.join(fleet.stateDir, `stale-${fleet.hosts[0]}`);
    const staleAlert = (state: FleetStatePayload) => state.alerts.find((alert) => alert.kind === "stale");
    const healthy = await fleet.state();
    expect(staleAlert(healthy)).toBeUndefined();
    expect(healthy.history["spark-0"].some((point) => point.gpuMissing)).toBe(false);

    writeFileSync(staleFile, JSON.stringify({ gpu: null, containers: 12 }));
    const stale = await until("the stale alert", async () => {
      const state = await fleet.state();
      return staleAlert(state) && state;
    });
    expect(staleAlert(stale)).toMatchObject({
      severity: "warn",
      nodeId: "spark-0",
      detail: "GPU: no data yet · Containers: 12 s old",
    });
    expect(stale.nodes["spark-0"].connected).toBe(true);
    expect(stale.history["spark-0"].at(-1)?.gpuMissing).toBe(true);

    rmSync(staleFile);
    const recovered = await until("the alert to clear", async () => {
      const state = await fleet.state();
      return !staleAlert(state) && state;
    });
    expect(recovered.nodes["spark-0"].stale).toEqual({});
  },
  TEST_TIMEOUT_MS
);

test(
  "a list of containers sent between samples is shown at once, and only on a connected node",
  async () => {
    const fleet = await startFleet(1, "ring");
    const send = (...lines: unknown[]) => {
      const file = path.join(fleet.stateDir, "lines");
      writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
      renameSync(file, path.join(fleet.stateDir, `lines-${fleet.hosts[0]}`));
    };
    const list = (state: string) => ({
      containers: [{ id: "a1", name: "web", image: "nginx", state, status: "", ports: "" }],
    });
    const drop = path.join(fleet.stateDir, `drop-${fleet.hosts[0]}`);
    const frames: Extract<ServerMessage, { type: "tick" }>[] = [];
    const socket = fleet.telemetry(true);
    socket.onmessage = (event) => {
      const frame = JSON.parse(String(event.data)) as ServerMessage;
      if (frame.type === "tick") frames.push(frame);
    };
    const shown = (state: string) =>
      frames.filter((frame) => frame.payload.nodes["spark-0"]?.containers?.[0]?.state === state);

    try {
      // From here on the node sends no samples, only this list, over and over.
      send(list("exited"));
      await until("the list", async () => shown("exited").length > 0);
      const before = await fleet.state();
      // The lines that are not a list change nothing, and the stream goes on.
      send({}, { containers: null }, { containers: "none" }, list("running"));
      await until("the next list", async () => shown("running").length > 0);
      const sent = frames.length;
      await Bun.sleep(1000); // a real delay: the expectation is that the repeated list sends nothing
      // One tick at most, for a changed ping time.
      expect(frames.slice(sent).filter((frame) => frame.payload.nodes["spark-0"]).length).toBeLessThanOrEqual(1);
      const after = await fleet.state();
      expect(shown("exited")).toHaveLength(1);
      expect(shown("running")).toHaveLength(1);
      expect(shown("running")[0].payload.points["spark-0"]).toEqual([]);
      expect(after.history).toEqual(before.history);
      expect(after.nodes["spark-0"]).toMatchObject({ ...list("running"), connected: true });

      // The stream that follows starts with a list, before any sample.
      send(list("paused"));
      await until("the list before the drop", async () => shown("paused").length > 0);
      writeFileSync(drop, "");
      await until("the node to drop", async () => offlineNodes(await fleet.state()).length > 0);
      send(list("dead"));
      rmSync(drop);
      await Bun.sleep(3500); // longer than the server's 2.5 s until it reconnects
      const unread = await fleet.state();
      expect(unread.nodes["spark-0"]).toMatchObject({ ...list("paused"), connected: false });
      expect(shown("dead")).toEqual([]);

      rmSync(path.join(fleet.stateDir, `lines-${fleet.hosts[0]}`));
      const back = await until("the first sample", async () => {
        const state = await fleet.state();
        return state.nodes["spark-0"].connected && state;
      });
      expect(back.nodes["spark-0"].containers.length).toBeGreaterThan(1);
    } finally {
      socket.close();
    }
  },
  TEST_TIMEOUT_MS
);

test(
  "a list sent between samples clears the containers' unread mark, even if the list looks the same",
  async () => {
    const fleet = await startFleet(1, "ring", 200, { stale: { gpu: null, containers: null } });
    const unread = await fleet.state();
    expect(unread.nodes["spark-0"].stale).toEqual({ gpu: null, containers: null });

    // From here on the node sends only this list, so no sample can clear the mark.
    const { containers } = unread.nodes["spark-0"];
    const file = path.join(fleet.stateDir, "lines");
    writeFileSync(file, `${JSON.stringify({ containers })}\n`);
    renameSync(file, path.join(fleet.stateDir, `lines-${fleet.hosts[0]}`));

    const read = await until("the mark to clear", async () => {
      const state = await fleet.state();
      return !("containers" in (state.nodes["spark-0"].stale ?? {})) && state;
    });
    expect(read.nodes["spark-0"]).toMatchObject({ containers, stale: { gpu: null } });
    expect(read.alerts.find((alert) => alert.kind === "stale")?.detail).toBe("GPU: no data yet");
  },
  TEST_TIMEOUT_MS
);

test(
  "the automatic probe of a pair waits until both nodes' interfaces were read",
  async () => {
    const fleet = await startFleet(2, "ring", 200, { stale: { interfaces: null } });
    // Both nodes are connected here. A real delay: the expectation is that nothing happens.
    await Bun.sleep(1500);
    expect(fleet.received("ping")).toEqual([]);

    rmSync(path.join(fleet.stateDir, "stale-demo-spark-1"));
    const probed = await until("the automatic probe", async () => {
      const state = await fleet.state();
      return state.probes.length > 0 && state;
    });
    expect(probed.probes).toMatchObject([{ source: "spark-0", target: "spark-1" }]);
    expect(probed.probes[0].paths).toHaveLength(3);
  },
  TEST_TIMEOUT_MS
);

test(
  "does not emit unchanged quarter-second ticks at a slower simulator cadence",
  async () => {
    const fleet = await startFleet(1, "ring", 1500);
    const frames: ServerMessage[] = [];
    const socket = fleet.telemetry(true);
    socket.onmessage = (event) => frames.push(JSON.parse(String(event.data)) as ServerMessage);

    try {
      await until("telemetry init", async () => frames.find((frame) => frame.type === "init"));
      await Bun.sleep(900);
      expect(frames.filter((frame) => frame.type === "tick").length).toBeLessThan(3);
    } finally {
      socket.close();
    }
  },
  TEST_TIMEOUT_MS
);

test(
  "legacy telemetry gets full node maps while sparse clients preserve nodes",
  async () => {
    const fleet = await startFleet(2, "ring", 30_000);
    await expectFullState(fleet, 2);
    const sparseFrames: ServerMessage[] = [];
    const legacyFrames: ServerMessage[] = [];
    const sparseSocket = fleet.telemetry(true);
    const legacySocket = fleet.telemetry();

    try {
      sparseSocket.onmessage = (event) => sparseFrames.push(JSON.parse(String(event.data)) as ServerMessage);
      legacySocket.onmessage = (event) => legacyFrames.push(JSON.parse(String(event.data)) as ServerMessage);
      const [sparseInit] = await Promise.all([
        until("sparse telemetry init", async () => sparseFrames.find((frame) => frame.type === "init")),
        until("legacy telemetry init", async () => legacyFrames.find((frame) => frame.type === "init")),
      ]);

      const response = await fleet.api("/api/fabric/probe", {
        source: fleet.ids[1],
        target: fleet.ids[0],
      });
      expect(response.status).toBe(200);
      const probe = (await response.json()) as FabricProbeResult;
      const probeTick = (frames: ServerMessage[]) =>
        frames.find(
          (frame): frame is Extract<ServerMessage, { type: "tick" }> =>
            frame.type === "tick" && frame.payload.probes.some((item) => item.ts === probe.ts)
        );
      const [sparseTick, legacyTick] = await Promise.all([
        until("sparse probe tick", async () => probeTick(sparseFrames)),
        until("legacy probe tick", async () => probeTick(legacyFrames)),
      ]);

      expect(Object.keys(sparseTick.payload.nodes)).toEqual([]);
      expect(Object.keys(legacyTick.payload.nodes).sort()).toEqual([...fleet.ids].sort());
      expect(Object.keys(applyTick(sparseInit.payload, sparseTick.payload).nodes).sort()).toEqual(
        [...fleet.ids].sort()
      );
    } finally {
      sparseSocket.close();
      legacySocket.close();
    }
  },
  TEST_TIMEOUT_MS
);

const DEFLATE = "permessage-deflate; client_max_window_bits";

interface WireFrame {
  compressed: boolean;
  /** Payload bytes as sent, before inflating. */
  wireBytes: number;
  text: string;
}

/** A WebSocket client on a bare socket, because the built-in one hides how a frame travelled. */
function openWire(fleet: Fleet, route: string, extensions?: string) {
  const frames: WireFrame[] = [];
  const socket = connect(fleet.port, "127.0.0.1");
  const wire = { socket, frames, response: "" };
  let pending: Buffer = Buffer.alloc(0);
  let upgraded = false;
  socket.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    if (!upgraded) {
      const end = pending.indexOf("\r\n\r\n");
      if (end === -1) return;
      wire.response = pending.subarray(0, end).toString();
      upgraded = true;
      pending = pending.subarray(end + 4);
    }
    while (pending.length >= 2) {
      const short = pending[1] & 127;
      const start = short === 127 ? 10 : short === 126 ? 4 : 2;
      if (pending.length < start) return;
      const wireBytes =
        short === 127 ? Number(pending.readBigUInt64BE(2)) : short === 126 ? pending.readUInt16BE(2) : short;
      if (pending.length < start + wireBytes) return;
      const compressed = (pending[0] & 0x40) !== 0;
      const payload = pending.subarray(start, start + wireBytes);
      const text = compressed ? inflateRawSync(payload, { finishFlush: zlib.Z_SYNC_FLUSH }) : payload;
      if ((pending[0] & 15) === 1) frames.push({ compressed, wireBytes, text: text.toString() });
      pending = pending.subarray(start + wireBytes);
    }
  });
  socket.write(
    [
      `GET ${route} HTTP/1.1`,
      `Host: 127.0.0.1:${fleet.port}`,
      `Cookie: sparkpit_${fleet.port}=${TOKEN}`,
      "Connection: Upgrade",
      "Upgrade: websocket",
      "Sec-WebSocket-Version: 13",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      ...(extensions ? [`Sec-WebSocket-Extensions: ${extensions}`] : []),
      "\r\n",
    ].join("\r\n")
  );
  return wire;
}

test(
  "telemetry is compressed for clients that offer it, and a dropped one does not disturb the rest",
  async () => {
    const fleet = await startFleet(2, "ring");
    const sparse = openWire(fleet, "/ws/telemetry?sparse=1", DEFLATE);
    const legacy = openWire(fleet, "/ws/telemetry", DEFLATE);
    const plain = openWire(fleet, "/ws/telemetry?sparse=1");
    const clients = [sparse, legacy, plain];
    const parsed = (frames: WireFrame[]) => frames.map((frame) => JSON.parse(frame.text) as ServerMessage);
    try {
      await until("init and ticks on every client", async () => clients.every((wire) => wire.frames.length > 4));
      for (const wire of [sparse, legacy]) {
        expect(wire.response).toMatch(/sec-websocket-extensions: permessage-deflate/i);
        expect(wire.frames.every((frame) => frame.compressed)).toBe(true);
        expect(wire.frames[0].wireBytes).toBeLessThan(wire.frames[0].text.length / 2);
      }
      expect(plain.response).not.toMatch(/sec-websocket-extensions/i);
      expect(plain.frames.some((frame) => frame.compressed)).toBe(false);
      for (const wire of clients) {
        const [init, ...ticks] = parsed(wire.frames);
        if (init.type !== "init") throw new Error(`First frame is "${init.type}", expected init`);
        expect(Object.keys(init.payload.nodes)).toEqual(fleet.ids);
        expect(ticks.every((tick) => tick.type === "tick")).toBe(true);
      }

      // Cut the link as soon as the snapshot starts to arrive.
      const dropped = openWire(fleet, "/ws/telemetry?sparse=1", DEFLATE);
      await once(dropped.socket, "data");
      dropped.socket.resetAndDestroy();
      const seen = clients.map((wire) => wire.frames.length);
      const again = openWire(fleet, "/ws/telemetry?sparse=1", DEFLATE);
      clients.push(again);
      await until("the reconnected client to go live", async () => again.frames.length > 2);
      expect(parsed(again.frames).map((frame) => frame.type).slice(0, 2)).toEqual(["init", "tick"]);
      await until("the other clients to keep ticking", async () =>
        seen.every((count, i) => clients[i].frames.length > count)
      );
    } finally {
      for (const wire of clients) wire.socket.destroy();
    }
  },
  TEST_TIMEOUT_MS
);

test(
  "terminal frames are never compressed",
  async () => {
    const fleet = await startFleet(1, "ring");
    const terminal = openWire(fleet, `/ws/terminal?node=${fleet.ids[0]}`, DEFLATE);
    try {
      await until("terminal output", async () => terminal.frames.some((frame) => frame.text.includes('"output"')));
      expect(terminal.frames.some((frame) => frame.compressed)).toBe(false);
    } finally {
      terminal.socket.destroy();
    }
  },
  TEST_TIMEOUT_MS
);

test(
  "built files: cache lifetimes, revalidation, compression and missing assets",
  async () => {
    const page = '<!doctype html><script type="module" src="/assets/index-abc123.js"></script>';
    const script = "console.log('sparkpit');\n".repeat(200);
    const dist = {
      "index.html": page,
      "assets/index-abc123.js": script,
      "assets/font-abc123.woff2": "font bytes",
    };
    const fleet = await startFleet(1, "ring", 200, { dist });
    const get = async (route: string, headers: Record<string, string> = {}, cookie = `sparkpit_${fleet.port}=${TOKEN}`) => {
      const res = await fetch(`http://127.0.0.1:${fleet.port}${route}`, {
        headers: { "Accept-Encoding": "identity", Cookie: cookie, ...headers },
        decompress: false,
      });
      expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      return { res, body: Buffer.from(await res.arrayBuffer()) };
    };
    const etagOf = (res: Response) => res.headers.get("etag") ?? "";
    const js = "/assets/index-abc123.js";

    // The page is always revalidated, so a new build shows up on the next load.
    const first = await get("/");
    expect(first.res.status).toBe(200);
    expect(first.body.toString()).toBe(page);
    expect(first.res.headers.get("content-type")).toContain("text/html");
    expect(first.res.headers.get("cache-control")).toBe("no-cache");
    const revalidated = await get("/", { "If-None-Match": `"other", ${etagOf(first.res)}` });
    expect(revalidated.res.status).toBe(304);
    expect(revalidated.body.length).toBe(0);
    expect(revalidated.res.headers.get("cache-control")).toBe("no-cache");
    writeFileSync(path.join(fleet.stateDir, "dist/index.html"), page.replace("abc123", "def456"));
    const rebuilt = await get("/", { "If-None-Match": etagOf(first.res) });
    expect(rebuilt.res.status).toBe(200);
    expect(rebuilt.body.toString()).toContain("def456");

    // Hashed files are kept for good, but only by the authorized browser itself.
    for (const accept of ["gzip, deflate, br, zstd", "br, gzip;q=0.5"]) {
      const { res, body } = await get(js, { "Accept-Encoding": accept });
      expect(res.headers.get("content-encoding")).toBe("gzip");
      expect(body.length).toBeLessThan(script.length / 2);
      expect(gunzipSync(body).toString()).toBe(script);
    }
    for (const accept of ["identity", "br", "gzip;q=0", "gzip; q=0.0, br"]) {
      const { res, body } = await get(js, { "Accept-Encoding": accept });
      expect(res.headers.get("content-encoding")).toBeNull();
      expect(body.toString()).toBe(script);
    }
    const asset = await get(js, { "Accept-Encoding": "gzip" });
    expect(asset.res.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(asset.res.headers.get("vary")).toBe("Accept-Encoding");
    expect(asset.res.headers.get("content-type")).toContain("javascript");
    const unchanged = await get(js, { "Accept-Encoding": "gzip", "If-None-Match": etagOf(asset.res) });
    expect(unchanged.res.status).toBe(304);
    expect(unchanged.body.length).toBe(0);
    const font = await get("/assets/font-abc123.woff2", { "Accept-Encoding": "gzip" });
    expect(font.res.headers.get("content-encoding")).toBeNull();
    expect(font.body.toString()).toBe("font bytes");

    // A tab from an older build asks for a file that no longer exists.
    const missing = await get("/assets/index-old.js", { "Accept-Encoding": "gzip" });
    expect(missing.res.status).toBe(404);
    expect(missing.res.headers.get("cache-control")).toBe("no-store");
    expect(missing.body.toString()).not.toContain("<!doctype");

    // Holding a validator does not get past the lock, and the locked page is not kept.
    for (const [route, etag] of [["/", etagOf(rebuilt.res)], [js, etagOf(asset.res)]]) {
      const locked = await get(route, { "If-None-Match": etag }, "");
      expect(locked.res.status).toBe(401);
      expect(locked.res.headers.get("cache-control")).toBe("no-store");
      expect(locked.res.headers.get("etag")).toBeNull();
    }
  },
  TEST_TIMEOUT_MS
);

test(
  "a node whose telemetry cannot be read says why, and recovers",
  async () => {
    const fleet = await startFleet(2, "ring");
    const [id, other] = fleet.ids;
    const flag = (name: string) => path.join(fleet.stateDir, `${name}-${fleet.hosts[0]}`);
    const errorMatching = (pattern: RegExp) => async () => {
      const { nodes } = await fleet.state();
      expect(nodes[other].connected).toBe(true);
      return !nodes[id].connected && pattern.test(nodes[id].error ?? "");
    };
    const recovered = async () => {
      const { nodes, history } = await fleet.state();
      return nodes[id].connected && (history[id].at(-1)?.ts ?? 0) > Date.now() - 1000;
    };

    // Something else prints to the same stdout. The next connection copes, as its lines are not compressed.
    writeFileSync(flag("noise"), "");
    await until("the broken stream to be reported", errorMatching(/^SSH stream ended \(unreadable data: .+\)\. Reconnecting\.\.\.$/));
    await until("the node to reconnect despite the noise", recovered);

    // Damage that zlib does not notice counts as unreadable too: later lines would build on it.
    rmSync(flag("noise"));
    writeFileSync(flag("damage"), "");
    writeFileSync(flag("drop"), "");
    await until("the node to go offline", errorMatching(/closed|timed out/));
    rmSync(flag("drop"));
    await until("the damaged line to be reported", errorMatching(/\(unreadable data: a damaged line\)/));
    await until("the node to reconnect despite the damage", recovered);
    rmSync(flag("damage"));

    writeFileSync(flag("nopython"), "");
    writeFileSync(flag("drop"), "");
    await until("the node to go offline again", errorMatching(/closed|timed out/));
    rmSync(flag("drop"));
    await until(
      "the missing python3 to be reported",
      errorMatching(/^SSH stream ended \(bash: line 1: python3: command not found\)\. Reconnecting\.\.\.$/)
    );
    rmSync(flag("nopython"));
    await until("the node to reconnect with python3", recovered);
  },
  TEST_TIMEOUT_MS
);

test(
  "a node that floods the server is cut off, and the other one keeps updating",
  async () => {
    const fleet = await startFleet(2, "ring");
    const [id, other] = fleet.ids;
    writeFileSync(path.join(fleet.stateDir, `flood-${fleet.hosts[0]}`), "");
    await until("the flood to be reported", async () => {
      const { nodes, history } = await fleet.state();
      // It reports every 200 ms. An answer that is late in itself would fail here too.
      expect(Date.now() - (history[other].at(-1)?.ts ?? 0)).toBeLessThan(3000);
      return !nodes[id].connected && nodes[id].error?.includes("far more lines than an agent sends");
    });
    await until("the node to reconnect", async () => (await fleet.state()).nodes[id].connected);
  },
  TEST_TIMEOUT_MS
);

test(
  "four nodes in a mesh: every node reports three fabric interfaces",
  async () => {
    const fleet = await startFleet(4, "mesh");
    const state = await expectFullState(fleet, 3);
    for (const id of fleet.ids) {
      // N-1 links per node, each on its own network: more than the two a Spark pair uses.
      const fabric = state.nodes[id].interfaces.filter((nic) => nic.role === "fabric");
      expect(fabric.length).toBeGreaterThan(2);
      expect(new Set(fabric.map((nic) => nic.subnet)).size).toBe(fabric.length);
    }
    await expectTelemetryProtocol(fleet);
    await expectExecTargeting(fleet);
    await expectProbePaths(fleet, state);
  },
  TEST_TIMEOUT_MS
);

test(
  "eight nodes in a ring: one node drops out and comes back alone",
  async () => {
    const fleet = await startFleet(8, "ring");
    const state = await expectFullState(fleet, 2);
    await expectTelemetryProtocol(fleet);
    await expectExecTargeting(fleet);
    await expectProbePaths(fleet, state);

    const frames: ServerMessage[] = [];
    const socket = fleet.telemetry(true);
    try {
      socket.onmessage = (event) => frames.push(JSON.parse(String(event.data)) as ServerMessage);
      await until("telemetry init before connection changes", async () =>
        frames.find((frame) => frame.type === "init")
      );

      const victim = 4;
      const others = fleet.ids.filter((_, i) => i !== victim);
      const dropFile = path.join(fleet.stateDir, `drop-${fleet.hosts[victim]}`);
      writeFileSync(dropFile, "");
      const isDown = async () => {
        const now = await fleet.state();
        return !now.nodes[fleet.ids[victim]].connected && offlineNodes(now).length > 0 && now;
      };
      const down = await until("the dropped node to go offline", isDown);
      expect(offlineNodes(down)).toEqual([fleet.ids[victim]]);
      expect(connectedNodes(down)).toEqual(others);
      await until("offline connection tick", async () =>
        frames.some(
          (frame) =>
            frame.type === "tick" &&
            frame.payload.nodes[fleet.ids[victim]]?.connected === false &&
            frame.payload.alerts.some((alert) => alert.kind === "offline" && alert.nodeId === fleet.ids[victim])
        )
      );

      // The node must stay down, alone, across one of the server's 2.5 s reconnect attempts. A real
      // delay: that timer runs in the server process, and the expectation is that nothing changes.
      await Bun.sleep(3000);
      const stillDown = await fleet.state();
      expect(offlineNodes(stillDown)).toEqual([fleet.ids[victim]]);
      expect(connectedNodes(stillDown)).toEqual(others);

      rmSync(dropFile);
      const reconnectFrameStart = frames.length;
      const back = await until("the dropped node to reconnect", async () => {
        const now = await fleet.state();
        return now.nodes[fleet.ids[victim]].connected && now;
      });
      expect(offlineNodes(back)).toEqual([]);
      expect(connectedNodes(back)).toEqual(fleet.ids);
      await until("reconnected state tick", async () =>
        frames.slice(reconnectFrameStart).some(
          (frame) => frame.type === "tick" && frame.payload.nodes[fleet.ids[victim]]?.connected === true
        )
      );
    } finally {
      socket.close();
    }
  },
  TEST_TIMEOUT_MS
);

/** What `seq -f %.0f 1 <last>` prints through a terminal. */
const seqOutput = (last: number) => Array.from({ length: last }, (_, i) => `${i + 1}\r\n`).join("");
/** A macOS terminal sometimes repeats the carriage return before a line feed. */
const withoutRepeatedReturns = (text: string) => text.replaceAll("\r\r\n", "\r\n");

/** Collects a terminal's output without acknowledging it. */
function readTerminal(socket: WebSocket) {
  const terminal = {
    text: "",
    exitCode: undefined as number | undefined,
  };
  socket.onmessage = (event) => {
    const frame = JSON.parse(String(event.data)) as { type: string; data: string; code: number };
    if (frame.type === "exit") terminal.exitCode = frame.code;
    else terminal.text += frame.data;
  };
  return terminal;
}

test(
  "a terminal tab that stops responding gets little, holds up nothing, and is sent the end",
  async () => {
    const last = 3_000_000; // 25 MB: more than the server's socket queue holds
    const fleet = await startFleet(1, "ring", 1500, { paneCommand: `seq -f %.0f 1 ${last}` });
    const socket = fleet.terminal(true);
    const terminal = readTerminal(socket);
    try {
      await until("the command to end without acknowledgements", async () => terminal.exitCode !== undefined);
      expect(terminal.exitCode).toBe(0);
      expect(terminal.text.length).toBeLessThan(2 * 1024 * 1024);
      const end = withoutRepeatedReturns(terminal.text).slice(-1024 * 1024);
      expect(seqOutput(last).endsWith(end)).toBe(true);
    } finally {
      socket.close();
    }
  },
  TEST_TIMEOUT_MS
);

test(
  "a terminal client that never acknowledges still gets all output",
  async () => {
    const last = 200_000; // 1.5 MB: far above the window, well within the socket queue
    const fleet = await startFleet(1, "ring", 1500, { paneCommand: `seq -f %.0f 1 ${last}` });
    const socket = fleet.terminal(false);
    const terminal = readTerminal(socket);
    try {
      await until("the end of the output", async () => terminal.exitCode !== undefined);
      expect(terminal.exitCode).toBe(0);
      expect(withoutRepeatedReturns(terminal.text) === seqOutput(last)).toBe(true);
    } finally {
      socket.close();
    }
  },
  TEST_TIMEOUT_MS
);
