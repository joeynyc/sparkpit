import { expect, test } from "bun:test";
import type { ExecResult } from "../../shared/types";
import { RefusedError } from "../api";
import { actionProblem, outputText, requestProblem } from "./outcome";

const result = (changes: Partial<ExecResult>): ExecResult => ({
  nodeId: "a",
  sshHost: "host-a",
  exitCode: 0,
  stdout: "",
  stderr: "",
  durationMs: 7,
  truncated: false,
  timedOut: false,
  ...changes,
});

test("logs and scans that were cut off say so, with or without output", () => {
  const empty = "(no log output)";
  expect(outputText("", result({}), empty)).toBe(empty);
  expect(outputText("line", result({}), empty)).toBe("line");
  // A container that does not exist: docker's own answer, and all of it.
  expect(outputText("No such container", result({ exitCode: 1 }), empty)).toBe("No such container");

  expect(outputText("", result({ exitCode: 124, timedOut: true }), empty)).toBe("[incomplete: TIMED OUT]");
  expect(outputText("line", result({ exitCode: 255, outcome: "unknown" }), empty)).toBe(
    "line\n\n[incomplete: OUTCOME UNKNOWN · SSH EXIT 255]"
  );
  // What a server from before `outcome` sends for a scan.
  expect(outputText("line", { timedOut: true }, empty)).toBe("line\n\n[incomplete: TIMED OUT]");
});

test("an action is only called failed when docker or the server said so", () => {
  const action = "docker restart web on SPARK-01";
  expect(actionProblem(action, result({ stdout: "web\n" }))).toBeNull();
  expect(actionProblem(action, result({ exitCode: 1, stdout: "No such container\n" }))).toBe(
    `${action} failed: No such container`
  );
  expect(
    actionProblem(action, result({ exitCode: 255, outcome: "unknown", stderr: "Connection closed by remote host.\n" }))
  ).toBe(`${action} may or may not have happened: OUTCOME UNKNOWN · SSH EXIT 255 · Connection closed by remote host.`);
  // The deadline stops the docker client, not what it already asked the daemon to do.
  expect(actionProblem(action, result({ exitCode: 124, timedOut: true }))).toBe(
    `${action} may or may not have happened: TIMED OUT`
  );

  expect(requestProblem(action, new RefusedError("SPARK-01 already has 4 commands running"))).toBe(
    `${action} failed: SPARK-01 already has 4 commands running`
  );
  expect(requestProblem(action, new TypeError("Failed to fetch"))).toBe(
    `${action} may or may not have happened: Failed to fetch`
  );
});
