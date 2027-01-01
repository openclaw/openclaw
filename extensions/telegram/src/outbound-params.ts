import { parseStrictInteger } from "openclaw/plugin-sdk/number-runtime";

export {
  parseStrictInteger as normalizeTelegramReplyToMessageId,
  parseStrictNonNegativeInteger as parseTelegramMessageThreadId,
} from "openclaw/plugin-sdk/number-runtime";

export function parseTelegramReplyToMessageId(replyToId?: unknown): number | undefined {
  return parseStrictInteger(replyToId);
}

export function parseTelegramOutboundThread(threadId?: string | number | null) {
  const raw = typeof threadId === "string" ? threadId.trim() : threadId;
  const scoped = typeof raw === "string" ? /^(-?\d+):(?:topic:(\d+)|(-?\d+))$/.exec(raw) : null;
  return {
    messageThreadId: parseStrictInteger(scoped?.[2] ?? scoped?.[3] ?? raw),
    ...(scoped ? { expectedThreadChatId: scoped[1] } : {}),
  };
}

export function parseTelegramThreadId(threadId?: string | number | null): number | undefined {
  return parseTelegramOutboundThread(threadId).messageThreadId;
}
