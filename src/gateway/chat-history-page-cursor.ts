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
  historical: z.literal(true).optional(),
  sessionId: z.string().min(1).max(1024),
  source: z.string().min(1).max(128),
  messageId: z.string().min(1).max(1024),
  direction: z.enum(["older", "newer"]),
  resetSeq: z.number().int().nonnegative().optional(),
  tailId: z.string().min(1).max(1024).optional(),
  seq: z.number().int().positive().optional(),
});
const encodedCursorSchema = z.union([
  cursorSchema,
  cursorSchema
    .omit({ historical: true, direction: true })
    .extend({ nav: cursorSchema.shape.direction })
    .transform(({ nav, ...anchor }) => ({
      ...anchor,
      direction: nav,
      navigationOnly: true as const,
    })),
  cursorSchema
    .omit({ historical: true, direction: true })
    .extend({ history: cursorSchema.shape.direction })
    .transform(({ history, ...anchor }) => ({
      ...anchor,
      direction: history,
      historical: true as const,
    })),
]);

export function encodeChatHistoryPageCursor(cursor: ChatHistoryPageCursor): string | undefined {
  if (!cursorSchema.safeParse(cursor).success) {
    return undefined;
  }
  const { historical, navigationOnly, direction, ...anchor } = cursor;
  const key = historical ? "history" : navigationOnly ? "nav" : "direction";
  const payload = { ...anchor, [key]: direction };
  const encoded = PREFIX + Buffer.from(JSON.stringify(payload)).toString("base64url");
  return encoded.length <= MAX_CURSOR_CHARS ? encoded : undefined;
}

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
    const parsed = encodedCursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor.slice(PREFIX.length), "base64url").toString("utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function resolveChatHistorySelectorError(
  { offset, messageId, cursor, sessionId }: ChatHistoryParams,
  pageCursor: ChatHistoryPageCursor | null | undefined,
  retainedSessionId: string | undefined,
): string | undefined {
  if (pageCursor === null) {
    return "invalid history page cursor";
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
  firstCappedSeq?: number,
): Pick<ChatHistoryResponsePage, "olderCursor" | "newerCursor"> {
  if (!anchor) {
    return {};
  }
  const firstCapped = readChatHistoryMessageId(capped[0]);
  const cappedOlder = capped.length > 0 && firstCapped !== readChatHistoryMessageId(original[0]);
  const oldest = cappedOlder ? firstCapped : (anchor.oldestMessageId ?? firstCapped);
  const newest = readChatHistoryMessageId(capped.at(-1)) ?? anchor.newestMessageId;
  const cursor = (messageId: string, direction: ChatHistoryPageCursor["direction"]) => {
    const navigation: ChatHistoryPageCursor = {
      sessionId: anchor.sessionId,
      source: anchor.source,
      ...(anchor.historical ? { historical: true } : {}),
      messageId,
      direction,
    };
    const learningCursor = {
      ...navigation,
      ...(!anchor.historical && { resetSeq: anchor.resetSeq }),
      ...(direction === "older" && anchor.direction === "older"
        ? { seq: cappedOlder ? firstCappedSeq : anchor.oldestSeq }
        : {}),
    };
    const tailId =
      direction === "older"
        ? (anchor.tailId ?? (!anchor.hasNewer ? anchor.newestMessageId : undefined))
        : undefined;
    return (
      (tailId ? encodeChatHistoryPageCursor({ ...learningCursor, tailId }) : undefined) ??
      encodeChatHistoryPageCursor(learningCursor) ??
      encodeChatHistoryPageCursor({ ...navigation, navigationOnly: true })
    );
  };
  return {
    ...(oldest && (anchor.hasOlder || cappedOlder) ? { olderCursor: cursor(oldest, "older") } : {}),
    ...(newest &&
    (anchor.hasNewer || (capped.length > 0 && newest !== readChatHistoryMessageId(original.at(-1))))
      ? { newerCursor: cursor(newest, "newer") }
      : {}),
  };
}
