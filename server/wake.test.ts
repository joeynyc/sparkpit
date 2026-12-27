/**
 * Sleep, clock steps and retry spacing. Bun.spawn, the clock and the timers are stand-ins, so no
 * ssh, ping or other process is ever started and nothing here depends on real time.
 */
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExecResult, FleetTick } from "../shared/types";

const TICK_MS = 250;
const HOUR_MS = 3_600_000;

interface FakeProcess {
  cmd: string[];
  signals: unknown[];
  write(text: string): void;
  /** Ends the process and closes its output. */
  exit(code: number): void;
}

const spawned: FakeProcess[] = [];
const spawn = spyOn(Bun, "spawn").mockImplementation(((cmd: string[]) => {
  let out!: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      out = controller;
    },
  });
  const { promise: exited, resolve } = Promise.withResolvers<number>();
  const proc: FakeProcess = {
    cmd,
    signals: [],
    write: (text) => out.enqueue(new TextEncoder().encode(text)),
    exit: (code) => {
      out.close();
      resolve(code);
    },
  };
  spawned.push(proc);
  // Tools that only describe the control host report nothing.
  if (cmd[0] !== "ssh" && cmd[0] !== "ping") out.close();
  return {
    stdout,
    stderr: new Blob([]).stream(),
    exited,
    // The shared connection also holds the client's output, so killing the client need not close it.
    kill(signal: unknown) {
      proc.signals.push(signal);
      resolve(137);
    },
  };
}) as unknown as typeof Bun.spawn);

/** Ends of the waits before a retry. */
const waits: (() => void)[] = [];
const sleep = spyOn(Bun, "sleep").mockImplementation(((ms: number) => {
  expect(ms).toBe(2500);
  const { promise, resolve } = Promise.withResolvers<void>();
  waits.push(resolve);
  return promise;
}) as typeof Bun.sleep);
const intervals = new Map<number, () => void>();
const setIntervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((run: () => void, ms: number) => {
  intervals.set(ms, run);
}) as unknown as typeof setInterval);
let clock = 1_800_000_000_000;
const now = spyOn(Date, "now").mockImplementation(() => clock);

const configDir = mkdtempSync(path.join(tmpdir(), "sparkpit-wake-"));
const config = path.join(configDir, "fleet.json");
writeFileSync(config, JSON.stringify({ nodes: { "spark-0": { sshHost: "demo-spark-1" } } }));
const previousConfig = process.env.SPARKPIT_CONFIG;
// Read while the collector loads, so the import has to follow it.
process.env.SPARKPIT_CONFIG = config;
const { FleetCollector } = await import("./collector");
if (previousConfig === undefined) delete process.env.SPARKPIT_CONFIG;
else process.env.SPARKPIT_CONFIG = previousConfig;

afterAll(() => {
  for (const spy of [spawn, sleep, setIntervalSpy, now]) spy.mockRestore();
  rmSync(configDir, { recursive: true, force: true });
});
beforeEach(() => {
  spawned.length = 0;
  waits.length = 0;
});

const sshCalls = (last: string) => spawned.filter(({ cmd }) => cmd[0] === "ssh" && cmd.at(-1)?.includes(last));
const streams = () => sshCalls("python3 -u -");
const stops = () => spawned.filter(({ cmd }) => cmd.includes("-O"));

/** Lets everything already delivered to the collector run to its end. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await new Promise(setImmediate);
}

/** Moves the clock and fires the tick that is due then. */
async function tickAfter(ms: number): Promise<void> {
  clock += ms;
  intervals.get(TICK_MS)?.();
  await settle();
}

const sample = (gpuUtil: number) =>
  `${JSON.stringify({
    cpu: { usagePct: 1 },
    memory: { totalBytes: 1, usedBytes: 0, availableBytes: 1 },
    gpu: { utilPct: gpuUtil, powerW: 0, tempC: 40, processes: [] },
    disk: { usedPct: 1 },
    interfaces: [],
    containers: [],
    topProcesses: [],
    ports: [],
  })}\n`;

async function start() {
  const ticks: FleetTick[] = [];
  const collector = await FleetCollector.start((tick) => ticks.push(tick));
  const node = () => collector.getPayload().nodes["spark-0"];
  const readings = () => collector.getPayload().history["spark-0"].map((point) => point.gpuUtil);
  return { collector, ticks, node, readings };
}

/** A stream that has reported for `seconds`, once a second. */
async function report(stream: FakeProcess, seconds: number): Promise<void> {
  for (let s = 0; s < seconds; s++) {
    stream.write(sample(1));
    await tickAfter(1000);
  }
}

test("after a sleep the node goes offline at once and reconnects without waiting for the old stream", async () => {
  const { collector, ticks, node, readings } = await start();
  await report(streams()[0], 2);
  expect(node().connected).toBe(true);
  const sent = ticks.length;

  await tickAfter(HOUR_MS);
  expect(ticks[sent].nodes["spark-0"]).toMatchObject({ connected: false, error: expect.stringContaining("asleep") });
  expect(streams()[0].signals).toEqual(["SIGKILL"]);
  expect(stops()).toHaveLength(1);
  // Until the old connection is retired, a new stream would join it.
  expect(streams()).toHaveLength(1);
  stops()[0].exit(0);
  await settle();
  expect(streams()).toHaveLength(2);
  expect(waits).toHaveLength(0);

  // The old output never ended, and nothing it still delivers counts.
  streams()[0].write(sample(99));
  await settle();
  expect(node().connected).toBe(false);
  streams()[1].write(sample(2));
  await settle();
  expect(node()).toMatchObject({ connected: true, error: null });
  expect(readings()).toEqual([1, 1, 2]);
  const times = collector.getPayload().history["spark-0"].map((point) => point.ts);
  expect(times[2] - times[1]).toBeGreaterThanOrEqual(HOUR_MS);
  collector.stop();
});

test("a reading left over from before the sleep is not recorded, even if it arrives ahead of the tick", async () => {
  const { collector, node, readings } = await start();
  await report(streams()[0], 1);
  clock += HOUR_MS;
  streams()[0].write(sample(99));
  await settle();
  expect(node().connected).toBe(false);
  expect(readings()).toEqual([1]);
  expect(stops()).toHaveLength(1);
  await tickAfter(TICK_MS);
  expect(stops()).toHaveLength(1);
  collector.stop();
});

test("a pause of a few seconds or a clock set back changes nothing", async () => {
  const { collector, node } = await start();
  await report(streams()[0], 1);
  await tickAfter(9_000);
  await tickAfter(-HOUR_MS);
  await tickAfter(TICK_MS);
  expect(stops()).toHaveLength(0);
  expect(streams()).toHaveLength(1);
  expect(node().connected).toBe(true);
  collector.stop();
});

test("commands: a running one keeps its connection, a new one waits for the old connection to retire", async () => {
  const { collector } = await start();
  await report(streams()[0], 1);
  const running = [1, 2].map((n) => collector.execOnNode("spark-0", `running-${n}`, 30_000));
  await settle();

  // Sent before the first tick after the sleep.
  clock += HOUR_MS;
  const sent = [1, 2].map((n) => collector.execOnNode("spark-0", `sent-${n}`, 30_000));
  await settle();
  expect(stops()).toHaveLength(1);
  expect(sshCalls("sent")).toHaveLength(0);
  await expect(collector.execOnNode("spark-0", "fifth", 30_000)).rejects.toThrow("already has 4 commands");
  stops()[0].exit(255);
  await settle();
  expect(sshCalls("sent")).toHaveLength(2);

  // One command survived, the connection of the other broke. Neither was touched.
  const [survivor, lost] = sshCalls("running");
  survivor.write("done\n");
  survivor.exit(0);
  lost.exit(255);
  for (const proc of sshCalls("sent")) proc.exit(0);
  const results: ExecResult[] = await Promise.all([...running, ...sent]);
  expect(results.map((result) => result.exitCode)).toEqual([0, 255, 0, 0]);
  expect(results[0].stdout).toBe("done\n");
  expect([...survivor.signals, ...lost.signals]).toEqual([]);

  // All four slots are free again.
  const next = Array.from({ length: 4 }, () => collector.execOnNode("spark-0", "next", 30_000));
  await settle();
  for (const proc of sshCalls("next")) proc.exit(0);
  expect(await Promise.all(next)).toHaveLength(4);
  collector.stop();
});

test("a second sleep while the first is being handled still leaves one stream", async () => {
  const { collector } = await start();
  await report(streams()[0], 1);
  await tickAfter(HOUR_MS);
  await tickAfter(HOUR_MS);
  for (const stop of stops()) stop.exit(0);
  await settle();
  expect(stops()).toHaveLength(2);
  expect(streams()).toHaveLength(2);
  collector.stop();
});

test("a sleep during the wait before a retry replaces that retry", async () => {
  const { collector } = await start();
  streams()[0].exit(255);
  await settle();
  expect(waits).toHaveLength(1);
  await tickAfter(HOUR_MS);
  stops()[0].exit(255);
  await settle();
  expect(streams()).toHaveLength(2);
  waits[0]();
  await settle();
  expect(streams()).toHaveLength(2);

  // The network is not back yet: the usual delay applies again.
  streams()[1].exit(255);
  await settle();
  expect(streams()).toHaveLength(2);
  expect(waits).toHaveLength(2);
  collector.stop();
});

test("only a stream that was healthy is reopened without a delay", async () => {
  const { collector, node } = await start();
  await report(streams()[0], 5);
  streams()[0].exit(255);
  await settle();
  expect(streams()).toHaveLength(1);
  waits[0]();
  await settle();

  await report(streams()[1], 12);
  streams()[1].exit(255);
  await settle();
  expect(node().connected).toBe(false);
  expect(streams()).toHaveLength(3);
  expect(waits).toHaveLength(1);

  // The node is down: the attempt that follows a healthy stream is the only quick one.
  streams()[2].exit(255);
  await settle();
  expect(streams()).toHaveLength(3);
  expect(waits).toHaveLength(2);
  collector.stop();
});

test("stopping while a connection is being retired opens no new stream", async () => {
  const { collector } = await start();
  await tickAfter(HOUR_MS);
  collector.stop();
  stops()[0].exit(0);
  await settle();
  expect(streams()).toHaveLength(1);
});
