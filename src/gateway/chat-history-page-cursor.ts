import { z } from "zod";
import type { ChatHistoryParams } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import type {
  ChatHistoryPageAnchor,
  ChatHistoryPageCursor,
  ChatHistoryResponsePage,
} from "../config/sessions/session-history-types.js";
import { readChatHistoryMessageId } from "./session-history-tail.js";

const PREFIX = "history-page:";
const MAX_CURSOR_CHARS = 4096;
const cursorSchema = z.object({
  sessionId: z.string().min(1).max(1024),
  source: z.string().min(1).max(128),
  messageId: z.string().min(1).max(1024),
  direction: z.enum(["older", "newer"]),
});

function encodeChatHistoryPageCursor(cursor: ChatHistoryPageCursor): string | undefined {
  if (!cursorSchema.safeParse(cursor).success) {
    return undefined;
  }
  const encoded = PREFIX + Buffer.from(JSON.stringify(cursor)).toString("base64url");
  return encoded.length <= MAX_CURSOR_CHARS ? encoded : undefined;
}

/** Undefined is a delta cursor; null is a malformed page cursor. Neither grants access. */
export function decodeChatHistoryPageCursor(
  cursor: string | undefined,
): ChatHistoryPageCursor | null | undefined {
  if (!cursor?.startsWith(PREFIX)) {
    return undefined;
  }
  if (cursor.length > MAX_CURSOR_CHARS) {
    return null;
  }
  try {
    const parsed = cursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor.slice(PREFIX.length), "base64url").toString("utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function resolveChatHistorySelectorError(
  { offset, messageId, cursor, sessionId, restoreRange, limit, continuity }: ChatHistoryParams,
  pageCursor: ChatHistoryPageCursor | null | undefined,
  retainedSessionId: string | undefined,
): string | undefined {
  if (continuity && (!messageId || !sessionId || cursor !== undefined || offset !== undefined)) {
    return "continuity requires messageId and sessionId without cursor or offset";
  }
  if (pageCursor === null) {
    return "invalid history page cursor";
  }
  if (restoreRange && pageCursor?.direction !== "older") {
    return "restoreRange requires an older history page cursor";
  }
  if (restoreRange && (limit === undefined || restoreRange.fallbackLimit > limit)) {
    return "restoreRange requires a limit at least as large as fallbackLimit";
  }
  if (offset !== undefined && messageId !== undefined) {
    return "offset and messageId cannot be used together";
  }
  if (cursor !== undefined && (offset !== undefined || messageId !== undefined)) {
    return "cursor cannot be used with offset or messageId";
  }
  if (sessionId !== undefined && messageId === undefined) {
    return "sessionId requires messageId";
  }
  if (pageCursor && retainedSessionId && pageCursor.sessionId !== retainedSessionId) {
    return "history page cursor does not belong to retained chat history";
  }
  return undefined;
}

export function resolveChatHistoryPageCursors(
  anchor: ChatHistoryPageAnchor | undefined,
  capped: unknown[],
  original: unknown[],
): Pick<ChatHistoryResponsePage, "olderCursor" | "newerCursor"> {
  if (!anchor) {
    return {};
  }
  const firstCapped = readChatHistoryMessageId(capped[0]);
  const cappedOlder = capped.length > 0 && firstCapped !== readChatHistoryMessageId(original[0]);
  // Hidden rows already consumed by the reader are part of the page boundary.
  // Only response truncation moves that boundary to the first retained message.
  const oldest = cappedOlder ? firstCapped : (anchor.oldestMessageId ?? firstCapped);
  const newest = readChatHistoryMessageId(capped.at(-1)) ?? anchor.newestMessageId;
  const cursor = (messageId: string, direction: ChatHistoryPageCursor["direction"]) =>
    encodeChatHistoryPageCursor({
      sessionId: anchor.sessionId,
      source: anchor.source,
      messageId,
      direction,
    });
  return {
    ...(oldest && (anchor.hasOlder || cappedOlder) ? { olderCursor: cursor(oldest, "older") } : {}),
    ...(newest &&
    (anchor.hasNewer || (capped.length > 0 && newest !== readChatHistoryMessageId(original.at(-1))))
      ? { newerCursor: cursor(newest, "newer") }
      : {}),
  };
}
