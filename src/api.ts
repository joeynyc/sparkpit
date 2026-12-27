import { EXEC_STREAM_TYPE, type ExecResult, type NodeId } from "../shared/types";

/** The server answered and refused, as opposed to a connection that failed with the outcome unknown. */
export class RefusedError extends Error {}

async function readJson<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || body === null) {
    const message = body?.error ?? `Request failed (${res.status} ${res.statusText})`;
    throw res.ok ? new Error(message) : new RefusedError(message);
  }
  return body;
}

/** Calls the control plane and returns its JSON body; rejects with the server's error message. */
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  return readJson<T>(await fetch(path, init));
}

export function postJson<T>(path: string, payload: unknown): Promise<T> {
  return api<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

/**
 * Runs a command on the nodes and yields results as nodes finish, several at once when they arrive together.
 * Rejects with RefusedError when the command was started nowhere.
 */
export async function* execOnNodes(nodes: NodeId[], command: string): AsyncGenerator<ExecResult[]> {
  const res = await fetch("/api/exec", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: EXEC_STREAM_TYPE },
    body: JSON.stringify({ nodes, command }),
  });
  if (!res.body || res.headers.get("content-type") !== EXEC_STREAM_TYPE) {
    // An error, or a server from before streaming, which answers once with everything.
    yield (await readJson<{ results: ExecResult[] }>(res)).results;
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let partial = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    const lines = decoder.decode(value, { stream: true }).split("\n");
    // A result can span many chunks: append to it, and parse only once its line is complete.
    lines[0] = partial + lines[0];
    partial = lines.pop() ?? "";
    if (lines.length) yield lines.map((line) => JSON.parse(line) as ExecResult);
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
