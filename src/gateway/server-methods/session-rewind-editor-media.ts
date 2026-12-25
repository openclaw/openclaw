import path from "node:path";
import { estimateBase64DecodedBytes, isValidBase64 } from "@openclaw/media-core/base64";
import {
  MAX_AUDIO_BYTES,
  MAX_VIDEO_BYTES,
  isNativeAudioMime,
  mediaKindFromMime,
} from "@openclaw/media-core/constants";
import {
  GATEWAY_CLIENT_IDS,
  isControlUiClient,
} from "../../../packages/gateway-protocol/src/client-info.js";
import type { ConnectParams } from "../../../packages/gateway-protocol/src/schema/frames.js";
import type { SessionsRewindResult } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import type { SessionEditorMediaRef } from "../../config/sessions/session-accessor.types.js";
import { parseInboundMediaUri } from "../../media/media-reference.js";
import { MEDIA_MAX_BYTES, readMediaBuffer } from "../../media/store.js";
import { resolveChatAttachmentFrameBudgetBytes } from "../../shared/chat-attachment-frame-budget.js";
import { MAX_PAYLOAD_BYTES } from "../payload-limits.js";

const EDITOR_MEDIA_REF_LIMIT = 10;
const APPLE_EDITOR_MEDIA_MAX_BYTES = 5_000_000;
const ANDROID_EDITOR_FILE_MAX_BYTES = 8 * 1024 * 1024;
const APPLE_FRAME_MAX_BYTES = 16 * 1024 * 1024;

type EditorAttachment = NonNullable<SessionsRewindResult["editorAttachments"]>[number];

export async function resolveEditorMediaAttachments(
  refs: readonly SessionEditorMediaRef[] | undefined,
  inline: readonly EditorAttachment[],
  recipient: {
    client: ConnectParams["client"] | undefined;
    isBrowser: boolean;
    acceptsWarnings: boolean;
    envelopeBytes: number;
    acceptsInlineVideo: boolean;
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
  const inlineVideo = recipient.acceptsInlineVideo && client?.id === GATEWAY_CLIENT_IDS.CONTROL_UI;
  let remainingRecordingBytes = MAX_AUDIO_BYTES;
  let remainingSendBytes = resolveChatAttachmentFrameBudgetBytes(maxFrameBytes);
  let remainingWireBytes = maxFrameBytes - envelopeBytes + 1;
  const attachments: EditorAttachment[] = [];
  const metadataBytes = (attachment: Omit<EditorAttachment, "data">) =>
    Buffer.byteLength(JSON.stringify({ ...attachment, data: "" })) + 1;
  let incomplete = false;
  for (const attachment of inline) {
    const cost = metadataBytes(attachment) + attachment.data.length;
    const decodedBytes = estimateBase64DecodedBytes(attachment.data);
    if (
      cost > remainingWireBytes ||
      decodedBytes > maxMediaBytes ||
      !isValidBase64(attachment.data)
    ) {
      incomplete = true;
      continue;
    }
    attachments.push(attachment);
    remainingWireBytes -= cost;
    remainingSendBytes -= decodedBytes;
  }
  const files = [];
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
      ...(ref.origin ? { origin: ref.origin } : {}),
      ...(ref.nativeAudio
        ? { type: "native-audio" as const, recordingRevision: ref.recordingRevision }
        : {}),
      ...(ref.fileName ? { fileName: ref.fileName } : {}),
    };
    files.push({
      id,
      metadata,
      index: files.length,
      video: inlineVideo && metadata.mimeType.startsWith("video/"),
    });
  }
  const resolved: EditorAttachment[] = [];
  for (const { id, metadata, index, video } of files.toSorted(
    (a, b) => Number(a.video) - Number(b.video),
  )) {
    const overhead = metadataBytes(metadata);

    const browserAudio = recipient.isBrowser && isNativeAudioMime(metadata.mimeType);
    const recording = browserAudio && metadata.type === "native-audio";
    const limit = Math.min(
      recording
        ? Math.min(remainingRecordingBytes, remainingSendBytes)
        : browserAudio && metadata.origin
          ? remainingSendBytes
          : video
            ? Math.min(MAX_VIDEO_BYTES, remainingSendBytes)
            : mediaKindFromMime(metadata.mimeType) === "document"
              ? maxDocumentBytes
              : maxMediaBytes,
      Math.floor(Math.max(0, remainingWireBytes - overhead) / 4) * 3,
    );
    if (limit <= 0) {
      incomplete = true;
      continue;
    }
    try {
      const media = await readMediaBuffer(id, "inbound", limit);
      const data = media.buffer.toString("base64");
      resolved[index] = { ...metadata, data };
      remainingWireBytes -= overhead + data.length;
      remainingSendBytes -= media.buffer.length;
      if (recording) {
        remainingRecordingBytes -= media.buffer.length;
      }
    } catch {
      incomplete = true;
    }
  }
  return { attachments: attachments.concat(resolved.filter(Boolean)), incomplete };
}
