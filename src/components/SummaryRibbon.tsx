import { Cpu, HardDrive } from "lucide-react";
import type { ReactNode } from "react";
import type { FabricLink } from "../../shared/fabric-links";
import type { NodeSnapshot } from "../../shared/types";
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
  /** Connected nodes only; totals never include a node's last-known values. */
  online: NodeSnapshot[];
  links: FabricLink[];
  coverage: string;
  runningContainers: number;
}

export function SummaryRibbon({ online, links, coverage, runningContainers }: SummaryRibbonProps) {
  const hasData = online.length > 0;
  const sum = (value: (node: NodeSnapshot) => number) =>
    online.reduce((total, node) => total + value(node), 0);
  const gpuProcesses = sum((n) => n.gpu.processes.length);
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
        value={hasData ? `${(sum((n) => n.gpu.utilPct) / online.length).toFixed(1)}%` : "No data"}
        sub={`MEAN · ${coverage}`}
      />
      <Kpi
        accent="var(--spark1)"
        label="UNIFIED MEMORY"
        tag={hasData ? formatBytes(sum((n) => n.memory.totalBytes), 0) : undefined}
        value={hasData ? formatBytes(sum((n) => n.memory.usedBytes), 1) : "No data"}
        sub={hasData ? `GPU ALLOC ${formatBytes(sum((n) => n.memory.gpuAllocatedBytes), 1)}` : coverage}
      />
      <Kpi
        accent="var(--amber)"
        label="CLUSTER GPU POWER"
        value={hasData ? `${sum((n) => n.gpu.powerW).toFixed(1)} W` : "No data"}
        sub={`SUM · ${coverage}`}
      />
      <Kpi
        accent="var(--teal)"
        label="FABRIC FLOW"
        tag={activeLinks.length ? formatGbe(activeMbps) : "NO LINKS"}
        value={hasData ? formatBps(fabricFlowBps) : "No data"}
        sub={hasData
          ? `${activeLinks.length}/${links.length - unpairedEnds} LINKS ACTIVE${unpairedEnds ? ` · ${unpairedEnds} UNPAIRED` : ""}`
          : coverage}
      />
      <Kpi
        accent="#a78bfa"
        label="CONTAINERS"
        tag="DOCKER"
        value={hasData ? (
          <>
            {runningContainers}
            <span className="kpi-total">/ {sum((n) => n.containers.length)}</span>
          </>
        ) : "No data"}
        sub={hasData ? `${gpuProcesses} GPU ${gpuProcesses === 1 ? "PROCESS" : "PROCESSES"}` : coverage}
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
