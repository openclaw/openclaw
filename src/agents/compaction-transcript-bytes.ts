import type { SessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.js";
import { SessionTranscriptReadFenceError } from "../config/sessions/session-transcript-read-fence.js";
import { readSessionTranscriptAccountingAsync } from "../gateway/session-transcript-readers.js";

/** Read compaction pressure without changing raw transcript accounting. */
export async function readCompactionTranscriptBytes(params: {
  target: SessionTranscriptRuntimeTarget;
  rawBytes: number | undefined;
  signal?: AbortSignal;
}): Promise<number | undefined> {
  const { signal } = params;
  let rawBytes = params.rawBytes;
  try {
    rawBytes ??= (
      await readSessionTranscriptAccountingAsync(
        params.target,
        { includeByteSize: true, includeUsage: false },
        signal,
      )
    ).byteSize;
    signal?.throwIfAborted();
    return rawBytes;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof SessionTranscriptReadFenceError) {
      throw error;
    }
    return rawBytes;
  }
}
