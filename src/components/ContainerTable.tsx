import { FileText, Play, RotateCw, Square } from "lucide-react";
import { memo } from "react";
import type { ContainerInfo, NodeId, NodeSnapshot } from "../../shared/types";

export type ContainerAction = "start" | "stop" | "restart";

export interface ContainerEntry {
  node: NodeSnapshot;
  container: ContainerInfo;
}

interface RowActions {
  busy: boolean;
  /** Both callbacks must keep their identity between renders, or every row renders again. */
  onLogs: (nodeId: NodeId, name: string) => void;
  onAction: (nodeId: NodeId, label: string, name: string, action: ContainerAction) => void;
}

interface ContainerRowProps extends ContainerInfo, RowActions {
  nodeId: NodeId;
  label: string;
  accent: string;
}

/** Takes plain values, so a resent list renders only the rows whose content changed. */
const ContainerRow = memo(function ContainerRow({
  nodeId, label, accent, name, image, state, status, ports, busy, onLogs, onAction,
}: ContainerRowProps) {
  const running = state === "running";
  return (
    <tr>
      <td>
        <span className="strong" style={{ color: accent }}>{label}</span>
      </td>
      <td className="strong">{name}</td>
      <td className="secondary ellipsis" style={{ maxWidth: 260 }}>{image}</td>
      <td>
        <span className={`state-pill ${running ? "running" : "exited"}`}>{state}</span>
      </td>
      <td className="secondary">{status}</td>
      <td className="ellipsis" style={{ color: "var(--teal)", maxWidth: 220 }}>{ports || "--"}</td>
      <td className="controls">
        <div>
          <button type="button" className="btn btn-sm" onClick={() => onLogs(nodeId, name)}>
            <FileText size={11} /> LOGS
          </button>
          {running ? (
            <>
              <button
                type="button"
                className="btn btn-sm"
                title="Restart"
                disabled={busy}
                onClick={() => onAction(nodeId, label, name, "restart")}
              >
                <RotateCw size={11} />
              </button>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                title="Stop"
                disabled={busy}
                onClick={() => onAction(nodeId, label, name, "stop")}
              >
                <Square size={11} />
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() => onAction(nodeId, label, name, "start")}
            >
              <Play size={11} /> START
            </button>
          )}
        </div>
      </td>
    </tr>
  );
});

interface ContainerTableProps extends RowActions {
  rows: ContainerEntry[];
  /** Labels of the nodes whose list was not read yet; empty when there is none. */
  unread: string;
}

export function ContainerTable({ rows, unread, ...actions }: ContainerTableProps) {
  return (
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
          {rows.map(({ node, container }) => (
            <ContainerRow
              key={`${node.id}-${container.id}`}
              nodeId={node.id}
              label={node.label}
              accent={node.accent}
              {...container}
              {...actions}
            />
          ))}
          {(rows.length === 0 || unread) && (
            <tr>
              <td colSpan={7} className="empty">
                {unread ? `Containers not read yet: ${unread}` : "No containers match the current filter."}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
