import path from "node:path";
import { estimateBase64DecodedBytes, isValidBase64 } from "@openclaw/media-core/base64";
import { mediaKindFromMime } from "@openclaw/media-core/constants";
import {
  GATEWAY_CLIENT_IDS,
  isControlUiClient,
} from "../../../packages/gateway-protocol/src/client-info.js";
import type { ConnectParams } from "../../../packages/gateway-protocol/src/schema/frames.js";
import { parseInboundMediaUri } from "../../media/media-reference.js";
import { MEDIA_MAX_BYTES, readMediaBuffer } from "../../media/store.js";
import { MAX_PAYLOAD_BYTES } from "../payload-limits.js";

const EDITOR_MEDIA_REF_LIMIT = 10;
const APPLE_EDITOR_MEDIA_MAX_BYTES = 5_000_000;
const ANDROID_EDITOR_FILE_MAX_BYTES = 8 * 1024 * 1024;
const APPLE_FRAME_MAX_BYTES = 16 * 1024 * 1024;

type EditorAttachment = { mimeType: string; data: string; fileName?: string };

export async function resolveEditorMediaAttachments(
  refs: Array<{ path: string; contentType: string; fileName?: string }> | undefined,
  inline: readonly EditorAttachment[],
  recipient: {
    client: ConnectParams["client"] | undefined;
    isBrowser: boolean;
    acceptsWarnings: boolean;
    envelopeBytes: number;
  },
): Promise<{ attachments: EditorAttachment[]; incomplete: boolean }> {
  const { client, acceptsWarnings, envelopeBytes } = recipient;
  const nativeApple =
    !recipient.isBrowser &&
    (client?.id === GATEWAY_CLIENT_IDS.IOS_APP ||
      client?.id === GATEWAY_CLIENT_IDS.MACOS_APP ||
      client?.id === GATEWAY_CLIENT_IDS.WATCHOS_APP);
  const maxFrameBytes = nativeApple ? APPLE_FRAME_MAX_BYTES : MAX_PAYLOAD_BYTES;
  const maxMediaBytes = nativeApple ? APPLE_EDITOR_MEDIA_MAX_BYTES : MEDIA_MAX_BYTES;
  const maxDocumentBytes =
    acceptsWarnings && isControlUiClient(client)
      ? maxFrameBytes
      : client?.id === GATEWAY_CLIENT_IDS.ANDROID_APP
        ? ANDROID_EDITOR_FILE_MAX_BYTES
        : maxMediaBytes;
  let remainingWireBytes = maxFrameBytes - envelopeBytes;
  const attachments: EditorAttachment[] = [];
  const metadataBytes = (attachment: Omit<EditorAttachment, "data">) =>
    Buffer.byteLength(JSON.stringify({ ...attachment, data: "" })) + (attachments.length ? 1 : 0);
  let incomplete = false;
  for (const attachment of inline) {
    const cost = metadataBytes(attachment) + attachment.data.length;
    if (
      cost > remainingWireBytes ||
      estimateBase64DecodedBytes(attachment.data) > maxMediaBytes ||
      !isValidBase64(attachment.data)
    ) {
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
      mediaKindFromMime(ref.contentType) === "document" ? maxDocumentBytes : maxMediaBytes,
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
