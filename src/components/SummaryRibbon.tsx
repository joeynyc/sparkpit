import { Cpu, HardDrive } from "lucide-react";
import type { ReactNode } from "react";
import type { FabricLink } from "../../shared/fabric-links";
import { hasReading } from "../../shared/fleet-state";
import type { AgentSource, NodeSnapshot } from "../../shared/types";
import { diskColor, formatBps, formatBytes, formatGbe } from "../utils/format";

interface KpiProps {
  accent: string;
  label: string;
  tag?: ReactNode;
  value: ReactNode;
  sub: ReactNode;
}

function Kpi({ accent, label, tag, value, sub }: KpiProps) {
  return (
    <div className="kpi-tile" style={{ ["--tile-accent" as string]: accent }}>
      <div className="kpi-label">
        <span>{label}</span>
        {tag != null && <span>{tag}</span>}
      </div>
      <div className="kpi-value">{value}</div>
      <div className="kpi-sub">{sub}</div>
    </div>
  );
}

interface SummaryRibbonProps {
  /** Connected nodes only; totals never include an offline node's last-known values or a value never read. */
  online: NodeSnapshot[];
  links: FabricLink[];
  coverage: string;
  runningContainers: number;
}

export function SummaryRibbon({ online, links, coverage, runningContainers }: SummaryRibbonProps) {
  const hasData = online.length > 0;
  const sum = (value: (node: NodeSnapshot) => number, from = online) =>
    from.reduce((total, node) => total + value(node), 0);
  const withReading = (source: AgentSource) => online.filter((node) => hasReading(node, source));
  const gpuNodes = withReading("gpu");
  const dockerNodes = withReading("containers");
  const networkNodes = withReading("interfaces");
  /** Says so when a total leaves out connected nodes. */
  const covering = (nodes: NodeSnapshot[]) =>
    nodes.length === online.length ? coverage : `${nodes.length}/${online.length} NODES REPORTING`;
  /** The same note, for a line that already says something else. */
  const partial = (nodes: NodeSnapshot[]) => (nodes.length === online.length ? "" : ` · ${covering(nodes)}`);
  const gpuProcesses = sum((n) => n.gpu.processes.length, gpuNodes);
  const activeLinks = links.filter((link) => link.state === "ACTIVE");
  // An end with no peer in the fleet can never be active, so it is reported apart from the ratio.
  const unpairedEnds = links.filter((link) => link.state === "UNPAIRED").length;
  const fabricFlowBps = links.reduce((total, link) => total + link.flowBps, 0);
  const activeMbps = activeLinks.reduce((total, link) => total + link.speedMbps, 0);
  const worstDiskPct = Math.max(0, ...online.map((n) => n.disk.usedPct));

  return (
    <section className="summary-ribbon">
      <Kpi
        accent="var(--spark0)"
        label="CLUSTER GPU LOAD"
        tag={<Cpu size={12} />}
        value={gpuNodes.length ? `${(sum((n) => n.gpu.utilPct, gpuNodes) / gpuNodes.length).toFixed(1)}%` : "No data"}
        sub={`MEAN · ${covering(gpuNodes)}`}
      />
      <Kpi
        accent="var(--spark1)"
        label="UNIFIED MEMORY"
        tag={hasData ? formatBytes(sum((n) => n.memory.totalBytes), 0) : undefined}
        value={hasData ? formatBytes(sum((n) => n.memory.usedBytes), 1) : "No data"}
        sub={gpuNodes.length ? `GPU ALLOC ${formatBytes(sum((n) => n.memory.gpuAllocatedBytes, gpuNodes), 1)}${partial(gpuNodes)}` : covering(gpuNodes)}
      />
      <Kpi
        accent="var(--amber)"
        label="CLUSTER GPU POWER"
        value={gpuNodes.length ? `${sum((n) => n.gpu.powerW, gpuNodes).toFixed(1)} W` : "No data"}
        sub={`SUM · ${covering(gpuNodes)}`}
      />
      <Kpi
        accent="var(--teal)"
        label="FABRIC FLOW"
        tag={activeLinks.length ? formatGbe(activeMbps) : networkNodes.length === online.length && "NO LINKS"}
        value={networkNodes.length ? formatBps(fabricFlowBps) : "No data"}
        // A link's peer may only be unread, so the link counts wait for every node.
        sub={hasData && networkNodes.length === online.length
          ? `${activeLinks.length}/${links.length - unpairedEnds} LINKS ACTIVE${unpairedEnds ? ` · ${unpairedEnds} UNPAIRED` : ""}`
          : covering(networkNodes)}
      />
      <Kpi
        accent="#a78bfa"
        label="CONTAINERS"
        tag="DOCKER"
        value={dockerNodes.length ? (
          <>
            {runningContainers}
            <span className="kpi-total">/ {sum((n) => n.containers.length, dockerNodes)}</span>
          </>
        ) : "No data"}
        sub={dockerNodes.length < online.length || !gpuNodes.length
          ? covering(dockerNodes)
          : `${gpuProcesses} GPU ${gpuProcesses === 1 ? "PROCESS" : "PROCESSES"}${partial(gpuNodes)}`}
      />
      <Kpi
        accent={diskColor(worstDiskPct, "var(--fg-secondary)")}
        label="DISK HEADROOM"
        tag={<HardDrive size={12} />}
        value={hasData ? formatBytes(sum((n) => n.disk.availBytes), 1) : "No data"}
        sub={hasData ? `HIGHEST DISK USE ${worstDiskPct.toFixed(0)}%` : coverage}
      />
    </section>
  );
}
