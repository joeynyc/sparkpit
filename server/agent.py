"""SparkPit telemetry agent.

Streamed to each node over SSH and run by the system python3 (stdlib only, no
install step). Prints one JSON object per second on stdout, matching the
NodeTelemetry type in shared/types.ts, and exits when stdout closes. When a
container starts, stops or is removed, a line with only `containers` follows at once.

Commands run on background threads (see Source), so one that is slow or hung
delays a sample by GRACE_SEC at most (the first by FIRST_GRACE_SEC).
"""

import glob
import ipaddress
import json
import os
import re
import select
import socket
import subprocess
import sys
import threading
import time

try:
    import zlib
except ImportError:
    zlib = None  # a Python built without it sends plain lines

INTERVAL_SEC = 1.0
GRACE_SEC = 0.25  # longest a sample waits for the commands it started
FIRST_GRACE_SEC = 1.0  # the same for the first sample, which has no earlier values to fall back on
CMD_TIMEOUT_SEC = 2.5
SLOW_EVERY = 4  # ticks between docker / ss / ps refreshes
EVENT_GAP_SEC = 0.25  # least time from one event-driven container list to the next
TOPOLOGY_EVERY = 15  # ticks between interface re-detection
SMI_LOOP_MS = 500  # how often an nvidia-smi left running prints a new reading
SMI_RESTART_SEC = 30  # shortest time between two starts of one
TOP_PROCESSES = 8
MIB = 1024 * 1024


def read_file(path, default=""):
    try:
        with open(path, "r") as f:
            return f.read().strip()
    except OSError:
        return default


def read_int(path, default=0):
    try:
        return int(read_file(path))
    except ValueError:
        return default


def to_float(text):
    try:
        return float(text)
    except ValueError:
        return 0.0


running = set()  # commands in flight, killed when the agent exits
stopping = threading.Event()


def run_cmd(cmd):
    """Output of a command, or "" if it cannot be run. Raises if it times out."""
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    except OSError:
        return ""  # usually not installed
    # Leaving this block waits for the child, however long the kernel takes to end it.
    with proc:
        running.add(proc)
        try:
            # Checked after the add: either this sees the flag or stop() sees the command.
            if stopping.is_set():
                raise subprocess.SubprocessError("the agent is exiting")
            return proc.communicate(timeout=CMD_TIMEOUT_SEC)[0].strip()
        finally:
            proc.kill()  # does nothing once the command has ended
            running.discard(proc)


def stop():
    """Ends every command, including one a background thread is only just starting."""
    stopping.set()
    for proc in list(running):
        proc.kill()
    deadline = time.monotonic() + GRACE_SEC
    for thread in threading.enumerate():
        if thread.daemon:
            thread.join(max(0.0, deadline - time.monotonic()))


class Source:
    """A value read on a background thread; keeps the last good one while reads fail or hang."""

    def __init__(self, read, initial, every, on_end=lambda: None):
        self.read = read
        self.on_end = on_end  # called on the read's thread, after success and failure
        # The value and when the read behind it started, or None before the first one. Replaced
        # as a pair, so a value is never seen with another value's age.
        self.result = (initial, None)
        self.every = every  # ticks between reads
        # Beyond the age any run of successful reads can reach (one is two commands at most), so
        # a slow source is never reported on and off, only one whose reads fail.
        self.max_age = 2 * every * INTERVAL_SEC + 4 * CMD_TIMEOUT_SEC
        self.reading = False
        self.thread = None

    def refresh(self, tick):
        """Starts a read if one is due and the previous one has ended. Returns whether it did."""
        return tick % self.every == 0 and self.start()

    def start(self):
        """Starts a read unless one is running. Returns whether it did."""
        if self.reading:
            return False
        thread = threading.Thread(target=self._run, daemon=True)
        self.reading = True
        try:
            thread.start()
        except RuntimeError:
            self.reading = False
            return False  # the node is out of threads; try again when next due
        self.thread = thread
        return True

    def _run(self):
        started = time.monotonic()
        try:
            self.result = (self.read(), started)
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
        finally:
            self.reading = False
            self.on_end()


def latest(sources):
    """Returns ({name: value}, {name: age in seconds, or None if never read} of those not current)."""
    now = time.monotonic()
    values, stale = {}, {}
    for name, source in sources.items():
        values[name], read_at = source.result
        if read_at is None:
            stale[name] = None
        elif now - read_at > source.max_age:
            stale[name] = round(now - read_at)
    return values, stale


# --- CPU -------------------------------------------------------------------


def read_cpu_times():
    """{name: (total, idle, iowait)} for the aggregate ("cpu") and each core."""
    times = {}
    with open("/proc/stat", "r") as f:
        for line in f:
            if not line.startswith("cpu"):
                break  # the cpu rows come first
            parts = line.split()
            vals = [int(x) for x in parts[1:9]]
            times[parts[0]] = (sum(vals), vals[3] + vals[4], vals[4])
    return times


def cpu_usage(prev, cur):
    def busy_pct(name):
        total, idle, _ = cur[name]
        prev_total, prev_idle, _ = prev.get(name, cur[name])
        elapsed = total - prev_total
        return round(100.0 * (1.0 - (idle - prev_idle) / elapsed), 1) if elapsed > 0 else 0.0

    cores = sorted((n for n in cur if n != "cpu"), key=lambda n: int(n[3:]))
    total, _, iowait = cur["cpu"]
    prev_total, _, prev_iowait = prev.get("cpu", cur["cpu"])
    elapsed = total - prev_total
    return {
        "usagePct": busy_pct("cpu"),
        "perCorePct": [busy_pct(n) for n in cores],
        "freqMhz": [
            round(read_int(f"/sys/devices/system/cpu/{n}/cpufreq/scaling_cur_freq") / 1000)
            for n in cores
        ],
        "iowaitPct": round(100.0 * (iowait - prev_iowait) / elapsed, 1) if elapsed > 0 else 0.0,
    }


# --- Memory ----------------------------------------------------------------


def read_memory():
    info = {}
    with open("/proc/meminfo", "r") as f:
        for line in f:
            key, _, rest = line.partition(":")
            info[key] = int(rest.split()[0]) * 1024
    total = info.get("MemTotal", 0)
    available = info.get("MemAvailable", 0)
    return {
        "totalBytes": total,
        "usedBytes": max(0, total - available),
        "availableBytes": available,
        "cachedBytes": info.get("Cached", 0) + info.get("SReclaimable", 0),
        "swapUsedBytes": max(0, info.get("SwapTotal", 0) - info.get("SwapFree", 0)),
    }


# --- GPU -------------------------------------------------------------------


NO_GPU = {
    "name": "GPU",
    "driver": "",
    "utilPct": 0.0,
    "tempC": 0.0,
    "tLimitMarginC": None,  # filled in from read_t_limit
    "powerW": 0.0,
    "clockGrMhz": 0.0,
    "pstate": "",
    "processes": [],
}


class SmiLoop:
    """An nvidia-smi query left running, because starting nvidia-smi is nearly all of its cost.

    Its output counts only when all of it can be read. Anything else ends it, and the value comes
    from a single run, as it does at first: a fault that only the running one still has is not shown.
    """

    def __init__(self, cmd, separator, parse, single):
        self.cmd = [*cmd, "-lms", str(SMI_LOOP_MS)]
        self.separator = separator  # what the loop prints between two readings
        self.parse = parse  # raises ValueError for a reading that is not complete
        self.single = single  # the same value from one run
        self.proc = None
        self.restart_at = 0.0

    def read(self):
        value = self._newest() if self.proc else None
        if value is None:
            value = self.single()
            if not self.proc and time.monotonic() >= self.restart_at:
                self._start()
        return value

    def _start(self):
        self.printed_at = time.monotonic()
        self.restart_at = self.printed_at + SMI_RESTART_SEC
        try:
            self.proc = subprocess.Popen(self.cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        except OSError:
            return  # single runs carry on
        running.add(self.proc)
        if stopping.is_set():  # after the add, as in run_cmd
            self.proc.kill()
        os.set_blocking(self.proc.stdout.fileno(), False)
        self.partial = b""

    def _stop(self):
        with self.proc:  # waits for the child, as in run_cmd
            self.proc.kill()
        running.discard(self.proc)
        self.proc = None

    def _newest(self):
        """The last whole reading printed since the previous call, or None."""
        now = time.monotonic()
        # Also true if nobody read for that long: the pipe may be full, and its contents old.
        late = now - self.printed_at > CMD_TIMEOUT_SEC
        if late or self.proc.poll() is not None:
            self._stop()
            return None
        *readings, self.partial = (self.partial + (self.proc.stdout.read() or b"")).split(self.separator)
        if not readings:
            return None
        self.printed_at = now
        try:
            return self.parse(readings[-1].decode(errors="replace"))
        except ValueError:
            self._stop()
            return None


GPU_QUERY = [
    "nvidia-smi",
    "--id=0",
    "--query-gpu=name,driver_version,utilization.gpu,temperature.gpu,power.draw,clocks.gr,pstate",
    "--format=csv,noheader,nounits",
]
UNSUPPORTED = ("[N/A]", "[Not Supported]")  # the GPU does not have this value; other text is an error


def parse_gpu(line, unsupported=()):
    parts = [p.strip() for p in line.split(",")]
    if len(parts) < 7 or any(p.startswith("[") and p not in unsupported for p in parts):
        raise ValueError(line)  # an error message, such as a driver version mismatch
    util, temp, power, clock = (0.0 if p in unsupported else float(p) for p in parts[2:6])
    return {
        "name": parts[0],
        "driver": parts[1],
        "utilPct": util,
        "tempC": temp,
        "powerW": power,
        "clockGrMhz": clock,
        "pstate": parts[6],
    }


def single_gpu():
    out = run_cmd(GPU_QUERY)
    return parse_gpu(out.splitlines()[0], UNSUPPORTED) if out else {}


def parse_apps(out):
    """[(pid, name, MiB)] from --query-compute-apps, where a name can only have commas shown as "?"."""
    rows, row = [], ""
    for line in out.split("\n"):
        if not row and (not line.strip() or line.strip() in UNSUPPORTED):
            continue
        if bool(row) == bool(re.match(r"\d+, ", line)):
            raise ValueError(out)  # not a process, or the one before it is incomplete
        row = f"{row}\n{line}" if row else line  # a name can contain line breaks
        pid, name, *memory = row.split(", ")
        if memory:
            if len(memory) > 1 or not (memory[0].isdigit() or memory[0] in UNSUPPORTED):
                raise ValueError(out)
            rows.append((int(pid), name.strip(), int(to_float(memory[0]))))
            row = ""
    if row:
        raise ValueError(out)
    return rows


PROCESS_LINES = ["GPU instance ID", "Compute instance ID", "Process ID", "Type", "Name", "Used GPU Memory"]


def parse_processes(out):
    """The same from -q -d PIDS, which lists every GPU and says "None" when one has no processes."""
    attached = re.search(r"^Attached GPUs +: (\d+)$", out, re.M)
    sections = re.split(r"^ +Processes(?= +:|$)", out, flags=re.M)[1:]
    if not attached or int(attached.group(1)) != len(sections):
        raise ValueError(out)
    rows = []
    for section in sections:
        first, *lines = section.split("\n")
        # Between two sections there is only the heading of the next GPU.
        lines = [line for line in lines if line.strip() and not re.fullmatch(r"GPU [0-9A-Fa-f:.]+", line)]
        if first.strip() == ": None" and not lines:
            continue
        labels = [line.partition(" : ")[0].strip() for line in lines]
        values = [line.partition(" : ")[2].strip() for line in lines]
        size = len(PROCESS_LINES)
        if first.strip() or not lines or labels != PROCESS_LINES * (len(lines) // size):
            raise ValueError(out)
        for i in range(0, len(lines), size):
            pid, kind, name, memory = values[i + 2 : i + size]
            if not re.fullmatch(r"[CGM](\+[CGM])*", kind) or not re.fullmatch(r"\d+ MiB", memory):
                raise ValueError(out)
            if kind != "G":  # C is compute, M compute through MPS, G graphics
                rows.append((int(pid), name, int(memory[:-4])))
    return rows


gpu_loop = SmiLoop(GPU_QUERY, b"\n", parse_gpu, single_gpu)
# The loop of --query-compute-apps prints nothing at all while there are no processes.
process_loop = SmiLoop(
    ["nvidia-smi", "-q", "-d", "PIDS"],
    b"\n\n\n",
    parse_processes,
    lambda: parse_apps(
        run_cmd(
            [
                "nvidia-smi",
                "--query-compute-apps=pid,process_name,used_gpu_memory",
                "--format=csv,noheader,nounits",
            ]
        )
    ),
)


def read_t_limit():
    out = run_cmd(["nvidia-smi", "-q", "-d", "TEMPERATURE"])
    match = re.search(r"GPU T\.Limit Temp\s*:\s*(\d+)", out)
    return int(match.group(1)) if match else None


def read_gpu():
    """Returns (gpu, bytes allocated by compute processes). Reports the first GPU."""
    gpu = {**NO_GPU, **gpu_loop.read(), "processes": []}
    allocated = 0
    for pid, name, memory_mib in process_loop.read():
        allocated += memory_mib * MIB
        cmdline = read_file(f"/proc/{pid}/cmdline").replace("\x00", " ").strip()
        gpu["processes"].append(
            {
                "pid": pid,
                "name": name,
                "memoryMiB": memory_mib,
                "cmdline": (cmdline or name)[:220],
            }
        )
    return gpu, allocated


# --- Thermals and fans -----------------------------------------------------


def read_hwmon(gpu_temp):
    """Returns (thermals, fans). The GPU is left out when its temperature is None."""
    fans, soc, nic, nvme, wifi = [], [], [], [], []
    for path in sorted(glob.glob("/sys/class/hwmon/hwmon*")):
        name = read_file(f"{path}/name")
        if name == "acpi_fan":
            fans.append(read_int(f"{path}/fan1_input"))
            continue
        millideg = read_int(f"{path}/temp1_input", None)
        if millideg is None:
            continue
        temp = millideg / 1000.0
        if name.startswith("acpitz"):
            soc.append(temp)
        elif name == "mlx5":
            nic.append(temp)
        elif name == "nvme":
            nvme.append(temp)
        elif "phy" in name:
            wifi.append(temp)

    sensors = [("GPU Die", gpu_temp)] if gpu_temp is not None else []
    if soc:
        sensors += [("SoC Peak", max(soc)), ("SoC Avg", sum(soc) / len(soc))]
    if nic:
        sensors.append(("ConnectX NIC", max(nic)))
    if nvme:
        sensors.append(("NVMe", max(nvme)))
    if wifi:
        sensors.append(("Wi-Fi Radio", max(wifi)))
    thermals = [{"label": label, "tempC": round(temp, 1)} for label, temp in sensors]
    return thermals, (fans + [0, 0])[:2]


# --- Disk ------------------------------------------------------------------


def detect_root_disk():
    """Returns (device mounted at /, its name in /proc/diskstats)."""
    device = ""
    try:
        with open("/proc/mounts", "r") as f:
            for line in f:
                parts = line.split()
                if len(parts) >= 2 and parts[1] == "/" and parts[0].startswith("/dev/"):
                    device = parts[0]
    except OSError:
        pass
    if not device:
        return "", ""
    name = os.path.basename(os.path.realpath(device))
    if os.path.exists(f"/sys/class/block/{name}/partition"):
        # I/O counters live on the whole disk, the parent of the partition.
        name = os.path.basename(os.path.dirname(os.path.realpath(f"/sys/class/block/{name}")))
    return device, name


def read_disk_sectors(stat_name):
    try:
        with open("/proc/diskstats", "r") as f:
            for line in f:
                parts = line.split()
                if len(parts) >= 10 and parts[2] == stat_name:
                    return int(parts[5]), int(parts[9])
    except OSError:
        pass
    return None


def read_disk(device, stat_name, prev_sectors, elapsed):
    st = os.statvfs("/")
    used = (st.f_blocks - st.f_bfree) * st.f_frsize
    avail = st.f_bavail * st.f_frsize
    # Same formula as df: root-reserved blocks count as unavailable, so a disk
    # that ordinary processes can no longer write to reads as 100%.
    used_pct = round(100.0 * used / (used + avail), 2) if used + avail > 0 else 0.0

    sectors = read_disk_sectors(stat_name)
    read_bps = write_bps = 0.0
    if sectors and prev_sectors and elapsed > 0:
        read_bps = max(0.0, (sectors[0] - prev_sectors[0]) * 512.0 / elapsed)
        write_bps = max(0.0, (sectors[1] - prev_sectors[1]) * 512.0 / elapsed)
    disk = {
        "device": device,
        "totalBytes": st.f_blocks * st.f_frsize,
        "usedBytes": used,
        "availBytes": avail,
        "usedPct": used_pct,
        "readBps": round(read_bps, 1),
        "writeBps": round(write_bps, 1),
    }
    return disk, sectors


# --- Network ---------------------------------------------------------------


def ipv4_interfaces():
    """{interface: ip_interface} using the first IPv4 address of each interface."""
    found = {}
    for line in run_cmd(["ip", "-o", "-4", "addr", "show"]).splitlines():
        parts = line.split()
        if len(parts) < 4 or parts[1] in found:
            continue
        try:
            found[parts[1]] = ipaddress.ip_interface(parts[3])
        except ValueError:
            continue
    return found


def default_route_interface():
    best = None
    try:
        with open("/proc/net/route", "r") as f:
            next(f, None)  # header
            for line in f:
                parts = line.split()
                if len(parts) > 6 and parts[1] == "00000000":
                    metric = int(parts[6])
                    if best is None or metric < best[0]:
                        best = (metric, parts[0])
    except (OSError, ValueError):
        pass
    return best[1] if best else ""


def classify_interfaces():
    """Returns ([(interface, role)], addresses).

    The NIC holding the default route is the LAN. Every other wired NIC with an
    address is a fabric interface, RDMA-capable ones first, then by network
    address. Peers can use different interface names on the same subnet.
    """
    addrs = ipv4_interfaces()
    lan = default_route_interface()
    fabric = []
    for name in addrs:
        base = f"/sys/class/net/{name}"
        wired = os.path.exists(f"{base}/device") and not os.path.exists(f"{base}/wireless")
        if wired and name != lan:
            fabric.append(name)
    fabric.sort(
        key=lambda n: (
            not os.path.isdir(f"/sys/class/net/{n}/device/infiniband"),
            int(addrs[n].network.network_address),
        )
    )
    roles = [(lan, "lan")] if lan in addrs else []
    roles += [(name, "fabric") for name in fabric]
    return roles, addrs


def read_interfaces(roles, addrs, prev_counters, elapsed):
    interfaces = []
    counters = {}  # Only consecutive observations can share the sample interval.
    for name, role in roles:
        base = f"/sys/class/net/{name}"
        rx = read_int(f"{base}/statistics/rx_bytes", None)
        tx = read_int(f"{base}/statistics/tx_bytes", None)
        rx_bps = tx_bps = 0.0
        if rx is not None and tx is not None:
            counters[name] = (rx, tx)
            if name in prev_counters and elapsed > 0:
                prev_rx, prev_tx = prev_counters[name]
                rx_bps = max(0.0, (rx - prev_rx) / elapsed)
                tx_bps = max(0.0, (tx - prev_tx) / elapsed)
        interfaces.append(
            {
                "name": name,
                "role": role,
                "ip": str(addrs[name].ip),
                "subnet": str(addrs[name].network),
                "operstate": read_file(f"{base}/operstate", "unknown"),
                # The kernel reports -1 (or an error) while the link is down.
                "speedMbps": max(0, read_int(f"{base}/speed")),
                "rxBytes": rx or 0,
                "txBytes": tx or 0,
                "rxBps": round(rx_bps, 1),
                "txBps": round(tx_bps, 1),
            }
        )
    return interfaces, counters


# --- Workloads -------------------------------------------------------------


def read_containers():
    out = run_cmd(
        [
            "docker",
            "ps",
            "-a",
            "--format",
            "{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}\t{{.Ports}}",
        ]
    )
    rows = []
    for line in out.splitlines():
        parts = line.split("\t")
        if len(parts) >= 5:
            rows.append(
                {
                    "id": parts[0],
                    "name": parts[1],
                    "image": parts[2],
                    "state": parts[3],
                    "status": parts[4],
                    "ports": parts[5] if len(parts) > 5 else "",
                }
            )
    rows.sort(key=lambda r: (r["state"] != "running", r["name"]))
    return rows


def subscribe_containers():
    """A socket that Docker writes to when a container starts, stops or is removed, or None.

    Without one (no Docker, no permission, a remote DOCKER_HOST) the list is still read every
    SLOW_EVERY ticks. Not a `docker events` child: that costs memory and could outlive the agent.
    """
    scheme, _, path = (os.environ.get("DOCKER_HOST") or "unix:///var/run/docker.sock").partition("://")
    if scheme != "unix":
        return None
    events = socket.socket(socket.AF_UNIX)
    events.setblocking(False)
    try:
        events.connect(path)
        # HTTP/1.0, so events are not chunked and a refusal ends the connection. The filter is
        # {"event":["start","die","destroy","remove"]}, because health checks cause other events
        # all day. "remove" is Podman's "destroy".
        events.sendall(
            b"GET /events?filters=%7B%22event%22%3A%5B%22start%22%2C%22die%22%2C%22destroy%22%2C%22remove%22%5D%7D"
            b" HTTP/1.0\r\n"
            b"Host: docker\r\n\r\n"
        )
    except OSError:
        events.close()
        return None
    return events


def still_subscribed(events):
    """Discards what Docker sent. False if it refused the subscription or ended it."""
    try:
        data = events.recv(65536)
    except OSError:
        return False
    return data != b"" and (b" 200 " in data[:16] or not data.startswith(b"HTTP/"))


def read_top_processes():
    out = run_cmd(["ps", "-eo", "pid,pcpu,rss,comm,args", "--sort=-rss", "--no-headers"])
    rows = []
    for line in out.splitlines()[:TOP_PROCESSES]:
        parts = line.split(None, 4)
        if len(parts) >= 4 and parts[0].isdigit():
            rows.append(
                {
                    "pid": int(parts[0]),
                    "cpuPct": to_float(parts[1]),
                    "rssBytes": int(parts[2]) * 1024,
                    "comm": parts[3],
                    "args": (parts[4] if len(parts) > 4 else parts[3])[:160],
                }
            )
    return rows


def read_listening_ports():
    seen = set()
    rows = []
    for line in run_cmd(["ss", "-tlnpH"]).splitlines():
        parts = line.split()
        if len(parts) < 4:
            continue
        addr, _, port = parts[3].rpartition(":")
        if not port.isdigit() or (addr, port) in seen:
            continue
        seen.add((addr, port))
        owner = re.search(r'\(\("([^"]+)"', " ".join(parts[5:]))
        rows.append({"addr": addr, "port": int(port), "process": owner.group(1) if owner else "system"})
    rows.sort(key=lambda r: r["port"])
    return rows


# --- Main loop -------------------------------------------------------------


# The server asks for "deflate": one raw deflate stream of the lines. Run by hand, the agent prints them plain.
deflate = zlib.compressobj(wbits=-15) if zlib and "deflate" in sys.argv[1:] else None


def send(message):
    data = (json.dumps(message, separators=(",", ":")) + "\n").encode()
    if deflate:
        # Each line is matched against earlier ones. The sync flush lets the server read this one now.
        data = deflate.compress(data) + deflate.flush(zlib.Z_SYNC_FLUSH)
        data = len(data).to_bytes(4, "big") + data
    sys.stdout.buffer.write(data)
    sys.stdout.flush()


def main():
    if deflate:
        # Tells the server where compression starts (agent-stream.ts); ends any unfinished banner line.
        sys.stdout.buffer.write(b"\n\0deflate\n")
    hostname = socket.gethostname()
    root_device, root_stat_name = detect_root_disk()
    prev_cpu = {}
    prev_net = {}
    prev_sectors = None
    prev_ts = None
    list_ended, wake = os.pipe()  # ends the wait for the next sample when a container list is in
    sources = {
        "gpu": Source(read_gpu, (NO_GPU, 0), 1),
        "tLimit": Source(read_t_limit, None, TOPOLOGY_EVERY),
        "interfaces": Source(classify_interfaces, ([], {}), TOPOLOGY_EVERY),
        "containers": Source(read_containers, [], SLOW_EVERY, lambda: os.write(wake, b".")),
        "ports": Source(read_listening_ports, [], SLOW_EVERY),
        "topProcesses": Source(read_top_processes, [], SLOW_EVERY),
    }
    containers = sources["containers"]
    events = None
    changed = False  # a container changed since the last list was started
    next_list = 0.0
    tick = 0

    while True:
        tick_start = time.monotonic()
        deadline = tick_start + (GRACE_SEC if tick else FIRST_GRACE_SEC)
        if events is None and tick % SLOW_EVERY == 0:
            events = subscribe_containers()
        started = [source for source in sources.values() if source.refresh(tick)]
        for source in started:
            source.thread.join(max(0.0, deadline - time.monotonic()))
        sent = containers.result
        values, stale = latest(sources)

        now = time.monotonic()
        elapsed = now - prev_ts if prev_ts else 0.0
        prev_ts = now

        cpu_times = read_cpu_times()
        gpu, gpu_allocated = values["gpu"]
        gpu_unread = "gpu" in stale and stale["gpu"] is None
        roles, addrs = values["interfaces"]
        interfaces, prev_net = read_interfaces(roles, addrs, prev_net, elapsed)
        memory = read_memory()
        memory["gpuAllocatedBytes"] = gpu_allocated
        thermals, fans = read_hwmon(None if gpu_unread else gpu["tempC"])
        disk, prev_sectors = read_disk(root_device, root_stat_name, prev_sectors, elapsed)
        load = (read_file("/proc/loadavg", "0 0 0").split() + ["0", "0", "0"])[:3]

        payload = {
            "hostname": hostname,
            "uptimeSec": int(to_float(read_file("/proc/uptime", "0").split()[0])),
            "loadAvg": [to_float(x) for x in load],
            "cpu": cpu_usage(prev_cpu, cpu_times),
            "memory": memory,
            "gpu": {**gpu, "tLimitMarginC": values["tLimit"]},
            "thermals": thermals,
            "fansRpm": fans,
            "disk": disk,
            "interfaces": interfaces,
            "containers": values["containers"],
            "topProcesses": values["topProcesses"],
            "ports": values["ports"],
        }
        if stale:
            payload["stale"] = stale
        prev_cpu = cpu_times

        send(payload)
        tick += 1
        next_tick = max(time.monotonic() + 0.1, tick_start + INTERVAL_SEC)
        while (now := time.monotonic()) < next_tick:
            if containers.result is not sent:
                sent = containers.result
                send({"containers": sent[0]})
            if changed and now >= next_list and containers.start():
                changed = False
                next_list = now + EVENT_GAP_SEC
            # Once a list is needed, further events add nothing: they stay in the socket until it starts.
            watched = [list_ended] if changed or events is None else [list_ended, events]
            wake_at = min(next_tick, next_list) if changed and now < next_list else next_tick
            ready = select.select(watched, [], [], wake_at - now)[0]
            if list_ended in ready:
                os.read(list_ended, 64)
            if events in ready:
                changed = still_subscribed(events)
                if not changed:
                    events.close()
                    events = None


if __name__ == "__main__":
    try:
        main()
    except (BrokenPipeError, KeyboardInterrupt):
        # The control plane disconnected; nothing left to report to.
        pass
    finally:
        stop()
