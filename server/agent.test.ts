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
  *query-gpu*) [ $mode = idle ] && util=0 || util=87; echo "NVIDIA GB10, 580.95.05, $util, 61, 43.10, 2418, P0" ;;
  *PIDS*) printf '\\n==============NVSMI LOG==============\\n\\nAttached GPUs  : 1\\nGPU 0000000F:01:00.0\\n'
    if [ $mode = idle ]; then printf '    Processes                         : None\\n\\n'
    else printf '    Processes\\n        Process ID                    : 1\\n            Type                      : C\\n            Name                      : python3\\n            Used GPU Memory           : 1024 MiB\\n\\n'; fi ;;
esac`,
  docker: `printf 'a1\\tweb\\tnginx\\trunning\\tUp 2 days\\t\\nb2\\tjob\\tbusybox\\texited\\tExited (0)\\t\\n'`,
  ip: `echo "2: lo    inet 127.0.0.1/8 scope host lo"`,
  ss: `echo 'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))'`,
  ps: `echo "1 0.5 2048 init /sbin/init"`,
};
type Command = keyof typeof OUTPUT;
type Mode = "ok" | "idle" | "hang" | "fail" | "empty" | "error text";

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
echo "$$ $*" >> "${file}.runs"
run() {
read -r mode < "${file}.mode"
case $mode in
  hang) echo $$ >> "${file}.hung"; exec ${Bun.which("sleep")} 60 ;;
  fail) exit 1 ;;
  empty) exit 0 ;;
  "error text") echo "Failed to initialize NVML: Driver/library version mismatch"; exit 18 ;;
esac
${OUTPUT[command]}
}
run "$@"
case "$*" in *-lms*) while ${Bun.which("sleep")} 0.1; do run "$@"; done ;; esac
`
    );
    chmodSync(file, 0o755);
  }
  return {
    dir,
    set,
    uninstall: (command: Command) => rmSync(path.join(dir, command)),
    /** "<process ID> <arguments>" of every run, oldest first. */
    runs: (command: Command) => readFileSync(path.join(dir, `${command}.runs`), "utf8").trim().split("\n"),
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

  test(
    "GPU readings stay live without starting nvidia-smi again, and survive it dying",
    async () => {
      const commands = fakeCommands();
      const agent = startAgent(commands.dir);
      const gpuRuns = () => commands.runs("nvidia-smi").filter((run) => !run.includes("TEMPERATURE"));
      expect((await agent.until((s) => !s.stale)).gpu.processes).toMatchObject([{ pid: 1, name: "python3", memoryMiB: 1024 }]);
      while (gpuRuns().length < 4) await agent.next();

      commands.set("nvidia-smi", "idle");
      const idle = await agent.until((s) => s.gpu.utilPct === 0 && s.gpu.processes.length === 0);
      expect(idle.memory.gpuAllocatedBytes).toBe(0);
      // One single run and one left running, for each of the two queries.
      expect(gpuRuns()).toHaveLength(4);

      const loops = gpuRuns().filter((run) => run.includes("-lms")).map((run) => parseInt(run, 10));
      expect(loops).toHaveLength(2);
      for (const pid of loops) process.kill(pid, "SIGKILL");
      commands.set("nvidia-smi", "ok");
      await agent.until((s) => s.gpu.utilPct === 87 && s.gpu.processes.length === 1);
      expect(loops.filter(isRunning)).toEqual([]);
    },
    TEST_TIMEOUT_MS
  );

  test("an nvidia-smi left running that ends, goes silent or is not read for long is replaced, at most every 30 s", () => {
    const script = `
import sys, types
sys.path.insert(0, sys.argv[1])
sys.dont_write_bytecode = True
import agent
now = 0.0
agent.time = types.SimpleNamespace(monotonic=lambda: now)
single = []
def run_cmd(cmd):
    single.append(cmd)
    return "single"
agent.run_cmd = run_cmd
def loop(script):
    # "-lms 500", added for nvidia-smi, only fills the script's arguments here.
    return agent.SmiLoop(["/bin/sh", "-c", script + "; exec ${Bun.which("sleep")} 60"], b"|")
def until(loop, wanted):
    """Reads without moving the clock: how fast the shell prints does not matter."""
    while loop.read() != wanted:
        pass

live = loop("printf 'one|two|thr'")
print(live.read(), live.proc is not None)
until(live, "two")
print("rest", live.partial)
now = 2.0
print(live.read(), live.proc is not None)  # nothing new yet
now = 2.6
old = live.proc
print(live.read(), live.proc, old.returncode)  # silent for too long
now = 29.0
live.read()
print("before 30 s", live.proc)
now = 30.0
live.read()
print("after 30 s", live.proc is not None, live.proc.pid != old.pid, len(agent.running))

ended = loop("exit 0")
ended.read()
ended.proc.wait()
print(ended.read(), ended.proc)

paused = loop("printf 'old|'")
paused.read()
now += 60  # the reading that waited in the pipe is not passed off as new
first = paused.proc
print(paused.read(), first.returncode)
for proc in agent.running:
    proc.kill()
`;
    const run = Bun.spawnSync([PYTHON, "-c", script, import.meta.dir]);
    expect(run.stderr.toString()).toBe("");
    expect(run.stdout.toString().trim().split("\n")).toEqual([
      "single True",
      "rest b'thr'",
      "single True",
      "single None -9",
      "before 30 s None",
      "after 30 s True True 1",
      "single None",
      "single -9",
    ]);
  });

  test("lists compute processes of every GPU, with unknown memory as zero", () => {
    const script = `
import json, sys
sys.path.insert(0, sys.argv[1])
sys.dont_write_bytecode = True
import agent
def process(pid, kind, name, memory):
    return f"""        GPU instance ID                   : N/A
        Compute instance ID               : N/A
        Process ID                        : {pid}
            Type                          : {kind}
            Name                          : {name}
            Used GPU Memory               : {memory}
"""
text = "Attached GPUs : 2\\nGPU 1\\n    Processes\\n" + process(4000001, "C", "train, resume : x", "2048 MiB")
text += process(4000002, "G", "Xorg", "50 MiB") + process(4000003, "C+G", "viewer", "N/A")
text += "\\nGPU 2\\n    Processes\\n" + process(4000004, "M+C", "served", "10 MiB")
agent.gpu_loop.read = lambda: ""
agent.process_loop.read = lambda: text
gpu, allocated = agent.read_gpu()
print(json.dumps([[[p["pid"], p["name"], p["memoryMiB"]] for p in gpu["processes"]], allocated // agent.MIB]))
`;
    const run = Bun.spawnSync([PYTHON, "-c", script, import.meta.dir]);
    expect(run.stderr.toString()).toBe("");
    expect(JSON.parse(run.stdout.toString())).toEqual([
      [
        [4000001, "train, resume : x", 2048],
        [4000003, "viewer", 0],
        [4000004, "served", 10],
      ],
      2058,
    ]);
  });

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
