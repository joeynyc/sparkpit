import type { ExecResult } from "../../shared/types";
import { errorMessage, RefusedError } from "../api";

/** The parts of a result that say how the command ended. A server from before `outcome` sends fewer. */
export type Ending = Partial<Pick<ExecResult, "exitCode" | "timedOut" | "truncated" | "outcome">>;

/** Why a result cannot be taken at face value; empty when the command ended by itself with all its output. */
export function caveats(result: Ending): string[] {
  const found: string[] = [];
  if (result.outcome === "not-run") found.push("NOT RUN");
  if (result.outcome === "unknown") found.push(`OUTCOME UNKNOWN · SSH EXIT ${result.exitCode}`);
  if (result.timedOut) found.push("TIMED OUT");
  if (result.truncated) found.push("OUTPUT TRUNCATED");
  return found;
}

/** The output to show. Output that was cut off never passes for all of it, or for none. */
export function outputText(output: string, result: Ending, whenEmpty: string): string {
  const notes = caveats(result);
  if (notes.length === 0) return output || whenEmpty;
  return `${output ? `${output}\n\n` : ""}[incomplete: ${notes.join(" · ")}]`;
}

/** What to say about an action that ended with `result`, or null when it succeeded. */
export function actionProblem(action: string, result: ExecResult): string | null {
  if (result.exitCode === 0) return null;
  // docker's own message is on stdout (stderr is merged there); stderr holds what ssh said.
  const reason = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
  const notes = caveats(result);
  if (notes.length === 0) return `${action} failed: ${reason || `exit ${result.exitCode}`}`;
  return `${action} may or may not have happened: ${[...notes, reason].filter(Boolean).join(" · ")}`;
}

/** The same for a request that got no result. Only a refusal proves that nothing happened. */
export function requestProblem(action: string, err: unknown): string {
  const verdict = err instanceof RefusedError ? "failed" : "may or may not have happened";
  return `${action} ${verdict}: ${errorMessage(err)}`;
}
