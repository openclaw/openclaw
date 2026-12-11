import path from "node:path";
import { estimateBase64DecodedBytes, isValidBase64 } from "@openclaw/media-core/base64";
import { mediaKindFromMime } from "@openclaw/media-core/constants";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseInboundMediaUri } from "../../media/media-reference.js";
import { MEDIA_MAX_BYTES, readMediaBuffer } from "../../media/store.js";
import { resolveChatAttachmentFrameBudgetBytes } from "../../shared/chat-attachment-frame-budget.js";
import { resolveChatAttachmentPolicy } from "../chat-attachment-policy.js";
import { MAX_PAYLOAD_BYTES } from "../payload-limits.js";

const EDITOR_MEDIA_REF_LIMIT = 10;

type EditorAttachment = { mimeType: string; data: string; fileName?: string };

export async function resolveEditorMediaAttachments(
  refs: Array<{ path: string; contentType: string; fileName?: string }> | undefined,
  cfg: OpenClawConfig,
  inline: readonly EditorAttachment[] = [],
  responseBytes = 0,
): Promise<{ attachments: EditorAttachment[]; incomplete: boolean }> {
  const policy = resolveChatAttachmentPolicy(cfg);
  let remaining = resolveChatAttachmentFrameBudgetBytes(MAX_PAYLOAD_BYTES);
  let remainingWireBytes = Math.max(0, MAX_PAYLOAD_BYTES - responseBytes);
  const metadataBytes = (attachment: Omit<EditorAttachment, "data">) =>
    Buffer.byteLength(JSON.stringify({ ...attachment, data: "" }), "utf8") + 1;
  const attachments: EditorAttachment[] = [];
  let incomplete = inline.length > EDITOR_MEDIA_REF_LIMIT;
  for (const attachment of inline.slice(0, EDITOR_MEDIA_REF_LIMIT)) {
    const overhead = metadataBytes(attachment);
    const limit = remaining;
    if (
      attachment.data.length > remainingWireBytes - overhead ||
      attachment.data.length > Math.ceil(limit / 3) * 4 ||
      !isValidBase64(attachment.data)
    ) {
      incomplete = true;
      continue;
    }
    const bytes = estimateBase64DecodedBytes(attachment.data);
    if (bytes > limit) {
      incomplete = true;
      continue;
    }
    attachments.push(attachment);
    remaining -= bytes;
    remainingWireBytes -= overhead + attachment.data.length;
  }
  const seen = new Set<string>();
  for (const ref of refs ?? []) {
    let id: string;
    try {
      id = parseInboundMediaUri(ref.path)?.id ?? path.basename(ref.path);
    } catch {
      incomplete = true;
      continue;
    }
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    if (seen.size > EDITOR_MEDIA_REF_LIMIT || attachments.length >= EDITOR_MEDIA_REF_LIMIT) {
      incomplete = true;
      break;
    }
    const metadata = {
      mimeType: ref.contentType,
      ...(ref.fileName ? { fileName: ref.fileName } : {}),
    };
    const overhead = metadataBytes(metadata);
    const limit = Math.min(
      mediaKindFromMime(ref.contentType) === "document" ? policy.maxBytes : MEDIA_MAX_BYTES,
      remaining,
      Math.floor(Math.max(0, remainingWireBytes - overhead) / 4) * 3,
    );
    if (limit <= 0) {
      incomplete = true;
      continue;
    }
    try {
      const media = await readMediaBuffer(id, "inbound", limit);
      const data = media.buffer.toString("base64");
      attachments.push({ ...metadata, data });
      remaining -= media.buffer.length;
      remainingWireBytes -= overhead + data.length;
    } catch {
      incomplete = true;
    }
  }
  return { attachments, incomplete };
}
