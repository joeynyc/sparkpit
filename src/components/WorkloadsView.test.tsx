import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { applyTick } from "../../shared/fleet-state";
import type { ContainerInfo, FleetStatePayload, FleetTick, NodeSnapshot, NodeUpdate } from "../../shared/types";
import { WINDOW_ABOVE } from "../utils/row-window";
import { sameWorkloads, WorkloadsView } from "./WorkloadsView";

const container = (i: number): ContainerInfo => ({
  id: `c${i}`, name: `app-${i}`, image: "nginx:latest", state: "running", status: "Up 2 hours", ports: "",
});

const fleet = (count: number): FleetStatePayload => ({
  nodes: {
    "spark-1": {
      id: "spark-1", label: "SPARK-01", accent: "#76b900", connected: true, error: null,
      containers: Array.from({ length: count }, (_, i) => container(i)),
      topProcesses: [], ports: [],
    } as unknown as NodeSnapshot,
  },
  history: {}, probes: [], alerts: [],
  localHost: {} as FleetStatePayload["localHost"],
});

const tick = (state: FleetStatePayload, update: Partial<NodeSnapshot>) =>
  applyTick(state, { ...state, points: {}, nodes: { "spark-1": update as NodeUpdate } } satisfies FleetTick);

test("ticks that resend no list leave the tab alone, even when the node drops offline", () => {
  const before = fleet(3);
  expect(sameWorkloads(before, tick(before, { uptimeSec: 9 }))).toBe(true);
  expect(sameWorkloads(before, tick(before, { connected: false, error: "SSH stream ended" }))).toBe(true);
});

test("a change to anything the tab shows renders it again", () => {
  const before = fleet(3);
  for (const update of [
    { containers: [container(0)] }, { topProcesses: [] }, { ports: [] }, { label: "RACK-A" }, { accent: "#fff" },
  ]) expect(sameWorkloads(before, tick(before, update))).toBe(false);
  expect(sameWorkloads(before, { nodes: {} })).toBe(false);
  expect(sameWorkloads({ nodes: {} }, before)).toBe(false);
  expect(sameWorkloads(before, { nodes: { "spark-2": before.nodes["spark-1"] } })).toBe(false);
});

test("lists up to the limit render whole, as a plain table", () => {
  const html = renderToStaticMarkup(<WorkloadsView nodes={fleet(WINDOW_ABOVE).nodes} />);
  expect(html.match(/>app-\d+</g)).toHaveLength(WINDOW_ABOVE);
  expect(html).not.toContain("aria-row");
  expect(html).not.toContain("windowed");
});

test("longer lists report their full size and reserve its height", () => {
  const html = renderToStaticMarkup(<WorkloadsView nodes={fleet(WINDOW_ABOVE + 1).nodes} />);
  expect(html).toContain(`aria-rowcount="${WINDOW_ABOVE + 2}"`);
  expect(html).toContain(`height:${(WINDOW_ABOVE + 1) * 40}px`);
  expect(html).not.toContain(">app-");
});
