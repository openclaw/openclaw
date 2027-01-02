import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import { getReplyPayloadMetadata, setReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import type { ReplyDirectiveParseResult } from "../auto-reply/reply/reply-directives.js";
import type { BlockReplyPayload } from "./embedded-agent-payloads.js";
import type { EmbeddedAgentSubscribeState } from "./embedded-agent-subscribe.handlers.types.js";

type PendingToolMediaState = Pick<
  EmbeddedAgentSubscribeState,
  | "pendingToolMediaUrls"
  | "pendingToolMediaAttachments"
  | "pendingToolMediaTrustByUrl"
  | "pendingToolAudioAsVoice"
  | "pendingToolVoiceUrls"
>;

export function hasReplyDirectiveMetadata(
  parsed: ReplyDirectiveParseResult | null | undefined,
): boolean {
  return Boolean(
    parsed &&
    (parsed.audioAsVoice || parsed.replyToId || parsed.replyToTag || parsed.replyToCurrent),
  );
}

export function consumePendingToolMediaIntoReply(
  state: PendingToolMediaState,
  payload: BlockReplyPayload,
  options?: { selectedOnly?: boolean },
): BlockReplyPayload {
  if (payload.isReasoning) {
    return payload;
  }
  const pendingMedia = readPendingToolMediaReply(state);
  if (!pendingMedia) {
    return payload;
  }
  if (options?.selectedOnly && !(payload.mediaUrls ?? []).some((url) => url.trim().length > 0)) {
    return payload;
  }
  let mergedPayload: BlockReplyPayload;
  if ((payload.mediaUrls ?? []).some((url) => url.trim().length > 0)) {
    const metadataByUrl = new Map(
      (pendingMedia.mediaUrls ?? []).map((url, index) => [
        url,
        pendingMedia.attachments?.[index] ?? {},
      ]),
    );
    const selectedAttachments = (payload.mediaUrls ?? []).map(
      (url) => metadataByUrl.get(url.trim()) ?? {},
    );
    const allSelectedMediaIsPending =
      (payload.mediaUrls?.length ?? 0) > 0 &&
      (payload.mediaUrls ?? []).every((url) => metadataByUrl.has(url.trim()));
    const payloadWithMetadata =
      payload.attachments?.length ||
      selectedAttachments.every((entry) => Object.keys(entry).length === 0)
        ? payload
        : { ...payload, attachments: selectedAttachments };
    mergedPayload =
      allSelectedMediaIsPending &&
      (payload.mediaUrls ?? []).every(
        (url) => state.pendingToolMediaTrustByUrl.get(url.trim()) === true,
      )
        ? { ...payloadWithMetadata, trustedLocalMedia: true }
        : payloadWithMetadata;
  } else {
    mergedPayload = {
      ...payload,
      ...pendingMedia,
      audioAsVoice: payload.audioAsVoice || pendingMedia.audioAsVoice || undefined,
      ...(payload.trustedLocalMedia ? { trustedLocalMedia: true } : {}),
    };
    const toolVoiceMediaUrls = getReplyPayloadMetadata(pendingMedia)?.toolVoiceMediaUrls;
    if (toolVoiceMediaUrls && !payload.audioAsVoice) {
      setReplyPayloadMetadata(mergedPayload, { toolVoiceMediaUrls });
    }
  }
  const sent = new Set((payload.mediaUrls ?? []).map((url) => url.trim()).filter(Boolean));
  if (options?.selectedOnly && sent.size) {
    const kept = state.pendingToolMediaUrls.flatMap((url, index) =>
      sent.has(url.trim())
        ? []
        : [{ url, attachment: state.pendingToolMediaAttachments?.[index] ?? {} }],
    );
    if (kept.length) {
      state.pendingToolMediaUrls = kept.map((entry) => entry.url);
      state.pendingToolMediaAttachments = kept.map((entry) => entry.attachment);
      for (const url of sent) {
        state.pendingToolMediaTrustByUrl.delete(url);
        if (state.pendingToolVoiceUrls?.delete(url)) {
          state.pendingToolAudioAsVoice = state.pendingToolVoiceUrls.size > 0;
        }
      }
      return mergedPayload;
    }
  }
  state.pendingToolMediaUrls = [];
  state.pendingToolMediaAttachments = [];
  state.pendingToolMediaTrustByUrl.clear();
  state.pendingToolAudioAsVoice = false;
  state.pendingToolVoiceUrls?.clear();
  return mergedPayload;
}

export function restorePendingToolMediaReply(
  state: PendingToolMediaState &
    Pick<EmbeddedAgentSubscribeState, "pendingToolMediaDeliveryFailed">,
  payload: BlockReplyPayload,
  snapshotUrls: readonly string[] = [],
): void {
  const pendingUrls = state.pendingToolMediaUrls;
  const pendingAttachments = state.pendingToolMediaAttachments ?? [];
  const restoredUrls = payload.mediaUrls ?? [];
  const restoredAttachments = payload.attachments ?? [];
  const seen = new Set(restoredUrls);
  const position = new Map(snapshotUrls.map((url, index) => [url, index]));
  const rank = (url: string) => position.get(url) ?? position.size;
  const entries = [
    ...restoredUrls.map((url, index) => ({ url, attachment: restoredAttachments[index] ?? {} })),
    ...pendingUrls.flatMap((url, index) =>
      seen.has(url) ? [] : [{ url, attachment: pendingAttachments[index] ?? {} }],
    ),
  ].toSorted((a, b) => rank(a.url) - rank(b.url));
  state.pendingToolMediaUrls = entries.map((entry) => entry.url);
  state.pendingToolMediaAttachments = entries.map((entry) => entry.attachment);
  for (const [index, url] of restoredUrls.entries()) {
    if (payload.trustedLocalMedia || restoredAttachments[index]?.trustedLocalMedia) {
      state.pendingToolMediaTrustByUrl.set(url, true);
    } else if (!state.pendingToolMediaTrustByUrl.has(url)) {
      state.pendingToolMediaTrustByUrl.set(url, false);
    }
  }
  for (const url of getReplyPayloadMetadata(payload)?.toolVoiceMediaUrls ?? []) {
    (state.pendingToolVoiceUrls ??= new Set()).add(url);
  }
  state.pendingToolAudioAsVoice ||= payload.audioAsVoice === true;
  state.pendingToolMediaDeliveryFailed = true;
}

export function readPendingToolMediaReply(state: PendingToolMediaState): BlockReplyPayload | null {
  if (state.pendingToolMediaUrls.length === 0 && !state.pendingToolAudioAsVoice) {
    return null;
  }
  const seen = new Set<string>();
  const mediaUrls: string[] = [];
  const attachments: NonNullable<BlockReplyPayload["attachments"]> = [];
  for (const [index, url] of state.pendingToolMediaUrls.entries()) {
    if (seen.has(url)) {
      continue;
    }
    seen.add(url);
    mediaUrls.push(url);
    const { trustedLocalMedia: _untrustedInput, ...attachment } =
      state.pendingToolMediaAttachments?.[index] ?? {};
    attachments.push({
      ...attachment,
      ...(state.pendingToolMediaTrustByUrl.get(url) === true ? { trustedLocalMedia: true } : {}),
    });
  }
  const alignedAttachments = attachments.some((entry) => Object.keys(entry).length > 0)
    ? attachments
    : undefined;
  const allPendingMediaTrusted =
    mediaUrls.length > 0 &&
    mediaUrls.every((url) => state.pendingToolMediaTrustByUrl.get(url) === true);
  const pending = {
    mediaUrls: mediaUrls.length ? mediaUrls : undefined,
    attachments: alignedAttachments,
    audioAsVoice: state.pendingToolAudioAsVoice || undefined,
    ...(allPendingMediaTrusted ? { trustedLocalMedia: true } : {}),
  };
  return state.pendingToolVoiceUrls?.size
    ? setReplyPayloadMetadata(pending, { toolVoiceMediaUrls: [...state.pendingToolVoiceUrls] })
    : pending;
}

export function recordPendingAssistantReplyDirectives(
  state: Pick<EmbeddedAgentSubscribeState, "pendingAssistantReplyDirectives">,
  parsed: ReplyDirectiveParseResult | null | undefined,
  audioDirectiveCounts?: { previous: number; current: number },
) {
  if (!parsed) {
    return;
  }
  const current = state.pendingAssistantReplyDirectives;
  const audioAsVoice = Boolean(
    parsed.audioAsVoice ||
    (current?.audioAsVoice &&
      audioDirectiveCounts &&
      audioDirectiveCounts.current > (current.audioDirectiveStart ?? 0)),
  );
  if (!audioAsVoice && !hasReplyDirectiveMetadata(parsed)) {
    state.pendingAssistantReplyDirectives = undefined;
    return;
  }
  state.pendingAssistantReplyDirectives = {
    audioAsVoice: audioAsVoice || undefined,
    ...(audioAsVoice && audioDirectiveCounts
      ? { audioDirectiveStart: current?.audioDirectiveStart ?? audioDirectiveCounts.previous }
      : {}),
    replyToId: parsed.replyToId,
    replyToTag: parsed.replyToTag || undefined,
    replyToCurrent: parsed.replyToCurrent || undefined,
  };
}

export function consumePendingAssistantReplyDirectivesIntoReply(
  state: Pick<EmbeddedAgentSubscribeState, "pendingAssistantReplyDirectives">,
  payload: BlockReplyPayload,
): BlockReplyPayload {
  if (payload.isReasoning || !state.pendingAssistantReplyDirectives) {
    return payload;
  }
  const pending = state.pendingAssistantReplyDirectives;
  state.pendingAssistantReplyDirectives = undefined;
  return {
    ...payload,
    audioAsVoice: payload.audioAsVoice || pending.audioAsVoice || undefined,
    replyToId: payload.replyToId ?? pending.replyToId,
    replyToTag: Boolean(payload.replyToTag || pending.replyToTag) || undefined,
    replyToCurrent: Boolean(payload.replyToCurrent || pending.replyToCurrent) || undefined,
  };
}

export function hasAssistantVisibleReply(params: {
  text?: string;
  mediaUrls?: string[];
  mediaUrl?: string;
  audioAsVoice?: boolean;
}): boolean {
  return resolveSendableOutboundReplyParts(params).hasContent || Boolean(params.audioAsVoice);
}

export function resolveManagedStreamMediaUrls(
  state: Pick<EmbeddedAgentSubscribeState, "pendingToolMediaTrustByUrl">,
  mediaUrls: readonly string[],
): string[] {
  return uniqueStrings(
    mediaUrls.filter((url) => state.pendingToolMediaTrustByUrl.get(url.trim()) === true),
  );
}

export function selectConsumedPendingToolMedia(
  before: BlockReplyPayload | null,
  state: PendingToolMediaState,
): BlockReplyPayload | null {
  if (!before) {
    return null;
  }
  const remaining = new Set(state.pendingToolMediaUrls);
  const urls = before.mediaUrls ?? [];
  const consumed = urls.flatMap((url, index) =>
    remaining.has(url) ? [] : [{ url, attachment: before.attachments?.[index] }],
  );
  const voiceFlagConsumed = before.audioAsVoice === true && !state.pendingToolAudioAsVoice;
  if (consumed.length === 0 && !voiceFlagConsumed) {
    return null;
  }
  if (consumed.length === urls.length && (voiceFlagConsumed || !before.audioAsVoice)) {
    return before;
  }
  const mediaUrls = consumed.map((entry) => entry.url);
  const voiceUrls = (getReplyPayloadMetadata(before)?.toolVoiceMediaUrls ?? []).filter((url) =>
    mediaUrls.includes(url),
  );
  const attachments = before.attachments
    ? consumed.map((entry) => entry.attachment ?? {})
    : undefined;
  const trusted =
    mediaUrls.length > 0 &&
    (before.trustedLocalMedia === true ||
      Boolean(attachments?.every((attachment) => attachment.trustedLocalMedia === true)));
  const selected: BlockReplyPayload = {
    mediaUrls: mediaUrls.length ? mediaUrls : undefined,
    attachments,
    audioAsVoice: voiceFlagConsumed || voiceUrls.length > 0 || undefined,
    ...(trusted ? { trustedLocalMedia: true } : {}),
  };
  return voiceUrls.length
    ? setReplyPayloadMetadata(selected, { toolVoiceMediaUrls: voiceUrls })
    : selected;
}
