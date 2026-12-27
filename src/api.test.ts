import { afterEach, expect, spyOn, test } from "bun:test";
import { EXEC_STREAM_TYPE, type ExecResult } from "../shared/types";
import { execOnNodes, RefusedError } from "./api";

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

test("an error status is a refusal with the server's message", async () => {
  serverAnswers(Response.json({ error: "SPARK-01 already has 4 commands running" }, { status: 429 }));
  const { batches, error } = await run();
  expect(batches).toEqual([]);
  expect(error).toBeInstanceOf(RefusedError);
  expect((error as Error).message).toBe("SPARK-01 already has 4 commands running");
});
