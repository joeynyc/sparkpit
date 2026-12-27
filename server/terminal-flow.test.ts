import { expect, test } from "bun:test";
import { Terminal } from "@xterm/xterm";
import { TerminalFlow } from "./terminal-flow";

const KB = 1024;

/** A flow whose browser has parsed nothing yet. */
function collect() {
  let received = "";
  const flow = new TerminalFlow((text) => {
    received += text;
  });
  return { flow, text: () => received };
}

type Size = [cols: number, rows: number];

/** Writes to a real terminal. Returns all it shows or can scroll to, and the state further output meets. */
async function screenAfter(output: string[], resizeBeforeLast?: Size) {
  const term = new Terminal({ cols: 100, rows: 40, allowProposedApi: true });
  const write = (text: string) => new Promise<void>((resolve) => term.write(text, resolve));
  const last = output.pop() ?? "";
  for (const text of output) await write(text);
  if (resizeBeforeLast) term.resize(...resizeBeforeLast);
  await write(last);
  const { normal, active } = term.buffer;
  const rows = Array.from({ length: normal.length }, (_, i) => normal.getLine(i)?.translateToString(true));
  // Not in the public API, but a wrong one of these breaks a pane.
  // biome-ignore lint/suspicious/noExplicitAny: private fields
  const core = (term as any)._core;
  const state = {
    screen: active.type,
    modes: { ...term.modes },
    cursorHidden: core.coreService.isCursorHidden as boolean,
    region: [core.buffer.scrollTop, core.buffer.scrollBottom] as number[],
  };
  // Text written next shows the current colors, styles and character set.
  await write("\r\nqx");
  const cell = active.getLine(active.baseY + active.cursorY)?.getCell(0);
  const next = [cell?.getChars(), cell?.getFgColor(), cell?.getBgColor(), cell?.isBold()];
  term.dispose();
  return { rows, state, next };
}

const PLAIN_TEXT = ["q", -1, -1, 0];
const NORMAL_REGION = [0, 39];

const cut = (text: string, size = 16_381) =>
  Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));

/** What a tab that parses nothing until the end gets: at first, and when it catches up. */
function stalledTab(chunks: string[]): [string, string] {
  const { flow, text } = collect();
  for (const chunk of chunks) flow.output(chunk);
  const first = text();
  flow.finish();
  return [first, text().slice(first.length)];
}

/** Compares a tab that kept up with one that stalled. */
async function compare(chunks: string[]) {
  const fast = await screenAfter([chunks.join("")]);
  const slow = await screenAfter(stalledTab(chunks));
  return { fast, slow };
}

/** More than the window, so everything after it waits. */
const FULL_WINDOW = "x".repeat(16_381 * 40);
/** More than what is kept, so everything before it is dropped. Sets no state itself. */
const FLOOD = "plain text of a log line\r\n".repeat(60_000);

const LOG = Array.from(
  { length: 40_000 },
  (_, i) => `\x1b[32mINFO\x1b[0m seq=${i} \x1b[1;34m[loggers.py:123]\x1b[0m Avg generation throughput 84.7 tokens/s\r\n`
).join("");

test("a tab that keeps up gets every character, at once and in order", () => {
  const { flow, text } = collect();
  let expected = "";
  for (let i = 0; i < 5000; i++) {
    const chunk = `line ${i} é😀\x1b[3${i % 8}m\r\n`.repeat(20);
    expected += chunk;
    flow.output(chunk);
    expect(text().length).toBe(expected.length);
    flow.acknowledge(expected.length);
  }
  expect(text() === expected).toBe(true);
});

test("a tab that is briefly behind still gets every character", () => {
  const { flow, text } = collect();
  const burst = LOG.slice(0, 1200 * KB);
  for (let i = 0; i < burst.length; i += 4096) flow.output(burst.slice(i, i + 4096));
  expect(text().length).toBeLessThan(300 * KB);
  while (text().length < burst.length) {
    const before = text().length;
    flow.acknowledge(before - 31 * KB); // the browser reports only every 32K
    expect(text().length).toBeGreaterThan(before);
  }
  expect(text() === burst).toBe(true);
});

test("nonsense acknowledgements release nothing and buy no future credit", () => {
  const { flow, text } = collect();
  for (let i = 0; i < 40; i++) flow.output("x".repeat(16 * KB));
  const held = text().length;
  for (const bad of ["300000", null, undefined, Number.NaN, -1, {}]) flow.acknowledge(bad);
  expect(text().length).toBe(held);
  flow.acknowledge(Number.MAX_VALUE);
  expect(text().length).toBeLessThan(held + 300 * KB);
});

test("after a flood, a slow tab ends up with the same screen and scrollback as a fast one", async () => {
  const { fast, slow } = await compare(cut(`${LOG}$ `));
  expect(slow).toEqual(fast);
});

test("a note shows where output was skipped if that can still be seen", async () => {
  const progress = Array.from({ length: 60_000 }, (_, i) => `\r downloading ${i} of 60000 `).join("");
  const slow = await screenAfter(stalledTab(cut(`${FULL_WINDOW}\r\nERROR: important\r\n${progress}\r\n$ `)));
  const seen = slow.rows.filter((row) => row && !/^x+$/.test(row));
  expect(seen).toEqual(["[Some output skipped]", " downloading 59999 of 60000 ", "$ "]);
});

test("a full-screen program gets no note, which would shift its screen", () => {
  const frame = "\x1b[1;1Hframe\x1b[40;1Hstatus";
  const [, rest] = stalledTab(cut(`${FULL_WINDOW}\x1b[?1049h${frame.repeat(60_000)}`));
  expect(rest).not.toContain("skipped");
});

// Each falls into the output that is dropped. The stalled tab must end up in the same state.
const SWITCHES: Record<string, string> = {
  "bracketed paste, cursor keys, autowrap": "\x1b[?2004;1h\x1b[?7l",
  "mouse reports": "\x1b[?1000h\x1b[?1006h",
  "mouse reports that end": "\x1b[?1000h\x1b[?1002h\x1b[?1000l",
  keypad: "\x1b=",
  "hidden cursor": "\x1b[?25l",
  "a full-screen program that runs": "\x1b[?1049h\x1b[?1h\x1b[?25l",
  "a full-screen program that exits": "\x1b[?1049h\x1b[?1h\x1b=editor\x1b[?1l\x1b>\x1b[?1049l",
  "a scroll region left behind on exit": "\x1b[?1049h\x1b[5;20rX\x1b[?1049l\x1b[r",
  "a full reset": "\x1b[?2004h\x1b[31mred\x1bc\x1b[?1h",
  "a full reset followed by an explicit cursor hide": "\x1bc\x1b[?25l",
  "a soft reset": "\x1b[?1000h\x1b[?25l\x1b[?1h\x1b[4h\x1b[5;20r\x1b[!p",
};
for (const [what, sequences] of Object.entries(SWITCHES)) {
  test(`a stalled tab ends up in the right state: ${what}`, async () => {
    // Shifted through a chunk border, to split the sequences.
    for (const shift of [0, 1 / 3, 2 / 3].map((part) => Math.floor(part * sequences.length))) {
      const { fast, slow } = await compare(cut(FULL_WINDOW.slice(shift) + sequences + FLOOD));
      expect(slow.state).toEqual(fast.state);
      expect(slow.next).toEqual(PLAIN_TEXT);
    }
  }, 20_000);
}

// These programs rely on a state that is only safe to put back to normal after a gap.
const LEFT_ON: Record<string, string> = {
  "a scroll region set on the alternate screen": "\x1b[?1049h\x1b[5;20rX\x1b[?1049l",
  "line drawing": "\x1b(0",
  "line drawing by shift out": "\x1b)0\x0e",
  "insert mode": "\x1b[4h",
  "origin mode": "\x1b[5;20r\x1b[?6h",
  "bold and many colors": `\x1b[1m${Array.from({ length: 20 }, (_, i) => `\x1b[3${i % 8}mw`).join("")}`,
};
for (const [what, sequences] of Object.entries(LEFT_ON)) {
  test(`a stalled tab goes back to normal: ${what}`, async () => {
    for (const chunks of [cut(FULL_WINDOW + sequences + FLOOD), cut(sequences + FULL_WINDOW + FLOOD)]) {
      const slow = await screenAfter(stalledTab(chunks));
      expect(slow.state).toMatchObject({ screen: "normal", region: NORMAL_REGION });
      expect(slow.state.modes).toMatchObject({ insertMode: false, originMode: false });
      expect(slow.next).toEqual(PLAIN_TEXT);
    }
  });
}

test("a pane that grew while its tab was behind uses all its rows", async () => {
  for (const sequences of ["\x1b[?1049h\x1b[5;20r\x1b[1;40r\x1b[?1049l", "\x1b[?1049h\x1b[1;39r"]) {
    const slow = await screenAfter(stalledTab(cut(FULL_WINDOW + sequences + FLOOD)), [100, 60]);
    expect(slow.state.region).toEqual([0, 59]);
  }
});

test("sequences split between the last chunk sent and the first dropped one take effect", async () => {
  for (const [before, start, end] of [
    ["", "\x1b[?104", "9h"],
    ["\x1b[?2004h", "\x1b[?200", "4l"],
    ["\x1b[31m", "\x1b[", "0m"],
    ["", "\x1b]0;title", " goes on\x07"],
  ]) {
    const size = 16_384;
    const sent = cut(before + "x".repeat(size * 16 - before.length - start.length) + start, size);
    const { fast, slow } = await compare([...sent, end + "y".repeat(16_000), ...cut(FLOOD)]);
    expect(slow.state).toEqual(fast.state);
    expect(slow.next).toEqual(PLAIN_TEXT);
  }
});

test("an inline image larger than all that is kept is not shown as text", async () => {
  const image = `\x1b]1337;File=inline=1:${"QUJD".repeat(500_000)}\x07`;
  for (const after of ["", "done\r\n$ "]) {
    const slow = await screenAfter(stalledTab(cut(FULL_WINDOW + image + after)));
    const text = slow.rows.join("\n");
    expect(text).not.toContain("QUJD");
    if (after) expect(text).toContain("done\n$ ");
  }
});

test("C1 ST ends a dropped title or control string before the next prompt", () => {
  const payload = "QUJD".repeat(500_000);
  for (const start of ["\x1b]0;", "\x1bPq"]) {
    const [, rest] = stalledTab([...cut(FULL_WINDOW + start + payload), "\u009cdone\r\n", "$ "]);
    expect(rest).not.toContain("QUJD");
    expect(rest).toContain("done\r\n$ ");
  }
});

test("random sequences leave a stalled tab in the state of a fast one", async () => {
  // A fixed seed, so that a failure repeats.
  let seed = 7;
  const random = (below: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % below;
  };
  const pick = (from: string[]) => from[random(from.length)];
  const modes = ["1", "7", "9", "25", "47", "66", "1000", "1002", "1003", "1004", "1006", "1047", "1049", "2004", "5"];
  const sequence = () =>
    pick([
      `\x1b[?${pick(modes)}${pick(["h", "l"])}`,
      `\x1b[?${pick(modes)};${pick(modes)}${pick(["h", "l"])}`,
      `\x1b[${random(50)};${random(50)}${pick(["H", "r", "m"])}`,
      pick(["\x1bc", "\x1b[!p", "\x1b=", "\x1b>", "\x1b7", "\x1b8", "\x1b(B", "\x1b#8", "\x1b[?1", "\x1b", "\x18"]),
      pick(["\x1b]0;title\x07", "\x1b]0;a\x1b\\", "\x1bPq#0\x1b\\", "\x1b_c\x1b\\", "\x1b[>4;1m", "\x1b[2 q"]),
      "text ",
    ]);
  for (let round = 0; round < 40; round++) {
    const mix = (length: number) => Array.from({ length }, sequence).join("");
    // Ends whatever sequence is open and any scroll region: only the kept part may set state after that.
    const before = `${mix(random(20))}\x18${FULL_WINDOW}`;
    const dropped = mix(1 + random(60));
    const after = `\x18\x1b[r${FLOOD}`;
    const chunks = cut(before + dropped + after, 4096 + random(9000));
    // Only dropped resets restore the cursor, unlike xterm.js. Later cursor changes still win.
    const fast = await screenAfter([before + dropped.replaceAll("\x1bc", "\x1bc\x1b[?25h") + after]);
    const slow = await screenAfter(stalledTab(chunks));
    expect({ round, ...slow.state }).toEqual({ round, ...fast.state });
  }
}, 60_000);

test("after a flood of mode changes, finishing emits fewer than 1100K characters", () => {
  const { flow, text } = collect();
  let mode = 0;
  for (let i = 0; i < 400; i++) flow.output(Array.from({ length: 1200 }, () => `\x1b[?${mode++}h`).join(""));
  const sent = text().length;
  flow.finish();
  expect(text().length - sent).toBeLessThan(1100 * KB);
});
