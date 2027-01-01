import type {
  ReadSessionMessagesAsyncOptions,
  ReadSessionMessagesResult,
  SessionTranscriptReader,
  SessionTranscriptReadOptions,
  SessionTranscriptReadScope,
  SessionTranscriptSourceCursor,
  SessionTranscriptSourcePageOptions,
} from "./session-transcript-read.types.js";

export const EXACT_READ_GROUP_SIZE = 8;
export const SOURCE_PAGE_MAX_MESSAGES = 128;
export const SOURCE_PAGE_MAX_BYTES = 8 * 1024 * 1024;

export function resolveTranscriptStandInThresholdBytes(maxBytes: number): number {
  return Math.max(SOURCE_PAGE_MAX_BYTES, maxBytes);
}

export class SessionTranscriptSourceMessageTooLargeError extends Error {
  readonly code = "TRANSCRIPT_SOURCE_MESSAGE_TOO_LARGE";

  constructor() {
    super(`Chat history message exceeds the ${SOURCE_PAGE_MAX_BYTES}-byte page limit`);
    this.name = "SessionTranscriptSourceMessageTooLargeError";
  }
}

type SourceReader = SessionTranscriptReader["readSessionMessagesWithSourceAsync"];

export async function* iterateSessionTranscriptSourcePages(
  read: SourceReader,
  scope: SessionTranscriptReadScope,
  options: Omit<SessionTranscriptSourcePageOptions, "mode" | "cursor"> = {},
  signal?: AbortSignal,
): AsyncGenerator<ReadSessionMessagesResult> {
  let cursor: SessionTranscriptSourceCursor | undefined;
  do {
    signal?.throwIfAborted();
    const page = await read(scope, { ...options, mode: "page", cursor }, signal);
    signal?.throwIfAborted();
    yield page;
    cursor = page.nextCursor;
  } while (cursor);
}

export async function collectSessionTranscriptMessages(
  read: SourceReader,
  scope: SessionTranscriptReadScope,
  options: Extract<ReadSessionMessagesAsyncOptions, { mode: "full" }> &
    SessionTranscriptReadOptions,
): Promise<unknown[]> {
  const messages: unknown[] = [];
  for await (const page of iterateSessionTranscriptSourcePages(read, scope, options)) {
    for (const message of page.messages) {
      messages.push(message);
    }
  }
  return messages;
}
