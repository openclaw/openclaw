import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
} from "../../auto-reply/reply-payload.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { indexFirstByKey } from "../../shared/dedupe-by-key.js";
import type { ReplyMediaAttachment, ReplyPayload } from "../../shared/reply-payload.types.js";

function mediaReferenceKeys(urls: readonly string[]): string[] {
  return [...new Set(urls.map(normalizeMediaReferenceForComparison).filter(Boolean))];
}

export function recordReplyPayloadMediaSelectionChange(
  previousMediaUrls: readonly string[],
  payload: ReplyPayload,
): ReplyPayload {
  const previous = mediaReferenceKeys(previousMediaUrls);
  const selected = mediaReferenceKeys(collectReplyMediaEntries(payload).map(({ url }) => url));
  return previous.length === selected.length &&
    previous.every((url, index) => url === selected[index])
    ? payload
    : setReplyPayloadMetadata(payload, { replyMediaSelectionChanged: true });
}

export function preserveReplyPayloadMediaSelectionCore(
  source: ReplyPayload,
  recovered: ReplyPayload,
): ReplyPayload {
  const selectionChanged = getReplyPayloadMetadata(source)?.replyMediaSelectionChanged === true;
  const current = collectReplyMediaEntries(source);
  if (!selectionChanged && current.length === 0) {
    return recovered;
  }
  const aliases = new Set(
    current.flatMap((entry) => entry.sourceUrls ?? []).map(normalizeMediaReferenceForComparison),
  );
  const byReference = indexFirstByKey(
    selectionChanged
      ? current
      : [
          ...current,
          ...collectReplyMediaEntries(recovered).filter(
            ({ url }) => !aliases.has(normalizeMediaReferenceForComparison(url)),
          ),
        ],
    ({ url }) => normalizeMediaReferenceForComparison(url),
  );
  byReference.delete("");
  const entries = [...byReference.values()];
  const mediaUrls = entries.map(({ url }) => url);
  const payload = copyReplyPayloadMetadata(recovered, {
    ...recovered,
    mediaUrl: mediaUrls.length === 1 ? mediaUrls[0] : undefined,
    mediaUrls: mediaUrls.length ? mediaUrls : undefined,
    attachments: entries.some(({ attachment }) => attachment !== undefined)
      ? entries.map(({ attachment }) => attachment ?? {})
      : undefined,
  });
  return selectionChanged
    ? setReplyPayloadMetadata(payload, { replyMediaSelectionChanged: true })
    : payload;
}

export function collectReplyMediaEntries(
  payload: Pick<ReplyPayload, "mediaUrls" | "mediaUrl" | "attachments">,
  projectedMediaUrls?: readonly string[],
): Array<{
  url: string;
  attachment: ReplyMediaAttachment | undefined;
  sourceUrls?: readonly string[];
}> {
  const sourcesByReference = getReplyPayloadMetadata(payload)?.replyMediaSourceUrls;
  const withSourceUrls = (entry: { url: string; attachment: ReplyMediaAttachment | undefined }) => {
    const sourceUrls = sourcesByReference?.get(normalizeMediaReferenceForComparison(entry.url));
    return sourceUrls?.length ? { ...entry, sourceUrls: [...sourceUrls] } : entry;
  };
  const attachments = payload.attachments ?? [];
  const queuesByReference = new Map<string, ReplyMediaAttachment[]>();
  for (const attachment of attachments) {
    const reference = normalizeMediaReferenceForComparison(
      attachment.path ?? attachment.url ?? attachment.mediaUrl ?? attachment.filePath ?? "",
    );
    if (reference) {
      const queue = queuesByReference.get(reference) ?? [];
      queue.push(attachment);
      queuesByReference.set(reference, queue);
    }
  }
  const consumed = new Set<ReplyMediaAttachment>();
  const urls = [
    ...(payload.mediaUrls ?? []),
    ...(typeof payload.mediaUrl === "string" ? [payload.mediaUrl] : []),
  ];
  const entries = urls.map((url) => {
    const queue = queuesByReference.get(normalizeMediaReferenceForComparison(url));
    const attachment =
      queue?.length === 1
        ? queue[0]
        : (queue?.find((candidate) => !consumed.has(candidate)) ?? queue?.at(-1));
    if (attachment) {
      consumed.add(attachment);
    }
    return { url, attachment };
  });
  attachments.forEach((attachment, index) => {
    const reference = normalizeMediaReferenceForComparison(
      attachment.path ?? attachment.url ?? attachment.mediaUrl ?? attachment.filePath ?? "",
    );
    const entry = entries[index];
    if (!reference && entry && !entry.attachment && !consumed.has(attachment)) {
      entry.attachment = attachment;
      consumed.add(attachment);
    }
  });
  if (entries.length === 1 && attachments.length === 1 && !entries[0]?.attachment) {
    entries[0]!.attachment = attachments[0];
    consumed.add(attachments[0]!);
  }
  if (!projectedMediaUrls) {
    return entries.map(withSourceUrls);
  }
  const projectedQueues = new Map<string, ReplyMediaAttachment[]>();
  for (const entry of entries) {
    if (entry.attachment) {
      const key = normalizeMediaReferenceForComparison(entry.url);
      const queue = projectedQueues.get(key) ?? [];
      queue.push(entry.attachment);
      projectedQueues.set(key, queue);
    }
  }
  const projectedConsumed = new Set<ReplyMediaAttachment>();
  const projectedEntries = projectedMediaUrls.map((url) => {
    const queue = projectedQueues.get(normalizeMediaReferenceForComparison(url));
    const attachment =
      queue?.length === 1
        ? queue[0]
        : (queue?.find((candidate) => !projectedConsumed.has(candidate)) ?? queue?.at(-1));
    if (attachment) {
      projectedConsumed.add(attachment);
    }
    return { url, attachment };
  });
  if (
    projectedEntries.length === 1 &&
    attachments.length === 1 &&
    !projectedEntries[0]?.attachment
  ) {
    projectedEntries[0]!.attachment = attachments[0];
  }
  return projectedEntries.map(withSourceUrls);
}
