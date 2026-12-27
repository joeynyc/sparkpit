import type { FleetStatePayload, ServerMessage } from "../shared/types";

const PORT = Number(process.env.SPARKPIT_PORT || 7799);
const TOKEN = process.env.SPARKPIT_TOKEN;
const WARMUP_MS = Number(process.env.SPARKPIT_BENCH_WARMUP_MS || 10_000);
const MEASURE_MS = Number(process.env.SPARKPIT_BENCH_MS || 60_000);
const READY_TIMEOUT_MS = 45_000;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const headers = { Cookie: `sparkpit_${PORT}=${TOKEN}` };

const HeaderWebSocket = WebSocket as unknown as new (
  url: string,
  options: { headers: Record<string, string> }
) => WebSocket;

function percentile(sorted: number[], quantile: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil(quantile * sorted.length) - 1)];
}

async function waitForFleet(): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  const signal = AbortSignal.timeout(READY_TIMEOUT_MS);
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE_URL}/api/state`, { headers, signal });
      if (res.ok) {
        const state = (await res.json()) as FleetStatePayload;
        if (!state?.nodes || typeof state.nodes !== "object" || Array.isArray(state.nodes)) {
          throw new Error("Invalid /api/state: expected a node map");
        }
        const nodes = Object.values(state.nodes);
        if (nodes.some((node) => typeof node?.connected !== "boolean")) {
          throw new Error("Invalid /api/state: expected boolean node connectivity");
        }
        if (nodes.length === 8 && nodes.every((node) => node.connected)) return;
      } else {
        await res.body?.cancel();
        if (![502, 503, 504].includes(res.status)) throw new Error(`/api/state returned HTTP ${res.status}`);
      }
    } catch (error) {
      if (signal.aborted) break;
      // The demo server may not be listening yet.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ECONNREFUSED" && code !== "ConnectionRefused" && code !== "ECONNRESET") throw error;
    }
    await Bun.sleep(Math.min(250, Math.max(0, deadline - Date.now())));
  }
  throw new Error("Timed out waiting for all eight simulated Sparks");
}

async function main(): Promise<void> {
  if (!TOKEN || !Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
    throw new Error("Set SPARKPIT_TOKEN and a valid SPARKPIT_PORT");
  }

  await waitForFleet();
  await Bun.sleep(WARMUP_MS);

  const socket = new HeaderWebSocket(`ws://127.0.0.1:${PORT}/ws/telemetry?sparse=1`, { headers });
  const ages: number[] = [];
  let tickFrames = 0;
  let nonemptyNodeFrames = 0;
  let tickBytes = 0;
  let initFrameBytes = 0;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let timeout = setTimeout(() => reject(new Error("Timed out waiting for WebSocket init")), 10_000);
  socket.onerror = () => reject(new Error("WebSocket connection failed"));
  socket.onclose = (event) => reject(new Error(`WebSocket closed early (code ${event.code})`));
  socket.onmessage = (event) => {
    const raw = String(event.data);
    const frame = JSON.parse(raw) as ServerMessage;
    if (frame.type === "init" && !initFrameBytes) {
      clearTimeout(timeout);
      initFrameBytes = Buffer.byteLength(raw);
      timeout = setTimeout(resolve, MEASURE_MS);
      return;
    }
    if (!initFrameBytes || frame.type !== "tick") return;
    tickFrames++;
    tickBytes += Buffer.byteLength(raw);
    for (const points of Object.values(frame.payload.points)) {
      if (points.length > 0) nonemptyNodeFrames++;
      for (const point of points) ages.push(Date.now() - point.ts);
    }
  };

  try {
    await promise;
  } finally {
    clearTimeout(timeout);
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    socket.close();
  }

  if (ages.length === 0) throw new Error("No telemetry points arrived during the measurement window");
  const sorted = ages.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      workload: {
        nodes: 8,
        fakeIntervalMs: Number(process.env.FAKE_INTERVAL_MS || 1000),
        fakeIntervalMsSource: "requested by benchmark environment, not measured on simulator",
        warmupMs: WARMUP_MS,
        measureMs: MEASURE_MS,
      },
      result: {
        initFrameBytes,
        tickFrames,
        nonemptyNodeFrames,
        tickBytes,
        points: sorted.length,
        pointAgeMs: {
          p50: percentile(sorted, 0.5),
          p95: percentile(sorted, 0.95),
          p99: percentile(sorted, 0.99),
          max: sorted.at(-1),
        },
      },
    })
  );
}

await main();
