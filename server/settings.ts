import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface ConfigFile {
  port?: number;
  nodes?: unknown;
}

function loadConfigFile(): ConfigFile {
  const file = process.env.SPARKPIT_CONFIG !== undefined
    ? path.resolve(process.env.SPARKPIT_CONFIG)
    : fileURLToPath(new URL("../sparkpit.config.json", import.meta.url));
  if (!process.env.SPARKPIT_CONFIG && !fs.existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("expected a configuration object");
    }
    return parsed as ConfigFile;
  } catch (err) {
    // Falling back to defaults here would silently point at the wrong hosts.
    throw new Error(`Cannot read ${file}: ${err instanceof Error ? err.message : err}`);
  }
}

export function loadSettings() {
  const { nodes, port: configured } = loadConfigFile();
  const value = process.env.SPARKPIT_PORT || (configured ?? 7700);
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port "${value}"`);
  }
  return { nodes, port };
}
