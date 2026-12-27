import { Box, FileText, Network, RotateCw, X } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { hasReading } from "../../shared/fleet-state";
import type { NodeId, NodeSnapshot } from "../../shared/types";
import { api, errorMessage } from "../api";
import type { ContainerActions } from "../container-actions";
import { formatBytes } from "../utils/format";
import { type Ending, outputText } from "../utils/outcome";
import { ContainerTable, type Kept, keepRunning, listedContainers } from "./ContainerTable";
import { bringIntoView } from "./settled-clicks";

interface WorkloadsViewProps {
  nodes: Record<NodeId, NodeSnapshot>;
  /** The same object for as long as the tab is shown. */
  actions: ContainerActions;
}

interface LogDrawer {
  nodeId: NodeId;
  name: string;
  logs: string;
  loading: boolean;
}

const VISIBLE_PROCESSES = 7;
const VISIBLE_PORTS = 14;
/** Fleets with more containers than this get the table layout that lets the browser skip off-screen rows. */
const LONG_LIST = 300;

const countContainers = (nodes: NodeSnapshot[], kept?: Kept) =>
  nodes.reduce((total, node) => total + listedContainers(node.containers, kept?.[node.id]).length, 0);

/** Whether the fleet needs the long layout; undefined while Sparks that have not reported yet could still decide it. */
export function needsLongLayout(nodes: NodeSnapshot[]): boolean | undefined {
  if (countContainers(nodes) > LONG_LIST) return true;
  // Every Spark that has reported lists some processes, or says that it could not read them.
  const settled = (node: NodeSnapshot) =>
    hasReading(node, "containers") && (node.topProcesses.length > 0 || !hasReading(node, "topProcesses"));
  return nodes.every(settled) ? false : undefined;
}

/** The list on screen is only a placeholder. An offline node is reported elsewhere. */
const containersUnread = (node: NodeSnapshot) => node.connected && !hasReading(node, "containers");

type NodeActivityProps = Pick<NodeSnapshot, "label" | "accent" | "topProcesses" | "ports"> & {
  processesRead: boolean;
  portsRead: boolean;
};

const NodeActivity = memo(function NodeActivity({
  label, accent, topProcesses, ports, processesRead, portsRead,
}: NodeActivityProps) {
  return (
    <div className="panel">
      <div className="panel-header">
        <div className="panel-title">
          <Network size={14} color={accent} />
          {label} · TOP MEMORY PROCESSES & PORTS
        </div>
        <span className="mono panel-note">{portsRead ? ports.length : "--"} TCP LISTENERS</span>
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
            {topProcesses.slice(0, VISIBLE_PROCESSES).map((p) => (
              <tr key={p.pid}>
                <td style={{ color: accent }}>{p.pid}</td>
                <td className="strong">{p.comm}</td>
                <td>{p.cpuPct.toFixed(1)}%</td>
                <td>{formatBytes(p.rssBytes, 1)}</td>
                <td className="secondary ellipsis" style={{ maxWidth: 250 }}>{p.args}</td>
              </tr>
            ))}
            {!processesRead && (
              <tr>
                <td colSpan={5} className="empty">Processes not read yet.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="port-list">
        {ports.slice(0, VISIBLE_PORTS).map((p) => (
          <span key={`${p.addr}:${p.port}`} className="mono port-chip">
            <strong>:{p.port}</strong> {p.addr} ({p.process})
          </span>
        ))}
        {ports.length > VISIBLE_PORTS && (
          <span className="mono port-more">+{ports.length - VISIBLE_PORTS} more</span>
        )}
      </div>
    </div>
  );
});

/**
 * Ticks replace every node object, but a section keeps its identity until the server resends it.
 * Must cover every node field this tab shows. Of `stale` that is only whether a list was ever read:
 * the ages in it change with every sample.
 */
export function sameWorkloads(
  prev: Pick<WorkloadsViewProps, "nodes">,
  next: Pick<WorkloadsViewProps, "nodes">
): boolean {
  const ids = Object.keys(next.nodes);
  return ids.length === Object.keys(prev.nodes).length && ids.every((id) => {
    const a = prev.nodes[id];
    const b = next.nodes[id];
    return (
      a?.containers === b.containers &&
      a.topProcesses === b.topProcesses &&
      a.ports === b.ports &&
      containersUnread(a) === containersUnread(b) &&
      hasReading(a, "topProcesses") === hasReading(b, "topProcesses") &&
      hasReading(a, "ports") === hasReading(b, "ports") &&
      a.label === b.label &&
      a.accent === b.accent
    );
  });
}

export const WorkloadsView = memo(function WorkloadsView({ nodes, actions }: WorkloadsViewProps) {
  const { running, failures } = useSyncExternalStore(actions.subscribe, actions.getState, actions.getState);
  const [filterNode, setFilterNode] = useState<NodeId | null>(null);
  // Set while RUNNING ONLY is on.
  const [kept, setKept] = useState<Kept>();
  const [logDrawer, setLogDrawer] = useState<LogDrawer | null>(null);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  // Settled once, for the whole fleet: columns must not shift under the pointer later.
  const [long, setLong] = useState<boolean>();
  const openDrawerKey = logDrawer && `${logDrawer.nodeId}/${logDrawer.name}`;

  // The drawer renders above the table; bring it into view when a row far down opens it.
  useEffect(() => {
    if (openDrawerKey && drawerRef.current) bringIntoView(drawerRef.current, "start");
  }, [openDrawerKey]);

  const fleetNodes = Object.values(nodes);
  const visibleNodes = filterNode === null ? fleetNodes : fleetNodes.filter((node) => node.id === filterNode);
  const listed = kept && keepRunning(kept, fleetNodes);
  if (listed !== kept) setKept(listed);
  const rowCount = countContainers(visibleNodes, listed);
  if (long === undefined) {
    const settled = needsLongLayout(fleetNodes);
    if (settled !== undefined) setLong(settled);
  }

  const unread = visibleNodes.filter(containersUnread).map((node) => node.label).join(", ");

  const openLogs = useCallback(async (nodeId: NodeId, name: string) => {
    const request: LogDrawer = { nodeId, name, logs: "Fetching docker logs over SSH...", loading: true };
    setLogDrawer(request);
    let logs: string;
    try {
      const res = await api<Ending & { logs: string }>(
        `/api/containers/logs?node=${encodeURIComponent(nodeId)}&name=${encodeURIComponent(name)}&tail=180`
      );
      logs = outputText(res.logs, res, "(no log output)");
    } catch (err) {
      logs = `Could not fetch logs: ${errorMessage(err)}`;
    }
    // A later selection (even the same container) or CLOSE supersedes this request.
    setLogDrawer((current) => current === request ? { ...request, logs, loading: false } : current);
  }, []);

  const filters: { id: NodeId | null; label: string }[] = [
    { id: null, label: "ALL NODES" },
    ...fleetNodes.map(({ id, label }) => ({ id, label })),
  ];

  return (
    <div className="stack">
      {Object.keys(failures).length > 0 && (
        <div className="sticky-notices">
          {Object.entries(failures).map(([key, text]) => (
            <div key={key} className="notice-error" role="alert">
              <span>{text}</span>
              <button type="button" className="btn btn-sm" onClick={() => actions.dismiss(key)}>
                <X size={11} /> DISMISS
              </button>
            </div>
          ))}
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
            <span className="nav-badge mono">{rowCount}</span>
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
              className={`btn btn-sm ${kept ? "btn-primary" : ""}`}
              aria-pressed={kept !== undefined}
              title="Containers that stop stay listed until you switch this off"
              onClick={() => setKept(kept ? undefined : {})}
            >
              RUNNING ONLY: {kept ? "ON" : "OFF"}
            </button>
          </div>
        </div>

        <ContainerTable
          nodes={visibleNodes}
          kept={listed}
          count={rowCount}
          long={long === true}
          unread={unread}
          running={running}
          onLogs={openLogs}
          onAction={actions.run}
        />
      </div>

      <div className="fleet-grid">
        {visibleNodes.map((n) => (
          <NodeActivity
            key={n.id}
            label={n.label}
            accent={n.accent}
            topProcesses={n.topProcesses}
            ports={n.ports}
            processesRead={hasReading(n, "topProcesses")}
            portsRead={hasReading(n, "ports")}
          />
        ))}
      </div>
    </div>
  );
}, sameWorkloads);
