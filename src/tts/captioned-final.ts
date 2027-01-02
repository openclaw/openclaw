import type { PartialReplyPayload } from "../auto-reply/get-reply-options.types.js";
import { copyReplyPayloadMetadata, type ReplyPayload } from "../auto-reply/reply-payload.js";
import { trimTextPreservingCode } from "../shared/text/text-projection.js";
import { createTtsDirectiveTextStreamCleaner } from "./directive-facts.js";

export function mergeDeferredFinalText(streamedText: string, finalText?: string): string {
  const streamed = streamedText.trim();
  const final = finalText?.trim() ?? "";
  if (!streamed || streamed.replace(/\n{2,}/g, "\n") === final.replace(/\n{2,}/g, "\n")) {
    return final;
  }
  if (!final || streamed.startsWith(final)) {
    return streamed;
  }
  if (final.startsWith(streamed)) {
    return final;
  }
  return `${streamed}\n${final}`;
}

export function cleanDeferredFinalText(
  text: string | undefined,
  options?: Parameters<typeof createTtsDirectiveTextStreamCleaner>[0],
): string {
  if (!text) {
    return "";
  }
  const cleaner = createTtsDirectiveTextStreamCleaner(options);
  return `${cleaner.push(text)}${cleaner.flush()}`;
}

export function withCleanPartialReplies<Result>(
  onPartialReply: ((payload: PartialReplyPayload) => Result) | undefined,
) {
  return (
    onPartialReply &&
    ((payload: PartialReplyPayload) => {
      let cleaned: { text: string | undefined } | undefined;
      return onPartialReply({
        get text() {
          if (!cleaned) {
            const { text } = payload;
            cleaned = {
              text: text?.includes("[[")
                ? trimTextPreservingCode(createTtsDirectiveTextStreamCleaner().push(text), "both")
                : text,
            };
          }
          return cleaned.text;
        },
        mediaUrls: payload.mediaUrls,
      });
    })
  );
}

export function buildCaptionedFinalTextFallback(payload: ReplyPayload): ReplyPayload {
  return copyReplyPayloadMetadata(payload, {
    text: payload.text,
    delivery: payload.delivery,
    replyToId: payload.replyToId,
    replyToTag: payload.replyToTag,
    replyToCurrent: payload.replyToCurrent,
  });
}
