import type { SessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.js";
import { SessionTranscriptReadFenceError } from "../config/sessions/session-transcript-read-fence.js";
import { readSessionTranscriptAccountingAsync } from "../gateway/session-transcript-readers.js";

/** Read raw transcript pressure without changing stored accounting. */
export async function readCompactionTranscriptBytes(params: {
  target: SessionTranscriptRuntimeTarget;
  signal?: AbortSignal;
}): Promise<number | undefined> {
  try {
    const { byteSize } = await readSessionTranscriptAccountingAsync(
      params.target,
      { includeByteSize: true, includeUsage: false },
      params.signal,
    );
    params.signal?.throwIfAborted();
    return byteSize;
  } catch (error) {
    params.signal?.throwIfAborted();
    if (error instanceof SessionTranscriptReadFenceError) {
      throw error;
    }
    return undefined;
  }
}
