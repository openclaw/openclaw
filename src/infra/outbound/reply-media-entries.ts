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
  const entries = collectReplyMediaEntries(payload);
  const selected = mediaReferenceKeys(entries.map(({ url }) => url));
  if (
    previous.length === selected.length &&
    previous.every((url, index) => url === selected[index])
  ) {
    return payload;
  }
  const metadata = getReplyPayloadMetadata(payload);
  const structured = metadata?.assistantTranscriptStructuredMediaUrls;
  let structuredSelection: string[] | undefined;
  if (structured !== undefined) {
    const expand = (references: readonly string[]) =>
      new Set(
        references.flatMap((url) => [
          url,
          ...mediaReferenceKeys(metadata?.replyMediaSourceUrls?.get(url) ?? []),
        ]),
      );
    const priorReferences = expand(previous);
    const structuredReferences = expand(mediaReferenceKeys(structured));
    structuredSelection = mediaReferenceKeys(
      entries.flatMap(({ url, sourceUrls }) => {
        const references = mediaReferenceKeys([url, ...(sourceUrls ?? [])]);
        return references.some((ref) => structuredReferences.has(ref)) ||
          !references.some((ref) => priorReferences.has(ref))
          ? [url]
          : [];
      }),
    );
  }
  return setReplyPayloadMetadata(payload, {
    replyMediaSelectionChanged: true,
    ...(structuredSelection !== undefined
      ? { assistantTranscriptStructuredMediaUrls: structuredSelection }
      : {}),
  });
}

export function preserveReplyPayloadMediaSelectionCore(
  source: ReplyPayload,
  recovered: ReplyPayload,
): ReplyPayload {
  const sourceMetadata = getReplyPayloadMetadata(source);
  const selectionChanged = sourceMetadata?.replyMediaSelectionChanged === true;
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
    ? setReplyPayloadMetadata(payload, {
        replyMediaSelectionChanged: true,
        ...(sourceMetadata?.assistantTranscriptStructuredMediaUrls !== undefined
          ? {
              assistantTranscriptStructuredMediaUrls:
                sourceMetadata.assistantTranscriptStructuredMediaUrls,
            }
          : {}),
      })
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
  const attachmentByReference = new Map<string, ReplyMediaAttachment>();
  const positionalAttachments: Array<ReplyMediaAttachment | undefined> = [];
  for (const attachment of payload.attachments ?? []) {
    const reference = normalizeMediaReferenceForComparison(
      attachment.path ?? attachment.url ?? attachment.mediaUrl ?? attachment.filePath ?? "",
    );
    if (reference && !attachmentByReference.has(reference)) {
      attachmentByReference.set(reference, attachment);
    }
    positionalAttachments.push(reference ? undefined : attachment);
  }
  const mediaEntries = [
    ...(payload.mediaUrls ?? []),
    ...(typeof payload.mediaUrl === "string" ? [payload.mediaUrl] : []),
  ].map((url, index) => ({
    url,
    attachment:
      attachmentByReference.get(normalizeMediaReferenceForComparison(url)) ??
      positionalAttachments[index],
  }));
  if (!projectedMediaUrls) {
    return mediaEntries.map(withSourceUrls);
  }
  for (const { url, attachment } of mediaEntries) {
    const key = normalizeMediaReferenceForComparison(url);
    if (key && attachment && !attachmentByReference.has(key)) {
      attachmentByReference.set(key, attachment);
    }
  }
  return projectedMediaUrls.map((url) =>
    withSourceUrls({
      url,
      attachment: attachmentByReference.get(normalizeMediaReferenceForComparison(url)),
    }),
  );
}
