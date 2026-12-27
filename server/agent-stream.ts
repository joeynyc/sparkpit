import { pipeline } from "node:stream";
import { constants, createInflate } from "node:zlib";

/** The last plain line, after which the zlib stream starts. JSON has no NUL. Matches `main` in agent.py. */
export const MARKER_LINE = "\0deflate";
const MARKER = Buffer.from(`${MARKER_LINE}\n`);
/** More than 50 times a sample with 500 containers. */
export const MAX_LINE_CHARS = 8 * 1024 * 1024;

/** The stream with its compressed part inflated. Without a marker (a Python without zlib) all of it is plain. */
async function* inflated(stdout: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stdout.getReader();
  let closed = false;
  async function* chunks(): AsyncGenerator<Uint8Array> {
    for (let next = await reader.read(); !next.done; next = await reader.read()) yield next.value;
    closed = true;
  }

  try {
    let matched = 0; // bytes of the marker seen so far; it can be split between chunks
    for await (const chunk of chunks()) {
      let end = 0;
      while (end < chunk.length && matched < MARKER.length) {
        if (matched === 0) {
          const nul = chunk.indexOf(0, end);
          end = nul === -1 ? chunk.length : nul + 1;
          if (nul !== -1) matched = 1;
        } else {
          const byte = chunk[end++];
          matched = byte === MARKER[matched] ? matched + 1 : byte === 0 ? 1 : 0;
        }
      }
      yield chunk.subarray(0, end);
      if (matched < MARKER.length) continue;

      const compressed = async function* () {
        yield chunk.subarray(end);
        yield* chunks();
      };
      // The agent compresses, not ssh: since OpenSSH 10.6 ssh compression no longer matches repeated text.
      // Z_SYNC_FLUSH accepts a stream cut short by a dropped connection.
      const inflate = createInflate({ finishFlush: constants.Z_SYNC_FLUSH });
      // Errors reach the reader of the returned stream, so the callback has nothing to do.
      yield* pipeline(compressed(), inflate, () => {});
      if (!closed) throw new Error("the compressed stream ended early");
      return;
    }
  } finally {
    // Also ends a read that is still waiting, so an error is reported without the node sending more.
    await reader.cancel();
  }
}

/**
 * The complete lines an agent sends, as soon as they arrive, and an empty list for data that completes
 * none. Login banners and shell noise can come before the agent's own. Throws when the data cannot be
 * inflated or a line does not end.
 */
export async function* agentLines(stdout: ReadableStream<Uint8Array>): AsyncGenerator<string[]> {
  const decoder = new TextDecoder();
  let unfinished = "";
  for await (const chunk of inflated(stdout)) {
    const lines = decoder.decode(chunk, { stream: true }).split("\n");
    lines[0] = unfinished + lines[0];
    unfinished = lines.pop() ?? "";
    yield lines;
    if (unfinished.length > MAX_LINE_CHARS) throw new Error(`a line is longer than ${MAX_LINE_CHARS} characters`);
  }
}
