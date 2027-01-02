import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  isReplyPayloadStatusNotice,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../auto-reply/reply-payload.js";
import { getChannelPlugin } from "../channels/plugins/registry.js";
import { hasReplyPayloadContent } from "../interactive/payload.js";
import { trimTextPreservingCode } from "../shared/text/trim-code-text.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";
import { extractTtsDirectiveFacts } from "./directive-facts.js";

export const SPEECH_OFF_ONLY_FALLBACK_TEXT =
  "Audio reply omitted because speech is not enabled for this reply.";

function hasVisibleReplyContent(payload: ReplyPayload, channel?: string): boolean {
  const channelId = payload.channelData ? normalizeMessageChannel(channel) : null;
  const hasChannelData = channelId
    ? getChannelPlugin(channelId)?.messaging?.hasStructuredReplyPayload?.({ payload })
    : undefined;
  return hasReplyPayloadContent(payload, { trimText: true, hasChannelData });
}

export function applySpeechOffVisibleFallback(params: {
  payload: ReplyPayload;
  channel?: string;
  kind?: "tool" | "block" | "final";
  hadSpeechOnlyText: boolean;
}): ReplyPayload {
  if (
    !params.hadSpeechOnlyText ||
    params.kind === "block" ||
    params.kind === "tool" ||
    hasVisibleReplyContent(params.payload, params.channel)
  ) {
    return params.payload;
  }
  const fallback = copyReplyPayloadMetadata(params.payload, {
    ...params.payload,
    text: SPEECH_OFF_ONLY_FALLBACK_TEXT,
  });
  return setReplyPayloadMetadata(fallback, { ttsTextFallback: true });
}

export function stripTtsDirectivesForTextDelivery(params: {
  payload: ReplyPayload;
  channel?: string;
  kind?: "tool" | "block" | "final";
}): ReplyPayload {
  const { payload } = params;
  if (isReplyPayloadStatusNotice(payload) || payload.isReasoning || payload.isCommentary) {
    return payload;
  }
  const metadata = getReplyPayloadMetadata(payload);
  if (metadata?.commandReply) {
    return payload;
  }

  let nextPayload = payload;
  let hadSpeechOnlyText = Boolean(metadata?.tts?.text?.trim());
  if (!metadata?.tts && !metadata?.ttsDirectivesParsed && typeof payload.text === "string") {
    const extracted = extractTtsDirectiveFacts(payload.text);
    if (!extracted.facts) {
      return payload;
    }
    hadSpeechOnlyText = Boolean(extracted.facts.text?.trim());
    const visibleText = trimTextPreservingCode(extracted.cleanedText, "both");
    const nextText = visibleText.length > 0 ? visibleText : undefined;
    nextPayload =
      nextText === payload.text
        ? payload
        : copyReplyPayloadMetadata(payload, {
            ...payload,
            text: nextText,
          });
  }

  return applySpeechOffVisibleFallback({
    payload: nextPayload,
    channel: params.channel,
    kind: params.kind,
    hadSpeechOnlyText,
  });
}
