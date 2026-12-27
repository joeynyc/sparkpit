import { HardDrive, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { NodeId, NodeSnapshot } from "../../shared/types";
import { api, errorMessage } from "../api";
import { bringIntoView } from "./settled-clicks";

interface StorageScan {
  nodeId: NodeId;
  output: string;
  pending: boolean;
}

export function useStorageScan() {
  const [scan, setScan] = useState<StorageScan | null>(null);

  const inspect = async (nodeId: NodeId) => {
    const request = { nodeId, output: "Scanning home directories and Docker disk usage over SSH…", pending: true };
    setScan(request);
    let output: string;
    try {
      const res = await api<{ output: string; timedOut: boolean }>(`/api/storage/analyze?node=${nodeId}`);
      const note = res.timedOut ? "\n\n[scan timed out; results are partial]" : "";
      output = (res.output || "(no output)") + note;
    } catch (err) {
      output = `Scan failed: ${errorMessage(err)}`;
    }
    // A later scan or CLOSE supersedes this request.
    setScan((current) => current === request ? { nodeId, output, pending: false } : current);
  };

  return { scan, inspect, close: () => setScan(null) };
}

interface StorageInspectorProps {
  scan: StorageScan;
  node: NodeSnapshot;
  onClose: () => void;
}

export function StorageInspector({ scan, node, onClose }: StorageInspectorProps) {
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (scan.pending && panel.current) bringIntoView(panel.current, "center");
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
