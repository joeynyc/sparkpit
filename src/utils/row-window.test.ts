import { expect, test } from "bun:test";
import { isWindowed, ROW_HEIGHT, rowDrift, rowsToDraw, rowWindow, type SeenRow } from "./row-window";

const VIEW = 900;
const keys = (count: number) => Array.from({ length: count }, (_, i) => `r${i}`);

/** Rows `from`..`from + n` on screen, the first at the viewport's top edge. */
const onScreen = (list: string[], from: number, n: number): SeenRow[] =>
  list.slice(from, from + n).map((key, i) => ({ key, top: i * ROW_HEIGHT }));

/** Where each key sits when the list's row 0 is `bodyTop` px from the viewport's top. */
const placedAt = (list: string[], bodyTop: number, height = ROW_HEIGHT) => (key: string) => {
  const index = list.indexOf(key);
  return index === -1 ? undefined : bodyTop + index * height;
};

test("the window covers every visible row at any scroll position", () => {
  const count = 4000;
  for (let scrolled = -2 * VIEW; scrolled < (count + 40) * ROW_HEIGHT; scrolled += 137) {
    const { start, end } = rowWindow(count, -scrolled, VIEW);
    const first = Math.max(0, Math.floor(scrolled / ROW_HEIGHT));
    const last = Math.min(count, Math.ceil((scrolled + VIEW) / ROW_HEIGHT));
    if (first < last) {
      expect(start).toBeLessThanOrEqual(first);
      expect(end).toBeGreaterThanOrEqual(last);
    }
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeLessThanOrEqual(count);
    expect(end - start).toBeLessThan(70);
  }
});

test("a list cut short by a filter never draws rows past its end", () => {
  const stale = rowWindow(4000, -3000 * ROW_HEIGHT, VIEW);
  expect(rowsToDraw(320, stale, [-1, -1])).toEqual([]);
  expect(rowsToDraw(3000, stale, [-1, -1]).at(-1)).toBe(2999);
});

test("rows in use and their neighbours stay drawn, in order, away from the window", () => {
  const range = { start: 100, end: 103 };
  expect(rowsToDraw(200, range, [10, -1])).toEqual([9, 10, 11, 100, 101, 102]);
  expect(rowsToDraw(200, range, [199, 0])).toEqual([0, 1, 100, 101, 102, 198, 199]);
  expect(rowsToDraw(200, range, [102, 101])).toEqual([100, 101, 102, 103]);
  // The first draw after a whole list becomes windowed has no window yet.
  expect(rowsToDraw(301, { start: 0, end: 0 }, [80, 81])).toEqual([79, 80, 81, 82]);
});

test("a list hovering around the limit does not keep switching", () => {
  expect(isWindowed(300, false)).toBe(false);
  expect(isWindowed(301, false)).toBe(true);
  expect(isWindowed(300, true)).toBe(true);
  expect(isWindowed(249, true)).toBe(false);
  expect(isWindowed(250, false)).toBe(false);
});

/** `n` adjacent containers stop together: they sort to the end, as in the agent's order. */
const stop = (list: string[], first: number, n: number) =>
  [...list.slice(0, first), ...list.slice(first + n), ...list.slice(first, first + n)];

test("rows are held by where they really are, so a page the browser already clamped is not moved twice", () => {
  // Reading r550 of 600 when the first 200 go. The page got shorter and lost 6000 px of scroll by itself.
  const list = keys(600);
  const next = list.slice(200);
  const bodyTop = -550 * ROW_HEIGHT + 6000;
  const limit = 200 * ROW_HEIGHT + VIEW;
  expect(rowDrift(onScreen(list, 550, 20), undefined, limit, placedAt(next, bodyTop))).toBe(-200 * ROW_HEIGHT + 6000);
});

test("rows on screen are held when the list above them changes", () => {
  const list = keys(400);
  const drift = (from: string[], to: string[], pointed?: string) =>
    rowDrift(onScreen(from, 100, 20), pointed, VIEW + 2 * ROW_HEIGHT, placedAt(to, -100 * ROW_HEIGHT));
  for (const pointed of [undefined, "r105"]) {
    expect(drift(list, ["new", "new2", ...list], pointed)).toBe(2 * ROW_HEIGHT);
    expect(drift(list, list.slice(2), pointed)).toBe(-2 * ROW_HEIGHT);
    // One added above and one removed below, or one replaced above: same length.
    expect(drift(list, ["new", ...list.slice(0, -1)], pointed)).toBe(ROW_HEIGHT);
    expect(drift(list, ["new", ...list.slice(1)], pointed)).toBe(0);
    for (const n of [1, 2, 4]) {
      expect(drift(list, stop(list, 10, n), pointed)).toBe(-n * ROW_HEIGHT);
      expect(drift(stop(list, 10, n), list, pointed)).toBe(n * ROW_HEIGHT);
    }
  }
});

test("rows that stop together on screen are never followed down the list", () => {
  const list = keys(520);
  const seen = onScreen(list, 100, 20);
  for (const n of [1, 2, 4]) {
    const topNow = placedAt(stop(list, 107, n), -100 * ROW_HEIGHT);
    // The larger part of the screen decides; pointing at a stopped row changes nothing.
    expect(rowDrift(seen, undefined, VIEW, topNow)).toBe(-n * ROW_HEIGHT);
    expect(rowDrift(seen, "r107", VIEW, topNow)).toBe(-n * ROW_HEIGHT);
    // A row under the pointer that did not stop is held, above them or below.
    expect(rowDrift(seen, "r103", VIEW, topNow)).toBe(0);
    expect(rowDrift(seen, "r118", VIEW, topNow)).toBe(-n * ROW_HEIGHT);
  }
  // Most of the screen stops: what is left of it stays. All of it: the page does.
  expect(rowDrift(seen, "r110", VIEW, placedAt(stop(list, 103, 17), -100 * ROW_HEIGHT))).toBe(0);
  expect(rowDrift(seen, "r110", VIEW, placedAt(stop(list, 98, 24), -100 * ROW_HEIGHT))).toBe(0);
});

test("switching to windowed rows holds the page although every height changes", () => {
  const list = keys(300);
  const seen = list.slice(80, 103).map((key, i) => ({ key, top: i * 39 }));
  const topNow = placedAt([...list, "new"], -80 * 39);
  expect(rowDrift(seen, "r91", VIEW, topNow)).toBe(91);
  expect(rowDrift(seen, undefined, VIEW, topNow)).toBe(91);
});

test("a scrambled or replaced list leaves the page where it is", () => {
  const list = keys(400);
  const seen = onScreen(list, 190, 20);
  expect(rowDrift(seen, undefined, VIEW, placedAt([...list].reverse(), -190 * ROW_HEIGHT))).toBe(0);
  expect(rowDrift(seen, undefined, VIEW, () => undefined)).toBe(0);
});
