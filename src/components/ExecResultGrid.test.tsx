import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ExecResult, NodeId, NodeSnapshot } from "../../shared/types";
import { ExecResultGrid } from "./ExecResultGrid";

const ids = ["a", "b", "c"];
const nodes = Object.fromEntries(
  ids.map((id) => [id, { id, label: id.toUpperCase(), sshHost: `host-${id}`, accent: "#fff" }])
) as Record<NodeId, NodeSnapshot>;

const result = (nodeId: string, changes: Partial<ExecResult> = {}): ExecResult => ({
  nodeId,
  sshHost: `host-${nodeId}`,
  exitCode: 0,
  stdout: "out\n",
  stderr: "",
  durationMs: 7,
  truncated: false,
  timedOut: false,
  ...changes,
});

/** The text of each node's box, in page order. */
function boxes(results: ExecResult[], running: boolean): string[] {
  const html = renderToStaticMarkup(<ExecResultGrid nodes={nodes} sentTo={ids} results={results} running={running} />);
  return html
    .split('<div class="telemetry-box">')
    .slice(1)
    .map((box) => box.replace(/<[^>]*>/g, "|"));
}

test("every target has a box in fleet order, whatever order the results came in", () => {
  const [a, b, c] = boxes([result("c"), result("a")], true);
  expect(a).toContain("A (host-a)");
  expect(a).toContain("EXIT 0 · 7ms");
  expect(b).toContain("B (host-b)");
  expect(b).toContain("STILL RUNNING");
  expect(c).toContain("C (host-c)");
});

test("a target without a result at the end may have run the command", () => {
  const [, b] = boxes([result("a"), result("c")], false);
  expect(b).toContain("OUTCOME UNKNOWN");
  expect(b).toContain("may have run");
  expect(b).not.toContain("NOT RUN");
  expect(b).not.toContain("STILL RUNNING");
});

test("ran and failed, never started, and unknown are told apart", () => {
  const [failed, busy, lost] = boxes(
    [
      result("a", { exitCode: 3 }),
      result("b", { exitCode: -1, outcome: "not-run", stdout: "", stderr: "B already has 4 commands running" }),
      result("c", { exitCode: 137, outcome: "unknown", timedOut: true, durationMs: 35_000 }),
    ],
    false
  );
  expect(failed).toContain("|EXIT 3 · 7ms|");
  expect(busy).toContain("|NOT RUN|");
  expect(busy).toContain("already has 4 commands running");
  expect(lost).toContain("|OUTCOME UNKNOWN · SSH EXIT 137 · 35000ms · TIMED OUT|");
  expect(lost).toContain("out\n");
});
