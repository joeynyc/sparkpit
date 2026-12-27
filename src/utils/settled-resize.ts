/** A size that has not changed for this long is final. */
const REST_MS = 100;

/**
 * Takes on a single new size at once. In a run of them, as from dragging the window edge, only the
 * first and the last count: each one makes a full-screen remote program draw its whole screen again.
 */
export class SettledResize {
  private timer: NodeJS.Timeout | undefined;
  private held = false;

  constructor(private readonly apply: () => void) {}

  change(): void {
    if (this.timer) this.held = true;
    else this.apply();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const { held } = this;
      this.cancel();
      if (held) this.apply();
    }, REST_MS);
  }

  /** Forgets the run and any size still held. */
  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.held = false;
  }
}
