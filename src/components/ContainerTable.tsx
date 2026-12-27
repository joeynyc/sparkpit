import { FileText, Play, RotateCw, Square } from "lucide-react";
import { type CSSProperties, memo, useEffect, useState } from "react";
import type { ContainerInfo, NodeId, NodeSnapshot } from "../../shared/types";

export type ContainerAction = "start" | "stop" | "restart";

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

export const listedContainers = (containers: ContainerInfo[], onlyRunning: boolean) =>
  onlyRunning ? containers.filter((c) => c.state === "running") : containers;

type SparkRowsProps = RowActions & Pick<NodeSnapshot, "label" | "accent" | "containers"> & {
  nodeId: NodeId;
  onlyRunning: boolean;
};

/** One Spark's containers; renders only when that Spark's list changes. */
const SparkRows = memo(function SparkRows({ containers, onlyRunning, ...row }: SparkRowsProps) {
  const listed = listedContainers(containers, onlyRunning);
  return (
    <tbody style={{ "--rows": listed.length } as CSSProperties}>
      {listed.map((container) => <ContainerRow key={container.id} {...row} {...container} />)}
    </tbody>
  );
});

interface ContainerTableProps extends RowActions {
  nodes: NodeSnapshot[];
  onlyRunning: boolean;
  /** Rows in the whole list. */
  count: number;
  /** Lets the browser skip Sparks that are off screen; see `.data-table.long`. */
  long: boolean;
  /** Labels of the nodes whose list was not read yet; empty when there is none. */
  unread: string;
}

export function ContainerTable({ nodes, count, long, unread, ...rest }: ContainerTableProps) {
  // Building thousands of rows takes a while, so a long list adds one Spark at a time.
  const [ready, setReady] = useState(1);
  const drawn = long ? Math.min(ready, nodes.length) : nodes.length;
  useEffect(() => {
    if (ready === nodes.length) return;
    const timer = setTimeout(() => setReady(Math.min(ready + 1, nodes.length)));
    return () => clearTimeout(timer);
  }, [ready, nodes.length]);

  return (
    <div className="table-scroll">
      <table className={long ? "data-table long" : "data-table"}>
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
        {nodes.slice(0, drawn).map(({ id, label, accent, containers }) => (
          <SparkRows key={id} nodeId={id} label={label} accent={accent} containers={containers} {...rest} />
        ))}
        {(count === 0 || unread) && (
          <tbody style={{ "--rows": 1 } as CSSProperties}>
            <tr>
              <td colSpan={7} className="empty">
                {unread ? `Containers not read yet: ${unread}` : "No containers match the current filter."}
              </td>
            </tr>
          </tbody>
        )}
      </table>
    </div>
  );
}
