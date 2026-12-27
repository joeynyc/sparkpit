import { EXEC_STREAM_TYPE, type ExecResult, type NodeId } from "../shared/types";

/** The server refused the request before acting on it. */
export class RefusedError extends Error {}

// Everything else, such as a 5xx that may come from a proxy, leaves open whether the server acted.
const REFUSED_STATUSES = [400, 401, 403, 413, 429];

async function readJson<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || body === null) {
    const message = body?.error ?? `Request failed (${res.status} ${res.statusText})`;
    throw REFUSED_STATUSES.includes(res.status) ? new RefusedError(message) : new Error(message);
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

// The server may be silent for 45 s: up to 10 s holding a command after a wake, then its 35 s limit for any
// node. With a margin on top, a longer silence means that it is gone. Keep this below its idleTimeout. The browser
// may never be told: Vite's dev proxy, for one, keeps its side open when the server dies.
const MAX_SILENCE_MS = 55_000;

function parseResult(line: string): ExecResult | null {
  try {
    const result = JSON.parse(line) as Partial<ExecResult> | null;
    return typeof result?.nodeId === "string" && typeof result.exitCode === "number" ? (result as ExecResult) : null;
  } catch {
    return null;
  }
}

/**
 * Runs a command on the nodes and yields results as nodes finish, several at once when they arrive together.
 * Rejects with RefusedError when the command was started nowhere. However else it ends, a node
 * without a result may have run the command.
 */
export async function* execOnNodes(nodes: NodeId[], command: string): AsyncGenerator<ExecResult[]> {
  const silence = new AbortController();
  const giveUp = () => silence.abort(new Error(`the server was silent for ${MAX_SILENCE_MS / 1000} s`));
  let timer = setTimeout(giveUp, MAX_SILENCE_MS);
  try {
    const res = await fetch("/api/exec", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: EXEC_STREAM_TYPE },
      body: JSON.stringify({ nodes, command }),
      signal: silence.signal,
    });
    if (res.status === 429) {
      // Only from a server without streaming, which may have started the command on the nodes that were not busy.
      throw new Error(await readJson<string>(res).catch(errorMessage));
    }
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
      clearTimeout(timer);
      timer = setTimeout(giveUp, MAX_SILENCE_MS);
      const lines = decoder.decode(value, { stream: true }).split("\n");
      // A result can span many chunks: append to it, and parse only once its line is complete.
      lines[0] = partial + lines[0];
      partial = lines.pop() ?? "";
      const results = lines.map(parseResult).filter((result) => result !== null);
      if (results.length) yield results;
    }
  } catch (err) {
    // Chromium reports an aborted read in its own words instead of the reason.
    throw silence.signal.aborted ? silence.signal.reason : err;
  } finally {
    clearTimeout(timer);
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
