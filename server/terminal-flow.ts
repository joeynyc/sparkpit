/** Characters the browser may have received but not parsed yet. */
const WINDOW = 256 * 1024;
/**
 * Newest output that waits for the browser. A pane shows and scrolls back about 1,000 rows, so
 * anything older has left it by the time the rest is parsed.
 */
const KEPT_OUTPUT = 1024 * 1024;
/** Longest escape sequence expected to be split between two chunks. */
const MAX_SEQUENCE = 64;
const MAX_COLORS = 16;
/** Sequences whose effect outlasts them: full reset, modes, scroll region, keypad, character set. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences start with ESC
const MODE = /\x1b(?:(c)|\[(\??)([\d;]+)([hl])|\[[\d;]*(r)|([=>])|([()])[0-9A-Z])/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences start with ESC
const COLOR = /\x1b\[[\d;:]*m/g;

/** Remembers the terminal state that dropped output had set, to replay it. */
class DroppedState {
  /** The last sequence for each mode, oldest first. */
  private readonly modes = new Map<string, string>();
  /** The last colors and text styles since they were reset. */
  private colors: string[] = [];

  scan(text: string): void {
    for (const [sequence, reset, isPrivate, numbers, setting, ...others] of text.matchAll(MODE)) {
      if (reset) this.modes.clear();
      if (numbers) for (const mode of numbers.split(";")) this.set(isPrivate + mode, `\x1b[${isPrivate}${mode}${setting}`);
      else this.set(others.find(Boolean) ?? "reset", sequence);
    }
    const plain = Math.max(text.lastIndexOf("\x1b[0m"), text.lastIndexOf("\x1b[m"));
    if (plain >= 0) this.colors = [];
    this.colors = [...this.colors, ...(text.slice(Math.max(plain, 0)).match(COLOR) ?? [])].slice(-MAX_COLORS);
  }

  replay(): string {
    // CAN ends a sequence of which the browser has seen only the start.
    return ["\x18", ...this.modes.values(), ...this.colors].join("");
  }

  private set(name: string, sequence: string): void {
    this.modes.delete(name);
    this.modes.set(name, sequence);
  }
}

/**
 * Sends one terminal's output no faster than its browser acknowledges it. ssh is never held up:
 * output that the browser is too slow for is dropped here, oldest first, once it could no longer be
 * seen or scrolled back to.
 */
export class TerminalFlow {
  private sent = 0;
  private acked = 0;
  private waiting: string[] = [];
  private waitingLength = 0;
  private dropped: DroppedState | undefined;

  constructor(private readonly send: (text: string) => void) {}

  output(text: string): void {
    const last = this.waiting.length - 1;
    // Small chunks are joined so that dropping stays cheap.
    if (last >= 0 && this.waiting[last].length < 16 * 1024) this.waiting[last] += text;
    else this.waiting.push(text);
    this.waitingLength += text.length;
    this.sendWaiting();
    while (this.waiting.length > 0 && this.waitingLength - this.waiting[0].length >= KEPT_OUTPUT) this.dropOldest();
  }

  /** `total` counts every character the browser has parsed since the session began. */
  acknowledge(total: unknown): void {
    if (typeof total !== "number" || !(total > this.acked)) return;
    this.acked = Math.min(total, this.sent);
    this.sendWaiting();
  }

  /** Sends all waiting output, whether or not the browser has kept up. */
  finish(): void {
    this.sendWaiting(Number.POSITIVE_INFINITY);
  }

  private sendWaiting(window = WINDOW): void {
    while (this.waiting.length > 0 && this.sent - this.acked < window) {
      let text = this.waiting.shift() ?? "";
      this.waitingLength -= text.length;
      if (this.dropped) text = this.dropped.replay() + text;
      this.dropped = undefined;
      this.sent += text.length;
      this.send(text);
    }
  }

  private dropOldest(): void {
    const oldest = this.waiting.shift() ?? "";
    // Its last escape sequence may continue in the next chunk, so it moves there.
    const sequence = oldest.lastIndexOf("\x1b");
    const end = sequence >= 0 && sequence > oldest.length - MAX_SEQUENCE ? sequence : oldest.length;
    this.waiting[0] = oldest.slice(end) + this.waiting[0];
    this.waitingLength -= end;
    this.dropped ??= new DroppedState();
    this.dropped.scan(oldest.slice(0, end));
  }
}
