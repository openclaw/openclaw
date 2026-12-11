import path from "node:path";
import { isValidBase64 } from "@openclaw/media-core/base64";
import { mediaKindFromMime } from "@openclaw/media-core/constants";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseInboundMediaUri } from "../../media/media-reference.js";
import { MEDIA_MAX_BYTES, readMediaBuffer } from "../../media/store.js";
import { resolveChatAttachmentPolicy } from "../chat-attachment-policy.js";

const EDITOR_MEDIA_REF_LIMIT = 10;

type EditorAttachment = { mimeType: string; data: string; fileName?: string };

export async function resolveEditorMediaAttachments(
  refs: Array<{ path: string; contentType: string; fileName?: string }> | undefined,
  cfg: OpenClawConfig,
  inline: readonly EditorAttachment[],
  wireBudgetBytes: number,
): Promise<{ attachments: EditorAttachment[]; incomplete: boolean }> {
  let remainingWireBytes = wireBudgetBytes;
  const policy = resolveChatAttachmentPolicy(cfg);
  const attachments: EditorAttachment[] = [];
  const metadataBytes = (attachment: Omit<EditorAttachment, "data">) =>
    Buffer.byteLength(JSON.stringify({ ...attachment, data: "" })) + (attachments.length ? 1 : 0);
  let incomplete = false;
  for (const attachment of inline) {
    const cost = metadataBytes(attachment) + attachment.data.length;
    if (cost > remainingWireBytes || !isValidBase64(attachment.data)) {
      incomplete = true;
      continue;
    }
    attachments.push(attachment);
    remainingWireBytes -= cost;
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
    if (seen.size > EDITOR_MEDIA_REF_LIMIT) {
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
      remainingWireBytes -= overhead + data.length;
    } catch {
      incomplete = true;
    }
  }
  return { attachments, incomplete };
}
