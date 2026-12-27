/** Runs the real agent with fake commands; it reads /proc and /sys, so these need Linux. */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ContainerInfo, NodeTelemetry } from "../shared/types";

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
type Mode = "ok" | "slow" | "hang" | "fail" | "empty" | "error text";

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
  slow) ${Bun.which("sleep")} 0.4 ;;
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

/** Nothing listens here, unless fakeDocker does: the agent must never reach this machine's own Docker. */
const dockerHostIn = (dir: string) => `unix://${path.join(dir, "docker.sock")}`;

/** `interval` replaces the second between samples: short to save time, long so that no sample comes at all. */
function startAgent(dir: string, { dockerHost = dockerHostIn(dir), interval = 1 } = {}) {
  const proc = Bun.spawn([PYTHON, "-u", "-"], {
    stdin: new Blob([readFileSync(AGENT, "utf8").replace("INTERVAL_SEC = 1.0", `INTERVAL_SEC = ${interval}`)]),
    stdout: "pipe",
    stderr: "ignore",
    env: { ...process.env, PATH: dir, DOCKER_HOST: dockerHost },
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

/** A Docker with one container, "web". Its command reads the state first and prints it after `delaySec`. */
function fakeDocker(dir: string) {
  const file = (name: string) => path.join(dir, name);
  const set = (state: string, delaySec = 0) => {
    writeFileSync(file("web.new"), `${state} ${delaySec}\n`);
    renameSync(file("web.new"), file("web")); // so a list never reads half a write
  };
  set("running");
  writeFileSync(
    file("docker"),
    `#!/bin/sh
read -r state delay < "${file("web")}"
echo "$state" >> "${file("lists")}"
[ "$delay" = 0 ] || ${Bun.which("sleep")} "$delay"
printf 'a1\\tweb\\tnginx\\t%s\\tstatus\\t\\n' "$state"
`
  );
  return {
    set,
    /** What each run of the command read. */
    lists: () => (existsSync(file("lists")) ? readFileSync(file("lists"), "utf8").trim().split("\n") : []),
    /** Listens on the socket. `reply` answers a subscription; without one the daemon is frozen. */
    daemon(reply?: string) {
      const subscribers = new Set<Bun.Socket>();
      rmSync(file("docker.sock"), { force: true });
      const server = Bun.listen({
        unix: file("docker.sock"),
        socket: {
          data(socket) {
            if (reply) socket.write(reply);
            subscribers.add(socket);
          },
          close: (socket) => void subscribers.delete(socket),
        },
      });
      const stop = () => server.stop(true);
      cleanup.push(stop);
      return {
        subscribers,
        stop,
        send(data: string) {
          for (const socket of subscribers) socket.write(data);
        },
      };
    },
  };
}

const ACCEPTED = "HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n";
const EVENT = `{"Type":"container","Action":"die","Actor":{"ID":"a1"}}\n`;

/** False for a line that carries only the containers. */
const isSample = (line: object): boolean => "cpu" in line;

/** The next line, or nothing once the agent has ended. */
const nextOrEnd = (agent: ReturnType<typeof startAgent>) => agent.next().catch(() => undefined);

/** Everything the agent prints before its `count`th sample, that one included. */
async function linesUntilSample(agent: ReturnType<typeof startAgent>, count: number): Promise<NodeTelemetry[]> {
  const lines: NodeTelemetry[] = [];
  while (count > 0) {
    const line = await agent.next();
    lines.push(line);
    if (isSample(line)) count--;
  }
  return lines;
}

const until = async (check: () => boolean) => {
  while (!check()) await Bun.sleep(10); // the test's own timeout bounds the wait
};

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
      expect(second.thermals.map((sensor) => sensor.label)).not.toContain("GPU Die");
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
      expect(stale.stale?.gpu).toBeGreaterThanOrEqual(12);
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
      // Killing the first nvidia-smi run lets its thread go on to the second; that must end too.
      const commands = fakeCommands({ docker: "hang", "nvidia-smi": "hang" });
      const agent = startAgent(commands.dir);
      await agent.next();
      await agent.closeStdout();
      await agent.proc.exited;
      await Bun.sleep(300); // a run that outlived the agent would have recorded itself by now
      expect([...commands.hung("docker"), ...commands.hung("nvidia-smi")].filter(isRunning)).toEqual([]);
    },
    TEST_TIMEOUT_MS
  );

  /** Sends events until the agent answers with a list of its own in which the container has this state. */
  const expectUpdate = async (
    agent: ReturnType<typeof startAgent>,
    daemon: { send(data: string): void },
    state: string
  ) => {
    daemon.send(EVENT);
    const repeat = setInterval(daemon.send, 1000, EVENT); // on a busy machine a list can miss its line
    try {
      const update = await agent.until((line) => !isSample(line) && line.containers[0]?.state === state);
      const web: ContainerInfo = { id: "a1", name: "web", image: "nginx", state, status: "status", ports: "" };
      expect(update as unknown).toEqual({ containers: [web] });
    } finally {
      clearInterval(repeat);
    }
  };

  test(
    "a container change is sent between samples, also after the daemon restarts, and exit ends the subscription",
    async () => {
      const commands = fakeCommands();
      const docker = fakeDocker(commands.dir);
      const agent = startAgent(commands.dir, { interval: 0.2 });
      await agent.next(); // no daemon yet

      for (const state of ["exited", "running"]) {
        const daemon = docker.daemon(ACCEPTED);
        await until(() => daemon.subscribers.size === 1);
        docker.set(state);
        await expectUpdate(agent, daemon, state);
        if (state === "exited") daemon.stop();
        else {
          await agent.closeStdout();
          await agent.proc.exited;
          await until(() => daemon.subscribers.size === 0);
        }
      }
    },
    TEST_TIMEOUT_MS
  );

  test(
    "without usable events the agent samples and lists as often as without Docker's socket",
    async () => {
      const refusal = "HTTP/1.0 403 Forbidden\r\n\r\nno";
      const cases = { missing: null, frozen: undefined, refused: refusal, remote: ACCEPTED };
      await Promise.all(
        Object.entries(cases).map(async ([name, reply]) => {
          const { dir } = fakeCommands();
          const docker = fakeDocker(dir);
          const daemon = reply === null ? undefined : docker.daemon(reply);
          const dockerHost = name === "remote" ? "tcp://127.0.0.1:1" : undefined;
          const agent = startAgent(dir, { dockerHost, interval: 0.2 });
          let samples = 0;
          while (samples < 9) if (isSample(await agent.next())) samples++;
          agent.proc.kill();
          // What it printed before it ended counts too, and it may have been about to print one more.
          for (let line = await nextOrEnd(agent); line; line = await nextOrEnd(agent)) if (isSample(line)) samples++;
          expect(docker.lists().length).toBeLessThanOrEqual(Math.ceil((samples + 1) / 4));
          if (name === "remote") expect(daemon?.subscribers.size).toBe(0);
        })
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    "a flood of garbage events is capped, does not stop the samples, and the last change still arrives",
    async () => {
      const commands = fakeCommands();
      const docker = fakeDocker(commands.dir);
      const daemon = docker.daemon(ACCEPTED);
      const agent = startAgent(commands.dir);
      await until(() => daemon.subscribers.size === 1);
      const flood = setInterval(daemon.send, 2, `\0{"Type":[[[ HTTP/1.0 500 ${"x".repeat(8192)}`);
      const lines = await linesUntilSample(agent, 3);
      clearInterval(flood);

      let updates = 0;
      let between = 0;
      for (const line of lines) {
        between = isSample(line) ? 0 : between + 1;
        updates += between ? 1 : 0;
        // One second holds four lists EVENT_GAP_SEC apart, and one started before it can end in it.
        expect(between).toBeLessThanOrEqual(5);
      }
      expect(updates).toBeGreaterThan(0);
      docker.set("exited");
      await expectUpdate(agent, daemon, "exited");
    },
    TEST_TIMEOUT_MS
  );

  test(
    "a slow list is sent when it ends, and a change during it is listed next",
    async () => {
      const commands = fakeCommands();
      const docker = fakeDocker(commands.dir);
      const daemon = docker.daemon(ACCEPTED);
      const agent = startAgent(commands.dir, { interval: 3600 });
      expect(isSample(await agent.next())).toBe(true);
      const states = new Set<string>();
      const listsUntil = async (state: string) => {
        while (!states.has(state)) {
          const line = await agent.next();
          expect(isSample(line)).toBe(false);
          states.add(line.containers[0].state);
        }
      };
      await listsUntil("running"); // the list that follows the subscription

      docker.set("created", 0.5); // longer than GRACE_SEC
      daemon.send(EVENT);
      await until(() => docker.lists().at(-1) === "created");
      docker.set("exited", 0.5);
      daemon.send(EVENT);
      await listsUntil("exited");
      expect([...states]).toEqual(["running", "created", "exited"]);
    },
    TEST_TIMEOUT_MS
  );

  /** What a Python script prints after importing the agent as a module. */
  const inAgent = (script: string, PATH = process.env.PATH): string => {
    const preamble = "import sys, threading\nsys.dont_write_bytecode = True\nsys.path.insert(0, sys.argv[1])\nimport agent\n";
    const run = Bun.spawnSync([PYTHON, "-c", preamble + script, import.meta.dir], {
      env: { ...process.env, PATH, DOCKER_HOST: "unix:///nonexistent" },
    });
    expect(run.stderr.toString()).toBe("");
    return run.stdout.toString();
  };

  test("the first sample waits for commands that are only slow", () => {
    const commands = fakeCommands({ docker: "slow", "nvidia-smi": "slow", ip: "slow" });
    const printed = inAgent(
      `
import types
def one_sample(*args):
    raise KeyboardInterrupt
agent.select = types.SimpleNamespace(select=one_sample)
agent.FIRST_GRACE_SEC = 30  # so a busy test machine is not a failure; the wait ends with the last command
try:
    agent.main()
except KeyboardInterrupt:
    pass
`,
      commands.dir
    );
    const first: NodeTelemetry = JSON.parse(printed);
    expect(first.stale).toBeUndefined();
    expect(first.gpu.utilPct).toBe(87);
    expect(first.containers).toHaveLength(2);
  });

  test("a command that cannot be run counts as not installed", () => {
    const commands = fakeCommands();
    chmodSync(path.join(commands.dir, "docker"), 0o644);
    writeFileSync(path.join(commands.dir, "ss"), "not a program");
    commands.uninstall("nvidia-smi");
    // The last PATH entry is a file, which changes the error for a missing command.
    const printed = inAgent(
      `print([agent.run_cmd([name]) for name in ("docker", "ss", "nvidia-smi")])`,
      `${commands.dir}:${commands.dir}/ip`
    );
    expect(printed).toBe("['', '', '']\n");
  });

  test("a read that never returns is not started again until it does", () => {
    const printed = inAgent(`
release = threading.Event()
calls = []
def read():
    calls.append(1)
    release.wait()
    return "fresh"
source = agent.Source(read, "initial", 1)
print([source.refresh(tick) for tick in range(100)].count(True), len(calls), source.result[0])
release.set()
source.thread.join()
print(source.result[0], source.refresh(100))
`);
    expect(printed).toBe("1 1 initial\nfresh True\n");
  });

  test("stopping ends a thread that would go on to its next command", () => {
    const printed = inAgent(`
import subprocess, time
begun = []
class Popen(subprocess.Popen):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        begun.append(self)
subprocess.Popen = Popen
def read():
    agent.run_cmd(["sleep", "60"])
    agent.run_cmd(["sleep", "60"])
agent.GRACE_SEC = 20  # so a busy test machine is not a failure; stop() returns as soon as the thread ends
source = agent.Source(read, None, 1)
source.refresh(0)
while not agent.running:
    time.sleep(0.001)
agent.stop()
print(source.thread.is_alive(), len(begun), [proc.poll() for proc in begun], source.result)
`);
    expect(printed).toBe("False 2 [-9, -9] (None, None)\n");
  });

  test("a value always comes with its own age", () => {
    const printed = inAgent(`
torn = 0
for _ in range(2000):
    source = agent.Source(lambda: "read", "initial", 1)
    source.refresh(0)
    while True:
        done = not source.thread.is_alive()
        values, stale = agent.latest({"it": source})
        torn += (values["it"] == "initial") != ("it" in stale)
        if done:
            break
print(torn)
`);
    expect(printed).toBe("0\n");
  });

  test("slow reads never raise the stale mark; a hang raises it once and recovery clears it once", () => {
    // The agent's clock is replaced, so minutes of samples take no time and every run is the same.
    const printed = inAgent(`
class Clock:
    now = 0.0
    def monotonic(self):
        return self.now
agent.time = clock = Clock()

def marks(every, took):
    """Marks after the first reading: (tick, stale?) at each change. took(n) is how long read n lasts."""
    clock.now = 0.0
    begun, finish = threading.Semaphore(0), threading.Semaphore(0)
    def read():
        begun.release()
        finish.acquire()
    source = agent.Source(read, None, every)
    reads, ends, changes, marked = 0, None, [], False
    for tick in range(400):
        for clock.now in (tick, tick + agent.GRACE_SEC):  # before and after the wait for new reads
            if ends is not None and ends <= clock.now:
                finish.release()
                source.thread.join()
                ends = None
            if clock.now == tick and source.refresh(tick):
                begun.acquire()
                ends = tick + took(reads)
                reads += 1
        stale = agent.latest({"it": source})[1]
        if source.result[1] is not None and ("it" in stale) != marked:
            marked = not marked
            changes.append((tick, marked))
    if ends is not None:
        finish.release()
    return changes

slow = [marks(1, lambda n: took) for took in (0.06, 1, 1.5, 2, 2.4, 3, 4, 4.8)]
print("steady", sum(slow, []))
print("mixed", marks(1, lambda n: 4.99 if n % 3 else 0.06))
print("docker", marks(4, lambda n: 2.4 if n % 2 else 0.06))
print("hang", marks(1, lambda n: 60 if n == 20 else 0.06))
`);
    expect(printed).toBe(
      "steady []\nmixed []\ndocker []\nhang [(31, True), (80, False)]\n"
    );
  });
});
