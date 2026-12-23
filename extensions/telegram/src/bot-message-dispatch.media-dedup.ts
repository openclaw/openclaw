import fs from "node:fs/promises";
import { collectReplyMediaEntries } from "openclaw/plugin-sdk/channel-outbound";
import { sha256File } from "openclaw/plugin-sdk/file-access-runtime";
import {
  copyReplyPayloadMetadata,
  hasOutboundReplyContent,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";

export function deduplicateBlockSentMedia<
  T extends Pick<ReplyPayload, "mediaUrl" | "mediaUrls" | "text" | "attachments">,
>(payload: T, sentBlockMediaUrls: ReadonlySet<string>): T | undefined {
  if (!payload.mediaUrls?.length || sentBlockMediaUrls.size === 0) {
    return payload;
  }
  const remainingMedia = payload.mediaUrls.filter((url) => !sentBlockMediaUrls.has(url));
  if (remainingMedia.length === payload.mediaUrls.length) {
    return payload;
  }
  if (remainingMedia.length === 0 && !payload.text) {
    const controls = { ...payload, mediaUrl: "", mediaUrls: [], spokenText: "" };
    return hasOutboundReplyContent(controls) ? payload : undefined;
  }
  const mediaUrl = sentBlockMediaUrls.has(payload.mediaUrl?.trim() ?? "")
    ? undefined
    : payload.mediaUrl;
  return copyReplyPayloadMetadata(payload, {
    ...payload,
    mediaUrls: remainingMedia,
    mediaUrl,
    ...(payload.attachments
      ? {
          attachments: collectReplyMediaEntries(payload, [
            ...remainingMedia,
            ...(mediaUrl ? [mediaUrl] : []),
          ]).map(({ attachment }) => attachment ?? {}),
        }
      : {}),
  });
}

type SentBlockMedia = {
  sentBlockMediaUrls: Set<string>;
  sentBlockMediaCopies: Map<string, string[]>;
};

async function sameFileContent(left: string, right: string): Promise<boolean> {
  try {
    const [leftStat, rightStat] = await Promise.all([fs.stat(left), fs.stat(right)]);
    return (
      leftStat.size === rightStat.size &&
      (await sha256File(left)).digest === (await sha256File(right)).digest
    );
  } catch {
    return false;
  }
}

export async function recognizeBlockSentMedia(
  { sentBlockMediaUrls, sentBlockMediaCopies }: SentBlockMedia,
  payload: ReplyPayload,
): Promise<void> {
  if (
    !payload.text &&
    hasOutboundReplyContent({ ...payload, mediaUrl: undefined, mediaUrls: undefined })
  ) {
    return;
  }
  for (const { url, sourceUrls } of collectReplyMediaEntries(payload)) {
    for (const copy of (sourceUrls ?? []).flatMap(
      (source) => sentBlockMediaCopies.get(source) ?? [],
    )) {
      if (!sentBlockMediaUrls.has(url) && (await sameFileContent(copy, url))) {
        sentBlockMediaUrls.add(url);
      }
    }
  }
}

export function trackBlockMedia(
  { sentBlockMediaUrls, sentBlockMediaCopies }: SentBlockMedia,
  payload: ReplyPayload,
  acceptedMediaUrls: readonly string[],
): void {
  for (const { url, sourceUrls } of collectReplyMediaEntries(payload, acceptedMediaUrls)) {
    for (const source of [url, ...(sourceUrls ?? [])]) {
      sentBlockMediaUrls.add(source);
    }
    for (const source of sourceUrls ?? []) {
      sentBlockMediaCopies.set(source, [...(sentBlockMediaCopies.get(source) ?? []), url]);
    }
  }
}
