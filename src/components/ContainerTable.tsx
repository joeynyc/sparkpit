import { FileText, Play, RotateCw, Square } from "lucide-react";
import { type CSSProperties, memo, useEffect, useMemo, useRef, useState } from "react";
import type { ContainerInfo, NodeId, NodeSnapshot } from "../../shared/types";
import { atLimit, type ContainerAction, type ContainerRef, isActing } from "../container-actions";
import { useSettledClicks } from "./settled-clicks";

const NONE: readonly ContainerRef[] = [];

interface RowActions {
  /** Both callbacks must keep their identity between renders, or every row renders again. */
  onLogs: (nodeId: NodeId, name: string) => void;
  onAction: (nodeId: NodeId, label: string, container: ContainerRef, action: ContainerAction) => void;
}

interface ContainerRowProps extends ContainerInfo, RowActions {
  nodeId: NodeId;
  label: string;
  accent: string;
  /** An action on this container is in progress. */
  acting: boolean;
  /** No further action may start for now. */
  full: boolean;
}

/** Takes plain values, so a resent list renders only the rows whose content changed. */
const ContainerRow = memo(function ContainerRow({
  nodeId, label, accent, id, name, image, state, status, ports, acting, full, onLogs, onAction,
}: ContainerRowProps) {
  const running = state === "running";
  const busy = acting || full;
  const why = acting ? " (in progress)" : full ? " (possible again when a running action ends)" : "";
  return (
    <tr>
      <td title={label}>
        <span className="strong" style={{ color: accent }}>{label}</span>
      </td>
      <td className="strong" title={name}>{name}</td>
      <td className="secondary" title={image}>{image}</td>
      <td>
        <span className={`state-pill ${running ? "running" : "exited"}`}>{state}</span>
      </td>
      <td className="secondary" title={status}>{status}</td>
      <td style={{ color: "var(--teal)" }} title={ports}>{ports || "--"}</td>
      <td className="controls">
        <div aria-busy={acting}>
          <button type="button" className="btn btn-sm" onClick={() => onLogs(nodeId, name)}>
            <FileText size={11} /> LOGS
          </button>
          {running ? (
            <>
              <button
                type="button"
                className="btn btn-sm"
                data-action="restart"
                title={`Restart${why}`}
                disabled={busy}
                onClick={() => onAction(nodeId, label, { id, name }, "restart")}
              >
                <RotateCw size={11} />
              </button>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                data-action="stop"
                title={`Stop${why}`}
                disabled={busy}
                onClick={() => onAction(nodeId, label, { id, name }, "stop")}
              >
                <Square size={11} />
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-sm"
              data-action="start"
              title={`Start${why}`}
              disabled={busy}
              onClick={() => onAction(nodeId, label, { id, name }, "start")}
            >
              <Play size={11} /> START
            </button>
          )}
        </div>
      </td>
    </tr>
  );
});

/** Ids of the containers that RUNNING ONLY lists, per Spark. */
export type Kept = Record<NodeId, ReadonlySet<string>>;

/** Adds the running containers. None is taken out: a row that goes when its container stops would move the others. */
export function keepRunning(kept: Kept, nodes: NodeSnapshot[]): Kept {
  let next = kept;
  for (const { id: nodeId, containers } of nodes) {
    const ids = kept[nodeId];
    const started = containers.filter(({ id, state }) => state === "running" && !ids?.has(id));
    if (ids && started.length === 0) continue;
    next = { ...next, [nodeId]: new Set([...(ids ?? []), ...started.map(({ id }) => id)]) };
  }
  return next;
}

export const listedContainers = (containers: ContainerInfo[], kept: ReadonlySet<string> | undefined) =>
  kept ? containers.filter(({ id }) => kept.has(id)) : containers;

type SparkRowsProps = RowActions & Pick<NodeSnapshot, "label" | "accent" | "containers"> & {
  nodeId: NodeId;
  kept: ReadonlySet<string> | undefined;
  acting: readonly ContainerRef[];
  full: boolean;
};

/** One Spark's containers; renders only when that Spark's list or actions change. */
const SparkRows = memo(function SparkRows({ containers, kept, acting, ...row }: SparkRowsProps) {
  // By name only: a container that stops or starts must not move the rows an operator is aiming at.
  const listed = useMemo(
    () => [...listedContainers(containers, kept)].sort((a, b) => (a.name < b.name ? -1 : 1)),
    [containers, kept]
  );
  return (
    <tbody style={{ "--rows": listed.length } as CSSProperties}>
      {listed.map((container) => (
        <ContainerRow key={container.id} {...row} {...container} acting={isActing(acting, container)} />
      ))}
    </tbody>
  );
});

interface ContainerTableProps extends RowActions {
  nodes: NodeSnapshot[];
  /** Containers with an action in progress, per Spark. */
  running: Record<NodeId, readonly ContainerRef[]>;
  /** The ids to list, per Spark; undefined lists every container. */
  kept: Kept | undefined;
  /** Rows in the whole list. */
  count: number;
  /** Lets the browser skip Sparks that are off screen; see `.data-table.long`. */
  long: boolean;
  /** Labels of the nodes whose list was not read yet; empty when there is none. */
  unread: string;
}

export function ContainerTable({ nodes, running, kept, count, long, unread, ...rest }: ContainerTableProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const { missed, onClickCapture } = useSettledClicks(scroller);
  const full = atLimit(running);
  // Building thousands of rows takes a while, so a long list adds one Spark at a time.
  const [ready, setReady] = useState(1);
  const drawn = long ? Math.min(ready, nodes.length) : nodes.length;
  useEffect(() => {
    if (ready === nodes.length) return;
    const timer = setTimeout(() => setReady(Math.min(ready + 1, nodes.length)));
    return () => clearTimeout(timer);
  }, [ready, nodes.length]);

  return (
    <div className="table-scroll" ref={scroller} onClickCapture={onClickCapture}>
      {missed && (
        <div role="status" className="mono click-missed" style={{ left: missed.x, top: missed.y }}>
          The list just changed. Click again.
        </div>
      )}
      <table className={long ? "container-table data-table long" : "container-table data-table"}>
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
          <SparkRows
            key={id}
            nodeId={id}
            label={label}
            accent={accent}
            containers={containers}
            kept={kept?.[id]}
            acting={running[id] ?? NONE}
            full={full}
            {...rest}
          />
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
