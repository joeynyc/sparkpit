/** Every windowed row is exactly this tall, so off-screen rows can be stood in for by empty space. */
export const ROW_HEIGHT = 40;
/** Rows drawn beyond each edge of the viewport, so fast scrolling does not outrun them. */
const OVERSCAN = 15;
/** The window moves in steps of this many rows, so most scroll events change nothing. */
const STEP = 5;
/** Longer lists keep only the rows near the viewport in the document... */
export const WINDOW_ABOVE = 300;
/** ...until they are shorter than this, so a list hovering around one limit does not keep switching. */
export const WHOLE_BELOW = 250;

export interface RowRange {
  start: number;
  end: number;
}

/** A row on screen and its distance in px from the viewport's top edge. */
export interface SeenRow {
  key: string;
  top: number;
}

export function isWindowed(count: number, wasWindowed: boolean): boolean {
  return wasWindowed ? count >= WHOLE_BELOW : count > WINDOW_ABOVE;
}

/** Rows to draw when row 0 sits `top` px below the viewport's top edge (negative once scrolled past). */
export function rowWindow(count: number, top: number, viewportHeight: number): RowRange {
  const clamp = (row: number) => Math.min(count, Math.max(0, row));
  const first = -top / ROW_HEIGHT - OVERSCAN;
  const last = (viewportHeight - top) / ROW_HEIGHT + OVERSCAN;
  return {
    start: clamp(Math.floor(first / STEP) * STEP),
    end: clamp(Math.ceil(last / STEP) * STEP),
  };
}

/** Ascending row indices to draw: the window, plus each kept row (-1 for none) and its neighbours. */
export function rowsToDraw(count: number, { start, end }: RowRange, kept: number[]): number[] {
  const indices = new Set<number>();
  for (let i = start; i < Math.min(count, end); i++) indices.add(i);
  for (const row of kept) {
    if (row === -1) continue;
    for (let i = Math.max(0, row - 1); i <= Math.min(count - 1, row + 1); i++) indices.add(i);
  }
  return [...indices].sort((a, b) => a - b);
}

/**
 * How far a new list moved the rows on screen, in px: scrolling by it puts them back. The row under
 * the pointer decides, otherwise the rows that stayed together. Rows that moved further than `limit`
 * went elsewhere in the list (their containers stopped, say) and are never followed. 0 leaves the page alone.
 */
export function rowDrift(
  seen: readonly SeenRow[],
  pointed: string | undefined,
  limit: number,
  topNow: (key: string) => number | undefined
): number {
  const drifts: number[] = [];
  for (const { key, top } of seen) {
    const drift = Math.round((topNow(key) ?? Number.NaN) - top);
    if (!(Math.abs(drift) <= limit)) continue;
    if (key === pointed) return drift;
    drifts.push(drift);
  }
  drifts.sort((a, b) => a - b);
  const middle = drifts[Math.floor((drifts.length - 1) / 2)];
  const agreeing = drifts.filter((drift) => Math.abs(drift - middle) <= 4 * ROW_HEIGHT);
  return agreeing.length * 2 > drifts.length ? middle : 0;
}
