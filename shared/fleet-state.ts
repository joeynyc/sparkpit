import type { AgentSource, FleetStatePayload, FleetTick, HistoryPoint, NodeId, NodeSnapshot } from "./types";

/** Rolling window kept per node: five minutes at one sample per second. */
export const HISTORY_LIMIT = 300;
export const HISTORY_WINDOW_MS = HISTORY_LIMIT * 1000;

/** How many of the oldest points no longer belong to the window that ends at the newest one. */
export function expiredPoints(points: readonly HistoryPoint[], limit = HISTORY_LIMIT): number {
  let expired = Math.max(0, points.length - limit);
  while (expired < points.length && points[expired].ts <= points[points.length - 1].ts - HISTORY_WINDOW_MS) expired++;
  return expired;
}

/** False while the node's values from this source are placeholders, not readings. */
export function hasReading(node: Pick<NodeSnapshot, "stale">, source: AgentSource): boolean {
  return node.stale?.[source] !== null;
}

/** Folds a tick into the previous state, appending its points and trimming to the window. */
export function applyTick(
  state: FleetStatePayload,
  tick: FleetTick,
  limit = HISTORY_LIMIT
): FleetStatePayload {
  const nodes = { ...state.nodes };
  for (const [id, update] of Object.entries(tick.nodes)) {
    // Slow sections absent from the tick keep their previous value.
    nodes[id] = { ...state.nodes[id], ...update };
  }
  const history = {} as Record<NodeId, HistoryPoint[]>;
  for (const [id, added] of Object.entries(tick.points)) {
    const prior = state.history[id] ?? [];
    const merged = added.length > 0 ? [...prior, ...added] : prior;
    const expired = expiredPoints(merged, limit);
    history[id] = expired > 0 ? merged.slice(expired) : merged;
  }
  return {
    nodes,
    history,
    probes: tick.probes,
    localHost: tick.localHost,
    alerts: tick.alerts,
  };
}
