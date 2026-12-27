/** Runs the real build script in a throwaway project whose `vite` is a small stand-in. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Like Vite: a failing build leaves dist alone, a successful one empties it first.
const FAKE_VITE = `#!/bin/sh
echo "$@" >> builds.log
[ "$FAKE_VITE" = fail ] && exit 1
rm -rf dist && mkdir -p dist/assets
cat src/*.ts > dist/assets/app.js
[ "$FAKE_VITE" = interrupt ] && kill -9 $$
echo page > dist/index.html
`;

let root: string;
const file = (name: string) => path.join(root, name);
const write = (name: string, content: string) => {
  mkdirSync(path.dirname(file(name)), { recursive: true });
  writeFileSync(file(name), content);
};

function build(args: string[] = [], env: Record<string, string> = {}): { built: boolean; exitCode: number } {
  rmSync(file("builds.log"), { force: true });
  const { exitCode } = Bun.spawnSync([process.execPath, "scripts/build.ts", ...args], {
    cwd: root,
    env: { PATH: process.env.PATH, NODE_ENV: "production", ...env },
    stdio: ["ignore", "ignore", "ignore"],
  });
  return { built: existsSync(file("builds.log")), exitCode };
}
const start = (env?: Record<string, string>) => build(["--if-changed"], env);
const BUILT = { built: true, exitCode: 0 };
const SKIPPED = { built: false, exitCode: 0 };

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "sparkpit-build-"));
  mkdirSync(file("scripts"));
  copyFileSync(path.join(import.meta.dir, "build.ts"), file("scripts/build.ts"));
  write("package.json", "{}");
  write("bun.lock", "lock 1");
  write("index.html", "page");
  write("src/a.ts", "a");
  write("src/b.ts", "b");
  write("shared/c.ts", "c");
  write("node_modules/react/package.json", '{"version":"1"}');
  write("node_modules/@scope/lib/package.json", '{"version":"1"}');
  write("node_modules/.bin/vite", FAKE_VITE);
  chmodSync(file("node_modules/.bin/vite"), 0o755);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("the first start builds and later starts reuse that build, whatever the file times say", () => {
  expect(start()).toEqual(BUILT);
  expect(start()).toEqual(SKIPPED);
  utimesSync(file("src/a.ts"), new Date(), new Date());
  write("README.md", "not part of the client");
  expect(start()).toEqual(SKIPPED);
});

test("a plain build always runs, and the next start reuses it", () => {
  expect(build()).toEqual(BUILT);
  expect(build()).toEqual(BUILT);
  expect(start()).toEqual(SKIPPED);
});

for (const args of [
  ["--minify", "false"],
  ["--if-changed", "--minify", "false"],
  ["--minify", "false", "--if-changed"],
]) {
  test(`build ${args.join(" ")} bypasses the default cache in both directions`, () => {
    expect(start()).toEqual(BUILT);
    expect(build(args)).toEqual(BUILT);
    expect(readFileSync(file("builds.log"), "utf8")).toBe("build --minify false\n");
    expect(start()).toEqual(BUILT);
  });
}

const changes: [string, () => void][] = [
  ["an edited source file", () => write("src/a.ts", "A")],
  ["an edited shared file", () => write("shared/c.ts", "C")],
  ["a new source file", () => write("src/deep/new.ts", "new")],
  ["a deleted source file", () => rmSync(file("src/b.ts"))],
  ["a renamed source file", () => renameSync(file("src/b.ts"), file("src/z.ts"))],
  ["a changed lockfile", () => write("bun.lock", "lock 2")],
  ["a newly installed package version", () => write("node_modules/react/package.json", '{"version":"2"}')],
  ["a new scoped package version", () => write("node_modules/@scope/lib/package.json", '{"version":"2"}')],
  ["a new Vite config", () => write("vite.config.ts", "export default {}")],
  ["a new env file", () => write(".env.production", "VITE_X=1")],
  ["a deleted built asset", () => rmSync(file("dist/assets/app.js"))],
  ["a truncated built asset", () => write("dist/assets/app.js", "")],
  ["a deleted dist folder", () => rmSync(file("dist"), { recursive: true })],
];
test.each(changes)("%s causes one rebuild", (_name, change) => {
  start();
  change();
  expect(start()).toEqual(BUILT);
  expect(start()).toEqual(SKIPPED);
});

test("a different NODE_ENV causes a rebuild", () => {
  start();
  expect(start({ NODE_ENV: "development" })).toEqual(BUILT);
});

test.each(["fail", "interrupt"])("a build that ends early (%s) stops the start and is retried", (FAKE_VITE) => {
  start();
  const before = readFileSync(file("src/a.ts"), "utf8");
  write("src/a.ts", "A");
  expect(start({ FAKE_VITE })).toEqual({ built: true, exitCode: 1 });
  expect(start({ FAKE_VITE })).toEqual({ built: true, exitCode: 1 });
  write("src/a.ts", before);
  expect(start()).toEqual(BUILT);
  expect(readFileSync(file("dist/assets/app.js"), "utf8")).toBe("ab");
});
