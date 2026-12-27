/**
 * Sleep, clock steps, silent streams and retry spacing. Bun.spawn, the clock and the timers are stand-ins, so no
 * ssh, ping or other process is ever started and nothing here depends on real time.
 */
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExecResult, FleetTick } from "../shared/types";

const TICK_MS = 250;
const RETRY_MS = 2500;
const SILENCE_MS = 30_000;
const HOUR_MS = 3_600_000;

interface FakeProcess {
  cmd: string[];
  /** When it was started, on the monotonic clock. */
  at: number;
  signals: unknown[];
  write(text: string): void;
  /** Ends the process and closes its output, after a last message on stderr. */
  exit(code: number, message?: string): void;
}

const spawned: FakeProcess[] = [];
/** Called for each process, for tests that script how ssh behaves. */
let onSpawn: ((proc: FakeProcess) => void) | undefined;
const spawn = spyOn(Bun, "spawn").mockImplementation(((cmd: string[]) => {
  let out!: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      out = controller;
    },
  });
  let err!: ReadableStreamDefaultController<Uint8Array>;
  const stderr = new ReadableStream<Uint8Array>({
    start(controller) {
      err = controller;
    },
  });
  const { promise: exited, resolve } = Promise.withResolvers<number>();
  let closed = false;
  const proc: FakeProcess = {
    cmd,
    at: mono,
    signals: [],
    write: (text) => out.enqueue(new TextEncoder().encode(text)),
    exit: (code, message = "") => {
      if (closed) return;
      closed = true;
      out.close();
      err.enqueue(new TextEncoder().encode(message));
      err.close();
      resolve(code);
    },
  };
  spawned.push(proc);
  // Tools that only describe the control host report nothing.
  if (cmd[0] !== "ssh" && cmd[0] !== "ping") proc.exit(0);
  onSpawn?.(proc);
  return {
    stdout,
    stderr,
    exited,
    // The shared connection also holds the client's output, so killing the client need not close it.
    kill(signal: unknown) {
      proc.signals.push(signal);
      resolve(137);
    },
  };
}) as unknown as typeof Bun.spawn);

// Two clocks: `mono` drives the timers, and `wall` is what Date.now() adds to it.
let mono = 1_000_000;
let wall = 1_800_000_000_000;
let timers: { at: number; run: () => void }[] = [];
const sleep = spyOn(Bun, "sleep").mockImplementation(((ms: number) => {
  const { promise, resolve } = Promise.withResolvers<void>();
  timers.push({ at: mono + ms, run: resolve });
  return promise;
}) as typeof Bun.sleep);
const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms: number) => {
  timers.push({ at: mono + ms, run });
}) as unknown as typeof setTimeout);
const intervals = new Map<number, () => void>();
const setIntervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((run: () => void, ms: number) => {
  intervals.set(ms, run);
}) as unknown as typeof setInterval);
const now = spyOn(Date, "now").mockImplementation(() => wall + mono);
const monotonic = spyOn(performance, "now").mockImplementation(() => mono);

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
  for (const spy of [spawn, sleep, setTimeoutSpy, setIntervalSpy, now, monotonic]) spy.mockRestore();
  rmSync(configDir, { recursive: true, force: true });
});
beforeEach(() => {
  spawned.length = 0;
  timers = [];
  onSpawn = undefined;
});

const sshCalls = (last: string) => spawned.filter(({ cmd }) => cmd[0] === "ssh" && cmd.at(-1)?.includes(last));
const streams = () => sshCalls("python3 -u -");
const stops = () => spawned.filter(({ cmd }) => cmd.includes("-O"));

/** Lets everything already delivered to the collector run to its end. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await new Promise(setImmediate);
}

async function tick(): Promise<void> {
  intervals.get(TICK_MS)?.();
  await settle();
}

/** Lets `ms` pass, awake: every timer and tick runs when it is due. */
async function pass(ms: number): Promise<void> {
  const end = mono + ms;
  while (mono < end) {
    mono = Math.min(end, mono + TICK_MS);
    const due = timers.filter(({ at }) => at <= mono);
    timers = timers.filter(({ at }) => at > mono);
    for (const { run } of due) run();
    await tick();
  }
}

/** The wall clock jumps, as it does during sleep or when the time is set. */
async function jump(ms: number): Promise<void> {
  wall += ms;
  await tick();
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

/** A stream that reports once a second. */
async function report(stream: FakeProcess, seconds: number): Promise<void> {
  for (let s = 0; s < seconds; s++) {
    stream.write(sample(1));
    await pass(1000);
  }
}

const execMany = (collector: Awaited<ReturnType<typeof start>>["collector"], name: string, count: number) =>
  Array.from({ length: count }, () => collector.execOnNode("spark-0", name, 30_000));

test("after a sleep the node goes offline at once and reconnects without waiting for the old stream", async () => {
  const { collector, ticks, node, readings } = await start();
  await report(streams()[0], 3);
  expect(node().connected).toBe(true);
  const sent = ticks.length;

  await jump(HOUR_MS);
  expect(ticks[sent].nodes["spark-0"]).toMatchObject({ connected: false, error: expect.stringContaining("pause") });
  expect(streams()[0].signals).toEqual(["SIGKILL"]);
  expect(stops()).toHaveLength(1);
  // Until the old connection is retired, a new stream would join it.
  expect(streams()).toHaveLength(1);
  stops()[0].exit(0);
  await settle();
  expect(streams()).toHaveLength(2);

  // The old output never ended, and nothing it still delivers counts.
  streams()[0].write(sample(99));
  await settle();
  expect(node().connected).toBe(false);
  streams()[1].write(sample(2));
  await settle();
  expect(node()).toMatchObject({ connected: true, error: null });
  expect(readings()).toEqual([1, 1, 1, 2]);
  const times = collector.getPayload().history["spark-0"].map((point) => point.ts);
  expect(times[3] - times[2]).toBeGreaterThanOrEqual(HOUR_MS);
  collector.stop();
});

test("a reading left over from before the sleep is not recorded, even if it arrives ahead of the tick", async () => {
  const { collector, node, readings } = await start();
  await report(streams()[0], 3);
  wall += HOUR_MS;
  streams()[0].write(sample(99));
  await settle();
  expect(node().connected).toBe(false);
  expect(readings()).toEqual([1, 1, 1]);
  expect(stops()).toHaveLength(1);
  await tick();
  expect(stops()).toHaveLength(1);
  collector.stop();
});

test("a pause of a few seconds or a clock set back changes nothing", async () => {
  const { collector, node } = await start();
  await report(streams()[0], 3);
  await jump(9_000);
  await jump(-HOUR_MS);
  await pass(1000);
  expect(stops()).toHaveLength(0);
  expect(streams()).toHaveLength(1);
  expect(node().connected).toBe(true);
  collector.stop();
});

test("commands: a running one keeps its connection, a new one waits until the node reports again", async () => {
  const { collector } = await start();
  await report(streams()[0], 3);
  const running = execMany(collector, "running", 2);
  await settle();
  expect(sshCalls("running")).toHaveLength(2);

  // Sent before the first tick after the sleep.
  wall += HOUR_MS;
  const sent = execMany(collector, "sent", 2);
  await settle();
  await expect(collector.execOnNode("spark-0", "fifth", 30_000)).rejects.toThrow("already has 4 commands");
  stops()[0].exit(255);
  await settle();
  // The network is not back: the first attempt fails, the next one works.
  streams()[1].exit(255);
  await settle();
  await pass(RETRY_MS);
  expect(sshCalls("sent")).toHaveLength(0);
  streams()[2].write(sample(1));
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

  // All four slots are free again, and nothing waits any more, not even while the node is offline.
  streams()[2].exit(255);
  await settle();
  const next = execMany(collector, "next", 4);
  await settle();
  expect(sshCalls("next")).toHaveLength(4);
  for (const proc of sshCalls("next")) proc.exit(0);
  expect(await Promise.all(next)).toHaveLength(4);
  collector.stop();
});

test("a command is tried after 10 s even if the node has not reported", async () => {
  const { collector } = await start();
  await report(streams()[0], 3);
  await jump(HOUR_MS);
  stops()[0].exit(0);
  const [held] = execMany(collector, "held", 1);
  await pass(9_750);
  expect(sshCalls("held")).toHaveLength(0);
  await pass(TICK_MS);
  expect(sshCalls("held")).toHaveLength(1);
  sshCalls("held")[0].exit(255);
  expect((await held).exitCode).toBe(255);
  collector.stop();
});

test("a command still waiting at the next sleep is refused, not run hours later", async () => {
  const { collector } = await start();
  await report(streams()[0], 3);
  await jump(HOUR_MS);
  const [held] = execMany(collector, "held", 1);
  const refused = held.catch((err: Error) => err.message);
  await jump(HOUR_MS);
  expect(await refused).toContain("not run");
  expect(sshCalls("held")).toHaveLength(0);
  collector.stop();
});

test("a second sleep while the first is being handled still leaves one stream", async () => {
  const { collector } = await start();
  await report(streams()[0], 3);
  await jump(HOUR_MS);
  await jump(HOUR_MS);
  for (const stop of stops()) stop.exit(0);
  await pass(RETRY_MS * 2);
  expect(streams()).toHaveLength(2);
  collector.stop();
});

test("a sleep during the wait before a retry replaces that retry", async () => {
  const { collector } = await start();
  await pass(1000);
  streams()[0].exit(255);
  await pass(500);
  await jump(HOUR_MS);
  onSpawn = (proc) => proc.cmd.includes("-O") && proc.exit(255);
  await pass(RETRY_MS * 4);
  expect(streams()).toHaveLength(2);
  expect(streams()[1].at - streams()[0].at).toBe(RETRY_MS);
  collector.stop();
});

test("only a stream that was healthy is reopened without a delay", async () => {
  const { collector, node } = await start();
  await report(streams()[0], 5);
  streams()[0].exit(255);
  await settle();
  await pass(RETRY_MS - TICK_MS);
  expect(streams()).toHaveLength(1);
  await pass(TICK_MS);
  expect(streams()).toHaveLength(2);

  await report(streams()[1], 12);
  streams()[1].exit(255);
  await settle();
  expect(node().connected).toBe(false);
  expect(streams()).toHaveLength(3);

  // The node is down: the attempt that follows a healthy stream is the only quick one, even if the
  // clock is set back to a time before that stream.
  await jump(-HOUR_MS);
  streams()[2].exit(255);
  await settle();
  await pass(RETRY_MS - TICK_MS);
  expect(streams()).toHaveLength(3);
  await pass(TICK_MS);
  expect(streams()).toHaveLength(4);
  collector.stop();
});

test("stopping while a connection is being retired opens no new stream", async () => {
  const { collector } = await start();
  await report(streams()[0], 3);
  await jump(HOUR_MS);
  collector.stop();
  stops()[0].exit(0);
  await settle();
  expect(streams()).toHaveLength(1);
});

test("a node that stops reporting while ssh stays connected is shown offline, and is back with its next reading", async () => {
  const { collector, node, readings } = await start();
  streams()[0].write(sample(1));
  await settle();
  await pass(SILENCE_MS - TICK_MS);
  expect(node().connected).toBe(true);
  await pass(TICK_MS);
  expect(node()).toMatchObject({ connected: false, error: expect.stringContaining("SSH is still connected") });

  // It is only shown: a restart would leave one more stuck agent on the node each time.
  await pass(HOUR_MS / 6);
  expect(streams()).toHaveLength(1);
  expect(streams()[0].signals).toEqual([]);
  expect(stops()).toHaveLength(0);

  streams()[0].write(sample(2));
  await settle();
  expect(node()).toMatchObject({ connected: true, error: null });
  expect(readings()).toEqual([1, 2]);

  // And it is noticed again.
  await pass(SILENCE_MS);
  expect(node().connected).toBe(false);
  collector.stop();
});

test("a node that never reports does not stay on 'Connecting'", async () => {
  const { collector, node } = await start();
  streams()[0].write("a login banner\n");
  await settle();
  await pass(SILENCE_MS - TICK_MS);
  expect(node().error).toContain("Connecting");
  await pass(TICK_MS);
  expect(node()).toMatchObject({ connected: false, error: expect.stringContaining("No reading yet") });
  streams()[0].write(sample(1));
  await settle();
  expect(node()).toMatchObject({ connected: true, error: null });
  collector.stop();
});

test("a large sample that arrives slowly is not silence", async () => {
  const { collector, node } = await start();
  await report(streams()[0], 1);
  for (const part of sample(2).match(/.{1,80}\n?/g) ?? []) {
    streams()[0].write(part);
    await pass(SILENCE_MS - TICK_MS);
    expect(node().connected).toBe(true);
  }
  collector.stop();
});

test("time in which the server itself did not run is not silence", async () => {
  const { collector, node } = await start();
  await report(streams()[0], 1);
  for (let pause = 0; pause < 20; pause++) {
    mono += 9_000;
    await tick();
  }
  expect(node().connected).toBe(true);
  expect(stops()).toHaveLength(0);
  collector.stop();
});

test("silence is counted for the new stream after a reconnect, not for the one before", async () => {
  const { collector, node } = await start();
  await report(streams()[0], 1);
  await pass(SILENCE_MS - 2000);
  streams()[0].exit(255);
  await settle();
  await pass(RETRY_MS);
  expect(streams()).toHaveLength(2);
  await pass(SILENCE_MS - TICK_MS);
  expect(node().error).toContain("SSH stream ended");
  await pass(TICK_MS);
  expect(node().error).toContain("No reading yet");
  collector.stop();
});

const REFUSED = "user@demo-spark-1: Permission denied (publickey,password).\r\n";

test("a node that refuses the login is tried less and less often, and is back within 30 s of the fix", async () => {
  onSpawn = (proc) => proc.cmd[0] === "ssh" && proc.exit(255, REFUSED);
  const { collector, node } = await start();
  await settle();
  await pass(HOUR_MS);
  const starts = streams().map(({ at }) => at);
  const gaps = starts.slice(1).map((at, i) => at - starts[i]);
  expect(gaps.slice(0, 5)).toEqual([2_500, 5_000, 10_000, 20_000, 30_000]);
  expect(new Set(gaps.slice(5))).toEqual(new Set([30_000]));
  expect(node().error).toBe(
    "SSH stream ended (user@demo-spark-1: Permission denied (publickey,password).). Trying again in 30 s..."
  );

  onSpawn = (proc) => proc.cmd[0] === "ssh" && proc.write(sample(1));
  await pass(30_000);
  expect(node().connected).toBe(true);
  collector.stop();
});

test("the longer delay is only for refused logins", async () => {
  const { collector } = await start();
  /** Ends the newest stream and returns how long the next one takes to start. */
  const retry = async (code: number, message?: string) => {
    const ended = streams().length;
    const from = mono;
    streams().at(-1)?.exit(code, message);
    await settle();
    while (streams().length === ended) await pass(TICK_MS);
    return mono - from;
  };
  expect(await retry(255, REFUSED)).toBe(2_500);
  expect(await retry(255, REFUSED)).toBe(5_000);
  expect(await retry(255, "ssh: connect to host demo-spark-1 port 22: Connection refused\n")).toBe(2_500);
  // Another failure in between starts it again from the short delay.
  expect(await retry(255, REFUSED)).toBe(2_500);
  expect(await retry(126, "bash: python3: Permission denied (oops)\n")).toBe(2_500);
  expect(await retry(255, "Received disconnect: Too many authentication failures\nDisconnected\n")).toBe(2_500);
  expect(await retry(255, REFUSED)).toBe(5_000);
  // A login that worked cannot have been refused, whatever a later message says.
  streams().at(-1)?.write(sample(1));
  await settle();
  expect(await retry(255, REFUSED)).toBe(2_500);
  collector.stop();
});

test("waking the computer cuts the wait after a refused login short", async () => {
  onSpawn = (proc) => proc.cmd[0] === "ssh" && proc.exit(255, REFUSED);
  const { collector } = await start();
  await settle();
  await pass(HOUR_MS / 60);
  const before = streams().length;
  await jump(HOUR_MS);
  expect(streams().length).toBe(before + 1);
  // The old wait ends in these 15 s, without a stream of its own: these are the retries after 2.5 and 5 s.
  await pass(15_000);
  expect(streams().length).toBe(before + 3);
  collector.stop();
});

/** How a stream behaves: how long it reports before it ends, or null if it never does. */
const SSH_ENDINGS: Record<string, (random: () => number) => number | null> = {
  "refuses at once": () => 0,
  "drops soon": () => 1000,
  "drops after 11 s": () => 11_000,
  "stays up": () => null,
  "does any of these": (random) => [0, 0, 1000, 11_000, null][Math.floor(random() * 5)],
};
const CLOCK_STEPS_MS: Record<string, number[]> = {
  "never steps": [],
  "steps back": [-2_000, -30_000, -HOUR_MS],
  "steps forward": [2_000, 30_000, HOUR_MS],
  "steps both ways": [-HOUR_MS, -30_000, -11_000, -2_000, 2_000, 11_000, 30_000, HOUR_MS],
};

for (const [behaviour, ending] of Object.entries(SSH_ENDINGS)) {
  for (const [stepping, steps] of Object.entries(CLOCK_STEPS_MS)) {
    for (const everyTicks of steps.length ? [1, 7, 80] : [1]) {
      test(`streams start at least 2.5 s apart: ssh ${behaviour}, the clock ${stepping} (1 in ${everyTicks} ticks)`, async () => {
        // A fixed seed, so a failure repeats.
        let seed = 42;
        const random = () => {
          seed = (seed * 48_271) % 2_147_483_647;
          return seed / 2_147_483_647;
        };
        const live = new Map<FakeProcess, number | null>();
        onSpawn = (proc) => {
          if (proc.cmd.includes("-O")) proc.exit(0);
          else if (proc.cmd[0] === "ssh") {
            const lasts = ending(random);
            if (lasts === 0) proc.exit(255);
            else live.set(proc, lasts);
          }
        };
        const { collector } = await start();
        const from = mono;
        for (let ticks = 0; ticks < 720; ticks++) {
          if (steps.length && random() < 1 / everyTicks) await jump(steps[Math.floor(random() * steps.length)]);
          for (const [proc, lasts] of live) {
            if (proc.signals.length) live.delete(proc);
            else if (lasts !== null && mono - proc.at >= lasts) {
              live.delete(proc);
              proc.exit(255);
            } else if (ticks % 4 === 0) proc.write(sample(1));
          }
          await pass(TICK_MS);
        }
        const starts = streams().map(({ at }) => at);
        const gaps = starts.slice(1).map((at, i) => at - starts[i]);
        expect(Math.min(...gaps, RETRY_MS)).toBe(RETRY_MS);
        expect(stops().length).toBeLessThanOrEqual(starts.length);
        // It never gives up either: after the last step a node that accepts is back.
        onSpawn = (proc) => {
          if (proc.cmd.includes("-O")) proc.exit(0);
          else if (proc.cmd[0] === "ssh") proc.write(sample(1));
        };
        for (const proc of live.keys()) proc.exit(255);
        await pass(RETRY_MS * 2);
        expect(collector.getPayload().nodes["spark-0"].connected).toBe(true);
        expect(mono - from).toBeGreaterThanOrEqual(180_000);
        collector.stop();
      });
    }
  }
}
