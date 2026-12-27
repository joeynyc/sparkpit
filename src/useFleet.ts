import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { applyTick } from "../shared/fleet-state";
import type { FleetStatePayload, ServerMessage } from "../shared/types";

/** `locked` means the server refused this browser: its access link has not been opened. */
export type LinkStatus = "connecting" | "live" | "reconnecting" | "locked";

const RETRY_MS = 1500;

export function useFleet(): { fleet: FleetStatePayload | null; status: LinkStatus } {
  const [fleet, setFleet] = useState<FleetStatePayload | null>(null);
  const [status, setStatus] = useState<LinkStatus>("connecting");

  useEffect(() => {
    let ws: WebSocket | undefined;
    let retryTimer: number | undefined;
    let alive = true;
    // Ticks keep folding into `latest` while the tab is hidden; only the render waits for a viewer.
    let latest: FleetStatePayload | null = null;
    const publish = () => {
      if (!document.hidden) setFleet(latest);
    };
    // Render before the first frame, so a returning viewer never sees old readings marked live.
    const onVisibilityChange = () => flushSync(publish);
    document.addEventListener("visibilitychange", onVisibilityChange);

    const connect = () => {
      ws = new WebSocket(`ws://${window.location.host}/ws/telemetry?sparse=1`);
      ws.onopen = () => setStatus("live");
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data) as ServerMessage;
        latest = msg.type === "init" ? msg.payload : latest && applyTick(latest, msg.payload);
        publish();
      };
      ws.onclose = async () => {
        if (!alive) return;
        // A refused upgrade is indistinguishable from a dropped socket, so ask the API.
        const session = await fetch("/api/session").catch(() => null);
        if (!alive) return;
        setStatus(session?.status === 401 ? "locked" : "reconnecting");
        retryTimer = window.setTimeout(connect, RETRY_MS);
      };
    };

    connect();
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearTimeout(retryTimer);
      ws?.close();
    };
  }, []);

  return { fleet, status };
}
