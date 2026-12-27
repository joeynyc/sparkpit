/** Runs the real agent with fake commands; it reads /proc and /sys, so these need Linux. */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { NodeTelemetry } from "../shared/types";

const AGENT = path.join(import.meta.dir, "agent.py");
const PYTHON = Bun.which("python3") ?? "python3";
const TEST_TIMEOUT_MS = 40_000;

const OUTPUT = {
  "nvidia-smi": `case "$*" in
  *TEMPERATURE*) echo "        GPU T.Limit Temp                  : 45 C" ;;
  *query-gpu*) echo "NVIDIA GB10, 580.95.05, 87, 61, 43.10, 2418, P0" ;;
  *) echo "1, python3, 1024" ;;
esac`,
  docker: `printf 'a1\\tweb\\tnginx\\trunning\\tUp 2 days\\t\\nb2\\tjob\\tbusybox\\texited\\tExited (0)\\t\\n'`,
  ip: `echo "2: lo    inet 127.0.0.1/8 scope host lo"`,
  ss: `echo 'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))'`,
  ps: `echo "1 0.5 2048 init /sbin/init"`,
};
type Command = keyof typeof OUTPUT;
type Mode = "ok" | "hang" | "fail" | "empty" | "error text";

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const step of cleanup.reverse()) step();
  cleanup = [];
});

/** The agent's PATH holds only the fakes, so a removed one is a command that is not installed. */
function fakeCommands(modes: Partial<Record<Command, Mode>> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "sparkpit-agent-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const set = (command: Command, mode: Mode) => writeFileSync(path.join(dir, `${command}.mode`), `${mode}\n`);
  for (const command of Object.keys(OUTPUT) as Command[]) {
    set(command, modes[command] ?? "ok");
    const file = path.join(dir, command);
    writeFileSync(
      file,
      `#!/bin/sh
read -r mode < "${file}.mode"
case $mode in
  hang) echo $$ >> "${file}.hung"; exec ${Bun.which("sleep")} 60 ;;
  fail) exit 1 ;;
  empty) exit 0 ;;
  "error text") echo "Failed to initialize NVML: Driver/library version mismatch"; exit 18 ;;
esac
${OUTPUT[command]}
`
    );
    chmodSync(file, 0o755);
  }
  return {
    dir,
    set,
    uninstall: (command: Command) => rmSync(path.join(dir, command)),
    /** Process IDs of the runs that hung, oldest first. */
    hung(command: Command): number[] {
      const log = path.join(dir, `${command}.hung`);
      return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(Number) : [];
    },
  };
}

function startAgent(dir: string) {
  const proc = Bun.spawn([PYTHON, "-u", "-"], {
    stdin: Bun.file(AGENT),
    stdout: "pipe",
    stderr: "ignore",
    env: { ...process.env, PATH: dir },
  });
  cleanup.push(() => proc.kill("SIGKILL"));
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const next = async (): Promise<NodeTelemetry> => {
    while (!buffer.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("The agent stopped");
      buffer += decoder.decode(value, { stream: true });
    }
    const end = buffer.indexOf("\n");
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    return JSON.parse(line);
  };
  return {
    proc,
    next,
    closeStdout: () => reader.cancel(),
    /** The first sample that matches; the test's own timeout bounds the wait. */
    async until(matches: (sample: NodeTelemetry) => boolean): Promise<NodeTelemetry> {
      for (;;) {
        const sample = await next();
        if (matches(sample)) return sample;
      }
    },
  };
}

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(process.platform !== "linux")("telemetry agent", () => {
  test(
    "samples keep coming while a command hangs, and say what was never read",
    async () => {
      const commands = fakeCommands({ "nvidia-smi": "hang", docker: "hang" });
      const agent = startAgent(commands.dir);
      const first = await agent.next();
      const second = await agent.next();
      // By the agent's own clock. Waiting for the hung commands would take at least 5 s.
      expect(second.uptimeSec - first.uptimeSec).toBeLessThan(4);
      expect(second.stale).toEqual({ gpu: null, tLimit: null, containers: null });
      expect(second.containers).toEqual([]);
      expect(second.ports).toEqual([{ addr: "0.0.0.0", port: 22, process: "sshd" }]);
      expect(second.memory.totalBytes).toBeGreaterThan(0);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "the last good value outlives timeouts, is marked once old, and recovers",
    async () => {
      const commands = fakeCommands();
      const agent = startAgent(commands.dir);
      const healthy = await agent.until((sample) => !sample.stale);
      expect(healthy.gpu).toMatchObject({ utilPct: 87, tLimitMarginC: 45 });
      expect(healthy.memory.gpuAllocatedBytes).toBe(1024 ** 3);

      commands.set("nvidia-smi", "hang");
      commands.set("docker", "hang");
      const stale = await agent.until((sample) => sample.stale?.gpu != null && sample.stale.containers != null);
      expect(stale.stale?.gpu).toBeGreaterThanOrEqual(4);
      expect(stale.gpu).toEqual(healthy.gpu);
      expect(stale.containers.map((c) => c.name)).toEqual(["web", "job"]);

      commands.set("nvidia-smi", "ok");
      commands.set("docker", "ok");
      await agent.until((sample) => !sample.stale);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "an nvidia-smi error is reported; a command with no output, or not installed, is an empty value",
    async () => {
      const broken = fakeCommands({ "nvidia-smi": "error text" });
      const failed = await startAgent(broken.dir).until((sample) => Object.keys(sample.stale ?? {}).length === 1);
      expect(failed.stale).toEqual({ gpu: null });

      // "fail" is docker without permission or without its daemon: a quick exit that prints nothing.
      for (const mode of ["empty", "fail"] as const) {
        const silent = fakeCommands({ docker: mode });
        expect((await startAgent(silent.dir).until((sample) => !sample.stale)).containers).toEqual([]);
      }

      const bare = fakeCommands();
      bare.uninstall("docker");
      bare.uninstall("nvidia-smi");
      const sample = await startAgent(bare.dir).until((s) => !s.stale);
      expect(sample.containers).toEqual([]);
      expect(sample.gpu).toMatchObject({ name: "GPU", utilPct: 0, tLimitMarginC: null, processes: [] });
    },
    TEST_TIMEOUT_MS
  );

  test(
    "exits when stdout closes, taking hung commands with it",
    async () => {
      const commands = fakeCommands({ docker: "hang" });
      const agent = startAgent(commands.dir);
      await agent.next();
      await agent.closeStdout();
      await agent.proc.exited;
      while (commands.hung("docker").some(isRunning)) await Bun.sleep(20);
    },
    TEST_TIMEOUT_MS
  );

  test("a read that never returns is not started again until it does", () => {
    const script = `
import sys, threading
sys.path.insert(0, sys.argv[1])
sys.dont_write_bytecode = True
import agent
release = threading.Event()
calls = []
def read():
    calls.append(1)
    release.wait()
    return "fresh"
source = agent.Source(read, "initial", 1)
print([source.refresh(tick) for tick in range(100)].count(True), len(calls), source.value)
release.set()
source.thread.join()
print(source.value, source.refresh(100))
`;
    const run = Bun.spawnSync([PYTHON, "-c", script, import.meta.dir]);
    expect(run.stdout.toString()).toBe("1 1 initial\nfresh True\n");
  });
});
