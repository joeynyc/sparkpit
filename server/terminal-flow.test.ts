import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { endTerminal, PAUSE_LIMIT_MS, TerminalFlow } from "./terminal-flow";

const KB = 1024;
const MB = 1024 * KB;
let signals: string[];
let shown: string;
let socketFull: boolean;
let flow: TerminalFlow;

const ssh = { kill: (signal?: string | number) => void signals.push(String(signal ?? "SIGTERM")) };

beforeEach(() => {
  jest.useFakeTimers();
  signals = [];
  shown = "";
  socketFull = false;
  flow = new TerminalFlow(ssh, (text) => {
    if (!socketFull) shown += text;
    return !socketFull;
  });
});
afterEach(() => {
  jest.useRealTimers();
});

/** Half of a surrogate pair does not survive UTF-8. */
const hasWholeCharacters = (text: string) => Buffer.from(text).toString() === text;

/** What the tab gets after stalling behind `before` characters while `texts` were printed. */
function shownAfterStall(texts: string[], before = 300 * KB): string {
  flow.output("x".repeat(before));
  jest.advanceTimersByTime(PAUSE_LIMIT_MS);
  for (const text of texts) flow.output(text);
  expect(shown.length).toBe(before);
  flow.acknowledge(before);
  return shown.slice(before);
}

test("ssh is paused at the high-water mark and resumed only once most output is acknowledged", () => {
  flow.output("x".repeat(256 * KB));
  expect(signals).toEqual([]);
  flow.output("x".repeat(64 * KB));
  flow.output("x".repeat(16 * KB)); // was already in the PTY
  expect(signals).toEqual(["SIGSTOP"]);
  flow.acknowledge(200 * KB);
  expect(signals).toEqual(["SIGSTOP"]);
  flow.acknowledge(300 * KB);
  expect(signals).toEqual(["SIGSTOP", "SIGCONT"]);
  expect(shown.length).toBe(336 * KB);
});

test("nonsense acknowledgements neither resume ssh nor buy future credit", () => {
  flow.output("x".repeat(300 * KB));
  for (const bad of ["300000", null, undefined, Number.NaN, -1, {}]) flow.acknowledge(bad);
  expect(signals).toEqual(["SIGSTOP"]);
  flow.acknowledge(Number.MAX_VALUE);
  flow.output("x".repeat(300 * KB));
  expect(signals).toEqual(["SIGSTOP", "SIGCONT", "SIGSTOP"]);
});

test("a pause ends at the limit even if the tab keeps acknowledging a little", () => {
  flow.output("x".repeat(400 * KB));
  jest.advanceTimersByTime(PAUSE_LIMIT_MS / 2);
  flow.acknowledge(32 * KB);
  jest.advanceTimersByTime(PAUSE_LIMIT_MS / 2 - 1);
  flow.acknowledge(64 * KB);
  expect(signals).toEqual(["SIGSTOP"]);
  jest.advanceTimersByTime(1);
  expect(signals).toEqual(["SIGSTOP", "SIGCONT"]);
  // Still behind, so new output waits instead of stopping ssh again.
  flow.output("y");
  flow.acknowledge(96 * KB);
  expect(signals).toEqual(["SIGSTOP", "SIGCONT"]);
  flow.acknowledge(400 * KB);
  expect(shown).toEndWith("xy");
});

test("a stalled tab gets everything if little was held back", () => {
  expect(shownAfterStall(["one\r\n", "two\r\n"])).toBe("one\r\ntwo\r\n");
  flow.output("$ ");
  expect(shown).toEndWith("two\r\n$ ");
  expect(signals).toEqual(["SIGSTOP", "SIGCONT"]);
});

test("a tab stalled during a flood is told that output was skipped and still gets the prompt", () => {
  const lines = Array.from({ length: 100_000 }, (_, i) => `line ${i}\r\n`);
  const caughtUp = shownAfterStall([...lines, "$ "]);
  expect(caughtUp).toMatch(/^[^x]*Output skipped[^\n]*\r\nline \d+\r\n/);
  expect(caughtUp).toEndWith("line 99999\r\n$ ");
  expect(caughtUp.length).toBeLessThan(70 * KB);
});

test("skipped output without newlines resumes at an escape sequence", () => {
  // Every possible cut position within one repetition.
  const unit = "\x1b[10;20H\x1b[38;5;196m😀";
  for (let shift = 0; shift < unit.length; shift++) {
    shown = "";
    flow = new TerminalFlow(ssh, (text) => {
      shown += text;
      return true;
    });
    const caughtUp = shownAfterStall([unit.repeat(10_000), "z".repeat(shift)]);
    const [, resumed] = caughtUp.split("keep up]\x1b[0m\r\n");
    expect(resumed).toStartWith("\x1b[");
    expect(hasWholeCharacters(resumed)).toBe(true);
  }
});

test("skipped plain text without newlines is not cut through a character", () => {
  const caughtUp = shownAfterStall(["😀".repeat(100_000), "$"]);
  expect(hasWholeCharacters(caughtUp)).toBe(true);
  expect(caughtUp).toEndWith("😀$");
});

test("a hidden tab never pauses ssh: past its allowance the newest output is kept", () => {
  flow.setHidden(true);
  for (let i = 0; i < 9 * 16; i++) flow.output("x".repeat(64 * KB));
  flow.output("$ ");
  jest.advanceTimersByTime(PAUSE_LIMIT_MS * 2);
  expect(signals).toEqual([]);
  const sent = shown.length;
  expect(sent).toBeLessThan(9 * MB);
  // Slow parsing alone does not bring the output back in pieces, each with its own note.
  flow.acknowledge(MB);
  flow.setHidden(false);
  expect(shown.length).toBe(sent);
  flow.acknowledge(sent);
  expect(shown.slice(sent)).toMatch(/Output skipped.*\r\nx+\$ $/);
  expect(signals).toEqual([]);
});

test("hiding the tab releases a paused ssh, and showing it restores the normal limit", () => {
  flow.output("x".repeat(300 * KB));
  flow.setHidden(true);
  flow.output("x".repeat(300 * KB));
  expect(signals).toEqual(["SIGSTOP", "SIGCONT"]);
  flow.setHidden(false);
  flow.output("x");
  expect(signals).toEqual(["SIGSTOP", "SIGCONT", "SIGSTOP"]);
});

test("output the socket refuses is kept and arrives once the tab has caught up", () => {
  flow.output("x".repeat(200 * KB));
  socketFull = true;
  flow.output("refused ");
  socketFull = false;
  flow.output("$ ");
  flow.acknowledge(200 * KB);
  expect(shown.slice(200 * KB)).toBe("refused $ ");
});

test("ending a paused terminal lets ssh run before anything else", () => {
  flow.output("x".repeat(300 * KB));
  const terminal = { close: () => void signals.push("close") } as unknown as Bun.Terminal;
  endTerminal({ ...ssh, terminal }, flow);
  jest.advanceTimersByTime(PAUSE_LIMIT_MS * 2);
  expect(signals).toEqual(["SIGSTOP", "SIGCONT", "close", "SIGTERM"]);
});
