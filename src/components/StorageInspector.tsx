import { HardDrive, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { NodeId, NodeSnapshot } from "../../shared/types";
import { errorMessage, scanStorage } from "../api";
import { outputText } from "../utils/outcome";

interface StorageScan {
  nodeId: NodeId;
  output: string;
  /** Nothing has arrived yet. */
  pending: boolean;
}

export function useStorageScan() {
  const [scan, setScan] = useState<StorageScan | null>(null);
  const latest = useRef<AbortController>(undefined);

  const inspect = async (nodeId: NodeId) => {
    // A later scan or CLOSE ends the one before.
    latest.current?.abort();
    const request = new AbortController();
    latest.current = request;
    // A browser may keep a page that was left, and its connections, for the Back button.
    const leave = () => request.abort(new Error("the page was left"));
    window.addEventListener("pagehide", leave, { signal: request.signal });
    const show = (output: string) => {
      if (latest.current === request) setScan({ nodeId, output, pending: false });
    };
    setScan({ nodeId, output: "Scanning home directories and Docker disk usage over SSH…", pending: true });
    let found = "";
    try {
      for await (const report of scanStorage(nodeId, request)) {
        found = report.output;
        show(report.running ? `${found}\n\n[still scanning…]` : outputText(found, report, "(no output)"));
      }
    } catch (err) {
      show(`${found ? `${found}\n\n` : ""}Scan failed: ${errorMessage(err)}`);
    }
  };

  const close = () => {
    latest.current?.abort();
    latest.current = undefined;
    setScan(null);
  };

  return { scan, inspect, close };
}

interface StorageInspectorProps {
  scan: StorageScan;
  node: NodeSnapshot;
  onClose: () => void;
}

export function StorageInspector({ scan, node, onClose }: StorageInspectorProps) {
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (scan.pending) panel.current?.scrollIntoView({ block: "center" });
  }, [scan]);

  return (
    <div className="panel" ref={panel} style={{ borderColor: "var(--amber)" }}>
      <div className="panel-header">
        <div className="panel-title">
          <HardDrive size={14} color="var(--amber)" />
          STORAGE INSPECTOR · {node.label} ({node.id})
        </div>
        <button type="button" className="btn btn-sm" onClick={onClose}>
          <X size={11} /> CLOSE
        </button>
      </div>
      <div className="panel-body">
        <pre className="log-pre">{scan.output}</pre>
      </div>
    </div>
  );
}
