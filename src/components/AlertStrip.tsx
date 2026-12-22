import { AlertTriangle } from "lucide-react";
import type { AlertItem, NodeId } from "../../shared/types";

interface AlertStripProps {
  alerts: AlertItem[];
  onInspectStorage: (nodeId: NodeId) => void;
}

export function AlertStrip({ alerts, onInspectStorage }: AlertStripProps) {
  if (alerts.length === 0) return null;
  return (
    <div className="alert-strip">
      {alerts.map((a) => (
        <div key={a.id} className={`alert-chip ${a.severity}`}>
          <div className="alert-chip-left">
            <AlertTriangle size={15} color={a.severity === "critical" ? "#f87171" : "#fbbf24"} />
            <div>
              <div className="display alert-title">{a.title}</div>
              <div className="mono alert-detail">{a.detail}</div>
            </div>
          </div>
          <div className="alert-actions">
            {a.kind === "disk" && (
              <button type="button" className="btn btn-sm" onClick={() => onInspectStorage(a.nodeId)}>
                ANALYZE DISK
              </button>
            )}
            <span className="alert-metric">{a.metric}</span>
          </div>
        </div>
      ))}
    </div>
  );
}
