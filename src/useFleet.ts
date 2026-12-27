import { useEffect, useState } from "react";
import { applyTick } from "../shared/fleet-state";
import type { FleetStatePayload } from "../shared/types";
import { type LinkStatus, openFleetLink } from "./fleet-link";

export function useFleet(): { fleet: FleetStatePayload | null; status: LinkStatus } {
  const [fleet, setFleet] = useState<FleetStatePayload | null>(null);
  const [status, setStatus] = useState<LinkStatus>("connecting");

  useEffect(
    () =>
      openFleetLink(setStatus, (msg) =>
        setFleet((prev) => (msg.type === "init" ? msg.payload : prev && applyTick(prev, msg.payload)))
      ),
    []
  );

  return { fleet, status };
}
