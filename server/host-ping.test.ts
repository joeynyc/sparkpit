/** Drives the collector with a stand-in for Bun.spawn: no ssh, ping or other process is ever started. */
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const PING_TIMER_MS = 8000;
const LAN = [{ name: "lan0", role: "lan", ip: "10.0.0.11", rxBps: 0, txBps: 0 }];

interface FakeProcess {
  cmd: string[];
  write(text: string): void;
  exit(): void;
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
  spawned.push({
    cmd,
    write: (text) => out.enqueue(new TextEncoder().encode(text)),
    exit: () => {
      out.close();
      resolve(1);
    },
  });
  // Tools that only describe the control host report nothing.
  if (cmd[0] !== "ssh" && cmd[0] !== "ping") out.close();
  return { stdout, stderr: new Blob([]).stream(), exited, kill() {} };
}) as unknown as typeof Bun.spawn);

/** Reconnects at once instead of after the real delay. */
const sleep = spyOn(Bun, "sleep").mockImplementation(() => Promise.resolve());
const intervals = new Map<number, () => void>();
const setIntervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((run: () => void, ms: number) => {
  intervals.set(ms, run);
}) as unknown as typeof setInterval);

const configDir = mkdtempSync(path.join(tmpdir(), "sparkpit-ping-"));
const config = path.join(configDir, "fleet.json");
writeFileSync(config, JSON.stringify({ nodes: { "spark-0": { sshHost: "demo-spark-1" } } }));
const previousConfig = process.env.SPARKPIT_CONFIG;
// Read while the collector loads, so the import has to follow it.
process.env.SPARKPIT_CONFIG = config;
const { FleetCollector } = await import("./collector");
if (previousConfig === undefined) delete process.env.SPARKPIT_CONFIG;
else process.env.SPARKPIT_CONFIG = previousConfig;

afterAll(() => {
  spawn.mockRestore();
  sleep.mockRestore();
  setIntervalSpy.mockRestore();
  rmSync(configDir, { recursive: true, force: true });
});
beforeEach(() => {
  spawned.length = 0;
});

const pings = () => spawned.filter((proc) => proc.cmd[0] === "ping");
const streams = () => spawned.filter((proc) => proc.cmd[0] === "ssh");
const firePingTimer = () => intervals.get(PING_TIMER_MS)?.();
/** Lets everything already delivered to the collector run to its end. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await new Promise(setImmediate);
}

const sample = (interfaces: unknown[]) =>
  `${JSON.stringify({
    cpu: { usagePct: 1 },
    memory: { totalBytes: 1, usedBytes: 0, availableBytes: 1 },
    gpu: { utilPct: 0, powerW: 0, tempC: 40, processes: [] },
    disk: { usedPct: 1 },
    interfaces,
    containers: [],
    topProcesses: [],
    ports: [],
  })}\n`;

function answer(ping: FakeProcess, ms: number | null): void {
  if (ms !== null) ping.write(`64 bytes from x: icmp_seq=0 ttl=64 time=${ms} ms\n`);
  ping.exit();
}

async function start() {
  const collector = await FleetCollector.start(() => {});
  return { collector, rtt: () => collector.getPayload().nodes["spark-0"].hostRttMs };
}

test("pings once per connection, on the first sample that has a LAN address", async () => {
  const { collector, rtt } = await start();
  streams()[0].write(sample([]) + sample([{ ...LAN[0], ip: "fe80::1" }]));
  await settle();
  expect(collector.getPayload().nodes["spark-0"].connected).toBe(true);
  expect(pings()).toHaveLength(0);

  streams()[0].write(sample(LAN));
  await settle();
  expect(pings().map((ping) => ping.cmd.at(-1))).toEqual(["10.0.0.11"]);

  // The result lands on the snapshot that is current when it arrives, not the one that asked for it.
  streams()[0].write(sample(LAN) + sample([]) + sample(LAN));
  await settle();
  answer(pings()[0], 0.4);
  await settle();
  expect(rtt()).toBe(0.4);
  expect(pings()).toHaveLength(1);

  firePingTimer();
  expect(pings()).toHaveLength(2);
  collector.stop();
});

test("a reconnect keeps the last value until its own ping answers", async () => {
  const { collector, rtt } = await start();
  streams()[0].write(sample(LAN));
  await settle();
  answer(pings()[0], 0.4);
  await settle();

  streams()[0].exit();
  await settle();
  expect(collector.getPayload().nodes["spark-0"].connected).toBe(false);
  expect(rtt()).toBe(0.4);

  streams()[1].write(sample(LAN));
  await settle();
  expect(rtt()).toBe(0.4);
  expect(pings()).toHaveLength(2);
  answer(pings()[1], 0.7);
  await settle();
  expect(rtt()).toBe(0.7);
  collector.stop();
});

test("an older ping that ends last does not replace a newer result", async () => {
  const { collector, rtt } = await start();
  streams()[0].write(sample(LAN));
  await settle();
  firePingTimer();
  const [older, newer] = pings();
  answer(newer, 0.7);
  await settle();
  expect(rtt()).toBe(0.7);
  answer(older, null);
  await settle();
  expect(rtt()).toBe(0.7);
  collector.stop();
});

test("a failed ping stays blank until the timer tries again", async () => {
  const { collector, rtt } = await start();
  streams()[0].write(sample(LAN));
  await settle();
  answer(pings()[0], null);
  streams()[0].write(sample(LAN));
  await settle();
  expect(rtt()).toBeNull();
  expect(pings()).toHaveLength(1);

  firePingTimer();
  answer(pings()[1], 0.4);
  await settle();
  expect(rtt()).toBe(0.4);
  collector.stop();
});
