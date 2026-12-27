import { Cpu, Fan, HardDrive, MemoryStick, Terminal, Thermometer } from "lucide-react";
import { hasReading } from "../../shared/fleet-state";
import type { HistoryPoint, NodeSnapshot } from "../../shared/types";
import { diskColor, formatBps, formatBytes, formatDiskBps, formatUptime, tempColor } from "../utils/format";
import { Sparkline } from "./Sparkline";

interface NodeCardProps {
  node: NodeSnapshot;
  history: HistoryPoint[];
  onOpenTerminal: () => void;
  onInspectStorage: () => void;
}

export function NodeCard({ node, history, onOpenTerminal, onInspectStorage }: NodeCardProps) {
  return (
    <section className="node-card" style={{ ["--node-accent" as string]: node.accent }}>
      <div className="node-card-header">
        <div>
          <div className="node-name">
            <span className={`pulse-dot ${node.connected ? "" : "offline"}`} style={node.connected ? { background: node.accent, boxShadow: `0 0 8px ${node.accent}` } : undefined} />
            {node.label}
            <span className="nav-badge mono">{node.hostname}</span>
          </div>
          <div className="node-meta">
            {node.id} · {node.role} · {node.connected
              ? `UP ${formatUptime(node.uptimeSec)} · LOAD ${node.loadAvg.map((v) => v.toFixed(2)).join(" / ")}`
              : "OFFLINE"}
          </div>
        </div>
        <button type="button" className="btn btn-sm" onClick={onOpenTerminal}>
          <Terminal size={12} /> SSH
        </button>
      </div>

      {node.connected ? (
        <div className="node-body">
          <div className="node-hero-grid">
            <GpuLoad node={node} history={history} />
            <GpuPower node={node} history={history} />
          </div>
          <UnifiedMemory node={node} />
          <CpuCores node={node} />
          <div className="node-health-grid">
            <Thermals node={node} />
            <RootDisk node={node} onInspectStorage={onInspectStorage} />
          </div>
          {node.gpu.processes.length > 0 && <GpuProcesses node={node} />}
        </div>
      ) : (
        <div className="mono node-offline">No live telemetry. {node.error}</div>
      )}
    </section>
  );
}

function GpuLoad({ node, history }: Pick<NodeCardProps, "node" | "history">) {
  const { gpu } = node;
  const known = hasReading(node, "gpu");
  return (
    <div className="telemetry-box">
      <div className="telemetry-box-head">
        <span className="telemetry-box-label">{gpu.name} · UTILIZATION</span>
        <span className="mono text-sm muted">{gpu.pstate} · DRV {gpu.driver || "--"}</span>
      </div>
      <div className="readout-row">
        <span className="big-readout" style={{ color: node.accent }}>{known ? `${gpu.utilPct.toFixed(0)}%` : "--"}</span>
        {known && (
          <>
            <span className="mono gpu-clock">{gpu.clockGrMhz.toFixed(0)} MHz</span>
            <span className="mono gpu-temp" style={{ color: tempColor(gpu.tempC) }}>{gpu.tempC.toFixed(0)}°C</span>
          </>
        )}
      </div>
      <Sparkline values={history.flatMap((h) => (h.gpuMissing ? [] : [h.gpuUtil]))} max={100} color={node.accent} height={54} unit="%" />
      <div className="sub-stats-row">
        <div>
          <div className="mini-stat-label">GPU ALLOC</div>
          <div className="mini-stat-val">{known ? formatBytes(node.memory.gpuAllocatedBytes, 1) : "--"}</div>
        </div>
        <div>
          <div className="mini-stat-label">T.LIMIT MARGIN</div>
          <div className="mini-stat-val">{gpu.tLimitMarginC != null ? `+${gpu.tLimitMarginC}°C` : "--"}</div>
        </div>
        <div>
          <div className="mini-stat-label">COMPUTE PIDs</div>
          <div className="mini-stat-val">{known ? gpu.processes.length : "--"}</div>
        </div>
      </div>
    </div>
  );
}

function GpuPower({ node, history }: Pick<NodeCardProps, "node" | "history">) {
  const lan = node.interfaces.find((i) => i.role === "lan");
  return (
    <div className="telemetry-box">
      <div className="telemetry-box-head">
        <span className="telemetry-box-label">GPU POWER DRAW</span>
      </div>
      <div className="readout-row">
        <span className="big-readout amber">
          {hasReading(node, "gpu") ? node.gpu.powerW.toFixed(1) : "--"}
          <span className="readout-unit">W</span>
        </span>
      </div>
      <Sparkline values={history.flatMap((h) => (h.gpuMissing ? [] : [h.gpuPowerW]))} max={65} color="#f59e0b" height={54} unit="W" />
      <div className="sub-stats-row two">
        <div>
          <div className="mini-stat-label">LAN RX / TX</div>
          <div className="mini-stat-val">
            {lan ? `${formatBps(lan.rxBps)} / ${formatBps(lan.txBps)}` : "No LAN data"}
          </div>
        </div>
        <div>
          <div className="mini-stat-label">DISK R / W</div>
          <div className="mini-stat-val">
            {formatDiskBps(node.disk.readBps)} / {formatDiskBps(node.disk.writeBps)}
          </div>
        </div>
      </div>
    </div>
  );
}

function UnifiedMemory({ node }: { node: NodeSnapshot }) {
  const { totalBytes, usedBytes, availableBytes, cachedBytes, swapUsedBytes, gpuAllocatedBytes } = node.memory;
  // Without a GPU reading the memory in use cannot be split between the GPU and the host.
  const known = hasReading(node, "gpu");
  const total = Math.max(1, totalBytes);
  const hostBytes = Math.max(0, usedBytes - gpuAllocatedBytes);
  const gpuPct = Math.min(100, (gpuAllocatedBytes / total) * 100);
  const hostPct = Math.min(100 - gpuPct, (hostBytes / total) * 100);
  const cachePct = Math.min(100 - gpuPct - hostPct, (cachedBytes / total) * 100);

  return (
    <div className="telemetry-box">
      <div className="telemetry-box-head">
        <span className="telemetry-box-label icon-label"><MemoryStick size={12} /> UNIFIED MEMORY</span>
        <span className="mono box-value">
          <strong>{formatBytes(usedBytes, 1)}</strong> / {formatBytes(totalBytes, 1)}{" "}
          <span className="muted">({formatBytes(availableBytes, 1)} free)</span>
        </span>
      </div>

      <div className="seg-bar-track">
        <div
          className="seg-bar-fill"
          style={{ width: `${gpuPct}%`, background: node.accent }}
          title={`GPU Compute: ${formatBytes(gpuAllocatedBytes)}`}
        />
        <div
          className="seg-bar-fill"
          style={{ width: `${hostPct}%`, background: "#f59e0b" }}
          title={`${known ? "Host/Processes" : "In use"}: ${formatBytes(hostBytes)}`}
        />
        <div
          className="seg-bar-fill"
          style={{ width: `${cachePct}%`, background: "rgba(148,163,184,0.35)" }}
          title={`Page Cache: ${formatBytes(cachedBytes)}`}
        />
      </div>

      <div className="legend-row">
        <span>
          <i className="legend-dot" style={{ background: node.accent }} />
          GPU Compute {known ? formatBytes(gpuAllocatedBytes, 1) : "--"}
        </span>
        <span>
          <i className="legend-dot" style={{ background: "#f59e0b" }} />
          Host Active {known ? formatBytes(hostBytes, 1) : "--"}
        </span>
        <span>
          <i className="legend-dot" style={{ background: "rgba(148,163,184,0.45)" }} />
          Page Cache {formatBytes(cachedBytes, 1)}
        </span>
        {swapUsedBytes > 0 && <span className="amber">Swap {formatBytes(swapUsedBytes, 1)}</span>}
      </div>
    </div>
  );
}

function CpuCores({ node }: { node: NodeSnapshot }) {
  const { cpu } = node;
  return (
    <div className="telemetry-box">
      <div className="telemetry-box-head">
        <span className="telemetry-box-label icon-label"><Cpu size={12} /> CPU · {cpu.perCorePct.length} CORES</span>
        <span className="mono box-value">
          <strong>{cpu.usagePct.toFixed(1)}%</strong>
          <span className="muted" style={{ marginLeft: 8 }}>IOWAIT {cpu.iowaitPct.toFixed(1)}%</span>
        </span>
      </div>
      <div className="core-matrix">
        {cpu.perCorePct.map((pct, core) => {
          const color = pct > 75 ? "#ef4444" : pct > 40 ? "#f59e0b" : node.accent;
          const id = `C${String(core).padStart(2, "0")}`;
          return (
            <div
              key={id}
              className="core-cell"
              title={`Core ${core}: ${pct.toFixed(1)}% @ ${cpu.freqMhz[core] ?? 0} MHz`}
            >
              <div className="core-bar-bg">
                <div
                  className="core-bar-fill"
                  style={{ height: `${Math.max(4, Math.min(100, pct))}%`, background: color }}
                />
              </div>
              <span className="core-id">{id}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Thermals({ node }: { node: NodeSnapshot }) {
  const [fanA, fanB] = node.fansRpm;
  return (
    <div className="telemetry-box">
      <div className="telemetry-box-head">
        <span className="telemetry-box-label icon-label"><Thermometer size={12} /> THERMAL SENSORS & ACOUSTICS</span>
        <span className="mono text-sm fan-speed">
          <Fan size={11} /> {fanA + fanB > 0 ? `${fanA} / ${fanB} RPM` : "N/A"}
        </span>
      </div>
      <div className="thermal-grid">
        {node.thermals.slice(0, 6).map((t) => (
          <div key={t.label} className="thermal-pill">
            <span>{t.label}</span>
            <strong style={{ color: tempColor(t.tempC) }}>{t.tempC.toFixed(0)}°C</strong>
          </div>
        ))}
      </div>
    </div>
  );
}

function RootDisk({ node, onInspectStorage }: Pick<NodeCardProps, "node" | "onInspectStorage">) {
  const { disk } = node;
  return (
    <div className="telemetry-box">
      <div className="telemetry-box-head">
        <span className="telemetry-box-label icon-label"><HardDrive size={12} /> ROOT DISK</span>
        <button type="button" className="btn btn-sm" onClick={onInspectStorage}>INSPECT</button>
      </div>
      <div className="disk-row">
        <span className="display disk-readout" style={{ color: diskColor(disk.usedPct, "var(--fg-primary)") }}>
          {disk.usedPct.toFixed(1)}%
        </span>
        <span className="mono disk-free">{formatBytes(disk.availBytes, 1)} free</span>
      </div>
      <div className="seg-bar-track disk-bar">
        <div
          className="seg-bar-fill"
          style={{ width: `${Math.min(100, disk.usedPct)}%`, background: diskColor(disk.usedPct, node.accent) }}
        />
      </div>
      <div className="mono text-sm muted">{formatBytes(disk.usedBytes, 2)} / {formatBytes(disk.totalBytes, 2)}</div>
    </div>
  );
}

function GpuProcesses({ node }: { node: NodeSnapshot }) {
  return (
    <div className="telemetry-box process-box">
      <div className="telemetry-box-label">ACTIVE GPU COMPUTE WORKLOADS</div>
      {node.gpu.processes.map((p) => (
        <div key={p.pid} className="mono process-row">
          <span className="ellipsis">
            <span style={{ color: node.accent }}>PID {p.pid}</span> · {p.cmdline || p.name}
          </span>
          <strong>{(p.memoryMiB / 1024).toFixed(1)} GiB</strong>
        </div>
      ))}
    </div>
  );
}
