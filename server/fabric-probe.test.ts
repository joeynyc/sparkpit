import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { InterfaceRole } from "../shared/types";
import { planProbe, probeCommand, ProbeError, probeResult } from "./fabric-probe";

const iface = (name: string, role: InterfaceRole, ip: string, subnet: string) => ({ name, role, ip, subnet });
const nodes = {
  "spark-2": { connected: true, interfaces: [
    iface("eth0", "lan", "198.51.100.10", "198.51.100.0/24"),
    iface("enp1s0f0np0", "fabric", "192.0.2.1", "192.0.2.0/30"),
    iface("enp1s0f1np1", "fabric", "192.0.2.5", "192.0.2.4/30"),
    iface("enp2s0f0np0", "fabric", "192.0.2.13", "192.0.2.12/30"),
  ] },
  "spark-7": { connected: true, interfaces: [
    iface("rocep9s0", "fabric", "192.0.2.9", "192.0.2.8/30"),
    iface("rocep7s0", "fabric", "192.0.2.14", "192.0.2.12/30"),
    iface("rocep8s0", "fabric", "192.0.2.2", "192.0.2.0/30"),
    iface("enP7s7", "lan", "203.0.113.20", "203.0.113.0/24"),
  ] },
};
const summary = (sent: number, received: number) =>
  `${sent} packets transmitted, ${received} received, ${Math.round((1 - received / sent) * 100)}% packet loss, time 699ms`;
const rtt = (avg: string) => `rtt min/avg/max/mdev = 0.101/${avg}/1.200/0.199 ms`;

describe("directed probes", () => {
  test("plans one path per shared fabric subnet across differing interface names, plus a routed LAN path", () => {
    const forward = planProbe(nodes, "spark-2", "spark-7");
    expect(forward.paths).toEqual([
      { kind: "fabric", subnet: "192.0.2.0/30", sourceIface: "enp1s0f0np0", targetIface: "rocep8s0",
        sourceIp: "192.0.2.1", targetIp: "192.0.2.2" },
      { kind: "fabric", subnet: "192.0.2.12/30", sourceIface: "enp2s0f0np0", targetIface: "rocep7s0",
        sourceIp: "192.0.2.13", targetIp: "192.0.2.14" },
      { kind: "lan", subnet: "198.51.100.0/24", sourceIface: "eth0", targetIface: "enP7s7",
        sourceIp: "198.51.100.10", targetIp: "203.0.113.20" },
    ]);
    const reverse = planProbe(nodes, "spark-7", "spark-2");
    expect(reverse.paths.map((p) => [p.kind, p.sourceIface, p.targetIface, p.subnet])).toEqual([
      ["fabric", "rocep7s0", "enp2s0f0np0", "192.0.2.12/30"],
      ["fabric", "rocep8s0", "enp1s0f0np0", "192.0.2.0/30"],
      ["lan", "enP7s7", "eth0", "203.0.113.0/24"],
    ]);
  });

  test("rejects self, missing, unknown, non-string, inherited and offline endpoints", () => {
    for (const [source, target] of [
      ["spark-2", "spark-2"], ["spark-0", "spark-7"], ["spark-2", undefined],
      [null, "spark-7"], ["spark-2", ["spark-7"]], ["constructor", "spark-2"],
    ]) expect(() => planProbe(nodes, source, target)).toThrow("different configured nodes");
    const offline = { ...nodes, "spark-7": { ...nodes["spark-7"], connected: false } };
    expect(() => planProbe(offline, "spark-2", "spark-7")).toThrow("online");
    expect(() => planProbe(offline, "spark-7", "spark-2")).toThrow("online");
  });

  test("does not ping missing, duplicate, malformed, or mismatched fabric addresses", () => {
    for (const [source, target, subnet] of [
      ["192.0.2.1", "192.0.2.2", ""], ["192.0.2.1", "192.0.2.2", "not a CIDR"],
      ["192.0.2.1", "192.0.2.1", "192.0.2.0/30"], ["192.0.2.1", "192.0.2.5", "192.0.2.0/30"],
      ["192.0.2.256", "192.0.2.2", "192.0.2.0/30"], ["192.0.2.1", "-not-an-address", "192.0.2.0/30"],
    ]) {
      const { paths } = planProbe({
        a: { connected: true, interfaces: [iface("x0", "fabric", source, subnet)] },
        b: { connected: true, interfaces: [iface("y0", "fabric", target, subnet)] },
      }, "a", "b");
      expect(paths).toEqual([]);
      expect(probeCommand(paths)).toBe("");
      expect(probeResult("a", "b", paths, "")).toMatchObject({ source: "a", target: "b", paths: [] });
    }
    // A LAN address never stands in for a fabric peer, even on the same subnet.
    expect(planProbe({
      a: { connected: true, interfaces: [iface("x0", "fabric", "192.0.2.1", "192.0.2.0/30")] },
      b: { connected: true, interfaces: [iface("y0", "lan", "192.0.2.2", "192.0.2.0/30")] },
    }, "a", "b").paths).toEqual([]);
  });

  test("reports each path separately: measured, total loss, and unparsable", () => {
    const { source, target, paths } = planProbe(nodes, "spark-2", "spark-7");
    const output = [
      "===0===", "PING 192.0.2.2 (192.0.2.2) from 192.0.2.1 : 56(84) bytes of data.", "",
      "--- 192.0.2.2 ping statistics ---", summary(4, 0), "",
      "===1===", "ping: bind: Cannot assign requested address",
      "===2===", summary(3, 3), rtt("1.1404"),
    ].join("\n");
    const result = probeResult(source, target, paths, output);
    expect(result).toMatchObject({ source, target });
    expect(result.ts).toBeGreaterThan(0);
    expect(result.paths).toEqual([
      { kind: "fabric", subnet: "192.0.2.0/30", sourceIface: "enp1s0f0np0", targetIface: "rocep8s0", rttMs: null, lossPct: 100 },
      { kind: "fabric", subnet: "192.0.2.12/30", sourceIface: "enp2s0f0np0", targetIface: "rocep7s0", rttMs: null, lossPct: null },
      { kind: "lan", subnet: "198.51.100.0/24", sourceIface: "eth0", targetIface: "enP7s7", rttMs: 1.14, lossPct: 0 },
    ]);
  });

  test("averages the packets of a path and keeps loss as a share of those sent", () => {
    const { source, target, paths } = planProbe(nodes, "spark-2", "spark-7");
    const output = [
      "===2===", summary(1, 1), rtt("0.300"), "===0===", summary(1, 1), rtt("0.100"),
      "===2===", summary(1, 0), "===0===", summary(1, 1), rtt("0.201"), "===2===", summary(1, 1), rtt("0.500"), "",
    ].join("\n");
    const result = probeResult(source, target, paths, output);
    expect(result.paths.map((p) => [p.rttMs, p.lossPct])).toEqual([[0.151, 0], [null, null], [0.4, 33.3333]]);
  });

  test("handles CRLF output, partial loss, and sections missing from truncated output", () => {
    const { source, target, paths } = planProbe(nodes, "spark-2", "spark-7");
    const result = probeResult(source, target, paths, ["===0===", summary(4, 3), rtt("0.250"), ""].join("\r\n"));
    expect(result.paths.map((p) => [p.rttMs, p.lossPct])).toEqual([[0.25, 25], [null, null], [null, null]]);
  });

  test("throws 502 only when no section is parsable", () => {
    const { source, target, paths } = planProbe(nodes, "spark-2", "spark-7");
    for (const output of ["", "===0===\nping: not found\n===1===\nping: not found\n===2===\nping: not found"]) {
      let error: unknown;
      try {
        probeResult(source, target, paths, output);
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(ProbeError);
      expect((error as ProbeError).status).toBe(502);
    }
  });
});

/**
 * Stands in for iputils ping and sends nothing. It accepts only a lone packet with the full wait and no `-i`, which
 * old versions refuse below 0.2 s. Targets: .2 answers, .6 never does, .10 loses its first packet, .14 cannot bind.
 * Lines leave one at a time, so unguarded output from parallel paths would mix.
 */
const FAKE_PING = `#!/bin/bash
echo "$*" >> "$FAKE_DIR/calls"
[ "$1 $2 $4 $5 $6 $7 $#" = "-n -I -c 1 -W 1 8" ] || { echo "ping: unexpected arguments: $*"; exit 2; }
case $8 in
  *.14) echo "ping: bind: Cannot assign requested address" >&2; exit 2;;
  *.6) lost=1;;
  *.10) mkdir "$FAKE_DIR/first" 2>/dev/null && lost=1;;
esac
echo "PING $8 ($8) from $3 : 56(84) bytes of data."
sleep 0.01
echo "--- $8 ping statistics ---"
sleep 0.01
[ "$lost" ] && { echo "1 packets transmitted, 0 received, 100% packet loss, time 0ms"; exit 1; }
echo "1 packets transmitted, 1 received, 0% packet loss, time 0ms"
sleep 0.01
echo "rtt min/avg/max/mdev = 0.4/0.4/0.4/0.000 ms"
`;

describe("probe command in a real shell", () => {
  async function run(octets: number[], lan: boolean) {
    const from = octets.map((n) => iface(`x${n}`, "fabric", `192.0.2.${n - 1}`, `192.0.2.${n - 2}/30`));
    const to = octets.map((n) => iface(`y${n}`, "fabric", `192.0.2.${n}`, `192.0.2.${n - 2}/30`));
    if (lan) {
      from.push(iface("lan0", "lan", "198.51.100.1", "198.51.100.0/24"));
      to.push(iface("lan1", "lan", "198.51.100.2", "198.51.100.0/24"));
    }
    const { paths } = planProbe(
      { a: { connected: true, interfaces: from }, b: { connected: true, interfaces: to } }, "a", "b"
    );
    const dir = mkdtempSync(path.join(tmpdir(), "sparkpit-probe-"));
    try {
      const fake = path.join(dir, "ping");
      writeFileSync(fake, FAKE_PING);
      chmodSync(fake, 0o755);
      const env = { PATH: `${dir}:/usr/bin:/bin`, FAKE_DIR: dir };
      // Never the real ping: the shell must resolve the name to the fake first.
      const shell = Bun.spawn(
        ["/bin/bash", "-c", `[ "$(command -v ping)" = "${fake}" ] || exit 9; ${probeCommand(paths)}`],
        { env, stdout: "pipe", stderr: "pipe" }
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(shell.stdout).text(), new Response(shell.stderr).text(), shell.exited,
      ]);
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
      const targets = readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n").map((call) => call.split(" ")[7]);
      return {
        packets: paths.map((p) => targets.filter((ip) => ip === p.targetIp).length),
        measured: () => probeResult("a", "b", paths, stdout).paths.map((p) => [p.kind, p.rttMs, p.lossPct]),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("measures healthy, dead, lossy and unusable paths together, in plan order", async () => {
    const { packets, measured } = await run([14, 10, 6, 2], true);
    expect(packets).toEqual([4, 4, 4, 4, 3]);
    expect(measured()).toEqual([
      ["fabric", null, null], ["fabric", 0.4, 25], ["fabric", null, 100], ["fabric", 0.4, 0], ["lan", 0.4, 0],
    ]);
  });

  test("handles a LAN path alone, every path dead, and pings that cannot run", async () => {
    const lan = await run([], true);
    expect(lan.packets).toEqual([3]);
    expect(lan.measured()).toEqual([["lan", 0.4, 0]]);
    expect((await run([6], false)).measured()).toEqual([["fabric", null, 100]]);
    expect((await run([14], false)).measured).toThrow("no usable measurement");
  });
});
