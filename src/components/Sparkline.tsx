import { useEffect, useRef } from "react";
import { prepareCanvas } from "../utils/canvas";

interface SparklineProps {
  values: number[];
  /** Lower bound for the top of the scale; the trace grows past it if the data does. */
  max: number;
  /** Six-digit hex color. */
  color: string;
  height: number;
  unit: string;
}

export function Sparkline({ values, max, color, height, unit }: SparklineProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const surface = canvasRef.current && prepareCanvas(canvasRef.current, height);
    if (!surface) return;
    const { ctx, width } = surface;

    // Subtle oscilloscope gridlines
    ctx.strokeStyle = "rgba(255,255,255,0.055)";
    ctx.lineWidth = 1;
    for (let i = 1; i <= 3; i++) {
      const y = Math.round((height / 4) * i) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
    }

    if (values.length < 2) {
      ctx.fillStyle = "rgba(152,164,181,0.45)";
      ctx.font = '10px "IBM Plex Mono", monospace';
      ctx.fillText("SAMPLING...", 6, height - 8);
      return;
    }

    const samplePeak = Math.max(...values);
    const peak = Math.max(samplePeak, max);
    const padTop = 6;
    const padBottom = 4;
    const usableH = height - padTop - padBottom;
    const stepX = width / (values.length - 1);
    const points = values.map((v, i) => ({
      x: i * stepX,
      y: padTop + (1 - Math.max(0, v) / peak) * usableH,
    }));

    // Area gradient
    const grad = ctx.createLinearGradient(0, padTop, 0, height);
    grad.addColorStop(0, `${color}33`);
    grad.addColorStop(1, `${color}03`);

    ctx.beginPath();
    ctx.moveTo(points[0].x, height);
    for (const pt of points) ctx.lineTo(pt.x, pt.y);
    ctx.lineTo(points[points.length - 1].x, height);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Signal trace
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) {
      ctx.lineTo(points[i].x, points[i].y);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.65;
    ctx.stroke();

    // Active head dot
    const last = points[points.length - 1];
    ctx.beginPath();
    ctx.arc(last.x - 1.5, last.y, 2.6, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();

    // Peak watermark
    ctx.fillStyle = "rgba(152,164,181,0.55)";
    ctx.font = '9.5px "IBM Plex Mono", monospace';
    ctx.fillText(`PK ${samplePeak.toFixed(samplePeak >= 100 ? 0 : 1)}${unit}`, 4, 11);
  }, [values, max, color, height, unit]);

  return <canvas ref={canvasRef} className="chart-canvas" style={{ height }} />;
}
