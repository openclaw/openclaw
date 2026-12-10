import type { SessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.js";
import { SessionTranscriptReadFenceError } from "../config/sessions/session-transcript-read-fence.js";
import { readSessionTranscriptAccountingAsync } from "../gateway/session-transcript-readers.js";

export async function readCompactionTranscriptBytes(params: {
  target: SessionTranscriptRuntimeTarget;
  signal?: AbortSignal;
}): Promise<number | undefined> {
  const { target, signal } = params;
  try {
    const { byteSize } = await readSessionTranscriptAccountingAsync(
      target,
      { includeByteSize: true, includeUsage: false },
      signal,
    );
    signal?.throwIfAborted();
    return byteSize;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof SessionTranscriptReadFenceError) {
      throw error;
    }
    return undefined;
  }
}
