/** Characters sent but not yet acknowledged: ssh is paused above HIGH and resumed below LOW. */
const HIGH_WATER = 256 * 1024;
const LOW_WATER = 64 * 1024;
/**
 * A hidden tab may fall this far behind, because browsers let it parse only about once a second. It
 * never pauses ssh: past this point output is skipped. xterm.js discards beyond 50 million characters.
 */
const HIDDEN_HIGH_WATER = 8 * 1024 * 1024;
/** Newest output kept while skipping, enough for the last screens and the prompt. */
const KEPT_WHILE_SKIPPING = 64 * 1024;
const SKIPPED_NOTE = "\x1b[0m\r\n\x1b[33m[Output skipped: this tab could not keep up]\x1b[0m\r\n";
/**
 * Longest single pause, even if acknowledgements trickle in. A paused ssh cannot answer keepalives
 * and holds up the remote command.
 */
export const PAUSE_LIMIT_MS = 30_000;

/** Where cut-off output can start: at a line, an escape sequence, or at least a whole character. */
function safeStart(text: string): number {
  const line = text.indexOf("\n") + 1;
  const sequence = text.indexOf("\x1b");
  if (sequence >= 0 && (!line || sequence < line)) return sequence;
  return line || (/^[\udc00-\udfff]/.test(text) ? 1 : 0);
}

/**
 * Keeps one terminal's ssh at the pace of a browser that acknowledges output. Bun cannot stop reading
 * a PTY, and its socket queue drops frames when full, so the local ssh process is stopped instead;
 * ssh's own window then slows the remote command.
 */
export class TerminalFlow {
  private sent = 0;
  private acked = 0;
  private hidden = false;
  /** Set while ssh is stopped. */
  private pauseTimer: Timer | undefined;
  /** The browser is too far behind: ssh runs freely and only its newest output is kept. */
  private skipping = false;
  private skipped = 0;
  private kept = "";

  /** `send` returns false if the text was dropped. */
  constructor(
    private readonly ssh: Pick<Bun.Subprocess, "kill">,
    private readonly send: (text: string) => boolean
  ) {}

  output(text: string): void {
    if (this.skipping || !this.send(text)) {
      this.skipping = true;
      this.skipped += text.length;
      this.kept = (this.kept + text).slice(-KEPT_WHILE_SKIPPING);
      return;
    }
    this.sent += text.length;
    const behind = this.sent - this.acked;
    if (this.hidden) {
      this.skipping = behind > HIDDEN_HIGH_WATER;
    } else if (!this.pauseTimer && behind > HIGH_WATER) {
      this.ssh.kill("SIGSTOP");
      this.pauseTimer = setTimeout(() => {
        this.resume();
        this.skipping = true;
      }, PAUSE_LIMIT_MS);
    }
  }

  /** `total` counts every character the browser has parsed since the session began. */
  acknowledge(total: unknown): void {
    if (typeof total !== "number" || !(total > this.acked)) return;
    this.acked = Math.min(total, this.sent);
    if (this.sent - this.acked >= LOW_WATER) return;
    this.resume();
    this.catchUp();
  }

  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    if (hidden) this.resume();
  }

  /** Sends the output kept while skipping, after a note if some of it is gone. */
  catchUp(): void {
    if (!this.skipping) return;
    this.skipping = false;
    const { kept, skipped } = this;
    this.skipped = 0;
    this.kept = "";
    if (skipped > kept.length) this.output(SKIPPED_NOTE + kept.slice(safeStart(kept)));
    else if (kept) this.output(kept);
  }

  /** Lets ssh run again if it is paused. */
  resume(): void {
    if (!this.pauseTimer) return;
    clearTimeout(this.pauseTimer);
    this.pauseTimer = undefined;
    this.ssh.kill("SIGCONT");
  }
}

/** Ends a terminal's ssh. A paused one must run first: a stopped process does not act on SIGTERM. */
export function endTerminal(proc: Pick<Bun.Subprocess, "kill" | "terminal">, flow?: TerminalFlow): void {
  flow?.resume();
  proc.terminal?.close();
  proc.kill();
}
