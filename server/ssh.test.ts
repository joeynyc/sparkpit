import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { redactSecrets } from "./redact";
import { assertSafeSshHost, readCapped, type runSsh, shellQuote, sshCommandArgs, withRemoteDeadline } from "./ssh";

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

describe("readCapped", () => {
  test("returns everything when under the cap", async () => {
    expect(await readCapped(streamOf("abc", "def"), 100)).toEqual({ text: "abcdef", truncated: false });
  });

  test("keeps exactly the cap and signals overflow once", async () => {
    let overflows = 0;
    const result = await readCapped(streamOf("aaaa", "bbbb", "cccc", "dddd"), 6, () => overflows++);
    expect(result).toEqual({ text: "aaaabb", truncated: true });
    expect(overflows).toBe(1);
  });

  test("output exactly at the cap is not flagged", async () => {
    expect(await readCapped(streamOf("abcd"), 4)).toEqual({ text: "abcd", truncated: false });
  });
});

describe("ssh host validation", () => {
  test("accepts config aliases, hostnames and user@host", () => {
    for (const host of ["spark-1", "node-b", "10.0.0.5", "node.lan", "ops@spark_2"]) {
      expect(assertSafeSshHost(host)).toBe(host);
    }
  });

  test("rejects values ssh would treat as options or shell syntax", () => {
    for (const host of ["-oProxyCommand=touch /tmp/pwned", "", "host; rm -rf ~", "a b", "$(id)"]) {
      expect(() => assertSafeSshHost(host)).toThrow();
    }
  });

  test("the host is always passed after the option terminator", () => {
    const args = sshCommandArgs("spark-1", "uptime");
    expect(args.slice(-3)).toEqual(["--", "spark-1", "uptime"]);
    expect(args.join(" ")).not.toContain("StrictHostKeyChecking");
  });
});

describe("retiring the shared connection", () => {
  // In a child process, because Bun looks programs up in the PATH it was started with. It checks
  // that `ssh` is the stand-in first, and the reserved `.invalid` name resolves nowhere.
  async function retire(script: string): Promise<{ args: string[]; ms: number }> {
    const bin = mkdtempSync(path.join(tmpdir(), "sparkpit-retire-"));
    try {
      const ssh = path.join(bin, "ssh");
      writeFileSync(ssh, `#!/bin/sh\nprintf '%s\\n' "$@" > "$(dirname "$0")/args"\n${script}\n`);
      chmodSync(ssh, 0o755);
      const code = `
        import { retireSharedConnection } from "./ssh";
        if (Bun.which("ssh") !== ${JSON.stringify(ssh)}) throw new Error("ssh is not the stand-in");
        const started = performance.now();
        await retireSharedConnection("spark.invalid");
        console.log(performance.now() - started);`;
      const child = Bun.spawn([process.execPath, "-e", code], {
        cwd: import.meta.dir,
        env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
        stdout: "pipe",
      });
      const ms = Number(await new Response(child.stdout).text());
      expect(await child.exited).toBe(0);
      return { args: readFileSync(path.join(bin, "args"), "utf8").trim().split("\n"), ms };
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  }

  test("asks the connection every command uses, and only to stop taking new ones", async () => {
    const { args } = await retire("exit 255"); // as when there is none
    const options = sshCommandArgs("spark.invalid", "uptime").slice(1, -3);
    expect(options).toContain("ControlMaster=auto");
    expect(args).toEqual([...options, "-O", "stop", "--", "spark.invalid"]);
  });

  test("gives up on a connection that does not answer", async () => {
    const { ms } = await retire("trap '' TERM; exec sleep 20");
    expect(ms).toBeGreaterThan(900);
    expect(ms).toBeLessThan(15_000);
  }, 20_000);
});

describe("remote deadline wrapper", () => {
  test("quoted text reaches the shell as one unchanged word", () => {
    const samples = ["plain", "it's", "a 'b' c", "'''", "", "two\nlines", '"$(id)" `id` $HOME; rm -rf /'];
    for (const text of samples) {
      const printed = Bun.spawnSync(["sh", "-c", `printf %s ${shellQuote(text)}`]).stdout.toString();
      expect(printed).toBe(text);
    }
  });

  test("the wrapped command still runs as written, under a whole-second limit", () => {
    const wrapped = withRemoteDeadline(`echo "it's $((1 + 1))"`, 1500);
    const prefix = "timeout --kill-after=2 2 ";
    expect(wrapped.startsWith(prefix)).toBe(true);
    // macOS has no `timeout`, so run the part after it: the bash invocation itself.
    const printed = Bun.spawnSync(["sh", "-c", wrapped.slice(prefix.length)]).stdout.toString();
    expect(printed).toBe("it's 2\n");
  });
});

describe("what an ssh exit says about the command", () => {
  let bin = "";

  beforeAll(() => {
    bin = mkdtempSync(path.join(tmpdir(), "sparkpit-ssh-"));
    // The host name picks the ending.
    const script = `#!/bin/sh
while [ "$1" != "--" ]; do shift; done
case $2 in
  failed.invalid) exit 3;;
  deadline.invalid) sleep 0.2; exit 124;;
  lost.invalid) echo partial; echo "Connection closed by remote host." >&2; exit 255;;
  flood.invalid) head -c 300000 /dev/zero; exec sleep 60;;
  held.invalid) echo done; sleep 12 & exit 0;;
  hung.invalid) echo partial; sleep 12 & exec sleep 60;;
esac
`;
    writeFileSync(path.join(bin, "ssh"), script);
    chmodSync(path.join(bin, "ssh"), 0o755);
  });
  afterAll(() => rmSync(bin, { recursive: true, force: true }));

  // In a child process, because Bun looks programs up in the PATH it was started with. The reserved
  // `.invalid` names resolve nowhere, so not even a mistake here could reach a real host.
  async function run(host: string, timeoutMs: number): Promise<Awaited<ReturnType<typeof runSsh>>> {
    const code = `import { runSsh } from "./ssh"; console.log(JSON.stringify(await runSsh("${host}", "x", ${timeoutMs})))`;
    const child = Bun.spawn([process.execPath, "-e", code], {
      cwd: import.meta.dir,
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
      stdout: "pipe",
    });
    return JSON.parse(await new Response(child.stdout).text());
  }

  test("a status that came from the node is the command's own", async () => {
    const failed = await run("failed.invalid", 5000);
    expect(failed).toMatchObject({ exitCode: 3, timedOut: false });
    expect(failed.outcome).toBeUndefined();
    const deadline = await run("deadline.invalid", 100);
    expect(deadline).toMatchObject({ exitCode: 124, timedOut: true });
    expect(deadline.outcome).toBeUndefined();
  });

  test("a lost connection leaves the outcome unknown and keeps the output so far", async () => {
    expect(await run("lost.invalid", 5000)).toMatchObject({ exitCode: 255, stdout: "partial\n", outcome: "unknown" });
  });

  test("a client killed for too much output does not pass its exit status off as the command's", async () => {
    expect(await run("flood.invalid", 5000)).toMatchObject({ truncated: true, timedOut: false, outcome: "unknown" });
  });

  test("an exit status that did arrive counts, even if something still holds the output open", async () => {
    const held = await run("held.invalid", 100);
    expect(held).toMatchObject({ exitCode: 0, timedOut: false, stdout: "done\n" });
    expect(held.outcome).toBeUndefined();
  }, 20_000);

  test("a connection that never answers is given up on, even if something still holds its output open", async () => {
    const hung = await run("hung.invalid", 100);
    expect(hung).toMatchObject({ timedOut: true, outcome: "unknown", stdout: "partial\n" });
    expect(hung.durationMs).toBeLessThan(10_000);
  }, 20_000);
});

describe("redactSecrets", () => {
  test("masks flag values in both `--flag value` and `--flag=value` forms", () => {
    expect(redactSecrets("vllm serve --api-key sk-abc123 --port 8000")).toBe(
      "vllm serve --api-key [redacted] --port 8000"
    );
    expect(redactSecrets("run --hf-token=hf_xyz --model m")).toBe("run --hf-token=[redacted] --model m");
  });

  test("masks environment-style assignments and bearer tokens", () => {
    expect(redactSecrets("env HF_TOKEN=hf_xyz OPENAI_API_KEY=sk-1 python app.py")).toBe(
      "env HF_TOKEN=[redacted] OPENAI_API_KEY=[redacted] python app.py"
    );
    expect(redactSecrets("proxy --header Authorization: Bearer abc.def")).toBe(
      "proxy --header Authorization: Bearer [redacted]"
    );
  });

  test("leaves ordinary command lines untouched", () => {
    const plain = "python3 -u /run-data/smoke.py --max-tokens 512 --tokenizer-mode auto --port 8000";
    expect(redactSecrets(plain)).toBe(plain);
  });
});
