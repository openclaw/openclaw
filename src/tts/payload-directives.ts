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
import {
  createTtsDirectiveTextStreamCleaner,
  extractTtsDirectiveFacts,
} from "./directive-facts.js";

export const SPEECH_OFF_ONLY_FALLBACK_TEXT =
  "Audio reply omitted because speech is not enabled for this reply.";

export function cleanPartialTtsDirectiveText(text: string): string {
  if (!text.includes("[")) {
    return text;
  }
  const cleaner = createTtsDirectiveTextStreamCleaner();
  return trimTextPreservingCode(cleaner.push(text), "start");
}

export function splitReplyPayloadResponsePrefix(
  payload: ReplyPayload,
  text: string,
): { prefix?: string; body: string } {
  const prefix = getReplyPayloadMetadata(payload)?.responsePrefix;
  if (!prefix) {
    return { body: text };
  }
  if (text.startsWith(prefix)) {
    return { prefix, body: text.slice(prefix.length) };
  }
  const trimmedPrefix = prefix.trimEnd();
  if (trimmedPrefix && text.trim() === trimmedPrefix) {
    return { prefix, body: "" };
  }
  return { body: text };
}

function hasVisibleReplyContent(payload: ReplyPayload, channel?: string): boolean {
  const channelId = payload.channelData ? normalizeMessageChannel(channel) : null;
  const hasChannelData = channelId
    ? getChannelPlugin(channelId)?.messaging?.hasStructuredReplyPayload?.({ payload })
    : undefined;
  const textWithoutPrefix =
    typeof payload.text === "string"
      ? splitReplyPayloadResponsePrefix(payload, payload.text).body
      : payload.text;
  const contentPayload =
    textWithoutPrefix === payload.text ? payload : { ...payload, text: textWithoutPrefix };
  return hasReplyPayloadContent(contentPayload, { trimText: true, hasChannelData });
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
  const prefix = getReplyPayloadMetadata(params.payload)?.responsePrefix;
  const fallback = copyReplyPayloadMetadata(params.payload, {
    ...params.payload,
    text: prefix ? `${prefix}${SPEECH_OFF_ONLY_FALLBACK_TEXT}` : SPEECH_OFF_ONLY_FALLBACK_TEXT,
  });
  return setReplyPayloadMetadata(fallback, { ttsTextFallback: true });
}

export function stripTtsDirectivesForTextDelivery(params: {
  payload: ReplyPayload;
  channel?: string;
  kind?: "tool" | "block" | "final";
  textOnly?: boolean;
}): ReplyPayload {
  const { payload } = params;
  if (
    params.kind === "tool" ||
    isReplyPayloadStatusNotice(payload) ||
    payload.isReasoning ||
    payload.isCommentary
  ) {
    return payload;
  }
  const metadata = getReplyPayloadMetadata(payload);
  if (metadata?.commandReply) {
    return payload;
  }

  let nextPayload = payload;
  let hadSpeechOnlyText = Boolean(metadata?.tts?.text?.trim());
  if (!metadata?.tts && !metadata?.ttsDirectivesParsed && typeof payload.text === "string") {
    const { prefix, body } = splitReplyPayloadResponsePrefix(payload, payload.text);
    const extracted = extractTtsDirectiveFacts(body);
    if (!extracted.facts) {
      return payload;
    }
    hadSpeechOnlyText = Boolean(extracted.facts.text?.trim());
    const visibleBody = trimTextPreservingCode(extracted.cleanedText, "both");
    const nextText =
      visibleBody.length > 0 ? (prefix ? `${prefix}${visibleBody}` : visibleBody) : undefined;
    nextPayload =
      nextText === payload.text
        ? payload
        : copyReplyPayloadMetadata(payload, {
            ...payload,
            text: nextText,
          });
  } else if (
    hadSpeechOnlyText &&
    typeof payload.text === "string" &&
    !splitReplyPayloadResponsePrefix(payload, payload.text).body.trim()
  ) {
    nextPayload = copyReplyPayloadMetadata(payload, {
      ...payload,
      text: undefined,
    });
  }

  if (params.textOnly) {
    return nextPayload;
  }
  return applySpeechOffVisibleFallback({
    payload: nextPayload,
    channel: params.channel,
    kind: params.kind,
    hadSpeechOnlyText,
  });
}
