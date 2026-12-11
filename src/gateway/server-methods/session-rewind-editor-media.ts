import path from "node:path";
import { estimateBase64DecodedBytes, isValidBase64 } from "@openclaw/media-core/base64";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseInboundMediaUri } from "../../media/media-reference.js";
import { readMediaBuffer } from "../../media/store.js";
import { resolveChatAttachmentFrameBudgetBytes } from "../../shared/chat-attachment-frame-budget.js";
import { resolveChatAttachmentPolicy } from "../chat-attachment-policy.js";
import { MAX_PAYLOAD_BYTES } from "../payload-limits.js";

const EDITOR_MEDIA_REF_LIMIT = 10;

type EditorAttachment = { mimeType: string; data: string; fileName?: string };

export async function resolveEditorMediaAttachments(
  refs: Array<{ path: string; contentType: string; fileName?: string }> | undefined,
  cfg: OpenClawConfig,
  inline: readonly EditorAttachment[] = [],
): Promise<{ attachments: EditorAttachment[]; incomplete: boolean }> {
  const policy = resolveChatAttachmentPolicy(cfg);
  let remaining = resolveChatAttachmentFrameBudgetBytes(MAX_PAYLOAD_BYTES);
  const limitFor = (mimeType: string) =>
    Math.min(mimeType.startsWith("image/") ? policy.maxImageBytes : policy.maxBytes, remaining);
  const attachments: EditorAttachment[] = [];
  let incomplete = inline.length > EDITOR_MEDIA_REF_LIMIT;
  for (const attachment of inline.slice(0, EDITOR_MEDIA_REF_LIMIT)) {
    const limit = limitFor(attachment.mimeType);
    if (attachment.data.length > Math.ceil(limit / 3) * 4 || !isValidBase64(attachment.data)) {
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
    const limit = limitFor(ref.contentType);
    if (limit <= 0) {
      incomplete = true;
      break;
    }
    try {
      const media = await readMediaBuffer(id, "inbound", limit);
      attachments.push({
        mimeType: ref.contentType,
        data: media.buffer.toString("base64"),
        ...(ref.fileName ? { fileName: ref.fileName } : {}),
      });
      remaining -= media.buffer.length;
    } catch {
      incomplete = true;
    }
  }
  return { attachments, incomplete };
}
