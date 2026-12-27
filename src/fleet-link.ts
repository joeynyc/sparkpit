import type { ServerMessage } from "../shared/types";

/** `locked` means the server refused this browser: its access link has not been opened. */
export type LinkStatus = "connecting" | "live" | "reconnecting" | "locked";

/** Pause between checks: short for an ordinary restart, longer once an outage has lasted a minute. */
const RETRY_MS = 250;
const QUICK_RETRY_FOR_MS = 60_000;
const SLOW_RETRY_MS = 1000;
const HIDDEN_RETRY_MS = 10_000;
/** A dead tunnel can accept a request and never answer it. */
const CHECK_LIMIT_MS = 5000;
/** The same can happen to a socket that is still opening. */
const OPEN_LIMIT_MS = 10_000;
/** Telemetry arrives about once a second. The margin is for a slow link that takes seconds over one large message. */
const SILENCE_LIMIT_MS = 30_000;
/** The first message holds the whole fleet and its history, so it may take longer still. */
const SNAPSHOT_LIMIT_MS = 120_000;

/** Keeps a telemetry socket open until the returned function is called. */
export function openFleetLink(
  onStatus: (status: LinkStatus) => void,
  onMessage: (msg: ServerMessage) => void
): () => void {
  let ws: WebSocket | undefined;
  /** The current step's only timer: next check, unanswered check, or socket that is stuck or silent. */
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;
  /** On the monotonic clock: a corrected system time must not change the pace. */
  let downSince = performance.now();

  const connect = () => {
    const socket = new WebSocket(`ws://${window.location.host}/ws/telemetry?sparse=1`);
    ws = socket;
    let live = false;
    const lost = () => {
      closeSocket();
      if (live) downSince = performance.now();
      onStatus("reconnecting");
      checkLater();
    };
    socket.onopen = () => {
      clearTimeout(timer);
      timer = setTimeout(lost, SNAPSHOT_LIMIT_MS);
    };
    socket.onmessage = (ev) => {
      clearTimeout(timer);
      timer = setTimeout(lost, SILENCE_LIMIT_MS);
      const msg = JSON.parse(ev.data) as ServerMessage;
      onMessage(msg);
      // Not on open: until the snapshot arrives, the page still shows the old readings.
      if (msg.type === "init") {
        live = true;
        onStatus("live");
      }
    };
    socket.onclose = lost;
    timer = setTimeout(lost, OPEN_LIMIT_MS);
  };

  /** Detaches first: a dead connection can take seconds to report that it closed. */
  const closeSocket = () => {
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.close();
    ws = undefined;
  };

  // Ask the API before opening a socket: a refused upgrade looks like a dropped one, and
  // browsers delay new sockets by several seconds after a run of failed ones.
  const check = async () => {
    clearTimeout(timer);
    request?.abort();
    const current = new AbortController();
    request = current;
    timer = setTimeout(() => current.abort(), CHECK_LIMIT_MS);
    const session = await fetch("/api/session", { signal: current.signal }).catch(() => null);
    if (request !== current) return; // replaced by a newer check, or stopped
    clearTimeout(timer);
    if (session?.ok) return connect();
    onStatus(session?.status === 401 ? "locked" : "reconnecting");
    checkLater();
  };

  const checkLater = () => {
    const slow = document.hidden ? HIDDEN_RETRY_MS : SLOW_RETRY_MS;
    clearTimeout(timer);
    timer = setTimeout(check, performance.now() - downSince < QUICK_RETRY_FOR_MS ? RETRY_MS : slow);
  };

  const checkNow = () => {
    if (!ws && !document.hidden) void check();
  };

  document.addEventListener("visibilitychange", checkNow);
  window.addEventListener("online", checkNow);
  connect();
  return () => {
    document.removeEventListener("visibilitychange", checkNow);
    window.removeEventListener("online", checkNow);
    clearTimeout(timer);
    request?.abort();
    request = undefined;
    closeSocket();
  };
}
