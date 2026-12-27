const HOLD_MS = 1000;
const HOLD_CHARS = 64 * 1024;

/**
 * Passes a terminal's output on, in larger and rarer pieces while the terminal is out of sight:
 * xterm.js redraws all rows after each write that scrolls, visible or not. Nothing is dropped.
 */
export class HeldOutput {
  private visible = true;
  private held = "";
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly write: (text: string) => void) {}

  add(text: string): void {
    this.held += text;
    if (this.visible || this.held.length >= HOLD_CHARS) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), HOLD_MS);
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (visible) this.flush();
  }

  flush(): void {
    const text = this.held;
    this.discard();
    if (text) this.write(text);
  }

  /** For a terminal that is going away. */
  discard(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.held = "";
  }
}
