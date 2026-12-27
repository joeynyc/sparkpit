import { TerminalState } from "./terminal-state";

/** Characters the browser may have received but not parsed yet. */
const WINDOW = 256 * 1024;
/**
 * Newest output that waits for the browser: normally more than the 1,000 rows a pane can scroll back
 * to, so that what is dropped before it would have scrolled away.
 */
const KEPT_OUTPUT = 1024 * 1024;

/**
 * Sends one terminal's output no faster than its browser acknowledges it. ssh is never held up:
 * output that the browser is too slow for is dropped here, oldest first, and a note takes its place.
 */
export class TerminalFlow {
  private sent = 0;
  private acked = 0;
  private waiting: string[] = [];
  private waitingLength = 0;
  /** Terminal state after all output that is no longer waiting. */
  private readonly state = new TerminalState();
  private dropped = false;

  constructor(private readonly send: (text: string) => void) {}

  output(text: string): void {
    // A sequence longer than all waiting output, such as an inline image, may still go on.
    if (this.dropped && this.waiting.length === 0) text = text.slice(this.state.follow(text, true));
    if (!text) return;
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
    if (this.dropped && this.waiting.length === 0) this.waiting.push("");
    this.sendWaiting(Number.POSITIVE_INFINITY);
  }

  private sendWaiting(window = WINDOW): void {
    while (this.waiting.length > 0 && this.sent - this.acked < window) {
      let text = this.waiting.shift() ?? "";
      this.waitingLength -= text.length;
      const replacement = this.dropped ? this.state.replacement() : "";
      this.dropped = false;
      this.state.follow(text);
      this.state.forget();
      text = replacement + text;
      this.sent += text.length;
      this.send(text);
    }
  }

  private dropOldest(): void {
    const oldest = this.waiting.shift() ?? "";
    this.waitingLength -= oldest.length;
    this.state.follow(oldest);
    this.dropped = true;
    // What waits must not start inside an escape sequence.
    while (this.waiting.length > 0) {
      const end = this.state.follow(this.waiting[0], true);
      this.waitingLength -= end;
      this.waiting[0] = this.waiting[0].slice(end);
      if (this.waiting[0]) return;
      this.waiting.shift();
    }
  }
}
