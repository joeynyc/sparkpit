import { expect, test } from "bun:test";
import { LANE_PERIOD_PX, nextLaneOffset } from "./lane";

const SLOW_BPS = 2_000;
const FAST_BPS = 600_000_000;

/** The way the eye reads a jump between two frames of a repeating pattern: the shorter one. */
function seenMove(from: number, to: number): number {
  const ahead = (to - from + LANE_PERIOD_PX) % LANE_PERIOD_PX;
  return ahead < LANE_PERIOD_PX / 2 ? ahead : ahead - LANE_PERIOD_PX;
}

test("every step reads as a move along the traffic, longer when traffic is fast", () => {
  for (const reverse of [false, true]) {
    const seen = [SLOW_BPS, FAST_BPS].map((flowBps) => {
      const moves = new Set<number>();
      let offset = 0;
      for (let sample = 0; sample < 20; sample++) {
        const next = nextLaneOffset(offset, flowBps, reverse);
        // The lane overhangs its track on the left only, so a negative offset would bare the right edge.
        expect(next).toBeGreaterThanOrEqual(0);
        expect(next).toBeLessThan(LANE_PERIOD_PX);
        moves.add(seenMove(offset, next));
        offset = next;
      }
      expect(moves.size).toBe(1);
      return [...moves][0] * (reverse ? -1 : 1);
    });
    expect(seen[0]).toBeGreaterThan(0);
    expect(seen[1]).toBeGreaterThan(seen[0]);
  }
});
