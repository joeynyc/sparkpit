import { type MouseEvent, type RefObject, useCallback, useEffect, useRef, useState } from "react";

/** How long a button must have been in its place before a mouse click on it counts. */
const SETTLE_MS = 500;
/** Longer for what a click on something above it has just uncovered: a slow double click may take a second. */
const UNCOVERED_EXTRA_MS = 500;
const MISSED_SHOWN_MS = 3000;
const PAGE_SCROLL = "sparkpit:page-scroll";

/** For every scroll the page makes itself. It jumps, and no action button counts as settled after it. */
export function bringIntoView(el: Element, block: ScrollLogicalPosition): void {
  el.scrollIntoView({ block });
  document.dispatchEvent(new Event(PAGE_SCROLL));
}

interface Axis {
  scrolled: number;
  /** Length of everything that can be scrolled, and of the part that is visible. */
  content: number;
  visible: number;
}

/** What is on screen at one moment. Positions are relative to the window. */
export interface View<Button> {
  x: Axis;
  y: Axis;
  table: { top: number; height: number };
  /** Down to here the bars that stay at the top of the window cover what scrolls under them. */
  covered: number;
  buttons: Map<Button, { x: number; y: number; rowTop: number; rowBottom: number }>;
}

export interface SettledView<Button> extends View<Button> {
  /** When each button came to its place. */
  since: Map<Button, number>;
}

const sameSize = (before: Axis, now: Axis) =>
  Math.abs(before.content - now.content) <= 1 && before.visible === now.visible;
const near = (a: number, b: number) => Math.abs(a - b) <= 1;

/**
 * Whether something is where it was, or moved only because the operator scrolled. A page that also changed
 * its size may have been scrolled by the browser, which happens when it gets shorter.
 */
function stayed(from: number, to: number, before: Axis, now: Axis): boolean {
  if (near(from, to)) return true;
  return sameSize(before, now) && near(from + before.scrolled, to + now.scrolled);
}

/** Carries over since when each button has been in its place; one that moved or is new starts again at `time`. */
export function settle<Button>(
  before: SettledView<Button> | undefined,
  now: View<Button>,
  time: number
): SettledView<Button> {
  const since = new Map<Button, number>();
  const arrived: Button[] = [];
  const scroll = before && sameSize(before.y, now.y) ? now.y.scrolled - before.y.scrolled : 0;
  let moved = !before || !near(before.table.height, now.table.height) ||
    !stayed(before.table.top, now.table.top, before.y, now.y);
  const uncovered = before !== undefined && now.covered < before.covered - 1;
  for (const [button, place] of now.buttons) {
    const old = before?.buttons.get(button);
    if (!before || !old) {
      // Project the whole row back into the previous window. Even a sliver in view
      // means we already saw its actions, so a new button there is a replacement.
      const entered = scroll > 1 ? place.rowTop + scroll >= now.y.visible :
        scroll < -1 && place.rowBottom + scroll <= 0;
      if (entered) arrived.push(button);
      else since.set(button, time);
    } else if (uncovered && old.y < before.covered) {
      since.set(button, time + UNCOVERED_EXTRA_MS);
    } else if (stayed(old.x, place.x, before.x, now.x) && stayed(old.y, place.y, before.y, now.y)) {
      since.set(button, before.since.get(button) ?? time);
    } else {
      moved = true;
      since.set(button, time);
    }
  }
  for (const button of arrived) since.set(button, moved ? time : -Infinity);
  return { ...now, since };
}

/** The action buttons on screen. Looks only into Sparks on screen: measuring others would lay them out. */
function viewOf(scroller: HTMLElement): View<Element> {
  const page = document.documentElement;
  const table = scroller.getBoundingClientRect();
  const buttons: View<Element>["buttons"] = new Map();
  for (const { rows } of scroller.querySelectorAll("tbody")) {
    const body = rows[0]?.parentElement?.getBoundingClientRect();
    if (!body || body.bottom <= 0 || body.top >= window.innerHeight) continue;
    let first = 0;
    for (let end = rows.length; first < end; ) {
      const middle = (first + end) >> 1;
      if (rows[middle].getBoundingClientRect().bottom <= 0) first = middle + 1;
      else end = middle;
    }
    for (let i = first; i < rows.length; i++) {
      const { top: rowTop, bottom: rowBottom } = rows[i].getBoundingClientRect();
      if (rowTop >= window.innerHeight) break;
      for (const button of rows[i].querySelectorAll("[data-action]")) {
        const { left, top } = button.getBoundingClientRect();
        buttons.set(button, { x: left, y: top, rowTop, rowBottom });
      }
    }
  }
  return {
    x: { scrolled: scroller.scrollLeft, content: scroller.scrollWidth, visible: scroller.clientWidth },
    y: { scrolled: window.scrollY, content: page.scrollHeight, visible: window.innerHeight },
    table: { top: table.top, height: table.height },
    covered: Math.max(
      ...[...document.querySelectorAll(".topbar, .sticky-notices")].map((bar) => bar.getBoundingClientRect().bottom)
    ),
    buttons,
  };
}

/**
 * Drops a mouse click on an action if its button was not yet in its place for half a second: it was aimed at
 * what was there before, perhaps another container's STOP. Each container and action must have a button
 * element of its own, marked `data-action`. Keyboard clicks follow the focus and always count.
 */
export function useSettledClicks(scroller: RefObject<HTMLElement | null>) {
  const view = useRef<SettledView<Element>>(undefined);
  const scheduled = useRef(false);
  /** Where to say that a click was dropped. */
  const [missed, setMissed] = useState<{ x: number; y: number }>();

  const look = useCallback(() => {
    if (scroller.current) view.current = settle(view.current, viewOf(scroller.current), performance.now());
  }, [scroller]);

  // After the frame is drawn: noticing a move late is safe, and a click looks again anyway.
  const lookSoon = useCallback(() => {
    if (scheduled.current) return;
    scheduled.current = true;
    requestAnimationFrame(() => setTimeout(() => {
      scheduled.current = false;
      look();
    }));
  }, [look]);

  useEffect(lookSoon);

  useEffect(() => {
    const observer = new ResizeObserver(lookSoon);
    const page = scroller.current?.closest("main");
    if (page) observer.observe(page);
    document.addEventListener("scroll", lookSoon, { capture: true, passive: true });
    const forget = () => {
      view.current = undefined;
      lookSoon();
    };
    document.addEventListener(PAGE_SCROLL, forget);
    return () => {
      document.removeEventListener(PAGE_SCROLL, forget);
      observer.disconnect();
      document.removeEventListener("scroll", lookSoon, { capture: true });
    };
  }, [scroller, lookSoon]);

  useEffect(() => {
    if (!missed) return;
    const timer = setTimeout(() => setMissed(undefined), MISSED_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [missed]);

  const onClickCapture = (ev: MouseEvent) => {
    const button = (ev.target as Element).closest("[data-action]");
    if (!button || ev.detail === 0) return;
    look();
    if (ev.timeStamp - (view.current?.since.get(button) ?? Infinity) >= SETTLE_MS) {
      setMissed(undefined);
      return;
    }
    ev.stopPropagation();
    const { left, top } = button.getBoundingClientRect();
    setMissed({ x: left, y: top });
  };
  return { missed, onClickCapture };
}
