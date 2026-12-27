/** The last plain line, after which compressed lines follow. JSON has no NUL. Matches `main` in agent.py. */
export const MARKER_LINE = "\0deflate";
const MARKER = Buffer.from(`${MARKER_LINE}\n`);
/** More than 50 times a sample with 500 containers. */
export const MAX_LINE_CHARS = 8 * 1024 * 1024;
/** Three times the largest sample with 500 containers. Inflated, it is at most 1,032 times longer. */
const MAX_FRAME_BYTES = 32 * 1024;
/** Frames that can be waiting after a pause: hours of samples, more than ssh and the network hold. */
const MAX_FRAME_BACKLOG = 20_000;
/** Frames per second above which a backlog builds up. An agent sends about one, or a few when containers change. */
const FRAMES_PER_SEC = 100;
/** A frame counts once more for each of these, so that a few bytes cannot stand for endless text. */
const CHARS_PER_FRAME = 16 * 1024;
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
  private data: Uint8Array = this.input.subarray(0, 0);
  private at = 0;
  private backlog = 0;
  private countedAt = performance.now();

  constructor() {
    this.input.set(WINDOW_HEADER);
  }

  /** Call only when `next` has returned null. */
  add(data: Uint8Array): void {
    this.data = data;
    this.at = 0;
  }

  /** The text of the next frame, or null when more data is needed. */
  next(): string | null {
    const { data } = this;
    while (this.at < data.length) {
      if (this.lengthBytes < 4) {
        this.length = this.length * 256 + data[this.at++];
        if (++this.lengthBytes === 4 && (this.length < 4 || this.length > MAX_FRAME_BYTES)) {
          throw new Error("not a compressed line");
        }
        continue;
      }
      const part = data.subarray(this.at, this.at + this.length - this.received);
      this.input.set(part, FRAME_AT + this.received);
      this.at += part.length;
      this.received += part.length;
      if (this.received < this.length) return null;
      const text = this.inflate();
      this.lengthBytes = this.length = this.received = 0;
      this.count(text);
      return text;
    }
    return null;
  }

  /** Gives up on a stream that no agent could have sent, rather than keep the server busy with it. */
  private count(text: string): void {
    const now = performance.now();
    this.backlog = Math.max(0, this.backlog - ((now - this.countedAt) / 1000) * FRAMES_PER_SEC);
    this.backlog += 1 + text.length / CHARS_PER_FRAME;
    this.countedAt = now;
    if (this.backlog > MAX_FRAME_BACKLOG) throw new Error("far more lines than an agent sends");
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

const tooLong = () => new Error(`a line is longer than ${MAX_LINE_CHARS} characters`);

/**
 * Splits what an agent sends into lines. Login banners and shell noise can come before the agent's own.
 * Without a marker (a Python without zlib) all of it is plain.
 */
export class AgentLines {
  private readonly decoder = new TextDecoder();
  private matched = 0; // bytes of the marker seen so far; it can be split between chunks
  private inflater: FrameInflater | null = null;
  /** The start of a plain line whose end has not arrived. */
  private unfinished = "";
  /** Text whose lines from `at` on have not been returned, or null. */
  private text: string | null = null;
  private at = 0;

  /** Takes the next data. Call only when `next` has returned null. */
  add(chunk: Uint8Array): void {
    if (this.inflater) {
      this.inflater.add(chunk);
      return;
    }
    const end = this.findMarker(chunk);
    const text = this.decoder.decode(chunk.subarray(0, end), { stream: true });
    const newline = text.lastIndexOf("\n");
    if (newline === -1) {
      this.unfinished += text;
      if (this.unfinished.length > MAX_LINE_CHARS) throw tooLong();
      return;
    }
    this.text = this.unfinished + text.slice(0, newline);
    this.unfinished = text.slice(newline + 1);
    if (this.matched === MARKER.length) {
      this.inflater = new FrameInflater();
      this.inflater.add(chunk.subarray(end));
    }
  }

  /**
   * The next complete line, or null when more data is needed. One at a time, so that the caller can pause.
   * Throws when the data cannot be inflated or a line does not end.
   */
  next(): string | null {
    const text = this.text ?? this.inflater?.next() ?? null;
    if (text === null) {
      // Report an oversized tail only after delivering the complete lines before it.
      if (this.unfinished.length > MAX_LINE_CHARS) throw tooLong();
      return null;
    }
    const start = this.at;
    const newline = text.indexOf("\n", start);
    if ((newline === -1 ? text.length : newline) - start > MAX_LINE_CHARS) throw tooLong();
    if (newline === -1) {
      this.text = null;
      this.at = 0;
      return text.slice(start);
    }
    this.text = text;
    this.at = newline + 1;
    return text.slice(start, newline);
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
