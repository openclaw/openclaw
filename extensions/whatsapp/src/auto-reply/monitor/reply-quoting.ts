import type { ReplyToMode } from "openclaw/plugin-sdk/config-contracts";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import type { FinalizedMsgContext, ReplyDispatchKind } from "openclaw/plugin-sdk/reply-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";

export function createWhatsAppReplyQuoting(
  context: Pick<FinalizedMsgContext, "ReplyToId" | "ReplyToIdFull">,
  { correlationId, replyToMode }: { correlationId?: string; replyToMode?: ReplyToMode },
) {
  const swipeReplyTarget =
    normalizeOptionalString(context.ReplyToId) || normalizeOptionalString(context.ReplyToIdFull)
      ? normalizeOptionalString(correlationId)
      : undefined;
  return {
    durableTarget(payload: ReplyPayload, kind: ReplyDispatchKind) {
      return replyToMode === "off" || payload.replyToId === null
        ? null
        : (normalizeOptionalString(payload.replyToId) ??
            (kind === "final" ? swipeReplyTarget : undefined) ??
            null);
    },
    queuedOriginFirstReplyToId: replyToMode === undefined ? swipeReplyTarget : undefined,
  };
}
