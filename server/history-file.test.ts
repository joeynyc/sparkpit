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

test("restores the points inside the window from a file only the owner can read", async () => {
  const inside = [point(NOW - 299_999), point(NOW - 1000), point(NOW)];
  await saveHistory(file, NODES, { "spark-0": [point(NOW - 300_000), ...inside], "spark-1": [point(NOW - 400_000)] });
  expect(loadHistory(file, NODES, NOW)).toEqual({ "spark-0": inside, "spark-1": [] });
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  expect(fs.readdirSync(path.dirname(file))).toEqual(["history-7700.json"]);
});

test("restores a Spark only into the same slot with the same SSH host", async () => {
  await saveHistory(file, NODES, { "spark-0": [point(NOW)], "spark-1": [point(NOW)] });
  const replaced = { "spark-0": { sshHost: "other" }, "spark-1": { sshHost: "demo-spark-2" } };
  expect(loadHistory(file, replaced, NOW)).toEqual({ "spark-0": [], "spark-1": [point(NOW)] });
  const swapped = { "spark-0": { sshHost: "demo-spark-2" }, "spark-1": { sshHost: "demo-spark-1" } };
  expect(loadHistory(file, swapped, NOW)).toEqual(EMPTY);
});

test("after the clock was set back, keeps only points that are in order and not in the future", async () => {
  const recorded = [NOW - 50_000, NOW - 10_000, NOW + 90_000, NOW - 20_000, NOW - 1000, NOW + 1].map(point);
  await saveHistory(file, NODES, { "spark-0": recorded, "spark-1": [point(NOW + 3_600_000)] });
  expect(loadHistory(file, NODES, NOW)).toEqual({
    "spark-0": [NOW - 50_000, NOW - 20_000, NOW - 1000].map(point),
    "spark-1": [],
  });
});

test("a clock that is wrong for one point costs only that point", async () => {
  const good = [50_000, 40_000, 30_000, 20_000, 10_000].map((age) => point(NOW - age));
  for (const wrong of [NOW - 290_000, NOW - 45_000, NOW + 90_000]) {
    for (let at = 1; at <= good.length; at++) {
      await saveHistory(file, NODES, { "spark-0": [...good.slice(0, at), point(wrong), ...good.slice(at)], "spark-1": [] });
      const { "spark-0": restored } = loadHistory(file, NODES, NOW);
      // Between its neighbours in time, the odd one is indistinguishable from a real sample.
      expect(restored.filter((p) => p.ts !== wrong)).toEqual(good);
    }
  }
});

test("damaged slots and points do not hide valid neighbors or later Sparks", () => {
  const good = [point(NOW - 3000), point(NOW - 1000)];
  const later = [point(NOW)];
  const cases: [unknown, HistoryPoint[]][] = [
    [null, []],
    [{ length: 1e9 }, []],
    [[good[0], null, { ts: NOW }, good[1]], good],
    [[good[0], null, point(NOW - 5000), good[1]], good],
  ];
  for (const [points, expected] of cases) {
    const nodes = {
      "spark-0": { ...NODES["spark-0"], points },
      "spark-1": { ...NODES["spark-1"], points: later },
    };
    expect(loadText(JSON.stringify({ version: 1, nodes }))).toEqual({ "spark-0": expected, "spark-1": later });
  }
});

test("a leftover temporary file is replaced, never written through", async () => {
  const victim = path.join(dir, "victim");
  const partial = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(victim, "untouched");
  fs.symlinkSync(victim, partial);
  await saveHistory(file, NODES, EMPTY);
  expect(fs.readFileSync(victim, "utf8")).toBe("untouched");
  expect(fs.lstatSync(file).isFile()).toBe(true);

  fs.writeFileSync(partial, "left over");
  fs.chmodSync(partial, 0o666);
  await saveHistory(file, NODES, EMPTY);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});

test("a missing, damaged, foreign, old or huge file counts as empty", async () => {
  expect(loadHistory(file, NODES, NOW)).toEqual(EMPTY);
  await saveHistory(file, NODES, { "spark-0": [point(NOW)], "spark-1": [] });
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

test("a folder that cannot be written is reported and stops nothing", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    fs.writeFileSync(path.join(dir, "sparkpit"), "a file where the folder should be");
    await saveHistory(file, NODES, EMPTY);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});

/** Runs the real server against fake nodes, with `dir` as its cache folder. */
async function startServer(prefix: string[], inTerminal: boolean) {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null) });
  const port = Number(probe.url.port);
  probe.stop(true);
  const token = "history-test-token-0123456789";
  const config = path.join(dir, "fleet.json");
  fs.writeFileSync(config, JSON.stringify({ nodes: NODES }));
  file = path.join(dir, "sparkpit", `history-${port}.json`);
  const before = Date.now() - 60_000;
  const earlier = [point(before), point(before + 1000)];
  await saveHistory(file, NODES, { "spark-0": earlier, "spark-1": earlier });

  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(SPARK\d+_|SPARKPIT_|FAKE_)/.test(key))
  );
  const proc = Bun.spawn([...prefix, process.execPath, "server/index.ts"], {
    cwd: REPO,
    env: {
      ...inherited,
      PATH: [path.join(REPO, "demo/bin"), path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      SPARKPIT_CONFIG: config,
      SPARKPIT_PORT: String(port),
      SPARKPIT_TOKEN: token,
      XDG_CACHE_HOME: dir,
      FAKE_STATE_DIR: dir,
      FAKE_INTERVAL_MS: "200",
    },
    ...(inTerminal ? { terminal: { data() {} } } : { stdin: "ignore", stdout: "ignore", stderr: "inherit" }),
  });
  /** Waits until every node has more than `count` points. */
  const morePoints = async (count: number): Promise<number> => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const state = await fetch(`http://127.0.0.1:${port}/api/state`, {
        headers: { Cookie: `sparkpit_${port}=${token}` },
      })
        .then((res) => res.json() as Promise<FleetStatePayload>)
        .catch(() => undefined); // not listening yet
      const fewest = state ? Math.min(...Object.values(state.history).map((points) => points.length)) : 0;
      if (fewest > count) return fewest;
      await Bun.sleep(20);
    }
    throw new Error(`Timed out waiting for more than ${count} points`);
  };
  return { proc, earlier, morePoints };
}

for (const [signal, inTerminal] of [["SIGINT", false], ["SIGTERM", false], ["SIGHUP", true]] as const) {
  test(`${signal}${inTerminal ? " in a terminal" : ""} right after launch keeps the history found and adds to it`, async () => {
    const { proc, earlier, morePoints } = await startServer([], inTerminal);
    try {
      await morePoints(earlier.length);
      proc.kill(signal);
      proc.kill(signal); // `bun run` can pass on a signal the terminal already sent
      expect(await proc.exited).toBe(0);
      const saved = loadHistory(file, NODES);
      for (const id of Object.keys(NODES)) {
        expect(saved[id].slice(0, 2)).toEqual(earlier);
        expect(saved[id].length).toBeGreaterThan(2);
      }
    } finally {
      proc.kill("SIGKILL");
      await proc.exited;
    }
  }, 20_000);
}

test("a server started to ignore hangups keeps running after one", async () => {
  const { proc, morePoints } = await startServer(["sh", "-c", `trap '' HUP; exec "$@"`, "sh"], false);
  try {
    const count = await morePoints(2);
    proc.kill("SIGHUP");
    await morePoints(count + 1);
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
  }
}, 20_000);
