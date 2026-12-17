import type { ReplyToMode } from "openclaw/plugin-sdk/config-contracts";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import type { FinalizedMsgContext, ReplyDispatchKind } from "openclaw/plugin-sdk/reply-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";

export function createWhatsAppReplyQuoting(
  context: Pick<FinalizedMsgContext, "ReplyToId" | "ReplyToIdFull">,
  { correlationId, replyToMode }: { correlationId?: string; replyToMode?: ReplyToMode },
) {
  const sourceId = normalizeOptionalString(correlationId);
  const swipeReplyTarget =
    normalizeOptionalString(context.ReplyToId) || normalizeOptionalString(context.ReplyToIdFull)
      ? sourceId
      : undefined;
  const queuedMode = replyToMode ?? (swipeReplyTarget ? "first" : undefined);
  return {
    durableTarget(payload: ReplyPayload, kind: ReplyDispatchKind) {
      return replyToMode === "off" || payload.replyToId === null
        ? null
        : (normalizeOptionalString(payload.replyToId) ??
            (kind === "final" && replyToMode !== "batched" ? swipeReplyTarget : undefined) ??
            null);
    },
    queuedOriginReply:
      sourceId && (queuedMode === "first" || queuedMode === "all")
        ? ({ source: "implicit", replyToId: sourceId, mode: queuedMode } as const)
        : undefined,
  };
}
