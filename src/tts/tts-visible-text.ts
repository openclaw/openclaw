import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  isReplyPayloadStatusNotice,
  type ReplyPayload,
} from "../auto-reply/reply-payload.js";
import { getChannelPlugin } from "../channels/plugins/registry.js";
import { hasReplyPayloadContent } from "../interactive/payload.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";
import { extractTtsDirectiveFacts } from "./directive-facts.js";

export function dropBareResponsePrefix(text: string, prefix?: string): string {
  const bare = prefix?.trim();
  return bare && text.split("\n").every((line) => !line.trim() || line.trim() === bare) ? "" : text;
}

export function applyExplicitSpeechVisibleFallback(
  payload: ReplyPayload,
  channel?: string,
  explicitText = getReplyPayloadMetadata(payload)?.tts?.text?.trim(),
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
  const visibleText = parsed.cleanedText.trim();
  const visible =
    visibleText === text.trim() ? payload : { ...payload, text: visibleText || undefined };
  const fallback = applyExplicitSpeechVisibleFallback(
    visible,
    channel,
    facts.text?.trim(),
    responsePrefix,
  );
  const rendered =
    fallback.text && !dropBareResponsePrefix(fallback.text, responsePrefix)
      ? { ...fallback, text: undefined }
      : fallback;
  return rendered === payload ? payload : copyReplyPayloadMetadata(payload, rendered);
}
