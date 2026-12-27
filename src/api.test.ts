import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { EXEC_STREAM_TYPE, type ExecResult, type StorageReport } from "../shared/types";
import { execOnNodes, RefusedError, scanStorage } from "./api";

const result = (nodeId: string, stdout = "ok\n"): ExecResult => ({
  nodeId,
  sshHost: nodeId,
  exitCode: 0,
  stdout,
  stderr: "",
  durationMs: 1,
  truncated: false,
  timedOut: false,
});

let restoreFetch: (() => void) | undefined;

afterEach(() => restoreFetch?.());

function serverAnswers(res: Response): void {
  const spy = spyOn(globalThis, "fetch").mockResolvedValue(res);
  restoreFetch = () => spy.mockRestore();
}

/** Collects the batches; `error` is what ended them early, if anything did. */
async function run(): Promise<{ batches: ExecResult[][]; error?: unknown }> {
  const batches: ExecResult[][] = [];
  try {
    for await (const batch of execOnNodes(["a", "b"], "hostname")) batches.push(batch);
  } catch (error) {
    return { batches, error };
  }
  return { batches };
}

const streamed = (chunks: Uint8Array[], failure?: Error) =>
  new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk) controller.enqueue(chunk);
        else if (failure) controller.error(failure);
        else controller.close();
      },
    }),
    { headers: { "Content-Type": EXEC_STREAM_TYPE } }
  );

const lines = (...results: ExecResult[]) =>
  new TextEncoder().encode(results.map((r) => `${JSON.stringify(r)}\n`).join(""));

test("results survive any chunk boundary, including inside a character", async () => {
  const sent = [result("a", "température 48 °C\nsecond line\n"), result("b")];
  const bytes = lines(...sent);
  for (const size of [1, 7, bytes.length]) {
    const chunks: Uint8Array[] = [];
    for (let at = 0; at < bytes.length; at += size) chunks.push(bytes.slice(at, at + size));
    serverAnswers(streamed(chunks));
    const { batches, error } = await run();
    expect(error).toBeUndefined();
    expect(batches.flat()).toEqual(sent);
  }
});

test("a connection lost mid-stream keeps the results that arrived and is not a refusal", async () => {
  const [a, b] = [lines(result("a")), lines(result("b"))];
  serverAnswers(streamed([a, b.slice(0, 20)], new TypeError("network error")));
  const { batches, error } = await run();
  expect(batches).toEqual([[result("a")]]);
  expect(error).toBeInstanceOf(TypeError);
  expect(error).not.toBeInstanceOf(RefusedError);
});

test("a server from before streaming answers with one JSON body", async () => {
  serverAnswers(Response.json({ command: "hostname", results: [result("a"), result("b")] }));
  expect(await run()).toEqual({ batches: [[result("a"), result("b")]] });
});

test("a line that is not a result is skipped without losing the others", async () => {
  const text = (value: string) => new TextEncoder().encode(value);
  const cutLine = lines(result("b")).slice(0, 30);
  // Garbage between good lines in one chunk, then a last line that was never finished.
  serverAnswers(streamed([lines(result("a")), text('{"nodeId":"b",\nnull\n{}\n[1]\n\n'), lines(result("c")), cutLine]));
  const { batches, error } = await run();
  expect(error).toBeUndefined();
  expect(batches.flat()).toEqual([result("a"), result("c")]);
});

test("only a status sent before any command starts counts as a refusal", async () => {
  for (const status of [400, 401, 403, 413]) {
    serverAnswers(Response.json({ error: "command required" }, { status }));
    const { batches, error } = await run();
    expect(batches).toEqual([]);
    expect(error).toBeInstanceOf(RefusedError);
    expect((error as Error).message).toBe("command required");
    restoreFetch?.();
  }
  // A server from before streaming sent 429 after starting the command on the nodes that were free.
  for (const res of [
    Response.json({ error: "SPARK-01 already has 4 commands running" }, { status: 429 }),
    Response.json({ error: "internal error" }, { status: 500 }),
    new Response("Bad gateway", { status: 502 }),
  ]) {
    serverAnswers(res);
    const { batches, error } = await run();
    expect(batches).toEqual([]);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RefusedError);
    restoreFetch?.();
  }
});

test("a server that goes silent without closing the connection is given up on", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      new Response(new ReadableStream({ start: (controller) => controller.enqueue(lines(result("a"))) }), {
        headers: { "Content-Type": EXEC_STREAM_TYPE },
      }),
  });
  const realFetch = globalThis.fetch;
  const spy = spyOn(globalThis, "fetch").mockImplementation(((url: string, init?: RequestInit) =>
    realFetch(new URL(url, server.url), init)) as typeof fetch);
  restoreFetch = () => spy.mockRestore();
  jest.useFakeTimers();
  try {
    const stream = execOnNodes(["a", "b"], "hostname");
    expect((await stream.next()).value).toEqual([result("a")]);
    const waiting = stream.next().then(() => undefined, (err: unknown) => err);
    // As long as a node may take, then past the limit.
    jest.advanceTimersByTime(45_000);
    expect(await Promise.race([waiting, Promise.resolve("still waiting")])).toBe("still waiting");
    jest.advanceTimersByTime(10_000);
    const error = await waiting;
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RefusedError);
    expect((error as Error).message).toBe("the server was silent for 55 s");
  } finally {
    jest.useRealTimers();
    server.stop(true);
  }
});

async function scan(): Promise<{ reports: StorageReport[]; error?: unknown }> {
  const reports: StorageReport[] = [];
  try {
    for await (const report of scanStorage("a", new AbortController())) reports.push(report);
  } catch (error) {
    return { reports, error };
  }
  return { reports };
}

test("a disk scan that is cut off keeps what was found and does not pass for a finished one", async () => {
  const found = new TextEncoder().encode(`${JSON.stringify({ running: true, output: "5G\t/home" })}\n{"output":"9`);
  // A connection can end with an error, or as if all had been said.
  for (const failure of [new TypeError("network error"), undefined]) {
    serverAnswers(streamed([found], failure));
    const { reports, error } = await scan();
    expect(reports).toEqual([{ running: true, output: "5G\t/home" }]);
    expect(error).toBeInstanceOf(Error);
    restoreFetch?.();
  }
});

test("a disk scan takes a single JSON answer, and the server's reason for refusing", async () => {
  serverAnswers(Response.json({ output: "9G\t/home", timedOut: false }));
  expect(await scan()).toEqual({ reports: [{ output: "9G\t/home", timedOut: false }] });
  restoreFetch?.();
  serverAnswers(Response.json({ error: "SPARK-01 already has 4 commands running" }, { status: 429 }));
  const { reports, error } = await scan();
  expect(reports).toEqual([]);
  expect((error as Error).message).toContain("already has 4 commands");
});
