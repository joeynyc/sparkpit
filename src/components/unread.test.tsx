import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { NodeSnapshot } from "../../shared/types";
import { ContainerActions } from "../container-actions";
import { NodeCard } from "./NodeCard";
import { SummaryRibbon } from "./SummaryRibbon";
import { WorkloadsView } from "./WorkloadsView";

const GIB = 1024 ** 3;

function node(id: string, over: Partial<NodeSnapshot> = {}): NodeSnapshot {
  return {
    id, sshHost: id, label: id, role: "", accent: "#76b900", connected: true, error: null, hostRttMs: null,
    hostname: id, uptimeSec: 60, loadAvg: [0, 0, 0],
    cpu: { usagePct: 5, perCorePct: [], freqMhz: [], iowaitPct: 0 },
    memory: { totalBytes: 128 * GIB, usedBytes: 60 * GIB, availableBytes: 68 * GIB, cachedBytes: 0, swapUsedBytes: 0, gpuAllocatedBytes: 40 * GIB },
    gpu: { name: "GPU", driver: "", utilPct: 80, tempC: 60, tLimitMarginC: null, powerW: 50, clockGrMhz: 2000, pstate: "P0", processes: [] },
    thermals: [], fansRpm: [0, 0],
    disk: { device: "", totalBytes: GIB, usedBytes: 0, availBytes: GIB, usedPct: 0, readBps: 0, writeBps: 0 },
    interfaces: [],
    containers: [{ id: "a", name: "web", image: "", state: "running", status: "", ports: "" }],
    topProcesses: [], ports: [],
    ...over,
  };
}

/** Sent before the first GPU and docker readings: zeros that are only placeholders. */
const unread = node("new", {
  stale: { gpu: null, containers: null },
  memory: { ...node("").memory, gpuAllocatedBytes: 0 },
  gpu: { ...node("").gpu, utilPct: 0, tempC: 0, powerW: 0, clockGrMhz: 0 },
  containers: [],
});

const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
const ribbon = (online: NodeSnapshot[], runningContainers: number) =>
  text(renderToStaticMarkup(<SummaryRibbon online={online} links={[]} coverage="ALL ONLINE" runningContainers={runningContainers} />));
const card = (shown: NodeSnapshot) =>
  text(renderToStaticMarkup(<NodeCard node={shown} history={[]} onOpenTerminal={() => {}} onInspectStorage={() => {}} />));

test("totals leave out values that were never read, and say so", () => {
  const mixed = ribbon([node("a"), unread], 1);
  expect(mixed).toContain("80.0% MEAN · 1/2 NODES REPORTING");
  expect(mixed).toContain("50.0 W SUM · 1/2 NODES REPORTING");
  expect(mixed).toContain("GPU ALLOC 40.0 GB · 1/2 NODES REPORTING");
  expect(mixed).toContain("1 / 1 1/2 NODES REPORTING");

  const noGpu = { ...unread, stale: { gpu: null, interfaces: null } };
  const partial = ribbon([node("a"), noGpu], 1);
  expect(partial).toContain("0 GPU PROCESSES · 1/2 NODES REPORTING");
  expect(partial).toContain("FABRIC FLOW 0 B/s 1/2 NODES REPORTING");

  const none = ribbon([unread], 0);
  expect(none).toContain("CLUSTER GPU LOAD No data");
  expect(none).toContain("CLUSTER GPU POWER No data");
  expect(none).toContain("CONTAINERS DOCKER No data");
});

test("the card shows a GPU that was never read as unknown, not as zero", () => {
  const shown = card(unread);
  expect(shown).toContain("UTILIZATION P0 · DRV -- --");
  expect(shown).toContain("GPU ALLOC --");
  expect(shown).toContain("COMPUTE PIDs --");
  expect(shown).toContain("GPU POWER DRAW -- W");
  expect(shown).toContain("GPU Compute -- Host Active --");
  expect(shown).not.toMatch(/ 0%| 0 MHz| 0°C| 0\.0 W/);
});

test("the Workloads tab names the nodes it has no reading from", () => {
  const nodes = { a: node("a"), new: { ...unread, stale: { containers: null, topProcesses: null, ports: null } } };
  const shown = text(renderToStaticMarkup(<WorkloadsView nodes={nodes} actions={new ContainerActions()} />));
  expect(shown).toContain("Containers not read yet: new");
  expect(shown).toContain("-- TCP LISTENERS");
  expect(shown.split("Processes not read yet.")).toHaveLength(2);
});

test("old readings and real zeros are still shown", () => {
  const idle = node("idle", { stale: { gpu: 20 }, gpu: { ...node("").gpu, utilPct: 0 }, containers: [] });
  expect(card(idle)).toContain(" 0% 2000 MHz 60°C");
  expect(ribbon([idle], 0)).toContain("0.0% MEAN · ALL ONLINE");
  expect(ribbon([idle], 0)).toContain("0 / 0 0 GPU PROCESSES");
});
