import { FileText, Play, RotateCw, Square } from "lucide-react";
import { Component, createRef, memo, type ReactElement } from "react";
import { flushSync } from "react-dom";
import type { ContainerInfo, NodeId, NodeSnapshot } from "../../shared/types";
import {
  isWindowed, ROW_HEIGHT, type RowRange, rowDrift, rowsToDraw, rowWindow, type SeenRow,
} from "../utils/row-window";

export type ContainerAction = "start" | "stop" | "restart";

export interface ContainerEntry {
  /** Unique in the whole fleet. */
  key: string;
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
  rowKey: string;
  /** Position in the full list; set only when the table is windowed. */
  index?: number;
}

/** Takes plain values, so a resent list renders only the rows whose content changed. */
const ContainerRow = memo(function ContainerRow({
  nodeId, label, accent, name, image, state, status, ports, rowKey, index, busy, onLogs, onAction,
}: ContainerRowProps) {
  const running = state === "running";
  // Windowed columns have fixed widths and may cut these short.
  const tip = (text: string) => (index === undefined ? undefined : text);
  return (
    <tr
      data-key={rowKey}
      aria-rowindex={index === undefined ? undefined : index + 2}
      style={index === undefined ? undefined : { height: ROW_HEIGHT }}
    >
      <td title={tip(label)}>
        <span className="strong" style={{ color: accent }}>{label}</span>
      </td>
      <td className="strong" title={tip(name)}>{name}</td>
      <td className="secondary ellipsis" style={{ maxWidth: 260 }}>{image}</td>
      <td>
        <span className={`state-pill ${running ? "running" : "exited"}`}>{state}</span>
      </td>
      <td className="secondary" title={tip(status)}>{status}</td>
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

type ContainerTableProps = RowActions & { rows: ContainerEntry[] };

interface ContainerTableState {
  windowed: boolean;
  /** The rows drawn when windowed. */
  range: RowRange;
}

interface Seen {
  rows: SeenRow[];
  /** Of the whole table body. */
  height: number;
}

const keyOf = (target: EventTarget) => (target as Element).closest("tr")?.dataset.key;

/**
 * Draws a long list as a window of rows with empty space around it. A class, because holding the
 * rows still needs their place just before React changes the page (getSnapshotBeforeUpdate).
 */
export class ContainerTable extends Component<ContainerTableProps, ContainerTableState> {
  state: ContainerTableState = { windowed: false, range: { start: 0, end: 0 } };
  private readonly body = createRef<HTMLTableSectionElement>();
  private observer?: ResizeObserver;
  /** Kept in the document wherever the window goes, so that focus and a half-made click survive. */
  private focused?: string;
  private pointed?: string;

  static getDerivedStateFromProps({ rows }: ContainerTableProps, { windowed }: ContainerTableState) {
    return { windowed: isWindowed(rows.length, windowed) };
  }

  componentDidMount() {
    // Anything that moves the table without scrolling (log drawer, alerts) resizes the page.
    this.observer = new ResizeObserver(this.follow);
    this.observer.observe(document.body);
    // The page scrolls, not the table.
    window.addEventListener("scroll", this.follow, { passive: true });
    window.addEventListener("resize", this.follow);
    this.placeWindow();
  }

  componentWillUnmount() {
    this.observer?.disconnect();
    window.removeEventListener("scroll", this.follow);
    window.removeEventListener("resize", this.follow);
  }

  /** The rows on screen, once the table's top has scrolled out of view. */
  getSnapshotBeforeUpdate(prev: ContainerTableProps, prevState: ContainerTableState): Seen | null {
    const body = this.body.current;
    // The browser's own scroll anchoring looks after a list that is drawn whole.
    if (!body || prev.rows === this.props.rows || !(prevState.windowed || this.state.windowed)) return null;
    const { top: bodyTop, height } = body.getBoundingClientRect();
    if (bodyTop >= 0) return null;
    const rows: SeenRow[] = [];
    for (const row of body.rows) {
      const { top, bottom } = row.getBoundingClientRect();
      if (row.dataset.key && bottom > 0 && top < window.innerHeight) rows.push({ key: row.dataset.key, top });
    }
    return { rows, height };
  }

  componentDidUpdate(_prev: ContainerTableProps, _prevState: ContainerTableState, seen: Seen | null) {
    const body = this.body.current;
    if (seen && body) {
      const { rows } = this.props;
      const { top: bodyTop, height } = body.getBoundingClientRect();
      // Rows added or removed above can move the list by as much as its height changed.
      const limit = Math.abs(height - seen.height) + window.innerHeight;
      const drift = rowDrift(seen.rows, this.pointed, limit, (key) => {
        const index = rows.findIndex((row) => row.key === key);
        if (index === -1) return undefined;
        return this.state.windowed ? bodyTop + index * ROW_HEIGHT : body.rows[index].getBoundingClientRect().top;
      });
      if (drift !== 0) window.scrollBy(0, drift);
    }
    this.placeWindow();
  }

  /** Scroll events and resize observations come before the frame paints; so must the new rows. */
  private readonly follow = () => flushSync(() => this.placeWindow());

  private placeWindow() {
    if (!this.state.windowed || !this.body.current) return;
    const { top } = this.body.current.getBoundingClientRect();
    const range = rowWindow(this.props.rows.length, top, window.innerHeight);
    const { start, end } = this.state.range;
    if (range.start !== start || range.end !== end) this.setState({ range });
  }

  private renderRows(): ReactElement[] {
    const { rows, ...actions } = this.props;
    const { windowed, range } = this.state;
    const renderRow = ({ key, node, container }: ContainerEntry, index?: number) => (
      <ContainerRow
        key={key}
        rowKey={key}
        nodeId={node.id}
        label={node.label}
        accent={node.accent}
        {...container}
        index={index}
        {...actions}
      />
    );
    if (!windowed) return rows.map((row) => renderRow(row));

    const drawn: ReactElement[] = [];
    let next = 0;
    const skipTo = (index: number) => {
      if (index > next) {
        drawn.push(
          // biome-ignore lint/a11y/noAriaHiddenOnFocusable: the row holds one empty cell, nothing focusable
          <tr key={`gap-${next}`} aria-hidden="true">
            <td colSpan={7} style={{ height: (index - next) * ROW_HEIGHT, padding: 0, border: 0 }} />
          </tr>
        );
      }
      next = index + 1;
    };
    const kept = [this.focused, this.pointed].map((key) => rows.findIndex((row) => row.key === key));
    for (const index of rowsToDraw(rows.length, range, kept)) {
      skipTo(index);
      drawn.push(renderRow(rows[index], index));
    }
    skipTo(rows.length);
    return drawn;
  }

  render() {
    const { rows } = this.props;
    const { windowed } = this.state;
    return (
      <div className="table-scroll">
        <table
          className={windowed ? "data-table windowed" : "data-table"}
          aria-rowcount={windowed ? rows.length + 1 : undefined}
        >
          <thead>
            <tr aria-rowindex={windowed ? 1 : undefined}>
              <th>NODE</th>
              <th>CONTAINER</th>
              <th>IMAGE</th>
              <th>STATE</th>
              <th>STATUS</th>
              <th>PORTS</th>
              <th className="controls">CONTROL</th>
            </tr>
          </thead>
          <tbody
            ref={this.body}
            onFocus={(e) => { this.focused = keyOf(e.target); }}
            onMouseOver={(e) => { this.pointed = keyOf(e.target); }}
            onMouseLeave={() => { this.pointed = undefined; }}
          >
            {this.renderRows()}
            {rows.length === 0 && (
              <tr>
                <td colSpan={7} className="empty">
                  No containers match the current filter.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    );
  }
}
