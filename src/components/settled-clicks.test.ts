import { expect, test } from "bun:test";
import { type SettledView, settle, type View } from "./settled-clicks";

const ROW = 40;
const START = 1000;
const LATER = 5000;

interface Page {
  above?: number;
  below?: number;
  scrolled?: number;
  /** Shifts the buttons sideways, and what the operator scrolled the table by. */
  left?: number;
  tableScrolled?: number;
}

/** A 600 px high window on a page with content, one button per row, and more content. */
function page(rows: string[], { above = 100, below = 800, scrolled = 0, left = 900, tableScrolled = 0 }: Page = {}) {
  const buttons = rows.map((name, i) => [name, { x: left - tableScrolled, y: above + i * ROW - scrolled }] as const);
  return {
    x: { scrolled: tableScrolled, content: 1200, visible: 1000 },
    y: { scrolled, content: above + rows.length * ROW + below, visible: 600 },
    table: { top: above - scrolled, height: rows.length * ROW },
    buttons: new Map(buttons.filter(([, { y }]) => y > -ROW && y < 600)),
  } satisfies View<string>;
}

const names = Array.from({ length: 40 }, (_, i) => `stop ${i}`);
const settled = (view: View<string>): SettledView<string> => settle(undefined, view, START);

/** The buttons that count as just placed after going from one page to the other. */
function unsettled(from: View<string>, to: View<string>): string[] {
  const { since } = settle(settled(from), to, LATER);
  return [...since].filter(([, time]) => time === LATER).map(([name]) => name);
}

test("an unchanged page and the operator's own scrolling unsettle nothing", () => {
  expect(unsettled(page(names), page(names))).toEqual([]);
  expect(unsettled(page(names), page(names, { scrolled: 130 }))).toEqual([]);
  expect(unsettled(page(names), page(names, { scrolled: 1200 }))).toEqual([]);
  expect(unsettled(page(names), page(names, { tableScrolled: 80 }))).toEqual([]);
});

test("content that appears or goes above the table unsettles every button", () => {
  const all = [...page(names, { above: 140 }).buttons.keys()];
  expect(unsettled(page(names), page(names, { above: 140 }))).toEqual(all);
  expect(unsettled(page(names, { above: 140 }), page(names))).toHaveLength(page(names).buttons.size);
});

test("content above that the browser makes up for by scrolling moves nothing on screen", () => {
  expect(unsettled(page(names, { scrolled: 300 }), page(names, { above: 140, scrolled: 340 }))).toEqual([]);
});

test("a page that gets shorter below pulls the rows along when scrolled to its end", () => {
  const from = page(names, { below: 100, scrolled: 1200 });
  const to = page(names, { below: 71, scrolled: 1171 });
  expect(unsettled(from, to)).toHaveLength(to.buttons.size);
  // Not at the end: nothing on screen moves.
  expect(unsettled(page(names), page(names, { below: 771 }))).toEqual([]);
});

test("a removed container unsettles the buttons below it, not those above", () => {
  const rows = names.slice(0, 5);
  expect(unsettled(page(rows), page(rows.filter((name) => name !== "stop 2")))).toEqual(["stop 3", "stop 4"]);
});

test("START in the place of STOP is a new button, and so is a new container's", () => {
  expect(unsettled(page(["stop 0", "stop 1"]), page(["stop 0", "start 1"]))).toEqual(["start 1"]);
  expect(unsettled(page(["stop 0"]), page(["stop 0", "stop 1"]))).toEqual(["stop 1"]);
});

test("a sideways move unsettles too: STOP may be where RESTART was", () => {
  expect(unsettled(page(["stop 0"]), page(["stop 0"], { left: 930 }))).toEqual(["stop 0"]);
});

test("rows that scroll into view while others move are not trusted", () => {
  const to = page(names.slice(1), { scrolled: 1100 });
  expect(unsettled(page(names), to)).toHaveLength(to.buttons.size);
});

test("a button settles once, not again with every look", () => {
  let view = settled(page(["stop 0"]));
  view = settle(view, page(["stop 0"], { above: 140 }), 2000);
  view = settle(view, page(["stop 0"], { above: 140 }), 2300);
  expect(view.since.get("stop 0")).toBe(2000);
});
