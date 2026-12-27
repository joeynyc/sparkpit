import type { ContainerInfo, ExecResult, NodeId } from "../shared/types";
import { MAX_SILENCE_MS, postJson } from "./api";
import { actionProblem, requestProblem } from "./utils/outcome";

export type ContainerAction = "start" | "stop" | "restart";
export type ContainerRef = Pick<ContainerInfo, "id" | "name">;

/**
 * On all Sparks together. Browsers open 6 connections to a server and silently hold back further requests, so this
 * leaves room for a command, a disk scan and logs. The server runs 4 commands per Spark, so one stays free there too.
 */
const MAX_RUNNING = 3;

interface ActionsState {
  /** The containers with an action in progress, per node. A node's list changes only with its own actions. */
  running: Record<NodeId, readonly ContainerRef[]>;
  /** The latest failure of each container, until it is dismissed or an action on that container succeeds. */
  failures: Record<string, string>;
}

/** Whether no further action may start. Nothing is queued: a click acts at once or not at all. */
export function atLimit(running: ActionsState["running"]): boolean {
  return Object.values(running).flat().length >= MAX_RUNNING;
}

/** Whether an action is in progress on the container. It may have been renamed, or replaced by one of the same name. */
export function isActing(acting: readonly ContainerRef[], { id, name }: ContainerRef): boolean {
  return acting.some((other) => other.id === id || other.name === name);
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

  readonly run = async (nodeId: NodeId, label: string, container: ContainerRef, action: ContainerAction): Promise<void> => {
    const { name } = container;
    const before = this.state.running;
    const acting = before[nodeId] ?? [];
    if (isActing(acting, container) || atLimit(before)) return;
    this.update({ running: { ...before, [nodeId]: [...acting, container] } });

    const what = `docker ${action} ${name} on ${label}`;
    const request = new AbortController();
    const giveUp = () => request.abort(new Error(`no result after ${MAX_SILENCE_MS / 1000} s`));
    const timer = setTimeout(giveUp, MAX_SILENCE_MS);
    let problem: string | null;
    try {
      const result = await postJson<ExecResult>("/api/containers/action", { nodeId, name, action }, request.signal);
      problem = actionProblem(what, result);
    } catch (err) {
      problem = requestProblem(what, request.signal.aborted ? request.signal.reason : err);
    } finally {
      clearTimeout(timer);
    }

    const key = `${nodeId}/${name}`;
    const { [key]: _, ...failures } = this.state.failures;
    if (problem !== null) failures[key] = problem;
    const { running } = this.state;
    this.update({ failures, running: { ...running, [nodeId]: running[nodeId].filter((other) => other !== container) } });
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
