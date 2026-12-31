import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";

// Older releases compare the entire committed message on retry. Keep provenance on the event.
export function separateAttachmentSources(message: unknown) {
  const user = asOptionalRecord(message);
  const meta = asOptionalRecord(user?.["__openclaw"]);
  if (user?.role !== "user" || !Array.isArray(meta?.media) || !meta.media.length) {
    return undefined;
  }
  const { mediaSourceRecorded: recorded, media, ...rest } = meta;
  const sources: string[] = [];
  const attachments = [];
  for (const value of media) {
    const item = asOptionalRecord(value);
    if (!item) {
      return undefined;
    }
    const { source, directUpload, ...fact } = item;
    sources.push(
      source === "quote" || source === "unknown"
        ? source
        : directUpload === true
          ? "upload"
          : "plain",
    );
    attachments.push(fact);
  }
  if (recorded !== true && sources.every((source) => source === "plain")) {
    return undefined;
  }
  return {
    message: { ...user, __openclaw: { ...rest, media: attachments } },
    attachmentSources: {
      recorded: recorded === true,
      sources,
      identity: sha256Hex(stableStringify(attachments)),
    },
  };
}

export function restoreAttachmentSources<T>(event: unknown, message: T): T {
  const saved = asOptionalRecord(asOptionalRecord(event)?.attachmentSources);
  if (!saved) {
    return message;
  }
  const user = asOptionalRecord(message);
  const meta = asOptionalRecord(user?.["__openclaw"]);
  const media = meta?.media;
  const sources = saved.sources;
  // Rewrites can replace or reorder attachments without rewriting the envelope.
  if (
    user?.role !== "user" ||
    !Array.isArray(media) ||
    !Array.isArray(sources) ||
    sources.length !== media.length ||
    saved.identity !== sha256Hex(stableStringify(media))
  ) {
    return message;
  }
  const restored = [];
  for (const [index, value] of media.entries()) {
    const item = asOptionalRecord(value);
    const source = sources[index];
    if (!item || item.source !== undefined || item.directUpload !== undefined) {
      return message;
    }
    if (source === "plain") {
      restored.push(item);
    } else if (source === "upload") {
      restored.push({ ...item, directUpload: true });
    } else if (source === "quote" || source === "unknown") {
      restored.push({ ...item, source });
    } else {
      return message;
    }
  }
  return Object.assign({}, message, {
    __openclaw: {
      ...meta,
      media: restored,
      ...(saved.recorded === true ? { mediaSourceRecorded: true } : {}),
    },
  });
}
