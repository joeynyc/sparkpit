import { FileText, Play, RotateCw, Square } from "lucide-react";
import { type CSSProperties, memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ContainerInfo, NodeId, NodeSnapshot } from "../../shared/types";
import { atLimit, type ContainerAction } from "../container-actions";
import { inPlace, useHeldRows, useSettledClicks } from "./steady-rows";

const NONE: readonly string[] = [];

interface RowActions {
  /** Both callbacks must keep their identity between renders, or every row renders again. */
  onLogs: (nodeId: NodeId, name: string) => void;
  onAction: (nodeId: NodeId, label: string, name: string, action: ContainerAction) => void;
}

interface ContainerRowProps extends ContainerInfo, RowActions {
  nodeId: NodeId;
  label: string;
  accent: string;
  /** An action on this container is in progress. */
  acting: boolean;
  /** No further action may start on this Spark for now. */
  full: boolean;
}

/** Takes plain values, so a resent list renders only the rows whose content changed. */
const ContainerRow = memo(function ContainerRow({
  nodeId, label, accent, name, image, state, status, ports, acting, full, onLogs, onAction,
}: ContainerRowProps) {
  const running = state === "running";
  const busy = acting || full;
  const why = acting ? " (in progress)" : full ? " (possible again when a running action ends)" : "";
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
        <div aria-busy={acting}>
          <button type="button" className="btn btn-sm" onClick={() => onLogs(nodeId, name)}>
            <FileText size={11} /> LOGS
          </button>
          {running ? (
            <>
              <button
                type="button"
                className="btn btn-sm"
                title={`Restart${why}`}
                disabled={busy}
                onClick={() => onAction(nodeId, label, name, "restart")}
              >
                <RotateCw size={11} />
              </button>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                title={`Stop${why}`}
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
              title={`Start${why}`}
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
  /** The rows as they were, when they must keep their places. */
  held: ContainerInfo[] | undefined;
  acting: readonly string[];
  full: boolean;
  onMoved: () => void;
};

/** One Spark's containers; renders only when that Spark's list or actions change. */
const SparkRows = memo(function SparkRows({
  containers, onlyRunning, held, acting, onMoved, ...row
}: SparkRowsProps) {
  const listed = held ? inPlace(held, containers, onlyRunning) : listedContainers(containers, onlyRunning);
  const places = listed.map((container) => container.id).join();
  const lastPlaces = useRef(places);
  useLayoutEffect(() => {
    if (lastPlaces.current === places) return;
    lastPlaces.current = places;
    onMoved();
  }, [places, onMoved]);
  return (
    <tbody style={{ "--rows": listed.length } as CSSProperties}>
      {listed.map((container) => (
        <ContainerRow key={container.id} {...row} {...container} acting={acting.includes(container.name)} />
      ))}
    </tbody>
  );
});

interface ContainerTableProps extends RowActions {
  nodes: NodeSnapshot[];
  /** Containers with an action in progress, per Spark. */
  running: Record<NodeId, readonly string[]>;
  onlyRunning: boolean;
  /** Rows in the whole list. */
  count: number;
  /** Lets the browser skip Sparks that are off screen; see `.data-table.long`. */
  long: boolean;
}

export function ContainerTable({ nodes, running, count, long, ...rest }: ContainerTableProps) {
  const table = useRef<HTMLDivElement>(null);
  const { onMoved, onClickCapture } = useSettledClicks(table);
  const acting = Object.values(running).some((names) => names.length > 0);
  const held = useHeldRows(table, nodes, rest.onlyRunning, acting);
  // Building thousands of rows takes a while, so a long list adds one Spark at a time.
  const [ready, setReady] = useState(1);
  const drawn = long ? Math.min(ready, nodes.length) : nodes.length;
  useEffect(() => {
    if (ready === nodes.length) return;
    const timer = setTimeout(() => setReady(Math.min(ready + 1, nodes.length)));
    return () => clearTimeout(timer);
  }, [ready, nodes.length]);

  return (
    <div className="table-scroll" ref={table} onClickCapture={onClickCapture}>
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
          <SparkRows
            key={id}
            nodeId={id}
            label={label}
            accent={accent}
            containers={containers}
            held={held?.[id] === containers ? undefined : held?.[id]}
            acting={running[id] ?? NONE}
            full={atLimit(running, id)}
            onMoved={onMoved}
            {...rest}
          />
        ))}
        {count === 0 && (
          <tbody>
            <tr>
              <td colSpan={7} className="empty">
                No containers match the current filter.
              </td>
            </tr>
          </tbody>
        )}
      </table>
    </div>
  );
}
