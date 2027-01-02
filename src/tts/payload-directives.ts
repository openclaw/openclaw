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
import { createTtsDirectiveTextStreamCleaner, stripTtsDirectiveText } from "./directive-facts.js";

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

function stripTtsDirectivesWithoutFallback(payload: ReplyPayload): {
  payload: ReplyPayload;
  hadSpeechOnlyText: boolean;
  stripped: boolean;
} {
  const metadata = getReplyPayloadMetadata(payload);
  let nextPayload = payload;
  let hadSpeechOnlyText = Boolean(metadata?.tts?.text?.trim());
  let stripped = false;
  if (!metadata?.tts && !metadata?.ttsDirectivesParsed && typeof payload.text === "string") {
    const { prefix, body } = splitReplyPayloadResponsePrefix(payload, payload.text);
    const extracted = stripTtsDirectiveText(body);
    if (!extracted.hasDirective) {
      return { payload, hadSpeechOnlyText: false, stripped: false };
    }
    hadSpeechOnlyText = extracted.hasHiddenSpeechText;
    stripped = true;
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
    stripped = true;
    nextPayload = copyReplyPayloadMetadata(payload, {
      ...payload,
      text: undefined,
    });
  } else if (hadSpeechOnlyText && payload.text === undefined) {
    stripped = true;
  }
  return { payload: nextPayload, hadSpeechOnlyText, stripped };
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
    payload.isCommentary ||
    getReplyPayloadMetadata(payload)?.commandReply
  ) {
    return payload;
  }
  const { payload: nextPayload, hadSpeechOnlyText } = stripTtsDirectivesWithoutFallback(payload);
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

export function stripTtsDirectivesForTextDeliveryPayloads(params: {
  payloads: readonly ReplyPayload[];
  channel?: string;
  kind?: "tool" | "block" | "final";
  textOnly?: boolean;
}): ReplyPayload[] {
  let firstSpeechOnlyIndex = -1;
  let hasAnyVisibleContent = false;
  const entries = params.payloads.map((payload, index) => {
    if (
      params.kind === "tool" ||
      isReplyPayloadStatusNotice(payload) ||
      payload.isReasoning ||
      payload.isCommentary ||
      getReplyPayloadMetadata(payload)?.commandReply
    ) {
      if (
        !isReplyPayloadStatusNotice(payload) &&
        !payload.isReasoning &&
        !payload.isCommentary &&
        hasVisibleReplyContent(payload, params.channel)
      ) {
        hasAnyVisibleContent = true;
      }
      return { payload, stripped: false };
    }
    const result = stripTtsDirectivesWithoutFallback(payload);
    if (hasVisibleReplyContent(result.payload, params.channel)) {
      hasAnyVisibleContent = true;
    } else if (result.hadSpeechOnlyText && firstSpeechOnlyIndex === -1) {
      firstSpeechOnlyIndex = index;
    }
    return { payload: result.payload, stripped: result.stripped };
  });

  if (
    !params.textOnly &&
    params.kind !== "block" &&
    params.kind !== "tool" &&
    !hasAnyVisibleContent &&
    firstSpeechOnlyIndex !== -1
  ) {
    const target = entries[firstSpeechOnlyIndex];
    if (target) {
      entries[firstSpeechOnlyIndex] = {
        payload: applySpeechOffVisibleFallback({
          payload: target.payload,
          channel: params.channel,
          kind: params.kind,
          hadSpeechOnlyText: true,
        }),
        stripped: false,
      };
    }
  }

  return entries
    .filter((entry) => !entry.stripped || hasVisibleReplyContent(entry.payload, params.channel))
    .map((entry) => entry.payload);
}

export function collapseSpeechOffFallbackPayloads(
  payloads: readonly ReplyPayload[],
  channel?: string,
): ReplyPayload[] {
  const isFallbackOnly = (payload: ReplyPayload) =>
    getReplyPayloadMetadata(payload)?.ttsTextFallback === true &&
    !payload.mediaUrl &&
    !payload.mediaUrls?.length;
  const hasVisibleNonFallback = payloads.some(
    (payload) =>
      !isFallbackOnly(payload) &&
      !isReplyPayloadStatusNotice(payload) &&
      !payload.isReasoning &&
      !payload.isCommentary &&
      hasVisibleReplyContent(payload, channel),
  );
  let keptFallback = false;
  return payloads.filter((payload) => {
    if (!isFallbackOnly(payload)) {
      return true;
    }
    if (hasVisibleNonFallback || keptFallback) {
      return false;
    }
    keptFallback = true;
    return true;
  });
}
