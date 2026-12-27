import { RotateCw } from "lucide-react";
import type { ExecResult, NodeId, NodeSnapshot } from "../../shared/types";
import { caveats } from "../utils/outcome";

interface ExecResultGridProps {
  nodes: Record<NodeId, NodeSnapshot>;
  /** The nodes the command was sent to, in fleet order. */
  sentTo: NodeId[];
  results: ExecResult[];
  /** More results may still arrive. */
  running: boolean;
}

function statusText(result: ExecResult): string {
  const notes = caveats(result);
  // An exit status is the command's own only without an `outcome`.
  if (!result.outcome) notes.unshift(`EXIT ${result.exitCode}`);
  if (result.outcome !== "not-run") notes.push(`${result.durationMs}ms`);
  return notes.join(" · ");
}

/** One box per target: its result, that it is still running, or that nobody knows whether it ran. */
export function ExecResultGrid({ nodes, sentTo, results, running }: ExecResultGridProps) {
  if (sentTo.length === 0) return null;
  return (
    <div className="fleet-grid">
      {sentTo.map((id) => {
        const r = results.find((result) => result.nodeId === id);
        const ok = r?.exitCode === 0 && caveats(r).length === 0;
        const color = !r || r.outcome === "unknown" ? "var(--amber)" : ok ? "var(--spark0)" : "var(--crimson)";
        return (
          <div key={id} className="telemetry-box">
            <div className="telemetry-box-head">
              <span className="telemetry-box-label" style={{ color: nodes[id].accent }}>
                {nodes[id].label} ({nodes[id].sshHost})
              </span>
              <span className="mono text-sm icon-label" style={{ color }}>
                {!r && running && <RotateCw size={11} aria-hidden="true" className="spin" />}
                {r ? statusText(r) : running ? "STILL RUNNING" : "OUTCOME UNKNOWN"}
              </span>
            </div>
            {r ? (
              <pre className="log-pre" style={{ maxHeight: 220 }}>
                {r.stdout || (!r.stderr && "(no output)")}
                {r.stdout && r.stderr ? "\n" : ""}
                {r.stderr}
              </pre>
            ) : (
              !running && (
                <pre className="log-pre">No result arrived. The command may have run, or may still be running.</pre>
              )
            )}
          </div>
        );
      })}
    </div>
  );
}
