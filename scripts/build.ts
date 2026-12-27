/** Builds the web client into dist/. With --if-changed, keeps the existing build when it is still current. */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const STAMP = "dist/.build-fingerprint";
// Everything the client build reads. Installed package manifests cover a `bun install` run after a build.
const INPUTS = [
  "{src,shared,public}/**/*",
  "{index.html,package.json,bun.lock}",
  "{vite,postcss}.config.*",
  "tsconfig*.json",
  ".env*",
  "node_modules/*/package.json",
  "node_modules/@*/*/package.json",
];

function fingerprint(patterns: string[], seed = ""): string {
  const hash = new Bun.CryptoHasher("sha256").update(seed);
  for (const pattern of patterns) {
    const options = { cwd: ROOT, followSymlinks: true, dot: pattern.startsWith(".") };
    for (const file of [...new Bun.Glob(pattern).scanSync(options)].sort()) {
      const content = readFileSync(path.join(ROOT, file));
      hash.update(`${file}\0${content.length}\0`).update(content);
    }
  }
  return hash.digest("hex");
}

// Vite compiles these variables into the client.
const env = Object.entries(process.env).filter(([key]) => /^(NODE_ENV$|VITE_)/.test(key)).sort();
const inputs = fingerprint(INPUTS, JSON.stringify(env));
// Hashing the output as well catches deleted, damaged and half-written assets.
const stamp = () => `${inputs} ${fingerprint(["dist/**/*"])}\n`;

const args = process.argv.slice(2);
if (args[0] === "--if-changed") {
  const saved = Bun.file(path.join(ROOT, STAMP));
  if ((await saved.exists()) && (await saved.text()) === stamp()) process.exit(0);
  args.shift();
}

rmSync(path.join(ROOT, STAMP), { force: true });
const build = Bun.spawnSync([path.join(ROOT, "node_modules/.bin/vite"), "build", ...args], {
  cwd: ROOT,
  stdio: ["inherit", "inherit", "inherit"],
});
if (!build.success) process.exit(build.exitCode || 1);
// Extra Vite arguments can change the output, so such a build is never reused.
if (args.length === 0) writeFileSync(path.join(ROOT, STAMP), stamp());
