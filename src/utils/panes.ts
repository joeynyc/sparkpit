import type { NodeId } from "../../shared/types";

export interface Panes {
  open: NodeId[];
  /** The open terminals a broadcast line goes to. */
  recipients: NodeId[];
}

/** The first visit: the node whose SSH button led here, or else every node of a small fleet. */
export function firstPanes(nodeIds: NodeId[], requested?: NodeId): Panes {
  if (requested !== undefined) return arrive({ open: [], recipients: [] }, requested);
  const open = nodeIds.length <= 2 ? nodeIds : [];
  return { open, recipients: open };
}

/** A node's SSH button singles that node out and leaves the other terminals open; the nav singles out none. */
export function arrive({ open }: Panes, requested?: NodeId): Panes {
  if (requested === undefined) return { open, recipients: open };
  return { open: open.includes(requested) ? open : [...open, requested], recipients: [requested] };
}

/** Changes one terminal only: the ones that were left out of the broadcast stay out. */
export function togglePane({ open, recipients }: Panes, id: NodeId): Panes {
  if (!open.includes(id)) return { open: [...open, id], recipients: [...recipients, id] };
  return { open: open.filter((openId) => openId !== id), recipients: recipients.filter((openId) => openId !== id) };
}
