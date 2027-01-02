import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import { logVerbose } from "../../globals.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { copyReplyPayloadMetadata, getReplyPayloadMetadata } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";

export function reconcileReplyVoiceMedia(payload: ReplyPayload): ReplyPayload {
  if (payload.audioAsVoice !== true) {
    return payload;
  }
  const metadata = getReplyPayloadMetadata(payload);
  const voiceUrls = metadata?.toolVoiceMediaUrls;
  const hasVoice = (url: string) =>
    !voiceUrls?.length ||
    voiceUrls.includes(url) ||
    metadata?.replyMediaSourceUrls
      ?.get(normalizeMediaReferenceForComparison(url))
      ?.some((source) => voiceUrls.includes(source));
  if ((payload.mediaUrl && hasVoice(payload.mediaUrl)) || payload.mediaUrls?.some(hasVoice)) {
    return payload;
  }
  return copyReplyPayloadMetadata(payload, { ...payload, audioAsVoice: undefined });
}

export async function normalizeSentMediaUrlsForDedupe(params: {
  sentMediaUrls: string[];
  normalizeMediaPaths?: (payload: ReplyPayload) => Promise<ReplyPayload>;
}): Promise<string[]> {
  if (params.sentMediaUrls.length === 0 || !params.normalizeMediaPaths) {
    return params.sentMediaUrls;
  }

  const normalizedUrls = new Set<string>();
  for (const raw of params.sentMediaUrls) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    normalizedUrls.add(trimmed);
    try {
      const normalized = await params.normalizeMediaPaths({
        mediaUrl: trimmed,
        mediaUrls: [trimmed],
      });
      const normalizedMediaUrls = resolveSendableOutboundReplyParts(normalized).mediaUrls;
      for (const mediaUrl of normalizedMediaUrls) {
        normalizedUrls.add(mediaUrl);
      }
    } catch (err) {
      logVerbose(`messaging tool sent-media normalization failed: ${String(err)}`);
    }
  }

  return [...normalizedUrls];
}
