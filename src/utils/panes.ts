import type { NodeId } from "../../shared/types";

export interface Panes {
  open: NodeId[];
  /** The open terminals a broadcast line goes to. */
  recipients: NodeId[];
}

/** The first visit: the node whose SSH button led here, or else every node of a small fleet. */
export function firstPanes(nodeIds: NodeId[], requested?: NodeId): Panes {
  let open = nodeIds.length <= 2 ? nodeIds : [];
  if (requested !== undefined) open = nodeIds.filter((id) => id === requested);
  return { open, recipients: open };
}

/**
 * Leaving keeps the terminals but takes them out of the broadcast. They may hold a half-typed line
 * or a waiting prompt, which a broadcast line would complete, so only the user can put them back.
 */
export function leavePanes({ open }: Panes): Panes {
  return { open, recipients: [] };
}

/** Arriving by a node's SSH button opens its terminal. One that is open already stays as it was. */
export function arriveAtPanes(panes: Panes, requested?: NodeId): Panes {
  return requested === undefined || panes.open.includes(requested) ? panes : togglePane(panes, requested);
}

/** Changes one terminal only: the ones that were left out of the broadcast stay out. */
export function togglePane({ open, recipients }: Panes, id: NodeId): Panes {
  if (!open.includes(id)) return { open: [...open, id], recipients: [...recipients, id] };
  return { open: open.filter((openId) => openId !== id), recipients: recipients.filter((openId) => openId !== id) };
}

export function includeAllOpen({ open }: Panes): Panes {
  return { open, recipients: open };
}
