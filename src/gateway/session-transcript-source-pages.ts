import { jsonStringByteLengthUpToLimit } from "../infra/json-utf8-bytes.js";
import type {
  ReadSessionMessagesAsyncOptions,
  ReadSessionMessagesResult,
  SessionTranscriptReader,
  SessionTranscriptReadOptions,
  SessionTranscriptReadScope,
  SessionTranscriptSourceCursor,
  SessionTranscriptSourcePageOptions,
} from "./session-transcript-read.types.js";

export const SOURCE_PAGE_MAX_MESSAGES = 128;
export const SOURCE_PAGE_MAX_BYTES = 8 * 1024 * 1024;

/** Charge a bounded display row independently of its discarded payload. */
export const MAX_OVERSIZED_TRANSCRIPT_RECORD_BYTES = 256 * 1024;
export const TRANSCRIPT_OVERSIZED_MESSAGE_PLACEHOLDER = "[chat.history omitted: message too large]";

/** A page stands in for a row past its own budget, never below the hard ceiling. */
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

/** Each pull releases its snapshot before the consumer or the next worker request runs. */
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

/** Array contracts (plugin hooks and model context) collect the same bounded source pages. */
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

/** Retain bounded row identity without copying the oversized display payload. */
export function oversizedTranscriptStandIn(identity: {
  id?: string | null;
  parentId?: string | null;
  type?: string | null;
  role?: string | null;
}): Record<string, unknown> {
  // Four encoded identity fields share less than half the charged record budget.
  // Omit an oversized field whole; truncating it would invent a different identity.
  const maxFieldBytes = MAX_OVERSIZED_TRANSCRIPT_RECORD_BYTES / 8;
  const bounded = (value: string | null | undefined) =>
    value && jsonStringByteLengthUpToLimit(value, maxFieldBytes) <= maxFieldBytes
      ? value
      : undefined;
  const id = bounded(identity.id);
  const parentId = bounded(identity.parentId);
  const type = bounded(identity.type);
  return {
    ...(type ? { type } : {}),
    ...(id ? { id } : {}),
    ...(parentId ? { parentId } : {}),
    message: {
      role: bounded(identity.role) ?? "assistant",
      content: [{ type: "text", text: TRANSCRIPT_OVERSIZED_MESSAGE_PLACEHOLDER }],
      __openclaw: { truncated: true, reason: "oversized" },
    },
  };
}
