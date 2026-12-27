import os from "node:os";
import path from "node:path";
import { resolveRoster } from "./roster";
import { loadSettings } from "./settings";

const settings = loadSettings();
export const SERVER_PORT = settings.port;
/**
 * Outside the project, so Git cannot pick it up and the Vite dev server cannot serve it. One per
 * port, so servers running side by side do not share it.
 */
export const HISTORY_FILE = path.join(
  process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"),
  "sparkpit",
  `history-${SERVER_PORT}.json`
);
export const NODES = resolveRoster(settings.nodes, process.env);
export const NODE_IDS: readonly string[] = Object.keys(NODES);
