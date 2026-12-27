import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FleetStatePayload, HistoryPoint } from "../shared/types";
import { loadHistory, saveHistory } from "./history-file";

const REPO = path.resolve(import.meta.dir, "..");
const NOW = 1_700_000_000_000;
const NODES = { "spark-0": { sshHost: "demo-spark-1" }, "spark-1": { sshHost: "demo-spark-2" } };
const EMPTY = { "spark-0": [], "spark-1": [] };
const point = (ts: number): HistoryPoint => ({
  ts,
  gpuUtil: 1,
  gpuPowerW: 2,
  gpuTempC: 3,
  cpuUtil: 4,
  memUsedGb: 5,
  fabricBps: 6,
});

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(tmpdir(), "sparkpit-history-"));
  file = path.join(dir, "sparkpit", "history-7700.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** What a file with this text restores. */
function loadText(text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return loadHistory(file, NODES, NOW);
}

test("restores the points inside the window from a file only the owner can read", () => {
  const inside = [point(NOW - 299_999), point(NOW - 1000), point(NOW)];
  saveHistory(file, NODES, { "spark-0": [point(NOW - 300_000), ...inside], "spark-1": [point(NOW - 400_000)] });
  expect(loadHistory(file, NODES, NOW)).toEqual({ "spark-0": inside, "spark-1": [] });
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  expect(fs.readdirSync(path.dirname(file))).toEqual(["history-7700.json"]);
});

test("restores a Spark only into the same slot with the same SSH host", () => {
  saveHistory(file, NODES, { "spark-0": [point(NOW)], "spark-1": [point(NOW)] });
  const replaced = { "spark-0": { sshHost: "other" }, "spark-1": { sshHost: "demo-spark-2" } };
  expect(loadHistory(file, replaced, NOW)).toEqual({ "spark-0": [], "spark-1": [point(NOW)] });
  const swapped = { "spark-0": { sshHost: "demo-spark-2" }, "spark-1": { sshHost: "demo-spark-1" } };
  expect(loadHistory(file, swapped, NOW)).toEqual(EMPTY);
});

test("after the clock was set back, keeps only points that are in order and not in the future", () => {
  const recorded = [NOW - 50_000, NOW - 10_000, NOW + 90_000, NOW - 20_000, NOW - 1000, NOW + 1].map(point);
  saveHistory(file, NODES, { "spark-0": recorded, "spark-1": [point(NOW + 3_600_000)] });
  expect(loadHistory(file, NODES, NOW)).toEqual({
    "spark-0": [NOW - 50_000, NOW - 20_000, NOW - 1000].map(point),
    "spark-1": [],
  });
});

test("a missing, damaged, foreign, old or huge file counts as empty", () => {
  expect(loadHistory(file, NODES, NOW)).toEqual(EMPTY);
  saveHistory(file, NODES, { "spark-0": [point(NOW)], "spark-1": [] });
  const good = fs.readFileSync(file, "utf8");
  expect(loadText(good)["spark-0"]).toEqual([point(NOW)]);

  const withPoints = (points: unknown) =>
    JSON.stringify({ version: 1, nodes: { "spark-0": { sshHost: "demo-spark-1", points } } });
  for (const text of [
    "",
    "\0\0\0",
    good.slice(0, -5),
    "null",
    "[]",
    "7",
    '{"version":1}',
    good.replace('"version":1', '"version":0'),
    good + " ".repeat(2 * 1024 * 1024),
    withPoints(null),
    withPoints({ length: 1e9 }),
    withPoints([null, 3, "x"]),
    withPoints([{ ...point(NOW), cpuUtil: null }, { ts: NOW }]),
  ]) {
    expect(loadText(text)).toEqual(EMPTY);
  }

  fs.rmSync(file);
  fs.mkdirSync(file);
  expect(loadHistory(file, NODES, NOW)).toEqual(EMPTY);
});

test("a folder that cannot be written is reported once and stops nothing", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    fs.writeFileSync(path.join(dir, "sparkpit"), "a file where the folder should be");
    saveHistory(file, NODES, EMPTY);
    saveHistory(file, NODES, EMPTY);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});

test("a server started and stopped at once keeps the history it found and adds to it", async () => {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null) });
  const port = Number(probe.url.port);
  probe.stop(true);
  const token = "history-test-token-0123456789";
  const config = path.join(dir, "fleet.json");
  fs.writeFileSync(config, JSON.stringify({ nodes: NODES }));
  file = path.join(dir, "sparkpit", `history-${port}.json`);
  const before = Date.now() - 60_000;
  const earlier = [point(before), point(before + 1000)];
  saveHistory(file, NODES, { "spark-0": earlier, "spark-1": earlier });

  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(SPARK\d+_|SPARKPIT_|FAKE_)/.test(key))
  );
  const server = Bun.spawn([process.execPath, "server/index.ts"], {
    cwd: REPO,
    env: {
      ...inherited,
      PATH: [path.join(REPO, "demo/bin"), path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      SPARKPIT_CONFIG: config,
      SPARKPIT_PORT: String(port),
      SPARKPIT_TOKEN: token,
      XDG_CACHE_HOME: dir,
      FAKE_STATE_DIR: dir,
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  try {
    const deadline = Date.now() + 20_000;
    let state: FleetStatePayload | undefined;
    while (!(state && Object.values(state.history).every((points) => points.length > 2))) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for a new point on both nodes");
      await Bun.sleep(20);
      state = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { Cookie: `sparkpit_${port}=${token}` } })
        .then((res) => res.json() as Promise<FleetStatePayload>)
        .catch(() => undefined); // not listening yet
    }
    server.kill("SIGTERM");
    expect(await server.exited).toBe(0);
    const saved = loadHistory(file, NODES);
    for (const id of Object.keys(NODES)) {
      expect(saved[id].slice(0, 2)).toEqual(earlier);
      expect(saved[id].length).toBeGreaterThan(2);
    }
  } finally {
    server.kill("SIGKILL");
    await server.exited;
  }
}, 30_000);
