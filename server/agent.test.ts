/** Runs the real agent with fake commands and a fake driver library; it reads /proc and /sys, so these need Linux. */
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

/** Stands in for libnvidia-ml. Writes raw bytes in nvml.h's layout, so a wrong struct in the agent shows. */
const FAKE_NVML = `
import atexit, ctypes, json, struct, sys, threading
sys.path.insert(0, sys.argv[1])
sys.dont_write_bytecode = True

def put(arg, layout, *values):
    data = struct.pack("=" + layout, *values)
    ctypes.memmove(ctypes.addressof(getattr(arg, "_obj", arg)), data, len(data))
    return 0

class FakeNvml:
    def __init__(self):
        self.errors = {}  # {call: code it returns}
        self.hang = False
        self.opened = self.closed = 0
        self.margin = 45
        self.processes = {1: [(4000001, 1024 ** 3), (4000002, 2 ** 64 - 1)]}  # {device: [(pid, bytes)]}
        self.names = {4000001: b"train, resume", 4000002: b"python3"}
    def __getattribute__(self, name):
        call = object.__getattribute__(self, name)
        if not name.startswith("nvml"):
            return call
        def checked(*args):
            if self.hang:
                threading.Event().wait()
            return self.errors.get(name) or call(*args)
        return checked
    def nvmlInit_v2(self):
        self.opened += 1
        return 0
    def nvmlShutdown(self):
        self.closed += 1
        return 0
    def nvmlSystemGetDriverVersion(self, buf, size):
        return put(buf, "11s", b"580.95.05")
    def nvmlSystemGetProcessName(self, pid, buf, size):
        name = self.names.get(pid)
        return put(buf, f"{len(name) + 1}s", name) if name else 6
    def nvmlDeviceGetCount_v2(self, count):
        return put(count, "I", len(self.processes))
    def nvmlDeviceGetHandleByIndex_v2(self, index, device):
        return put(device, "Q", index + 1)
    def nvmlDeviceGetName(self, device, buf, size):
        return put(buf, "12s", b"NVIDIA GB10")
    def nvmlDeviceGetUtilizationRates(self, device, rates):
        return put(rates, "II", 87, 5)
    def nvmlDeviceGetTemperature(self, device, sensor, value):
        return put(value, "I", 61)
    def nvmlDeviceGetFieldValues(self, device, count, field):
        assert bytes(field._obj)[:4] == struct.pack("I", 185) and len(bytes(field._obj)) == 40
        return put(field, "IIqqIIII", 185, 0, 1, 1, 1, 0, 43100, 0)
    def nvmlDeviceGetPowerUsage(self, device, value):
        return put(value, "I", 50000)
    def nvmlDeviceGetClockInfo(self, device, clock, value):
        return put(value, "I", 2418)
    def nvmlDeviceGetPerformanceState(self, device, value):
        return put(value, "I", 0)
    def nvmlDeviceGetMarginTemperature(self, device, margin):
        assert bytes(margin._obj)[:4] == struct.pack("I", 0x1000008)
        return put(margin, "Ii", 0x1000008, self.margin)
    def nvmlDeviceGetComputeRunningProcesses_v3(self, device, count, rows):
        running = self.processes[device.value]
        room = count._obj.value
        put(count, "I", len(running))
        if len(running) > room:
            return 7
        return put(rows, "I4xQII" * len(running), *(v for pid, used in running for v in (pid, used, 2 ** 32 - 1, 2 ** 32 - 1)))

lib = FakeNvml()
ctypes.CDLL = lambda name: lib
`;

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const step of cleanup.reverse()) step();
  cleanup = [];
});

/** The agent's PATH holds only the fakes, so a removed one is a command that is not installed. */
function fakeCommands(modes: Partial<Record<Command, Mode>> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "sparkpit-agent-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  // Not a library: hides a real driver on the machine running the tests, so nvidia-smi is used.
  writeFileSync(path.join(dir, "libnvidia-ml.so.1"), "");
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

/** `fakeNvml` runs the agent on the fake driver library, after these lines have changed it. */
function startAgent(dir: string, fakeNvml?: string) {
  const script = `${FAKE_NVML}\n${fakeNvml}\nexec(compile(sys.stdin.read(), "agent.py", "exec"))`;
  const proc = Bun.spawn([PYTHON, "-u", ...(fakeNvml === undefined ? ["-"] : ["-c", script, dir])], {
    stdin: Bun.file(AGENT),
    stdout: "pipe",
    stderr: "ignore",
    env: { ...process.env, PATH: dir, LD_LIBRARY_PATH: dir },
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

/** What a script prints as JSON, using the agent's functions with the fake driver library. */
function withFakeNvml(script: string) {
  const { dir } = fakeCommands();
  const run = Bun.spawnSync([PYTHON, "-c", `${FAKE_NVML}\nimport agent\n${script}`, import.meta.dir], {
    env: { ...process.env, PATH: dir },
  });
  if (!run.success) throw new Error(run.stderr.toString());
  return JSON.parse(run.stdout.toString());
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
    "reads the GPU from the driver library without starting nvidia-smi",
    async () => {
      const commands = fakeCommands({ "nvidia-smi": "hang" });
      const sample = await startAgent(commands.dir, "").until((s) => !s.stale);
      const process = (pid: number, name: string, memoryMiB: number) => ({ pid, name, memoryMiB, cmdline: name });
      expect(sample.gpu).toEqual({
        name: "NVIDIA GB10",
        driver: "580.95.05",
        utilPct: 87,
        tempC: 61,
        tLimitMarginC: 45,
        powerW: 43.1,
        clockGrMhz: 2418,
        pstate: "P0",
        processes: [process(4000001, "train, resume", 1024), process(4000002, "python3", 0)],
      });
      expect(sample.memory.gpuAllocatedBytes).toBe(1024 ** 3);
      expect(commands.hung("nvidia-smi")).toEqual([]);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "samples keep coming while a driver call hangs, and the agent still exits when stdout closes",
    async () => {
      const commands = fakeCommands();
      // The real library also runs code at exit, which can wait for the call that is stuck.
      const agent = startAgent(commands.dir, "lib.hang = True\natexit.register(threading.Event().wait)");
      await agent.next();
      const sample = await agent.until((s) => s.containers.length > 0);
      expect(sample.stale).toEqual({ gpu: null, tLimit: null });
      await agent.closeStdout();
      await agent.proc.exited;
    },
    TEST_TIMEOUT_MS
  );

  test("driver library readings that are missing, negative, longer than the buffer or from a second GPU", () => {
    const result = withFakeNvml(`
lib.margin = -3
lib.processes = {1: [(4000000 + i, 1024 ** 2) for i in range(300)], 2: [(4000900, 1024 ** 2)]}
lib.names = {4000000: b"first"}
lib.errors = {name: 3 for name in ("nvmlDeviceGetUtilizationRates", "nvmlDeviceGetPerformanceState", "nvmlDeviceGetFieldValues")}
gpu, allocated = agent.read_gpu()
print(json.dumps([gpu, allocated, agent.read_t_limit(), lib.opened, lib.closed]))
`);
    const [gpu, allocated, tLimit, opened, closed] = result;
    expect(gpu).toMatchObject({ utilPct: 0, pstate: "[N/A]", powerW: 50, tempC: 61 });
    expect(gpu.processes).toHaveLength(301);
    expect(gpu.processes[0].name).toBe("first");
    expect(gpu.processes[300]).toMatchObject({ pid: 4000900, name: "[Not Found]" });
    expect(allocated).toBe(301 * 1024 ** 2);
    expect(tLimit).toBeNull();
    expect([opened, closed]).toEqual([1, 0]);
  });

  test("a failing driver library falls back to nvidia-smi, is retried every 30 s and recovers", () => {
    const result = withFakeNvml(`
now = 1000
agent.time.monotonic = lambda: now
used = []
def reads(seconds):
    global now
    sources = set()
    for _ in range(seconds):
        now += 1
        # Only the driver library reports two processes here; nvidia-smi reports one.
        sources.add("library" if len(agent.read_gpu()[0]["processes"]) == 2 else "nvidia-smi")
        assert agent.read_t_limit() == 45
    used.append([sorted(sources), lib.opened, lib.closed])
reads(5)
lib.errors = {"nvmlDeviceGetTemperature": 15}  # the GPU is lost
reads(65)
lib.errors = {"nvmlInit_v2": 9}  # the driver is not loaded
reads(65)
lib.errors = {}
reads(30)
reads(5)
print(json.dumps(used))
`);
    expect(result).toEqual([
      [["library"], 1, 0],
      [["nvidia-smi"], 3, 3],
      [["nvidia-smi"], 3, 3],
      [["library", "nvidia-smi"], 4, 3],
      [["library"], 4, 3],
    ]);
  });

  test("a library without a needed call, or that finds no GPU, is not used", () => {
    const result = withFakeNvml(`
class Old(FakeNvml):
    nvmlDeviceGetMarginTemperature = property()  # raises AttributeError, like a missing symbol
none = FakeNvml()
none.processes = {}
results = []
for lib in (Old(), none):
    agent.nvml_retry_at = 0
    results.append([len(agent.read_gpu()[0]["processes"]), agent.read_t_limit(), lib.opened - lib.closed])
print(json.dumps(results))
`);
    expect(result).toEqual([
      [1, 45, 0],
      [1, 45, 0],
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
