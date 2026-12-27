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

/** Delivers one chunk per read, then ends or, like a node that has gone quiet, stays open. */
function streamOf(chunks: Iterable<Uint8Array>, then: "ends" | "stays open" = "ends") {
  const source = chunks[Symbol.iterator]();
  const state = { cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = source.next();
      if (!next.done) controller.enqueue(next.value);
      else if (then === "ends") controller.close();
      else return new Promise(() => {});
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

function linesOf(input: AgentLines, chunk: Uint8Array): string[] {
  const lines: string[] = [];
  input.add(chunk);
  for (let line = input.next(); line !== null; line = input.next()) lines.push(line);
  return lines;
}

/** The JSON lines read, and the error that ended reading, if any. */
async function read(stream: ReadableStream<Uint8Array>): Promise<{ lines: string[]; error?: string }> {
  const lines: string[] = [];
  const input = new AgentLines();
  try {
    for await (const chunk of stream) lines.push(...linesOf(input, chunk).filter((line) => line.startsWith("{")));
  } catch (err) {
    return { lines, error: (err as Error).message };
  }
  return { lines };
}

describe("AgentLines", () => {
  test("delivers each sample when it arrives, without waiting for more data", async () => {
    const input = new AgentLines();
    expect(linesOf(input, MARKER)).toEqual(["", "\0deflate"]);
    for (const [i, block] of (await samples()).entries()) expect(linesOf(input, block)).toEqual([SAMPLES[i]]);
  });

  test("skips a banner, even one with odd bytes and no final newline", async () => {
    const banner = Buffer.concat([
      Buffer.from("Welcome\r\n\0defl\0\0deflate \x1b[1m{not json\n"),
      Buffer.from([0xff, 0xc3, 0x00, 0x78, 0x9c, 0xe2, 0x82]),
    ]);
    const { stream } = streamOf([Buffer.concat([banner, MARKER, ...(await samples())])]);
    expect(await read(stream)).toEqual({ lines: SAMPLES });
  });

  test("reads a stream that arrives byte by byte", async () => {
    const bytes = Buffer.concat([Buffer.from("banner\0"), MARKER, ...(await samples())]);
    const { stream } = streamOf([...bytes].map((byte) => Uint8Array.of(byte)));
    expect(await read(stream)).toEqual({ lines: SAMPLES });
  });

  test("reads plain lines when there is no marker", async () => {
    const { stream } = streamOf([Buffer.from(`banner\n${SAMPLES[0]}\n${SAMPLES[1].slice(0, 9)}`), Buffer.from(`${SAMPLES[1].slice(9)}\n`)]);
    expect(await read(stream)).toEqual({ lines: SAMPLES.slice(0, 2) });
  });

  test("drops the sample a lost connection cut short, without an error", async () => {
    const blocks = await samples();
    const { stream } = streamOf([MARKER, ...blocks.slice(0, 3), blocks[3].subarray(0, blocks[3].length / 2)]);
    expect(await read(stream)).toEqual({ lines: SAMPLES.slice(0, 3) });
  });

  test("reports garbage at once, also when the node then goes quiet", async () => {
    const blocks = await samples();
    const { stream, state } = streamOf([MARKER, ...blocks.slice(0, 3), Buffer.from("oops\n")], "stays open");
    expect(await read(stream)).toEqual({ lines: SAMPLES.slice(0, 3), error: expect.any(String) });
    expect(state.cancelled).toBe(true);
  });

  test("reports a compressed stream that ends while the connection stays open", async () => {
    const [block] = await samples();
    const lastBlock = Buffer.from([0x03, 0x00]); // empty and final
    const { stream } = streamOf([MARKER, block, lastBlock, Buffer.alloc(4)], "stays open");
    expect(await read(stream)).toEqual({ lines: SAMPLES.slice(0, 1), error: expect.any(String) });
  });

  test("keeps lines larger than the zlib window and characters split between chunks intact", async () => {
    // An odd offset puts 3-byte characters across every power-of-two chunk boundary.
    const large = `{${"日本語€".repeat(50_000)}`;
    const { stream } = streamOf([MARKER, ...(await deflated([`${large}\n`, `${SAMPLES[0]}\n`, `${large}\n`]))]);
    const { lines, error } = await read(stream);
    expect(error).toBeUndefined();
    expect(lines.map((line) => line === large)).toEqual([true, false, true]);
    expect(lines[1]).toBe(SAMPLES[0]);
  });

  test("stops at the line limit instead of inflating or buffering without end", async () => {
    const [bomb] = await deflated(["a".repeat(4 * MAX_LINE_CHARS)]);
    let sent = 0;
    function* endless() {
      for (; ; sent++) yield Buffer.alloc(65536, "a");
    }
    for (const chunks of [[MARKER, bomb], endless()]) {
      const { stream, state } = streamOf(chunks, "stays open");
      expect(await read(stream)).toEqual({ lines: [], error: expect.stringContaining("longer than") });
      expect(state.cancelled).toBe(true);
    }
    expect(sent * 65536).toBeLessThan(2 * MAX_LINE_CHARS);
  });

  test("reads an hour of samples that arrive at once", async () => {
    const sample = `{"containers":"${"service running ".repeat(1300)}"}`;
    const blocks = await deflated(Array(3600).fill(`${sample}\n`));
    const { lines, error } = await read(streamOf([Buffer.concat([MARKER, ...blocks])]).stream);
    expect(error).toBeUndefined();
    expect(lines.length).toBe(3600);
    expect(lines.every((line) => line === sample)).toBe(true);
  });

  test("gives up on far more frames, or far more text in them, than an agent sends", async () => {
    const [tiny] = await deflated(["{}\n"]);
    const [long] = await deflated([`${"a".repeat(MAX_LINE_CHARS / 2)}\n`]);
    for (const [frame, count] of [[tiny, 100_000], [long, 1000]] as const) {
      const input = new AgentLines();
      linesOf(input, MARKER);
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

  test("is one compressed stream when the server asks for it", async () => {
    const output = run("with-zlib", "deflate");
    expect(output.subarray(0, MARKER.length)).toEqual(MARKER);
    expect(output.includes("containers")).toBe(false);
    const { lines, error } = await read(streamOf([output]).stream);
    expect(error).toBeUndefined();
    expectSamples(lines);
  });

  test("falls back to plain lines when Python has no zlib", async () => {
    const output = run("without-zlib", "deflate");
    expectSamples(output.toString().trimEnd().split("\n"));
    expectSamples((await read(streamOf([output]).stream)).lines);
  });
});
