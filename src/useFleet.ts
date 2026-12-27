import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { applyTick } from "../shared/fleet-state";
import type { FleetStatePayload } from "../shared/types";
import { type LinkStatus, openFleetLink } from "./fleet-link";

export function useFleet(): { fleet: FleetStatePayload | null; status: LinkStatus } {
  const [fleet, setFleet] = useState<FleetStatePayload | null>(null);
  const [status, setStatus] = useState<LinkStatus>("connecting");

  useEffect(() => {
    // Ticks keep folding into `latest` while the tab is hidden; only the render waits for a viewer.
    let latest: FleetStatePayload | null = null;
    const publish = () => {
      if (!document.hidden) setFleet(latest);
    };
    // Render before the first frame, so a returning viewer never sees old readings marked live.
    const onVisibilityChange = () => flushSync(publish);
    document.addEventListener("visibilitychange", onVisibilityChange);

    const closeLink = openFleetLink(setStatus, (msg) => {
      latest = msg.type === "init" ? msg.payload : latest && applyTick(latest, msg.payload);
      publish();
    });
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      closeLink();
    };
  }, []);

  return { fleet, status };
}
