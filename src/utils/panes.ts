import type { NodeId } from "../../shared/types";

export interface Panes {
  open: NodeId[];
  /** The open terminals a broadcast line goes to. */
  recipients: NodeId[];
}

/** What a visit starts with: the node whose SSH button led here, or else every node of a small fleet. */
function startingNodes(nodeIds: NodeId[], requested?: NodeId): NodeId[] {
  if (requested !== undefined) return nodeIds.filter((id) => id === requested);
  return nodeIds.length <= 2 ? nodeIds : [];
}

export function firstPanes(nodeIds: NodeId[], requested?: NodeId): Panes {
  const open = startingNodes(nodeIds, requested);
  return { open, recipients: open };
}

/**
 * Coming back keeps every terminal open, but a broadcast reaches at most the nodes a first visit
 * would start with. Terminals left open earlier take part again only when the user says so.
 */
export function returnToPanes({ open }: Panes, nodeIds: NodeId[], requested?: NodeId): Panes {
  const recipients = startingNodes(nodeIds, requested);
  if (requested === undefined) return { open, recipients: recipients.filter((id) => open.includes(id)) };
  return { open: [...open, ...recipients.filter((id) => !open.includes(id))], recipients };
}

/** Changes one terminal only: the ones that were left out of the broadcast stay out. */
export function togglePane({ open, recipients }: Panes, id: NodeId): Panes {
  if (!open.includes(id)) return { open: [...open, id], recipients: [...recipients, id] };
  return { open: open.filter((openId) => openId !== id), recipients: recipients.filter((openId) => openId !== id) };
}

export function includeAllOpen({ open }: Panes): Panes {
  return { open, recipients: open };
}
