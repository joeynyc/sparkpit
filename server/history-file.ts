import fs from "node:fs";
import path from "node:path";
import { HISTORY_LIMIT, HISTORY_WINDOW_MS } from "../shared/fleet-state";
import type { HistoryPoint, NodeConfig, NodeId } from "../shared/types";

/** Raise when the meaning of a HistoryPoint field changes; other versions are ignored. */
const VERSION = 1;
/** Eight Sparks fill about 0.3 MB, so a larger file is not ours. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const FIELDS = [
  "ts",
  "gpuUtil",
  "gpuPowerW",
  "gpuTempC",
  "cpuUtil",
  "memUsedGb",
  "fabricBps",
] as const satisfies readonly (keyof HistoryPoint)[];

type Roster = Readonly<Record<NodeId, Pick<NodeConfig, "sshHost">>>;

interface HistoryFile {
  version: number;
  nodes: Record<NodeId, { sshHost: string; points: HistoryPoint[] }>;
}

/** Never throws: without the file, charts just start empty. */
export async function saveHistory(
  file: string,
  nodes: Roster,
  history: Record<NodeId, HistoryPoint[]>
): Promise<void> {
  const saved: HistoryFile = { version: VERSION, nodes: {} };
  for (const [id, { sshHost }] of Object.entries(nodes)) saved.nodes[id] = { sshHost, points: history[id] };
  const partial = `${file}.tmp`;
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    // A leftover may be a link, or readable by others: never write through it.
    await fs.promises.rm(partial, { force: true });
    await fs.promises.writeFile(partial, JSON.stringify(saved), { mode: 0o600, flag: "wx" });
    // A reader, or a crash halfway, sees the old file or the new one, never part of one.
    await fs.promises.rename(partial, file);
  } catch (err) {
    console.warn(`Chart history was not saved: ${err instanceof Error ? err.message : err}`);
  }
}

/** Reads back the points that still fall inside the chart window. Never throws: an unusable file counts as empty. */
export function loadHistory(file: string, nodes: Roster, now = Date.now()): Record<NodeId, HistoryPoint[]> {
  const history: Record<NodeId, HistoryPoint[]> = {};
  for (const id of Object.keys(nodes)) history[id] = [];
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return history;
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as HistoryFile;
    if (saved.version !== VERSION) return history;
    for (const [id, { sshHost }] of Object.entries(nodes)) {
      const entry = saved.nodes[id];
      // The slot may have been given to another Spark since.
      if (entry?.sshHost === sshHost && Array.isArray(entry.points)) history[id] = usablePoints(entry.points, now);
    }
  } catch {
    // first launch, or a damaged file
  }
  return history;
}

/** Newest first, so points from before the clock was set back are dropped, not drawn over later ones. */
function usablePoints(points: HistoryPoint[], now: number): HistoryPoint[] {
  const usable: HistoryPoint[] = [];
  let i = points.length;
  function previousPoint() {
    while (i > 0) {
      const point = points[--i];
      if (point && FIELDS.every((field) => Number.isFinite(point[field]))) return point;
    }
    return undefined;
  }

  let next = now;
  let previous = previousPoint();
  while (previous && usable.length < HISTORY_LIMIT) {
    const point = previous;
    previous = previousPoint();
    if (point.ts > next || point.ts <= now - HISTORY_WINDOW_MS) continue;
    // Older than the point before it, which itself is in order: a clock that jumped back for one sample.
    if (previous && previous.ts > point.ts && previous.ts <= next) continue;
    usable.push(point);
    next = point.ts;
  }
  return usable.reverse();
}
