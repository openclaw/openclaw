import type { messagingApi } from "@line/bot-sdk";
import { buildLineQuickReplyFallbackText } from "./quick-reply-fallback.js";
import { withoutLineQuoteTokens } from "./quote-tokens.js";
import { isDefinitiveLineBadRequest } from "./send-retry.js";

type Message = messagingApi.Message;

export function getLinePushRecoveryMessages(params: {
  error: unknown;
  failedBatch: readonly Message[];
  unattemptedTail: readonly Message[];
  includeFailedBatch?: boolean;
  quickReplyLabels: readonly string[];
}): messagingApi.TextMessage[] {
  const { error, failedBatch, unattemptedTail } = params;
  if (
    !isDefinitiveLineBadRequest(error) ||
    !failedBatch.some((message) => message.type !== "text")
  ) {
    return [];
  }
  const candidates = [
    ...(params.includeFailedBatch === false
      ? []
      : (withoutLineQuoteTokens(failedBatch) ?? failedBatch)),
    ...unattemptedTail,
  ];
  const texts = candidates.filter((message) => message.type === "text");
  const quickReply = candidates.find((message) => message.quickReply)?.quickReply;
  if (quickReply) {
    const last = texts.at(-1);
    if (last) {
      texts[texts.length - 1] = { ...last, quickReply };
    } else {
      texts.push({
        type: "text",
        text: buildLineQuickReplyFallbackText(params.quickReplyLabels),
        quickReply,
      });
    }
  }
  return texts;
}
