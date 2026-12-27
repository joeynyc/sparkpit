import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";

/** The collector reads its fleet and port at import time, before either suite starts it. */
async function loadCollector() {
  const inherited = Object.entries(process.env).filter(([key]) => /^(SPARK\d+_|SPARKPIT_)/.test(key));
  const dir = mkdtempSync(path.join(tmpdir(), "sparkpit-collector-"));
  try {
    const config = path.join(dir, "fleet.json");
    writeFileSync(config, JSON.stringify({ nodes: { "spark-0": { sshHost: "demo-spark-1" } } }));
    for (const [key] of inherited) delete process.env[key];
    process.env.SPARKPIT_CONFIG = config;
    return await import("./collector");
  } finally {
    delete process.env.SPARKPIT_CONFIG;
    for (const [key, value] of inherited) process.env[key] = value;
    rmSync(dir, { recursive: true, force: true });
  }
}

export const { FleetCollector } = await loadCollector();

/** Lets everything already delivered to the collector run to its end. */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await setImmediate();
}
