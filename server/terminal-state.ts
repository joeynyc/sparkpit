/** Where the parser is: in plain text, or inside which kind of escape sequence. */
const TEXT = 0;
const ESCAPE = 1;
const INTERMEDIATE = 2;
const CONTROL = 3;
const TITLE = 4;
const STRING = 5;

const code = (char: string) => char.charCodeAt(0);
const STRING_STARTS = new Set(["P", "X", "^", "_"].map(code));
const [ZERO, NINE, SEMICOLON] = ["0", "9", ";"].map(code);
const [QUESTION_MARK, EXCLAMATION_MARK, EQUALS, GREATER] = ["?", "!", "=", ">"].map(code);
const [BRACKET, CLOSING_BRACKET, LOWER_C, LOWER_H, LOWER_L, LOWER_P] = ["[", "]", "c", "h", "l", "p"].map(code);

/**
 * Private modes worth restoring: cursor keys, autowrap, cursor visibility, keypad, alternate screen,
 * mouse and focus reports, bracketed paste.
 */
const MODES = new Set([1, 7, 9, 25, 47, 66, 1000, 1002, 1003, 1004, 1006, 1016, 1047, 1049, 2004]);
const ALTERNATE_SCREEN = new Set([47, 1047, 1049]);
/** What a soft reset does to them. */
const SOFT_RESET = [[1, false], [7, true], [25, true], [66, false], [1004, false], [2004, false]] as const;
const MAX_PARAMS = 32;

/**
 * What a program that was cut off may have left behind goes back to normal, or it could garble all
 * later output: origin mode and scroll region (they move the cursor, so that is saved), then insert
 * mode, character sets and colors.
 */
const RESET_REGION = "\x1b7\x1b[?6l\x1b[r\x1b8";
const RESET_TEXT = "\x1b[4l\x1b(B\x1b)B\x0f\x1b[0m";
const SKIPPED_NOTE = "\r\n\x1b[33m[Some output skipped]\x1b[0m\r\n";

/**
 * Follows terminal output just closely enough to skip a part of it: finds where escape sequences
 * end, and remembers what the skipped part changed. Its memory is bounded, and its time per character.
 */
export class TerminalState {
  private at = TEXT;
  /** First character of a control sequence's own kind, such as "?" for private modes. */
  private prefix = 0;
  private readonly params: number[] = [];
  private param = 0;
  private alternateScreen = false;
  /** A full reset happened since the last `forget`. */
  private reset = false;
  /** Modes switched since then, the latest last. */
  private readonly switched = new Map<number, boolean>();

  /** Follows `text`. With `untilText`, only up to the end of an unfinished sequence. Returns where it stopped. */
  follow(text: string, untilText = false): number {
    for (let i = 0; i < text.length; i++) {
      if (this.at === TEXT) {
        if (untilText) return i;
        i = text.indexOf("\x1b", i);
        if (i < 0) break;
        this.at = ESCAPE;
        continue;
      }
      const next = text.charCodeAt(i);
      if (next === 0x1b) this.at = ESCAPE;
      else if (next === 0x18 || next === 0x1a || next === 0x9c) this.at = TEXT; // CAN, SUB, ST
      else if (this.at === CONTROL) this.control(next);
      else if (this.at === TITLE) this.at = next === 0x07 ? TEXT : TITLE;
      else if (this.at === ESCAPE) this.escape(next);
      else if (this.at === INTERMEDIATE && next >= ZERO) this.at = TEXT;
    }
    return text.length;
  }

  /** Starts over: the browser gets everything up to here. */
  forget(): void {
    this.reset = false;
    this.switched.clear();
  }

  /** What to send in place of the output since `forget`. */
  replacement(): string {
    // CAN ends a sequence of which the browser has seen only the start.
    let text = `\x18${this.reset ? "\x1bc" : ""}${RESET_REGION}`;
    for (const [mode, on] of this.switched) text += `\x1b[?${mode}${on ? "h" : "l"}`;
    // Once more, because the alternate screen has a region of its own.
    text += RESET_REGION + RESET_TEXT;
    // A full-screen program draws over its screen, and a note would shift it.
    return this.alternateScreen ? text : text + SKIPPED_NOTE;
  }

  /** The character after ESC. */
  private escape(next: number): void {
    if (next < 0x20) return;
    this.at = TEXT;
    if (next === BRACKET) {
      this.at = CONTROL;
      this.prefix = 0;
      this.params.length = 0;
      this.param = 0;
    } else if (next === CLOSING_BRACKET) {
      this.at = TITLE;
    } else if (STRING_STARTS.has(next)) {
      this.at = STRING;
    } else if (next < ZERO) {
      this.at = INTERMEDIATE;
    } else if (next === EQUALS || next === GREATER) {
      this.switch(66, next === EQUALS);
    } else if (next === LOWER_C) {
      this.reset = true;
      this.switched.clear();
      this.alternateScreen = false;
      // xterm.js leaves the cursor hidden.
      this.switch(25, true);
    }
  }

  /** A character after ESC [. */
  private control(next: number): void {
    if (next >= ZERO && next <= NINE) {
      this.param = Math.min(this.param * 10 + next - ZERO, 99_999);
    } else if (next === SEMICOLON) {
      if (this.params.length < MAX_PARAMS) this.params.push(this.param);
      this.param = 0;
    } else if (next >= 0x40) {
      this.at = TEXT;
      if (this.prefix === QUESTION_MARK && (next === LOWER_H || next === LOWER_L)) {
        this.params.push(this.param);
        for (const mode of this.params) if (MODES.has(mode)) this.switch(mode, next === LOWER_H);
      } else if (this.prefix === EXCLAMATION_MARK && next === LOWER_P) {
        for (const [mode, on] of SOFT_RESET) this.switch(mode, on);
      }
    } else if (next >= 0x20 && this.prefix === 0) {
      this.prefix = next;
    }
  }

  private switch(mode: number, on: boolean): void {
    if (ALTERNATE_SCREEN.has(mode)) this.alternateScreen = on;
    // Some modes replace each other (the kinds of mouse reports), so the order matters.
    this.switched.delete(mode);
    this.switched.set(mode, on);
  }
}
