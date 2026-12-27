import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { fabricLinks } from "../../shared/fabric-links";
import type { NetworkInterfaceMetric, NodeSnapshot } from "../../shared/types";
import { FabricPanel } from "./FabricBridge";
import { SummaryRibbon } from "./SummaryRibbon";

function nic(index: number, operstate = "up"): NetworkInterfaceMetric {
  return {
    name: `f${index}`, role: "fabric", ip: "", subnet: `10.0.${index}.0/24`, operstate,
    speedMbps: 200_000, rxBytes: 0, txBytes: 0, rxBps: 0, txBps: 0,
  };
}

function node(id: string, ...interfaces: NetworkInterfaceMetric[]): NodeSnapshot {
  return {
    id, label: id, connected: true, hostRttMs: null, interfaces,
    gpu: { processes: [], utilPct: 0, powerW: 0 }, containers: [],
    memory: { totalBytes: 0, usedBytes: 0, gpuAllocatedBytes: 0 }, disk: { usedPct: 0, availBytes: 0 },
  } as unknown as NodeSnapshot;
}

function ribbon(...online: NodeSnapshot[]) {
  return renderToStaticMarkup(
    <SummaryRibbon online={online} links={fabricLinks(online)} coverage="ONLINE" runningContainers={0} />
  ).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
}

test("only a fully read, nonempty fleet without fabric interfaces reports no links", () => {
  expect(ribbon()).toContain("FABRIC FLOW No data");
  const unread = { ...node("b"), stale: { interfaces: null } };
  expect(ribbon(unread)).toContain("FABRIC FLOW No data 0/1 NODES REPORTING");
  expect(ribbon(node("a", nic(0)), unread)).toContain("FABRIC FLOW 0 B/s 1/2 NODES REPORTING");
  expect(ribbon(node("a"))).toContain("FABRIC FLOW NO LINKS 0 B/s");
});

test("down and degraded links count as inactive; unpaired ends stay outside the ratio", () => {
  for (const state of ["down", "up"]) {
    expect(ribbon(node("a", nic(0, "down")), node("b", nic(0, state))))
      .toContain("FABRIC FLOW INACTIVE 0 B/s 0/1 LINKS ACTIVE");
  }
  const a = node("a", nic(0), nic(1));
  expect(ribbon(a)).toContain("FABRIC FLOW NO PAIRS 0 B/s 2 UNPAIRED");
  expect(ribbon(a, node("b", nic(0)))).toContain("FABRIC FLOW 200 GbE 0 B/s 1/1 LINKS ACTIVE · 1 UNPAIRED");
});

function panel(failure: { source: string; target: string; message: string } | null) {
  const nodes = [node("a", nic(0), nic(1)), node("b", nic(0), nic(1), nic(2)), node("c", nic(2))];
  const runner = {
    failure, running: null, run: () => { throw new Error("Unexpected probe during render"); },
    results: [{ source: "a", target: "b", ts: 1, paths: [{
      kind: "fabric" as const, subnet: nic(0).subnet, sourceIface: "f0", targetIface: "f0", rttMs: null, lossPct: 100,
    }] }],
  };
  return renderToStaticMarkup(<FabricPanel nodes={nodes} links={fabricLinks(nodes)} runner={runner} />);
}

test("parallel lanes mirror a single live probe failure without replacing an earlier result", () => {
  expect(panel(null)).not.toContain('role="alert"');
  const html = panel({ source: "a", target: "b", message: "busy" });
  expect(html.match(/role="alert"/g)).toHaveLength(1);
  expect(html).toContain('role="alert">Probe a → b failed: busy');
  expect(html.match(/aria-hidden="true">Probe a → b failed: busy/g)).toHaveLength(2);
  expect(html).toContain("NO REPLY");
});

test("a nonselected lane's failure is announced, but never mirrored on the reverse lane", () => {
  const html = panel({ source: "b", target: "c", message: "offline" });
  expect(html).toContain('role="alert">Probe b → c failed: offline');
  expect(html).toContain('aria-hidden="true">Probe b → c failed: offline');
  const reverse = panel({ source: "c", target: "b", message: "offline" });
  expect(reverse).toContain('role="alert">Probe c → b failed: offline');
  expect(reverse).not.toContain('aria-hidden="true">Probe');
});
