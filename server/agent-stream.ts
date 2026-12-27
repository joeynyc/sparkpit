/** The last plain line, after which compressed lines follow. JSON has no NUL. Matches `main` in agent.py. */
export const MARKER_LINE = "\0deflate";
const MARKER = Buffer.from(`${MARKER_LINE}\n`);
/** The longest line, and the most compressed text in one read. More than 50 times a sample with 500 containers. */
export const MAX_LINE_CHARS = 8 * 1024 * 1024;
/** Three times the largest sample with 500 containers. Inflated, it is at most 1,032 times longer. */
const MAX_FRAME_BYTES = 32 * 1024;
/** How far back deflate can refer. */
const WINDOW_BYTES = 32 * 1024;
/** What a zlib sync flush, and so every frame, ends with. */
const SYNC_FLUSH = 0x0000ffff;
/** Starts a deflate block that holds WINDOW_BYTES as they are. */
const WINDOW_HEADER = [0x00, 0x00, 0x80, 0xff, 0x7f];
const FRAME_AT = WINDOW_HEADER.length + WINDOW_BYTES;
/** An empty last block. */
const END_OF_STREAM = [0x03, 0x00];
const NEWLINE = 0x0a;

/**
 * Inflates what `send` in agent.py wrote: for each write a length, then that many bytes of one deflate stream.
 * The agent compresses, not ssh: since OpenSSH 10.6 ssh compression no longer matches repeated text.
 *
 * Each frame is inflated in one call, as a stream of its own that starts with the text it can refer to. A
 * zlib stream object would remember that text itself, but its worker thread and garbage raised the CPU use
 * of an idle server by a sixth.
 */
class FrameInflater {
  /** One deflate stream: the previous output, then the frame being received, then an end. Reused. */
  private readonly input = Buffer.alloc(FRAME_AT + MAX_FRAME_BYTES + END_OF_STREAM.length);
  private lengthBytes = 0;
  private length = 0;
  private received = 0;

  constructor() {
    this.input.set(WINDOW_HEADER);
  }

  /** Adds the lines that `data` completes to `lines`. */
  push(data: Uint8Array, lines: string[]): void {
    let at = 0;
    let chars = 0;
    while (at < data.length) {
      if (this.lengthBytes < 4) {
        this.length = this.length * 256 + data[at++];
        if (++this.lengthBytes === 4 && (this.length < 4 || this.length > MAX_FRAME_BYTES)) {
          throw new Error("not a compressed line");
        }
        continue;
      }
      const part = data.subarray(at, at + this.length - this.received);
      this.input.set(part, FRAME_AT + this.received);
      at += part.length;
      this.received += part.length;
      if (this.received < this.length) return;
      const text = this.inflate();
      // A few bytes can hold very much text, so many such frames in one read would stall the server.
      chars += text.length;
      if (chars > MAX_LINE_CHARS) throw tooLong();
      for (const line of text.split("\n")) lines.push(line);
      this.lengthBytes = this.length = this.received = 0;
    }
  }

  /** The text of the frame received, whole lines without the last newline. */
  private inflate(): string {
    const end = FRAME_AT + this.length;
    if (this.input.readUInt32BE(end - 4) !== SYNC_FLUSH) throw new Error("a damaged compressed line");
    this.input.set(END_OF_STREAM, end);
    const output = Bun.inflateSync(this.input.subarray(0, end + END_OF_STREAM.length), { windowBits: -15 });
    if (output.length > WINDOW_BYTES + MAX_LINE_CHARS) throw tooLong();
    if (output.length <= WINDOW_BYTES || output[output.length - 1] !== NEWLINE) {
      throw new Error("a damaged compressed line");
    }
    this.input.set(output.subarray(-WINDOW_BYTES), WINDOW_HEADER.length);
    return new TextDecoder().decode(output.subarray(WINDOW_BYTES, -1));
  }
}

const tooLong = () => new Error(`more than ${MAX_LINE_CHARS} characters at once`);

/**
 * Splits what an agent sends into lines. Login banners and shell noise can come before the agent's own.
 * Without a marker (a Python without zlib) all of it is plain.
 */
export class AgentLines {
  private readonly decoder = new TextDecoder();
  private unfinished = "";
  private matched = 0; // bytes of the marker seen so far; it can be split between chunks
  private inflater: FrameInflater | null = null;

  /** The lines that `chunk` completes. Throws when it cannot be inflated or a line does not end. */
  push(chunk: Uint8Array): string[] {
    if (this.inflater) {
      const lines: string[] = [];
      this.inflater.push(chunk, lines);
      return lines;
    }

    const end = this.findMarker(chunk);
    const lines = this.decoder.decode(chunk.subarray(0, end), { stream: true }).split("\n");
    lines[0] = this.unfinished + lines[0];
    this.unfinished = lines.pop() ?? "";
    if (this.unfinished.length > MAX_LINE_CHARS) throw tooLong();
    if (this.matched === MARKER.length) {
      this.inflater = new FrameInflater();
      this.inflater.push(chunk.subarray(end), lines);
    }
    return lines;
  }

  /** Where the marker ends in `chunk`, or the length of `chunk`. */
  private findMarker(chunk: Uint8Array): number {
    let end = 0;
    while (end < chunk.length && this.matched < MARKER.length) {
      if (this.matched === 0) {
        const nul = chunk.indexOf(0, end);
        if (nul === -1) return chunk.length;
        end = nul + 1;
        this.matched = 1;
      } else {
        const byte = chunk[end++];
        this.matched = byte === MARKER[this.matched] ? this.matched + 1 : byte === 0 ? 1 : 0;
      }
    }
    return end;
  }
}
