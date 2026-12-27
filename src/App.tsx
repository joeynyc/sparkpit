import { Activity, Box, Laptop, LayoutDashboard, type LucideIcon, Terminal } from "lucide-react";
import { lazy, type ReactNode, Suspense, useEffect, useState } from "react";
import { fabricLinks } from "../shared/fabric-links";
import { hasReading } from "../shared/fleet-state";
import type { FleetStatePayload, HistoryPoint, NodeId } from "../shared/types";
import { AlertStrip } from "./components/AlertStrip";
import { FabricBridge } from "./components/FabricBridge";
import { NodeCard } from "./components/NodeCard";
import { StorageInspector, useStorageScan } from "./components/StorageInspector";
import { SummaryRibbon } from "./components/SummaryRibbon";
import { TelemetryChart } from "./components/TelemetryChart";
import { WorkloadsView } from "./components/WorkloadsView";
import { ContainerActions } from "./container-actions";
import type { LinkStatus } from "./fleet-link";
import { useFleet } from "./useFleet";
import { formatBytes } from "./utils/format";

// xterm.js is most of the bundle; fetch it only when the terminal tab opens.
const OpsTerminalView = lazy(() => import("./components/OpsTerminalView"));

type TabId = "overview" | "workloads" | "telemetry" | "ops";

/** The usual longest pause between the two clicks of a double click. */
const DOUBLE_CLICK_MS = 500;

const TABS: { id: TabId; label: string; icon: LucideIcon }[] = [
  { id: "overview", label: "Fleet Deck", icon: LayoutDashboard },
  { id: "workloads", label: "Workloads", icon: Box },
  { id: "telemetry", label: "Oscilloscopes", icon: Activity },
  { id: "ops", label: "Terminal & Ops", icon: Terminal },
];

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

interface ChartSpec {
  title: string;
  unit: string;
  /** Lower bound for the top of the axis; the chart grows past it if the data does. */
  max?: number;
  value: (point: HistoryPoint) => number | null;
}

function chartSpecs(memoryTotalGiB: number): ChartSpec[] {
  return [
    { title: "GPU UTILIZATION (%)", unit: "%", max: 100, value: (p) => (p.gpuMissing ? null : p.gpuUtil) },
    { title: "GPU POWER DRAW (W)", unit: "W", max: 70, value: (p) => (p.gpuMissing ? null : p.gpuPowerW) },
    { title: "FABRIC RX + TX PER NODE (MiB/s)", unit: " MiB/s", value: (p) => p.fabricBps / MIB },
    { title: "GPU DIE TEMPERATURE (°C)", unit: "°C", max: 95, value: (p) => (p.gpuMissing ? null : p.gpuTempC) },
    { title: "CPU UTILIZATION (%)", unit: "%", max: 100, value: (p) => p.cpuUtil },
    { title: "MEMORY IN USE (GiB)", unit: " GiB", max: memoryTotalGiB, value: (p) => p.memUsedGb },
  ];
}

function Splash({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="splash">
      <div className="panel splash-card">
        <div className="display splash-title">{title}</div>
        <div className="mono splash-text">{children}</div>
      </div>
    </div>
  );
}

export function App() {
  const { fleet, status } = useFleet();
  if (status === "locked") {
    return (
      <Splash title="SPARKPIT // LOCKED">
        This browser is not authorized. Open the access link printed in the terminal where the
        SparkPit server is running. This page then unlocks by itself.
      </Splash>
    );
  }
  if (!fleet) {
    return (
      <Splash title="SPARKPIT // CONNECTING">
        Opening SSH telemetry channels to the configured nodes...
      </Splash>
    );
  }

  // A new inventory invalidates outstanding scans, probe choices, and open terminals.
  const inventory = JSON.stringify(Object.values(fleet.nodes).map((node) => [node.id, node.sshHost]));
  return <FleetDeck key={inventory} fleet={fleet} status={status} />;
}

function FleetDeck({ fleet, status }: { fleet: FleetStatePayload; status: LinkStatus }) {
  const [tab, setTab] = useState<TabId>("overview");
  const [terminalNodeId, setTerminalNodeId] = useState<NodeId>();
  // Set once the terminals have loaded. From then on they stay mounted: unmounting would end every shell.
  const [opsView, setOpsView] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!opsView) return;
    if (tab !== "ops") {
      // Not every browser drops focus from hidden elements, and keys must never reach a shell out of sight.
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && opsView.contains(focused)) focused.blur();
      return;
    }
    // The second click of a double click on an SSH button would land in whichever shell is now under the pointer.
    opsView.style.pointerEvents = "none";
    const timer = setTimeout(() => {
      opsView.style.pointerEvents = "";
    }, DOUBLE_CLICK_MS);
    return () => clearTimeout(timer);
  }, [tab, opsView]);
  const storage = useStorageScan();
  const [containerActions] = useState(() => new ContainerActions());

  const nodes = Object.values(fleet.nodes);
  const online = nodes.filter((node) => node.connected);
  const hasData = online.length > 0;
  const coverage = `${online.length}/${nodes.length} NODES ONLINE`;
  const runningContainers = online.reduce(
    (total, node) => total + node.containers.filter((c) => c.state === "running").length,
    0
  );
  const dockerNodes = online.filter((node) => hasReading(node, "containers")).length;
  const links = fabricLinks(nodes);

  return (
    <div>
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" />
          <div>
            <div className="brand-title">SPARKPIT</div>
            <div className="brand-sub">DGX SPARK FLEET COCKPIT</div>
          </div>
        </div>

        <nav className="nav-tabs" aria-label="Primary views">
          {TABS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              className={`nav-tab ${tab === id ? "active" : ""}`}
              onClick={() => {
                // Arriving from the nav is not a request for one node's terminal.
                setTerminalNodeId(undefined);
                setTab(id);
              }}
            >
              <Icon size={13} /> {label}
              {id === "workloads" && <span className="nav-badge">{dockerNodes === 0 ? "—" : `${runningContainers}${dockerNodes < online.length ? "+" : ""}`}</span>}
            </button>
          ))}
        </nav>

        <div className="topbar-right">
          <div
            className="host-pill"
            title={`Control host: ${fleet.localHost.chip} · ${fleet.localHost.osVersion}`}
          >
            <Laptop size={12} color="var(--fg-muted)" />
            <span>{fleet.localHost.hostname}</span>
            <span className="muted">|</span>
            <span>CPU {fleet.localHost.cpuUsagePct.toFixed(0)}%</span>
            <span>
              RAM {formatBytes(fleet.localHost.memUsedBytes, 1)}/
              {formatBytes(fleet.localHost.memTotalBytes, 0)}
            </span>
          </div>
          <div className="host-pill">
            <span className={`pulse-dot ${status === "live" && hasData ? "" : "offline"}`} />
            <span>{status === "live" ? `1Hz · ${coverage}` : "RECONNECTING · LAST SNAPSHOT"}</span>
          </div>
        </div>
      </header>

      <main className="workspace">
        <AlertStrip alerts={fleet.alerts} onInspectStorage={storage.inspect} />
        <SummaryRibbon online={online} links={links} coverage={coverage} runningContainers={runningContainers} />

        {storage.scan && (
          <StorageInspector scan={storage.scan} node={fleet.nodes[storage.scan.nodeId]} onClose={storage.close} />
        )}

        {tab === "overview" && (
          <>
            <FabricBridge nodes={nodes} links={links} probes={fleet.probes} />
            <div className="fleet-grid">
              {nodes.map((node) => (
                <NodeCard
                  key={node.id}
                  node={node}
                  history={fleet.history[node.id] ?? []}
                  onOpenTerminal={() => {
                    setTerminalNodeId(node.id);
                    setTab("ops");
                  }}
                  onInspectStorage={() => storage.inspect(node.id)}
                />
              ))}
            </div>
          </>
        )}

        {tab === "workloads" && <WorkloadsView nodes={fleet.nodes} actions={containerActions} />}

        {tab === "telemetry" && (
          <div className="fleet-grid">
            {chartSpecs(Math.max(0, ...online.map((n) => n.memory.totalBytes)) / GIB).map((chart) => (
              <div key={chart.title} className="panel">
                <div className="panel-header">
                  <div className="panel-title">{chart.title}</div>
                  <span className="mono panel-note">1Hz HISTORY</span>
                </div>
                <div className="panel-body">
                  <TelemetryChart
                    series={nodes.map((node) => ({
                      id: node.id,
                      label: node.label,
                      color: node.accent,
                      connected: node.connected,
                      points: fleet.history[node.id] ?? [],
                    }))}
                    value={chart.value}
                    max={chart.max}
                    unit={chart.unit}
                    height={180}
                  />
                </div>
              </div>
            ))}
          </div>
        )}

        {(tab === "ops" || opsView) && (
          <Suspense fallback={<div className="panel panel-body mono">Loading terminals...</div>}>
            <div ref={setOpsView} hidden={tab !== "ops"}>
              <OpsTerminalView nodes={fleet.nodes} visible={tab === "ops"} requestedNodeId={terminalNodeId} />
            </div>
          </Suspense>
        )}
      </main>
    </div>
  );
}
