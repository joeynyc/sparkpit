import type { ExecResult, NodeId } from "../shared/types";
import { errorMessage, postJson } from "./api";

export type ContainerAction = "start" | "stop" | "restart";

/** The server runs at most 4 commands per Spark at once; one stays free for logs and scans. */
const MAX_PER_NODE = 3;
/** Browsers open 6 connections to a server and silently hold back further requests; 2 stay free for the rest. */
const MAX_TOTAL = 4;

interface ActionsState {
  /** Names of the containers with an action in progress, per node. A node's list changes only with its own actions. */
  running: Record<NodeId, readonly string[]>;
  /** The latest failure of each container, until it is dismissed or an action on that container succeeds. */
  failures: Record<string, string>;
}

/** Whether no further action may start on the node. Nothing is queued: a click acts at once or not at all. */
export function atLimit(running: ActionsState["running"], nodeId: NodeId): boolean {
  const total = Object.values(running).reduce((sum, names) => sum + names.length, 0);
  return total >= MAX_TOTAL || (running[nodeId]?.length ?? 0) >= MAX_PER_NODE;
}

/** Actions in progress and their failures. Outlives the Workloads tab, so leaving it cannot unlock a container. */
export class ContainerActions {
  private state: ActionsState = { running: {}, failures: {} };
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getState = () => this.state;

  readonly run = async (nodeId: NodeId, label: string, name: string, action: ContainerAction): Promise<void> => {
    const before = this.state.running;
    const names = before[nodeId] ?? [];
    if (names.includes(name) || atLimit(before, nodeId)) return;
    this.update({ running: { ...before, [nodeId]: [...names, name] } });

    let problem: string | null;
    try {
      const res = await postJson<ExecResult>("/api/containers/action", { nodeId, name, action });
      // docker reports failures on stdout here (stderr is merged) with a non-zero exit.
      problem = res.exitCode === 0 ? null : res.stdout.trim() || `exit ${res.exitCode}`;
    } catch (err) {
      problem = errorMessage(err);
    }

    const key = `${nodeId}/${name}`;
    const { [key]: _, ...failures } = this.state.failures;
    if (problem !== null) failures[key] = `docker ${action} ${name} on ${label} failed: ${problem}`;
    const { running } = this.state;
    this.update({ failures, running: { ...running, [nodeId]: running[nodeId].filter((other) => other !== name) } });
  };

  readonly dismiss = (key: string): void => {
    const { [key]: _, ...failures } = this.state.failures;
    this.update({ failures });
  };

  private update(changes: Partial<ActionsState>): void {
    this.state = { ...this.state, ...changes };
    for (const listener of this.listeners) listener();
  }
}
