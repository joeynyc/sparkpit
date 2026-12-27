import { type MouseEvent, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import type { ContainerInfo, NodeId, NodeSnapshot } from "../../shared/types";

/** How long rows must have been still before a mouse click in them counts. */
const SETTLE_MS = 500;

/** The current containers with those in `held` in the same order as there, and new ones after them. */
export function inPlace(held: ContainerInfo[], containers: ContainerInfo[], onlyRunning: boolean): ContainerInfo[] {
  const places = new Map(held.map(({ id }, i) => [id, i]));
  return containers
    .filter(({ id, state }) => places.has(id) || !onlyRunning || state === "running")
    .sort((a, b) => (places.get(a.id) ?? held.length) - (places.get(b.id) ?? held.length));
}

/**
 * The rows to keep in place, per Spark, or undefined. Stopping a container sorts it below the running ones,
 * which would slide the others under a pointer already on its way to the next. So places are held from the
 * first action until none is in progress and the pointer has left the table.
 */
export function useHeldRows(
  table: RefObject<HTMLElement | null>,
  nodes: NodeSnapshot[],
  onlyRunning: boolean,
  acting: boolean
): Record<NodeId, ContainerInfo[]> | undefined {
  const [held, setHeld] = useState<{ onlyRunning: boolean; rows: Record<NodeId, ContainerInfo[]> }>();
  // Another filter shows another list.
  const usable = held?.onlyRunning === onlyRunning && nodes.every(({ id }) => id in held.rows);
  if (acting && !usable) {
    const rows = Object.fromEntries(
      nodes.map(({ id, containers }) => [id, onlyRunning ? inPlace([], containers, true) : containers])
    );
    setHeld({ onlyRunning, rows });
  } else if (held && !usable) {
    setHeld(undefined);
  }

  useEffect(() => {
    if (!held || acting) return;
    const release = () => {
      if (!table.current?.matches(":hover")) setHeld(undefined);
    };
    release();
    // Not mouseleave: browsers skip that one when the pointer leaves from a disabled button.
    document.addEventListener("mouseover", release);
    return () => document.removeEventListener("mouseover", release);
  }, [table, held, acting]);

  return usable ? held.rows : undefined;
}

/**
 * Drops mouse clicks made just after rows moved for another reason: they were aimed at what was there before,
 * perhaps another container's STOP. Also drops the second click of a double click, as START takes the place of
 * STOP. Clicks from the keyboard follow the focused button and always count.
 */
export function useSettledClicks(table: RefObject<HTMLElement | null>) {
  const movedAt = useRef(-Infinity);

  const onMoved = useCallback(() => {
    movedAt.current = Infinity;
    // Counts from when the new places are on screen.
    requestAnimationFrame(() => setTimeout(() => {
      movedAt.current = performance.now();
    }));
  }, []);

  // Alerts, failures and logs above the table move all of it.
  useEffect(() => {
    const el = table.current;
    const page = el?.closest("main");
    if (!el || !page) return;
    const place = () => Math.round(el.getBoundingClientRect().top - page.getBoundingClientRect().top);
    let last = place();
    const observer = new ResizeObserver(() => {
      const top = place();
      if (top === last) return;
      last = top;
      onMoved();
    });
    observer.observe(page);
    return () => observer.disconnect();
  }, [table, onMoved]);

  const onClickCapture = (ev: MouseEvent) => {
    if (ev.detail > 1 || (ev.detail === 1 && ev.timeStamp - movedAt.current < SETTLE_MS)) ev.stopPropagation();
  };
  return { onMoved, onClickCapture };
}
