import { describe, expect, test } from "bun:test";
import path from "node:path";
import { constants, createDeflateRaw } from "node:zlib";
import { AgentLines, MAX_LINE_CHARS } from "./agent-stream";

const MARKER = Buffer.from("\n\0deflate\n");
const SAMPLES = Array.from({ length: 5 }, (_, i) => JSON.stringify({ tick: i, name: "service", state: "running" }));

/** One frame per text, as `send` in agent.py writes them. */
async function deflated(texts: string[]): Promise<Buffer[]> {
  const deflate = createDeflateRaw();
  let parts: Buffer[] = [];
  deflate.on("data", (part: Buffer) => parts.push(part));
  const blocks: Buffer[] = [];
  for (const text of texts) {
    deflate.write(text);
    await new Promise<void>((resolve) => deflate.flush(constants.Z_SYNC_FLUSH, () => resolve()));
    const frame = Buffer.concat(parts);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(frame.length);
    blocks.push(Buffer.concat([length, frame]));
    parts = [];
  }
  return blocks;
}

const samples = () => deflated(SAMPLES.map((sample) => `${sample}\n`));

const markerLines = ["", "\0deflate"];

function read(chunks: Iterable<Uint8Array>, input = new AgentLines()): { lines: string[]; error?: string } {
  const lines: string[] = [];
  try {
    for (const chunk of chunks) {
      input.add(chunk);
      for (let line = input.next(); line !== null; line = input.next()) lines.push(line);
    }
  } catch (err) {
    return { lines, error: (err as Error).message };
  }
  return { lines };
}

describe("AgentLines", () => {
  test("delivers each sample when it arrives, without waiting for more data", async () => {
    const input = new AgentLines();
    expect(read([MARKER], input)).toEqual({ lines: markerLines });
    for (const [i, block] of (await samples()).entries()) expect(read([block], input)).toEqual({ lines: [SAMPLES[i]] });
  });

  test("recognizes the marker after a banner with odd bytes and no final newline", async () => {
    const banner = Buffer.concat([
      Buffer.from("Welcome\r\n\0defl\0\0deflate \x1b[1m{not json\n"),
      Buffer.from([0xff, 0xc3, 0x00, 0x78, 0x9c, 0xe2, 0x82]),
    ]);
    const bytes = Buffer.concat([banner, MARKER, ...(await samples())]);
    expect(read([bytes])).toEqual({ lines: [...banner.toString().split("\n"), "\0deflate", ...SAMPLES] });
  });

  test("reads a stream that arrives byte by byte", async () => {
    const bytes = Buffer.concat([Buffer.from("banner\0"), MARKER, ...(await samples())]);
    expect(read([...bytes].map((byte) => Uint8Array.of(byte)))).toEqual({ lines: ["banner\0", "\0deflate", ...SAMPLES] });
  });

  test("reads plain lines when there is no marker", () => {
    const chunks = [Buffer.from(`banner\n${SAMPLES[0]}\n${SAMPLES[1].slice(0, 9)}`), Buffer.from(`${SAMPLES[1].slice(9)}\n`)];
    expect(read(chunks)).toEqual({ lines: ["banner", SAMPLES[0], SAMPLES[1]] });
  });

  test("drops the sample a lost connection cut short, without an error", async () => {
    const blocks = await samples();
    const partial = blocks[3].subarray(0, blocks[3].length / 2);
    expect(read([MARKER, ...blocks.slice(0, 3), partial])).toEqual({ lines: [...markerLines, ...SAMPLES.slice(0, 3)] });
  });

  test("reports garbage immediately after delivering earlier samples in the same chunk", async () => {
    const bytes = Buffer.concat([MARKER, ...(await samples()).slice(0, 3), Buffer.from("oops")]);
    expect(read([bytes])).toEqual({ lines: [...markerLines, ...SAMPLES.slice(0, 3)], error: "not a compressed line" });
  });

  test("rejects a complete frame with a damaged sync flush", async () => {
    const [block, damaged] = await samples();
    damaged[damaged.length - 1] = 0;
    expect(read([MARKER, block, damaged])).toEqual({ lines: [...markerLines, SAMPLES[0]], error: "a damaged compressed line" });
  });

  test("keeps lines larger than the zlib window and characters split between chunks intact", async () => {
    // An odd offset puts 3-byte characters across every power-of-two chunk boundary.
    const large = `{${"日本語€".repeat(50_000)}`;
    const blocks = await deflated([`${large}\n`, `${SAMPLES[0]}\n`, `${large}\n`]);
    expect(read([MARKER, ...blocks])).toEqual({ lines: [...markerLines, large, SAMPLES[0], large] });
  });

  test("stops at the line limit instead of inflating or buffering without end", async () => {
    const [bomb] = await deflated(["a".repeat(4 * MAX_LINE_CHARS)]);
    expect(read([MARKER, bomb])).toEqual({ lines: markerLines, error: expect.stringContaining("longer than") });
    const chunk = Buffer.alloc(65536, "a");
    const chunks = Array(MAX_LINE_CHARS / chunk.length + 1).fill(chunk);
    expect(read(chunks)).toEqual({ lines: [], error: expect.stringContaining("longer than") });
  });

  test("limits each plain line, not the whole chunk, including lines split before the newline", () => {
    const limit = "a".repeat(MAX_LINE_CHARS);
    expect(read([Buffer.from(`${limit}\nok\n`)])).toEqual({ lines: [limit, "ok"] });
    const error = expect.stringContaining("longer than");
    expect(read([Buffer.from(limit), Buffer.from("a\n")])).toEqual({ lines: [], error });
    expect(read([Buffer.from(`ok\n${limit}a\nafter\n`)])).toEqual({ lines: ["ok"], error });
    expect(read([Buffer.from(`ok\n${limit}a`)])).toEqual({ lines: ["ok"], error });
  });

  test("reads an hour of samples that arrive at once", async () => {
    const sample = `{"containers":"${"service running ".repeat(1300)}"}`;
    const blocks = await deflated(Array(3600).fill(`${sample}\n`));
    const { lines, error } = read([Buffer.concat([MARKER, ...blocks])]);
    expect(error).toBeUndefined();
    expect(lines.length).toBe(markerLines.length + 3600);
    expect(lines.every((line, i) => line === (markerLines[i] ?? sample))).toBe(true);
  });

  test("gives up on far more frames, or far more text in them, than an agent sends", async () => {
    const [tiny] = await deflated(["{}\n"]);
    const [long] = await deflated([`${"a".repeat(MAX_LINE_CHARS / 2)}\n`]);
    for (const [frame, count] of [[tiny, 100_000], [long, 1000]] as const) {
      const input = new AgentLines();
      expect(read([MARKER], input)).toEqual({ lines: markerLines });
      input.add(Buffer.concat(Array(count).fill(frame)));
      let lines = 0;
      expect(() => {
        while (input.next() !== null) lines++;
      }).toThrow("far more lines");
      expect(lines).toBeGreaterThan(0);
      expect(lines).toBeLessThan(count);
    }
  });
});

/** Runs main() of the real agent for three samples; no command is started. It reads /proc and /sys. */
describe.skipIf(process.platform !== "linux")("agent.py output", () => {
  const RUN = `
import sys, time
if sys.argv.pop(1) == "without-zlib":
    sys.modules["zlib"] = None
agent = {"__name__": "agent"}
exec(open(sys.argv.pop(1)).read(), agent)
agent["run_cmd"] = lambda *args, **kwargs: ""
time.sleep = lambda seconds: None
send, sent = agent["send"], []
def send_three(message):
    send(message)
    sent.append(message)
    if len(sent) == 3:
        sys.exit()
agent["send"] = send_three
agent["main"]()
`;
  const run = (zlib: "with-zlib" | "without-zlib", ...args: string[]) => {
    const { stdout, stderr } = Bun.spawnSync([
      ...["python3", "-u", "-c", RUN, zlib],
      ...[path.join(import.meta.dir, "agent.py"), ...args],
    ]);
    expect(stderr.toString()).toBe("");
    return stdout;
  };
  const expectSamples = (lines: string[]) =>
    expect(lines.map((line) => JSON.parse(line))).toEqual(Array(3).fill(expect.objectContaining({ containers: [] })));

  test("is plain JSON lines when run by hand", () => {
    expectSamples(run("with-zlib").toString().trimEnd().split("\n"));
  });

  test("is one compressed stream when the server asks for it", () => {
    const output = run("with-zlib", "deflate");
    expect(output.subarray(0, MARKER.length)).toEqual(MARKER);
    expect(output.includes("containers")).toBe(false);
    const { lines, error } = read([output]);
    expect(error).toBeUndefined();
    expectSamples(lines.slice(markerLines.length));
  });

  test("falls back to plain lines when Python has no zlib", () => {
    const output = run("without-zlib", "deflate");
    const lines = output.toString().trimEnd().split("\n");
    expectSamples(lines);
    expect(read([output])).toEqual({ lines });
  });
});
