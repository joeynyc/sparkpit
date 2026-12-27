import { Box, FileText, Network, Play, RotateCw, Square, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { hasReading } from "../../shared/fleet-state";
import type { ExecResult, NodeId, NodeSnapshot } from "../../shared/types";
import { api, errorMessage, postJson } from "../api";
import { formatBytes } from "../utils/format";

interface WorkloadsViewProps {
  nodes: Record<NodeId, NodeSnapshot>;
}

type ContainerAction = "start" | "stop" | "restart";

interface LogDrawer {
  nodeId: NodeId;
  name: string;
  logs: string;
  loading: boolean;
}

const VISIBLE_PROCESSES = 7;
const VISIBLE_PORTS = 14;

export function WorkloadsView({ nodes }: WorkloadsViewProps) {
  const [filterNode, setFilterNode] = useState<NodeId | null>(null);
  const [onlyRunning, setOnlyRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [logDrawer, setLogDrawer] = useState<LogDrawer | null>(null);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const openDrawerKey = logDrawer && `${logDrawer.nodeId}/${logDrawer.name}`;

  // The drawer renders above the table; bring it into view when a row far down opens it.
  useEffect(() => {
    if (openDrawerKey) drawerRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [openDrawerKey]);

  const fleetNodes = Object.values(nodes);
  const visibleNodes = filterNode === null ? fleetNodes : fleetNodes.filter((node) => node.id === filterNode);
  const rows = visibleNodes.flatMap((node) =>
    node.containers
      .filter((c) => !onlyRunning || c.state === "running")
      .map((container) => ({ node, container }))
  );

  const unread = visibleNodes.filter((node) => node.connected && !hasReading(node, "containers"));

  const runAction = async (nodeId: NodeId, name: string, action: ContainerAction) => {
    setBusy(true);
    try {
      const res = await postJson<ExecResult>("/api/containers/action", { nodeId, name, action });
      // docker reports failures on stdout here (stderr is merged) with a non-zero exit.
      setActionError(
        res.exitCode === 0
          ? null
          : `docker ${action} ${name} on ${nodes[nodeId].label} failed: ${res.stdout.trim() || `exit ${res.exitCode}`}`
      );
    } catch (err) {
      setActionError(`docker ${action} ${name} on ${nodes[nodeId].label} failed: ${errorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const openLogs = async (nodeId: NodeId, name: string) => {
    const request: LogDrawer = { nodeId, name, logs: "Fetching docker logs over SSH...", loading: true };
    setLogDrawer(request);
    let logs: string;
    try {
      const res = await api<{ logs: string; truncated: boolean }>(
        `/api/containers/logs?node=${encodeURIComponent(nodeId)}&name=${encodeURIComponent(name)}&tail=180`
      );
      const note = res.truncated ? "\n\n[output truncated]" : "";
      logs = (res.logs || "(no log output)") + note;
    } catch (err) {
      logs = `Could not fetch logs: ${errorMessage(err)}`;
    }
    // A later selection (even the same container) or CLOSE supersedes this request.
    setLogDrawer((current) => current === request ? { ...request, logs, loading: false } : current);
  };

  const filters: { id: NodeId | null; label: string }[] = [
    { id: null, label: "ALL NODES" },
    ...fleetNodes.map(({ id, label }) => ({ id, label })),
  ];

  return (
    <div className="stack">
      {actionError && (
        <div className="notice-error sticky-notice" role="alert">
          <span>{actionError}</span>
          <button type="button" className="btn btn-sm" onClick={() => setActionError(null)}>
            <X size={11} /> DISMISS
          </button>
        </div>
      )}

      {logDrawer && (
        <div
          ref={drawerRef}
          className="panel"
          style={{ borderColor: "var(--spark0)", scrollMarginTop: 66 }}
        >
          <div className="panel-header">
            <div className="panel-title">
              <FileText size={14} color="var(--spark0)" />
              CONTAINER LOGS · {nodes[logDrawer.nodeId].label} · {logDrawer.name}
            </div>
            <div className="btn-row tight">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => openLogs(logDrawer.nodeId, logDrawer.name)}
                disabled={logDrawer.loading}
              >
                <RotateCw size={11} /> REFRESH
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setLogDrawer(null)}>
                <X size={11} /> CLOSE
              </button>
            </div>
          </div>
          <div className="panel-body">
            <pre className="log-pre">{logDrawer.logs}</pre>
          </div>
        </div>
      )}

      <div className="panel">
        <div className="panel-header">
          <div className="panel-title">
            <Box size={14} color="var(--spark0)" />
            DOCKER CONTAINERS
            <span className="nav-badge mono">{rows.length}</span>
          </div>
          <div className="btn-row">
            {filters.map((f) => (
              <button
                key={f.id ?? "all"}
                type="button"
                className={`btn btn-sm ${filterNode === f.id ? "btn-primary" : ""}`}
                aria-pressed={filterNode === f.id}
                onClick={() => setFilterNode(f.id)}
              >
                {f.label}
              </button>
            ))}
            <button
              type="button"
              className={`btn btn-sm ${onlyRunning ? "btn-primary" : ""}`}
              aria-pressed={onlyRunning}
              onClick={() => setOnlyRunning((v) => !v)}
            >
              RUNNING ONLY: {onlyRunning ? "ON" : "OFF"}
            </button>
          </div>
        </div>

        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>NODE</th>
                <th>CONTAINER</th>
                <th>IMAGE</th>
                <th>STATE</th>
                <th>STATUS</th>
                <th>PORTS</th>
                <th className="controls">CONTROL</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ node, container: c }) => {
                const running = c.state === "running";
                return (
                  <tr key={`${node.id}-${c.id}`}>
                    <td>
                      <span className="strong" style={{ color: node.accent }}>{node.label}</span>
                    </td>
                    <td className="strong">{c.name}</td>
                    <td className="secondary ellipsis" style={{ maxWidth: 260 }}>{c.image}</td>
                    <td>
                      <span className={`state-pill ${running ? "running" : "exited"}`}>{c.state}</span>
                    </td>
                    <td className="secondary">{c.status}</td>
                    <td className="ellipsis" style={{ color: "var(--teal)", maxWidth: 220 }}>{c.ports || "--"}</td>
                    <td className="controls">
                      <div>
                        <button type="button" className="btn btn-sm" onClick={() => openLogs(node.id, c.name)}>
                          <FileText size={11} /> LOGS
                        </button>
                        {running ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm"
                              title="Restart"
                              disabled={busy}
                              onClick={() => runAction(node.id, c.name, "restart")}
                            >
                              <RotateCw size={11} />
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              title="Stop"
                              disabled={busy}
                              onClick={() => runAction(node.id, c.name, "stop")}
                            >
                              <Square size={11} />
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busy}
                            onClick={() => runAction(node.id, c.name, "start")}
                          >
                            <Play size={11} /> START
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {(rows.length === 0 || unread.length > 0) && (
                <tr>
                  <td colSpan={7} className="empty">
                    {unread.length > 0
                      ? `Containers not read yet: ${unread.map((node) => node.label).join(", ")}`
                      : "No containers match the current filter."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="fleet-grid">
        {visibleNodes.map((n) => {
          return (
            <div key={n.id} className="panel">
              <div className="panel-header">
                <div className="panel-title">
                  <Network size={14} color={n.accent} />
                  {n.label} · TOP MEMORY PROCESSES & PORTS
                </div>
                <span className="mono panel-note">{hasReading(n, "ports") ? n.ports.length : "--"} TCP LISTENERS</span>
              </div>
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>PID</th>
                      <th>PROC</th>
                      <th>CPU%</th>
                      <th>RSS</th>
                      <th>COMMAND</th>
                    </tr>
                  </thead>
                  <tbody>
                    {n.topProcesses.slice(0, VISIBLE_PROCESSES).map((p) => (
                      <tr key={p.pid}>
                        <td style={{ color: n.accent }}>{p.pid}</td>
                        <td className="strong">{p.comm}</td>
                        <td>{p.cpuPct.toFixed(1)}%</td>
                        <td>{formatBytes(p.rssBytes, 1)}</td>
                        <td className="secondary ellipsis" style={{ maxWidth: 250 }}>{p.args}</td>
                      </tr>
                    ))}
                    {!hasReading(n, "topProcesses") && (
                      <tr>
                        <td colSpan={5} className="empty">Processes not read yet.</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              <div className="port-list">
                {n.ports.slice(0, VISIBLE_PORTS).map((p) => (
                  <span key={`${p.addr}:${p.port}`} className="mono port-chip">
                    <strong>:{p.port}</strong> {p.addr} ({p.process})
                  </span>
                ))}
                {n.ports.length > VISIBLE_PORTS && (
                  <span className="mono port-more">+{n.ports.length - VISIBLE_PORTS} more</span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
