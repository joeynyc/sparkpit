import { useEffect, useRef } from "react";
import { HISTORY_LIMIT } from "../../shared/fleet-state";
import type { HistoryPoint } from "../../shared/types";
import { prepareCanvas } from "../utils/canvas";

/** Longest span the shared time axis covers: the history kept per node, at one sample per second. */
const WINDOW_MS = HISTORY_LIMIT * 1000;
/** Samples arrive once a second; a longer silence is an outage and is drawn as a gap. */
const GAP_MS = 3_000;

interface ChartSeries {
  id: string;
  label: string;
  color: string;
  connected: boolean;
  points: HistoryPoint[];
}

interface ChartProps {
  series: ChartSeries[];
  /** Null when the point carries no measurement of this value. */
  value: (point: HistoryPoint) => number | null;
  max?: number;
  unit: string;
  height: number;
}

export function TelemetryChart({ series, value, max, unit, height }: ChartProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const surface = canvasRef.current && prepareCanvas(canvasRef.current, height);
    if (!surface) return;
    const { ctx, width } = surface;

    // One time axis for every series: it ends at the newest sample any node has and reaches back
    // to the oldest, capped at the window. Older samples of a node that fell behind are clipped.
    let end = Number.NEGATIVE_INFINITY;
    let oldest = Number.POSITIVE_INFINITY;
    for (const { points } of series) {
      if (!points.length) continue;
      oldest = Math.min(oldest, points[0].ts);
      end = Math.max(end, points[points.length - 1].ts);
    }
    const start = Math.max(oldest, end - WINDOW_MS);
    const spanMs = end - start;

    let peak = Math.max(1, max ?? 0);
    for (const { points } of series) {
      for (const point of points) if (point.ts >= start) peak = Math.max(peak, value(point) ?? 0);
    }
    ctx.font = '10px "IBM Plex Mono", monospace';
    const padLeft = Math.ceil(ctx.measureText(`${peak.toFixed(1)}${unit}`).width) + 10;
    const padRight = 10;
    const padTop = 14;
    const padBottom = 18;
    const plotW = Math.max(40, width - padLeft - padRight);
    const plotH = Math.max(40, height - padTop - padBottom);

    // Horizontal grid + axis labels
    for (let i = 0; i <= 4; i++) {
      const y = Math.round(padTop + (plotH / 4) * i) + 0.5;
      ctx.strokeStyle = i === 4 ? "rgba(255,255,255,0.14)" : "rgba(255,255,255,0.06)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(width - padRight, y);
      ctx.stroke();

      const val = peak * (1 - i / 4);
      ctx.fillStyle = "rgba(152,164,181,0.6)";
      ctx.textAlign = "right";
      ctx.fillText(
        `${val >= 100 ? val.toFixed(0) : val.toFixed(1)}${unit}`,
        padLeft - 6,
        y + 3
      );
    }

    for (const { points, color } of series) {
      const line = new Path2D();
      const dots = new Path2D();
      let prevTs = Number.NEGATIVE_INFINITY;
      let run = 0;
      let x = 0;
      let y = 0;
      // A sample with no neighbour inside GAP_MS has no line to carry it, so it gets a dot.
      const endRun = () => {
        if (run !== 1) return;
        dots.moveTo(x + 2, y);
        dots.arc(x, y, 2, 0, Math.PI * 2);
      };
      for (const point of points) {
        const sample = value(point);
        if (point.ts < start || sample === null) continue;
        const gap = point.ts - prevTs > GAP_MS;
        if (gap) endRun();
        x = padLeft + (spanMs > 0 ? (point.ts - start) / spanMs : 1) * plotW;
        y = padTop + (1 - Math.min(peak, Math.max(0, sample)) / peak) * plotH;
        if (gap) line.moveTo(x, y);
        else line.lineTo(x, y);
        run = gap ? 1 : run + 1;
        prevTs = point.ts;
      }
      endRun();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.8;
      ctx.stroke(line);
      ctx.fillStyle = color;
      ctx.fill(dots);
    }

    // Time axis: the span on the left, the newest sample on the right.
    ctx.textAlign = "left";
    ctx.fillStyle = "rgba(93,104,120,0.9)";
    ctx.fillText(Number.isFinite(spanMs) ? `−${Math.round(spanMs / 1000)} s` : "NO SAMPLES", padLeft, height - 4);
    ctx.textAlign = "right";
    ctx.fillText("NOW", width - padRight, height - 4);
  }, [series, value, max, unit, height]);

  return (
    <>
      <div className="legend-row chart-legend">
        {series.map(({ id, label, color, points, connected }) => {
          const latest = points.length ? value(points[points.length - 1]) : null;
          return (
            <span key={id}>
              <i className="legend-dot" style={{ background: color }} />
              {label} ({id}) · {latest === null ? "No data" : `${latest.toFixed(1)}${unit}`}
              {!connected && " · Offline"}
            </span>
          );
        })}
      </div>
      <canvas
        ref={canvasRef}
        className="chart-canvas"
        role="img"
        aria-label={`Telemetry history in ${unit.trim()}; latest values are listed in the legend.`}
        style={{ height }}
      />
    </>
  );
}
