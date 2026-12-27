import { isIPv4 } from "node:net";
import type { FabricProbeResult, NetworkInterfaceMetric, NodeId, ProbePath } from "../shared/types";

/** Long enough that a healthy path answers one packet before the next leaves, as at ping's usual pace. */
const PACKET_SPACING_SEC = 0.02;

type Endpoint = Pick<NetworkInterfaceMetric, "name" | "role" | "ip" | "subnet">;

interface PlannedPath extends Pick<ProbePath, "kind" | "subnet" | "sourceIface" | "targetIface"> {
  sourceIp: string;
  targetIp: string;
}

export class ProbeError extends Error {
  constructor(readonly status: 400 | 409 | 502, message: string) {
    super(message);
  }
}

function networkNumber(ip: string, prefix: number): number {
  const address = ip.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
  return Math.floor(address / 2 ** (32 - prefix));
}

/** The agent reports IPv4 networks in canonical CIDR form. Interface names can differ per node. */
function onSameFabric(a: Endpoint, b: Endpoint): boolean {
  if (b.role !== "fabric" || !a.subnet || a.subnet !== b.subnet) return false;
  const cidr = /^([^/]+)\/(\d{1,2})$/.exec(a.subnet);
  if (!cidr || !isIPv4(cidr[1])) return false;
  const prefix = Number(cidr[2]);
  if (prefix > 32) return false;
  const network = networkNumber(cidr[1], prefix);
  return networkNumber(a.ip, prefix) === network && networkNumber(b.ip, prefix) === network;
}

/** Fabric paths in the source's interface order, then the LAN path. */
function selectProbePaths(source: readonly Endpoint[], target: readonly Endpoint[]): PlannedPath[] {
  const paths: PlannedPath[] = [];
  const lan = source.find((iface) => iface.role === "lan" && isIPv4(iface.ip));
  const sources = source.filter((iface) => iface.role === "fabric" && isIPv4(iface.ip));
  if (lan) sources.push(lan);
  for (const from of sources) {
    const to = target.find((peer) => isIPv4(peer.ip) && peer.ip !== from.ip && (
      from.role === "lan" ? peer.role === "lan" : onSameFabric(from, peer)
    ));
    if (!to) continue;
    paths.push({
      kind: from.role, subnet: from.subnet,
      sourceIface: from.name, targetIface: to.name,
      sourceIp: from.ip, targetIp: to.ip,
    });
  }
  return paths;
}

export function planProbe(
  nodes: Readonly<Record<NodeId, { connected: boolean; interfaces: readonly Endpoint[] }>>,
  source: unknown,
  target: unknown
) {
  if (typeof source !== "string" || !Object.hasOwn(nodes, source) ||
      typeof target !== "string" || !Object.hasOwn(nodes, target) || source === target) {
    throw new ProbeError(400, "Select two different configured nodes");
  }
  if (!nodes[source].connected || !nodes[target].connected) {
    throw new ProbeError(409, "Both nodes must be online to probe");
  }
  return { source, target, paths: selectProbePaths(nodes[source].interfaces, nodes[target].interfaces) };
}

/**
 * Starts one ping per packet, on every path at once. A single-packet ping always listens for the whole `-W`;
 * `-c 4` with a short `-i` would stop listening one interval after its last packet and report late replies as lost.
 * Each output is captured and printed by the external `printf`, in one write, so sections cannot mix.
 */
export function probeCommand(paths: readonly PlannedPath[]): string {
  if (!paths.length) return "";
  const rounds = [1, 2, 3, 4].map((packet) =>
    paths.map(({ kind, sourceIp, targetIp }, n) =>
      packet <= (kind === "lan" ? 3 : 4) ? `probe ${n} ${sourceIp} ${targetIp} & ` : ""
    ).join("")
  ).filter(Boolean);
  return 'probe() { r=$(LC_ALL=C ping -n -I $2 -c 1 -W 1 $3 2>&1); env printf "===%s===\\n%s\\n" $1 "$r"; }; ' +
    `${rounds.join(`sleep ${PACKET_SPACING_SEC}; `)}wait`;
}

function mean(values: readonly number[], decimals: number): number | null {
  if (!values.length) return null;
  return Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(decimals));
}

/**
 * Averages the sections of each path, one per packet. A path whose pings printed no summary is unmeasured
 * (nulls) so one dead interface does not hide the others; completed pings with no replies report 100% loss.
 */
export function probeResult(source: NodeId, target: NodeId, paths: readonly PlannedPath[], stdout: string): FabricProbeResult {
  let parsed = 0;
  const measured = paths.map(({ kind, subnet, sourceIface, targetIface }, n): ProbePath => {
    const losses: number[] = [];
    const rtts: number[] = [];
    for (const [, section] of stdout.matchAll(new RegExp(`===${n}===\\r?\\n([\\s\\S]*?)(?=\\n===\\d+===|$)`, "g"))) {
      const loss = section.match(/([0-9.]+)% packet loss/);
      const rtt = section.match(/rtt min\/avg\/max\/mdev = [0-9.]+\/([0-9.]+)\//);
      if (loss) losses.push(Number(loss[1]));
      if (loss && rtt) rtts.push(Number(rtt[1]));
    }
    if (losses.length) parsed++;
    return {
      kind, subnet, sourceIface, targetIface,
      rttMs: mean(rtts, 3),
      lossPct: mean(losses, 4),
    };
  });
  if (paths.length && !parsed) throw new ProbeError(502, `Ping failed on ${source}; no usable measurement`);
  return { source, target, ts: Date.now(), paths: measured };
}
