/** Sizes a canvas for the display's pixel ratio and clears it; drawing then uses CSS pixels. */
export function prepareCanvas(
  canvas: HTMLCanvasElement,
  height: number
): { ctx: CanvasRenderingContext2D; width: number } | null {
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 300;
  canvas.width = Math.floor(width * dpr);
  canvas.height = Math.floor(height * dpr);
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);
  return { ctx, width };
}
