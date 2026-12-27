import { type MouseEvent, type RefObject, useCallback, useEffect, useRef, useState } from "react";

/** How long a button must have been in its place before a mouse click on it counts. */
const SETTLE_MS = 500;
const MISSED_SHOWN_MS = 3000;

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
  buttons: Map<Button, { x: number; y: number }>;
}

export interface SettledView<Button> extends View<Button> {
  /** When each button came to its place. */
  since: Map<Button, number>;
}

const near = (a: number, b: number) => Math.abs(a - b) <= 1;

/**
 * Whether something is where it was, or moved only because the operator scrolled. A page that also changed
 * its size may have been scrolled by the browser, which happens when it gets shorter.
 */
function stayed(from: number, to: number, before: Axis, now: Axis): boolean {
  if (near(from, to)) return true;
  const sameSize = near(before.content, now.content) && before.visible === now.visible;
  return sameSize && near(from + before.scrolled, to + now.scrolled);
}

/** Carries over since when each button has been in its place; one that moved or is new starts again at `time`. */
export function settle<Button>(
  before: SettledView<Button> | undefined,
  now: View<Button>,
  time: number
): SettledView<Button> {
  const since = new Map<Button, number>();
  const arrived: Button[] = [];
  let moved = !before || !near(before.table.height, now.table.height) ||
    !stayed(before.table.top, now.table.top, before.y, now.y);
  for (const [button, place] of now.buttons) {
    const old = before?.buttons.get(button);
    if (!before || !old) {
      arrived.push(button);
    } else if (stayed(old.x, place.x, before.x, now.x) && stayed(old.y, place.y, before.y, now.y)) {
      since.set(button, before.since.get(button) ?? time);
    } else {
      moved = true;
      since.set(button, time);
    }
  }
  // Scrolling brings buttons into view that were in their place all along.
  const scrolledIn = before !== undefined && !moved && !near(before.y.scrolled, now.y.scrolled);
  for (const button of arrived) since.set(button, scrolledIn ? -Infinity : time);
  return { ...now, since };
}

/** The action buttons on screen. Looks only into Sparks on screen: measuring others would lay them out. */
function viewOf(scroller: HTMLElement): View<Element> {
  const page = document.documentElement;
  const table = scroller.getBoundingClientRect();
  const buttons = new Map<Element, { x: number; y: number }>();
  for (const { rows } of scroller.querySelectorAll("tbody")) {
    const body = rows[0]?.parentElement?.getBoundingClientRect();
    if (!body || body.bottom < 0 || body.top > window.innerHeight) continue;
    let first = 0;
    for (let end = rows.length; first < end; ) {
      const middle = (first + end) >> 1;
      if (rows[middle].getBoundingClientRect().bottom < 0) first = middle + 1;
      else end = middle;
    }
    for (let i = first; i < rows.length && rows[i].getBoundingClientRect().top <= window.innerHeight; i++) {
      for (const button of rows[i].querySelectorAll("[data-action]")) {
        const { left, top } = button.getBoundingClientRect();
        buttons.set(button, { x: left, y: top });
      }
    }
  }
  return {
    x: { scrolled: scroller.scrollLeft, content: scroller.scrollWidth, visible: scroller.clientWidth },
    y: { scrolled: window.scrollY, content: page.scrollHeight, visible: window.innerHeight },
    table: { top: table.top, height: table.height },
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
    return () => {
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
