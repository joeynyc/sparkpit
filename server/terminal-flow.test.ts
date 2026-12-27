import { expect, test } from "bun:test";
import { Terminal } from "@xterm/xterm";
import { TerminalFlow } from "./terminal-flow";

const KB = 1024;

/** A flow whose browser has parsed nothing yet. */
function collect() {
  const frames: string[] = [];
  const flow = new TerminalFlow((text) => frames.push(text));
  return { flow, text: () => frames.join("") };
}

/** Everything a person can see or scroll to in a real terminal, and the state further output meets. */
async function screenAfter(output: string): Promise<unknown> {
  const term = new Terminal({ cols: 300, rows: 100, allowProposedApi: true });
  await new Promise<void>((resolve) => term.write(output, resolve));
  const { normal, active } = term.buffer;
  const rows = Array.from({ length: normal.length }, (_, i) => normal.getLine(i)?.translateToString(true));
  // Text written next shows the current colors, styles and character set.
  await new Promise<void>((resolve) => term.write("\r\nqx", resolve));
  const cell = active.getLine(active.baseY + active.cursorY)?.getCell(0);
  const next = [cell?.getChars(), cell?.getFgColor(), cell?.getBgColor(), cell?.isBold(), cell?.isUnderline()];
  const state = { rows, screen: active.type, modes: { ...term.modes }, next };
  term.dispose();
  return state;
}

/** What a tab that parses nothing until the end was sent, for a flood that follows `before`. */
function slowTab(before: string, flood: string, chunk = 16_381): string {
  const { flow, text } = collect();
  const output = before + flood;
  for (let i = 0; i < output.length; i += chunk) flow.output(output.slice(i, i + chunk));
  flow.finish();
  expect(text().length).toBeLessThan(output.length - 500 * KB);
  return text();
}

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

test("after a flood, a slow tab ends up with the same screen, scrollback and state as a fast one", async () => {
  const lines = `${LOG}$ `;
  expect(await screenAfter(slowTab("", lines))).toEqual(await screenAfter(lines));
});

// Each program changes the terminal, and the change falls into the output that is dropped.
const LOST_IN_FLOOD: Record<string, string> = {
  "bracketed paste, cursor keys and mouse modes": "\x1b[?2004;1h\x1b[?1000h\x1b[?1000l\x1b[?1002h\x1b=",
  "a full-screen program that exits": "\x1b[?1049h\x1b[5;20r\x1b[2J\x1b[?1h\x1b=editor\x1b[r\x1b[?1l\x1b>\x1b[?1049l",
  "line drawing characters": "\x1b(0",
  "colors and styles": "\x1b[0m\x1b[1m\x1b[31m\x1b[44m",
  "a full reset after other modes": "\x1b[?2004h\x1b[?1h\x1bc\x1b[?2004h",
  "insert mode": "\x1b[4h",
};
for (const [what, sequences] of Object.entries(LOST_IN_FLOOD)) {
  test(`a slow tab is left in the right state: ${what}`, async () => {
    // Plain text, so that nothing in the flood itself puts the state right. Shifted through a chunk
    // border to cover sequences that are split between two chunks.
    const flood = "plain text of a log line\r\n".repeat(60_000);
    for (const shift of [0, 1 / 3, 2 / 3].map((part) => Math.floor(part * sequences.length))) {
      const before = "x".repeat(16_381 * 40 - shift);
      expect(await screenAfter(slowTab(before, sequences + flood))).toEqual(
        await screenAfter(before + sequences + flood)
      );
    }
  }, 20_000);
}

test("a window title cut short by dropped output does not swallow what follows", async () => {
  const flood = `rest of the title\x07${"plain text of a log line\r\n".repeat(60_000)}`;
  const before = `${"x".repeat(16_381 * 40)}\x1b]0;`;
  expect(await screenAfter(slowTab(before, flood))).toEqual(await screenAfter(before + flood));
});

test("colors that end inside the dropped output do not stay on", async () => {
  const flood = "plain text of a log line\r\n".repeat(120_000);
  const before = `\x1b[31mred${"x".repeat(600 * KB)}`;
  expect(await screenAfter(slowTab(before, `\x1b[m${flood}`))).toEqual(await screenAfter(`${before}\x1b[m${flood}`));
});
