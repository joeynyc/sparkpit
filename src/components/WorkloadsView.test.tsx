import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { applyTick } from "../../shared/fleet-state";
import type { ContainerInfo, FleetStatePayload, FleetTick, NodeSnapshot, NodeUpdate } from "../../shared/types";
import { ContainerActions } from "../container-actions";
import { keepRunning, listedContainers } from "./ContainerTable";
import { needsLongLayout, sameWorkloads, WorkloadsView } from "./WorkloadsView";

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
  // Only the alert strip shows how old a list is.
  const old = tick(before, { stale: { containers: 19 } });
  expect(sameWorkloads(before, old)).toBe(true);
  expect(sameWorkloads(old, tick(old, { stale: { containers: 20 } }))).toBe(true);
});

test("a change to anything the tab shows renders it again", () => {
  const before = fleet(3);
  for (const update of [
    { containers: [container(0)] }, { topProcesses: [] }, { ports: [] }, { label: "RACK-A" }, { accent: "#fff" },
    { stale: { containers: null } }, { stale: { topProcesses: null } }, { stale: { ports: null } },
  ]) expect(sameWorkloads(before, tick(before, update))).toBe(false);
  const unread = tick(before, { stale: { containers: null } });
  expect(sameWorkloads(unread, tick(unread, { stale: {} }))).toBe(false);
  expect(sameWorkloads(before, { nodes: {} })).toBe(false);
  expect(sameWorkloads({ nodes: {} }, before)).toBe(false);
  expect(sameWorkloads(before, { nodes: { "spark-2": before.nodes["spark-1"] } })).toBe(false);
});

test("every row of a Spark is in the page, in either layout", () => {
  for (const [count, long] of [[300, false], [301, true]] as const) {
    const html = renderToStaticMarkup(<WorkloadsView nodes={fleet(count).nodes} actions={new ContainerActions()} />);
    expect(html.match(/>app-\d+</g)).toHaveLength(count);
    expect(html.includes("data-table long")).toBe(long);
  }
});

test("a small fleet shows all its Sparks at once", () => {
  const node = fleet(3).nodes["spark-1"];
  const nodes = { "spark-1": node, "spark-2": { ...node, id: "spark-2" } };
  const html = renderToStaticMarkup(<WorkloadsView nodes={nodes} actions={new ContainerActions()} />);
  expect(html.match(/>app-\d+</g)).toHaveLength(6);
});

test("the layout waits for Sparks that have not reported, and only for those", () => {
  const spark = (count: number, reported = true) => ({
    ...fleet(count).nodes["spark-1"],
    topProcesses: reported ? [{ pid: 1, cpuPct: 0, rssBytes: 0, comm: "init", args: "init" }] : [],
  });
  expect(needsLongLayout([spark(0, false), spark(0, false)])).toBeUndefined();
  expect(needsLongLayout([spark(200), spark(0, false)])).toBeUndefined();
  expect(needsLongLayout([spark(200), spark(101)])).toBe(true);
  expect(needsLongLayout([spark(301), spark(0, false)])).toBe(true);
  expect(needsLongLayout([spark(200), spark(100)])).toBe(false);
  expect(needsLongLayout([spark(0), spark(0)])).toBe(false);
  // Reported, but docker or ps is slow or hung.
  expect(needsLongLayout([spark(200), { ...spark(0), stale: { containers: null } }])).toBeUndefined();
  expect(needsLongLayout([spark(200), { ...spark(0, false), stale: { topProcesses: null } }])).toBe(false);
});

test("rows are listed by name, so a container that stops keeps its place", () => {
  const { nodes } = fleet(3);
  // The order a Spark reports: running first.
  nodes["spark-1"].containers = [container(0), container(2), { ...container(1), state: "exited" }];
  const html = renderToStaticMarkup(<WorkloadsView nodes={nodes} actions={new ContainerActions()} />);
  expect(html.match(/>app-\d+</g)).toEqual([">app-0<", ">app-1<", ">app-2<"]);
});

test("RUNNING ONLY keeps containers that stopped since, and adds those that started", () => {
  const node = fleet(0).nodes["spark-1"];
  const [a, b, c] = [container(0), { ...container(1), state: "exited" }, { ...container(2), state: "exited" }];
  const before = keepRunning({}, [{ ...node, containers: [a, b, c] }]);
  const list = [{ ...a, state: "exited" }, b, { ...c, state: "running" }];
  const after = keepRunning(before, [{ ...node, containers: list }]);
  expect(listedContainers(list, after["spark-1"]).map(({ id }) => id)).toEqual(["c0", "c2"]);
  // The same object when nothing started: rendering it again would loop.
  expect(keepRunning(after, [{ ...node, containers: [] }])).toBe(after);
});
