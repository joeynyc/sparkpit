import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { hasFinalList, STORAGE_SCAN, storageReport } from "./storage-scan";

const PLAIN_SCAN = [
  "echo '=== TOP HOME DIRECTORIES ==='",
  "du -h --max-depth=2 ~ 2>/dev/null | sort -hr | head -n 16",
  "echo '=== DOCKER DISK ==='",
  "docker system df 2>/dev/null || true",
].join("; ");
const TABLE = "TYPE      SIZE\nImages    84.6GB\n";

describe("the command on the node", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "sparkpit-scan-"));
    program("docker", `printf '${TABLE}'`);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function program(name: "du" | "docker", script: string): void {
    writeFileSync(path.join(dir, name), `#!/bin/sh\n${script}\n`);
    chmodSync(path.join(dir, name), 0o755);
  }

  // `du` and `docker` are always the stand-ins above.
  const start = (command: string) =>
    Bun.spawn(["bash", "-c", command], {
      env: { ...process.env, HOME: dir, PATH: `${dir}${path.delimiter}${process.env.PATH}` },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

  async function run(command: string) {
    const proc = start(command);
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).bytes(), new Response(proc.stderr).text()]);
    return { stdout: Buffer.from(stdout), stderr, exitCode: await proc.exited };
  }

  /** Makes `du` print this. */
  function finds(output: string | Buffer): void {
    writeFileSync(path.join(dir, "found"), output);
    program("du", `cat "${path.join(dir, "found")}"`);
  }

  test("prints byte for byte what the plain pipeline prints, whatever the names", async () => {
    const names = ["plain", "new\n99T\t/forged", "esc\x1b[31m\x07\r", "tab\tname", "x".repeat(255), "ü ♥", "docker: x", "=== DOCKER DISK ==="];
    const rows = [...names, ...names].map((name, i) => `${(i * 37) % 11}.5${"KMG"[i % 3]}\t/home/user/${name}\n`);
    finds(Buffer.concat([Buffer.from(rows.join("")), Buffer.from("512\t/home/user/bad\xff\xfe\n7G\t/home/user/\xc3\n9G\t/home/user\n", "latin1")]));
    const [plain, scan] = [await run(PLAIN_SCAN), await run(STORAGE_SCAN)];
    expect(scan.stdout.equals(plain.stdout)).toBe(true);
    expect(scan.exitCode).toBe(0);
    expect(scan.stdout.toString()).toEndWith(TABLE);
  });

  test("an empty home and a missing docker print what they did", async () => {
    finds("");
    program("docker", "exit 127");
    const [plain, scan] = [await run(PLAIN_SCAN), await run(STORAGE_SCAN)];
    expect(scan).toMatchObject({ exitCode: 0, stderr: "" });
    expect(scan.stdout.equals(plain.stdout)).toBe(true);
  });

  test("progress stays under the output cap with very many directories of the longest names", async () => {
    const name = "n".repeat(255);
    finds(Array.from({ length: 20_000 }, (_, i) => `${i % 1000}G\t/home/user/${name}/${name.slice(6)}${i}\n`).join(""));
    const [plain, scan] = [await run(PLAIN_SCAN), await run(STORAGE_SCAN)];
    expect(scan.stdout.equals(plain.stdout)).toBe(true);
    expect(scan.stderr.length).toBeGreaterThan(100 * 1024);
    expect(scan.stderr.length).toBeLessThan(256 * 1024);
  });

  test("says what it found while du is still running", async () => {
    const release = path.join(dir, "release");
    program("du", `printf '3.5G\\t/home/user/models\\n'; while [ ! -e "${release}" ]; do sleep 0.05; done`);
    const proc = start(STORAGE_SCAN);
    let stderr = "";
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) {
      stderr += decoder.decode(chunk, { stream: true });
      if (stderr.includes("Images") && stderr.includes("models")) writeFileSync(release, "");
    }
    expect(await new Response(proc.stdout).text()).toBe(
      `=== TOP HOME DIRECTORIES ===\n3.5G\t/home/user/models\n=== DOCKER DISK ===\n${TABLE}`
    );
  });
});

describe("storageReport", () => {
  const HEADER = "=== TOP HOME DIRECTORIES ===\n";
  const cut = "docker: TYPE SIZE\n1.5G\t/h/a\n900M\t/h/b\n2T\t/h/c\n12G\t/h/d\n5G\t/h/unfini";

  test("until du ends, it is the largest so far in order of size, and says so", () => {
    expect(storageReport(HEADER, cut)).toBe(
      "=== TOP HOME DIRECTORIES (SO FAR) ===\n2T\t/h/c\n12G\t/h/d\n1.5G\t/h/a\n900M\t/h/b\n=== DOCKER DISK ===\nTYPE SIZE"
    );
    expect(storageReport(HEADER, "1,5G\t/h/a\n1,7G\t/h/b\n")).toContain("1,7G\t/h/b\n1,5G\t/h/a\n=== DOCKER DISK ===");
    const many = Array.from({ length: 100 }, (_, i) => `${i + 1}M\t/h/${i}\n`).join("");
    expect(storageReport(HEADER, many).match(/\t/g)).toHaveLength(16);
  });

  test("a directory named like the Docker header does not end the progress report", () => {
    const partial = `${HEADER}2T\t/h/=== DOCKER DISK ===\n`;
    expect(hasFinalList(partial)).toBe(false);
    expect(storageReport(partial, cut)).toContain("2T\t/h/c\n12G\t/h/d");
  });

  test("once du has ended, it is the command's own report", () => {
    const done = `${HEADER}2T\t/h/c\n=== DOCKER DISK ===\n`;
    expect(storageReport(done, cut)).toBe(done);
    expect(hasFinalList(done)).toBe(true);
    expect(hasFinalList(HEADER)).toBe(false);
  });

  test("with nothing found, it is what ssh said", () => {
    expect(storageReport("", "ssh: connect to host x port 22: Connection refused\n")).toContain("Connection refused");
    expect(storageReport(HEADER, "")).toBe(HEADER);
  });
});
