/** Length in px of one dash and its gap in `.lane-flow`; the pattern repeats after it. */
export const LANE_PERIOD_PX = 42;
const FLOW_FAST_BPS = 50_000_000;

/**
 * Where the dashes go on the next sample, as an offset in [0, LANE_PERIOD_PX). A step stays under
 * half a period: a longer one would look like a move the other way.
 */
export function nextLaneOffset(offset: number, flowBps: number, reverse: boolean): number {
  const step = flowBps > FLOW_FAST_BPS ? 14 : 7;
  return (offset + (reverse ? LANE_PERIOD_PX - step : step)) % LANE_PERIOD_PX;
}
