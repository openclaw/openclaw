import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  isReplyPayloadStatusNotice,
  isReplyPayloadTerminalContent,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../auto-reply/reply-payload.js";
import { getChannelPlugin } from "../channels/plugins/registry.js";
import { hasReplyPayloadContent } from "../interactive/payload.js";
import type { AssistantDeliveryTtsFacts } from "../llm/types.js";
import { trimTextPreservingCode } from "../shared/text/text-projection.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";
import { extractTtsDirectiveFacts } from "./directive-facts.js";

export function dropBareResponsePrefix(text: string, prefix?: string): string {
  const bare = prefix?.trim();
  return text.split("\n").every((line) => !line.trim() || line.trim() === bare) ? "" : text;
}

export function readSpokenWords(facts?: AssistantDeliveryTtsFacts): string | undefined {
  return (facts?.fallbackText ?? facts?.text)?.trim();
}

export function applyExplicitSpeechVisibleFallback(
  payload: ReplyPayload,
  channel?: string,
  explicitText = readSpokenWords(getReplyPayloadMetadata(payload)?.tts),
  responsePrefix = getReplyPayloadMetadata(payload)?.responsePrefix,
): ReplyPayload {
  const channelId = explicitText && payload.channelData ? normalizeMessageChannel(channel) : null;
  const hasChannelData = channelId
    ? getChannelPlugin(channelId)?.messaging?.hasStructuredReplyPayload?.({ payload })
    : undefined;
  const text = dropBareResponsePrefix(payload.text ?? "", responsePrefix);
  if (!explicitText || hasReplyPayloadContent({ ...payload, text }, { hasChannelData })) {
    return payload;
  }
  const prefix = payload.text?.trim() ? responsePrefix : "";
  return { ...payload, text: `${prefix}${explicitText}` };
}

export function markSpeechBesideContent(
  payloads: readonly ReplyPayload[],
  alreadyShown = false,
): void {
  const answers = payloads.flatMap((payload) => {
    const metadata = getReplyPayloadMetadata(payload);
    if (!isReplyPayloadTerminalContent(payload) || metadata?.precedingInputAnswer) {
      return [];
    }
    const parsed = extractTtsDirectiveFacts(payload.text ?? "");
    const text = dropBareResponsePrefix(
      metadata?.ttsDirectivesParsed ? (payload.text ?? "") : parsed.cleanedText,
      metadata?.responsePrefix,
    );
    return {
      payload,
      speech: metadata?.tts ?? parsed.facts,
      visible: hasReplyPayloadContent({ ...payload, text }, { trimText: true }),
    };
  });
  for (const { payload, speech, visible } of answers) {
    if (
      speech &&
      !visible &&
      (alreadyShown || answers.some((other) => other.visible && !other.payload.isError))
    ) {
      setReplyPayloadMetadata(payload, { speechBesideContent: true });
    }
  }
}

export function isHiddenSpeech(payload: ReplyPayload): boolean {
  return (
    getReplyPayloadMetadata(payload)?.speechBesideContent === true &&
    !hasReplyPayloadContent(payload, { trimText: true })
  );
}

export function renderReplyWithoutSpeech(
  payload: ReplyPayload,
  channel?: string,
  responsePrefix = getReplyPayloadMetadata(payload)?.responsePrefix,
): ReplyPayload {
  const metadata = getReplyPayloadMetadata(payload);
  if (payload.isCompactionNotice || metadata?.commandReply || isReplyPayloadStatusNotice(payload)) {
    return payload;
  }
  const text = payload.text ?? "";
  const parsed = metadata?.ttsDirectivesParsed
    ? { cleanedText: text }
    : extractTtsDirectiveFacts(text);
  const facts = metadata?.tts ?? parsed.facts;
  if (!facts) {
    return payload;
  }
  const visibleText = trimTextPreservingCode(parsed.cleanedText, "both");
  const visible =
    parsed.cleanedText.trim() === text.trim()
      ? payload
      : { ...payload, text: visibleText || undefined };
  const fallback = metadata?.speechBesideContent
    ? visible
    : applyExplicitSpeechVisibleFallback(visible, channel, readSpokenWords(facts), responsePrefix);
  const rendered =
    fallback.text && !dropBareResponsePrefix(fallback.text, responsePrefix)
      ? { ...fallback, text: undefined }
      : fallback;
  return rendered === payload ? payload : copyReplyPayloadMetadata(payload, rendered);
}
