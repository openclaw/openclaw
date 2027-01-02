import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { foldSearchCase } from "../../../../../src/shared/search-case.js";
import {
  normalizeMessage,
  normalizeRoleForGrouping,
} from "../../../lib/chat/message-normalizer.ts";
import { isSameOriginMediaRoute, labelForMediaPath } from "../../../lib/media-file-extension.ts";
import type { readChatTranscriptAttachmentSource } from "../chat-history-state.ts";
import { resolveCappedMessageId } from "../chat-message-recovery.ts";
import { buildMessageItems, rawMessageTimestamp } from "../chat-thread-items.ts";
import { imageTitle } from "./chat-image-presentation.ts";
import {
  createMessageMediaOptions,
  type MessageMediaOptions,
} from "./chat-message-bubble-presentation.ts";
import { projectMessageMedia } from "./chat-message-media-projection.ts";
import type { ImageBlock } from "./chat-message-media.ts";
import type {
  TranscriptAttachmentEntry,
  TranscriptAttachments,
  SidebarContent,
} from "./chat-sidebar-content-types.ts";

function sourceName(image: ImageBlock): string | undefined {
  const url = image.url ?? image.inboundOriginal;
  if (!url || /^(?:data|blob):/i.test(url)) {
    return undefined;
  }
  const source =
    url.startsWith("/media/") || isSameOriginMediaRoute(url)
      ? `https://openclaw.invalid${url}`
      : url;
  const name = labelForMediaPath(source);
  const stem = /^(.+)\.[a-z\d]{1,8}$/i.exec(name)?.[1];
  return stem && !/^[\da-f-]{16,}$/i.test(stem) && name !== URL.parse(source)?.hostname
    ? name
    : undefined;
}

export function transcriptImageName(image: ImageBlock): string | undefined {
  return image.fileName?.trim() || image.alt?.trim() || sourceName(image);
}

export function representedArtifactIds(
  entries: readonly TranscriptAttachmentEntry[] | undefined,
  query?: string,
) {
  const ids = new Set<string>();
  for (const entry of entries ?? []) {
    if (query !== undefined && !transcriptAttachmentMatches(entry, query)) {
      continue;
    }
    const id =
      entry.kind === "image"
        ? entry.image.artifactId
        : entry.item.type === "attachment"
          ? entry.item.attachment.artifactId
          : undefined;
    if (id) {
      ids.add(id);
    }
  }
  return ids;
}

export function hasMissingAttachmentMedia(
  message: unknown,
  normalized: ReturnType<typeof normalizeMessage>,
): boolean {
  const role = normalizeRoleForGrouping(normalized.role);
  const metadata = asNullableRecord(asNullableRecord(message)?.["__openclaw"]);
  return (
    normalized.content.some((item) => item.type === "omitted_media") ||
    (role === "user" && metadata?.truncated === true && metadata.reason === "oversized") ||
    (role === "assistant" && Boolean(resolveCappedMessageId(message, normalized.role)))
  );
}

export function projectTranscriptAttachments(
  source: ReturnType<typeof readChatTranscriptAttachmentSource>,
  options: MessageMediaOptions & { showMessage?: (id: string) => void },
  onOpenSidebar: (content: SidebarContent) => void,
): TranscriptAttachments {
  const entries: TranscriptAttachmentEntry[] = [];
  const pairingQrExpirations: { messageKey: string; nextPairingQrExpiresAt: number }[] = [];
  let omittedMedia = false;
  for (const row of buildMessageItems(source.messages)) {
    const normalized = normalizeMessage(row.message);
    omittedMedia ||= hasMissingAttachmentMedia(row.message, normalized);
    const media = projectMessageMedia(row.message, normalized.content);
    const timestamp = rawMessageTimestamp(row.message) ?? undefined;
    if (media.nextPairingQrExpiresAt !== undefined) {
      pairingQrExpirations.push({
        messageKey: row.key,
        nextPairingQrExpiresAt: media.nextPairingQrExpiresAt,
      });
    }
    const nativeOptions = createMessageMediaOptions(
      row.message,
      row.key,
      {
        ...options,
        sessionKey: source.sessionKey,
        connectionEpoch: source.connectionEpoch,
        onFindWorkspaceFile:
          normalized.senderSession &&
          (normalized.senderSession.sessionKey !== source.sessionKey ||
            (normalized.senderSession.agentId &&
              normalized.senderSession.agentId !== options.agentId))
            ? undefined
            : options.onFindWorkspaceFile,
      },
      media,
    );
    const id = nativeOptions.messageId;
    const showMessage = options.showMessage;
    const onShowMessage = id && showMessage ? () => showMessage(id) : undefined;
    for (const [index, image] of media.images.entries()) {
      entries.push({
        kind: "image",
        onShowMessage,
        image,
        options: nativeOptions,
        onOpenSidebar,
        key: JSON.stringify([
          source.sessionKey,
          source.sessionId,
          row.key,
          "image",
          image.factIndex === undefined ? "slot" : "fact",
          image.factIndex ?? index,
        ]),
        label: transcriptImageName(image) ?? imageTitle(image),
        mimeType: image.mimeType,
        timestamp,
      });
    }
    for (const [index, item] of media.attachments.entries()) {
      entries.push({
        kind: "attachment",
        onShowMessage,
        item,
        options: nativeOptions,
        onOpenSidebar,
        key: JSON.stringify([
          source.sessionKey,
          source.sessionId,
          row.key,
          item.type,
          item.type === "attachment" ? item.attachment.url : index,
        ]),
        label: item.attachment.label,
        mimeType: item.attachment.mimeType,
        timestamp,
      });
    }
  }
  const groups = new Map<string, TranscriptAttachmentEntry[]>();
  for (const entry of entries) {
    const key = entry.label.normalize("NFC");
    const group = groups.get(key) ?? [];
    group.push(entry);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    for (const [index, entry] of group.entries()) {
      if (group.length > 1) {
        entry.occurrence = { index: index + 1, count: group.length };
      }
    }
  }
  return {
    pairingQrExpirations,
    mediaOwner: options.mediaOwner,
    refresh: () => projectTranscriptAttachments(source, options, onOpenSidebar),
    entries,
    coverage: source.coverage === "complete" && omittedMedia ? "partial" : source.coverage,
    loading: source.loading,
    error: source.error,
    omittedMedia,
  };
}

export function transcriptAttachmentMatches(entry: TranscriptAttachmentEntry, query: string) {
  const needle = foldSearchCase(query.trim()).normalize("NFC");
  const texts = entry.kind === "image" ? [entry.label, imageTitle(entry.image)] : [entry.label];
  return texts.some((text) => foldSearchCase(text).normalize("NFC").includes(needle));
}

export function hasTranscriptAttachments(source: TranscriptAttachments | undefined, query = "") {
  return Boolean(
    source &&
    (source.entries.some((entry) => transcriptAttachmentMatches(entry, query)) ||
      source.coverage !== "complete" ||
      source.omittedMedia ||
      source.loading ||
      source.error),
  );
}
