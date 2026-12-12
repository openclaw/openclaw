import { stat } from "node:fs/promises";
import path from "node:path";
import { estimateBase64DecodedBytes, isValidBase64 } from "@openclaw/media-core/base64";
import { mediaKindFromMime } from "@openclaw/media-core/constants";
import {
  GATEWAY_CLIENT_IDS,
  isControlUiClient,
} from "../../../packages/gateway-protocol/src/client-info.js";
import type { ConnectParams } from "../../../packages/gateway-protocol/src/schema/frames.js";
import type { StoredVideoReference } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { SessionsForkResult } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import type { readMessageCutEditorFields } from "../../config/sessions/session-message-cut-plan.js";
import { parseInboundMediaUri } from "../../media/media-reference.js";
import { MEDIA_MAX_BYTES, readMediaBuffer, resolveMediaBufferPath } from "../../media/store.js";
import { MAX_PAYLOAD_BYTES } from "../payload-limits.js";

const EDITOR_MEDIA_REF_LIMIT = 10;
const APPLE_EDITOR_MEDIA_MAX_BYTES = 5_000_000;
const ANDROID_EDITOR_FILE_MAX_BYTES = 8 * 1024 * 1024;
const APPLE_FRAME_MAX_BYTES = 16 * 1024 * 1024;

export async function prepareMessageCutEditorReply(options: {
  requestId: string;
  forkKey?: string;
  client?: ConnectParams["client"];
  isBrowser?: boolean;
  acceptsWarnings?: boolean;
  editor: ReturnType<typeof readMessageCutEditorFields>;
  source?: Omit<StoredVideoReference, "mediaId" | "targetSessionId">;
  allowStoredVideo?: boolean;
  inlineSendMaxBytes?: number;
}) {
  type Attachment = NonNullable<SessionsForkResult["editorAttachments"]>[number];
  const { client, acceptsWarnings, editor, source, forkKey } = options;
  const payload = {
    ...(forkKey ? { sessionKey: forkKey } : {}),
    ...(editor.editorText ? { editorText: editor.editorText } : {}),
  };
  const envelopeBytes = Buffer.byteLength(
    JSON.stringify({
      type: "res",
      id: options.requestId,
      ok: true,
      payload: {
        ...payload,
        editorAttachments: [],
        ...(acceptsWarnings ? { editorAttachmentsIncomplete: true } : {}),
      },
    }),
  );
  const nativeApple =
    !options.isBrowser &&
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
  // Charge one separator per item, then credit the absent first comma.
  let remainingWireBytes = maxFrameBytes - envelopeBytes + 1;
  const attachments: Attachment[] = [];
  const metadataBytes = (attachment: { mimeType: string; fileName?: string }) =>
    Buffer.byteLength(JSON.stringify({ ...attachment, data: "" })) + 1;
  let incomplete = Boolean(editor.editorAttachmentsIncomplete);
  let inlineSendRemaining = options.inlineSendMaxBytes ?? Infinity;
  // Reserve the mandatory references before any optional image or document.
  // Replay the plan in source order so omitted files never reorder the survivors.
  const files = [];
  const seen = new Set<string>();
  for (const ref of editor.editorMediaRefs ?? []) {
    let inbound: ReturnType<typeof parseInboundMediaUri>;
    try {
      inbound = parseInboundMediaUri(ref.path);
    } catch {
      incomplete = true;
      continue;
    }
    const id = inbound?.id ?? path.basename(ref.path);
    if (seen.has(id)) {
      continue;
    }
    const video = inbound && ref.contentType.startsWith("video/") ? source : undefined;
    if (seen.size === EDITOR_MEDIA_REF_LIMIT) {
      if (video) {
        throw new MessageCutEditorCarryoverError("too-large");
      }
      incomplete = true;
      if (!source) {
        break;
      }
      continue;
    }
    seen.add(id);
    const metadata = {
      mimeType: ref.contentType,
      ...(ref.fileName ? { fileName: ref.fileName } : {}),
    };
    if (video && options.allowStoredVideo) {
      const file = await resolveMediaBufferPath(id, "inbound")
        .then((filePath) => stat(filePath))
        .catch(() => undefined);
      if (!file?.isFile() || !file.size) {
        throw new MessageCutEditorCarryoverError("video-unavailable");
      }
      // Budget the committed ID lengths before changing history. Inline small videos
      // only after the other files have had a chance to fit.
      const attachment = {
        ...metadata,
        sizeBytes: file.size,
        storedVideo: {
          ...video,
          mediaId: id,
          targetSessionId: forkKey ? "00000000-0000-0000-0000-000000000000" : video.sessionId,
          ...(!forkKey ? { rewindControlId: "00000000" } : {}),
        },
      };
      remainingWireBytes -= Buffer.byteLength(JSON.stringify(attachment)) + 1;
      if (remainingWireBytes < 0) {
        throw new MessageCutEditorCarryoverError("too-large");
      }
      files.push({ attachment });
    } else {
      files.push({ id, metadata, video });
    }
  }
  for (const attachment of editor.editorAttachments ?? []) {
    const size = estimateBase64DecodedBytes(attachment.data);
    const cost = metadataBytes(attachment) + attachment.data.length;
    if (cost > remainingWireBytes || size > maxMediaBytes || !isValidBase64(attachment.data)) {
      incomplete = true;
      continue;
    }
    attachments.push(attachment);
    remainingWireBytes -= cost;
    inlineSendRemaining -= size;
  }
  for (const file of files) {
    if (file.attachment) {
      attachments.push(file.attachment);
      continue;
    }
    const { id, metadata, video } = file;
    const overhead = metadataBytes(metadata);
    const limit = Math.min(
      mediaKindFromMime(metadata.mimeType) === "document" ? maxDocumentBytes : maxMediaBytes,
      Math.floor(Math.max(0, remainingWireBytes - overhead) / 4) * 3,
    );
    if (limit <= 0) {
      if (video) {
        throw new MessageCutEditorCarryoverError("too-large");
      }
      incomplete = true;
      continue;
    }
    try {
      const media = await readMediaBuffer(id, "inbound", limit);
      const data = media.buffer.toString("base64");
      attachments.push({ ...metadata, data });
      remainingWireBytes -= overhead + data.length;
      inlineSendRemaining -= media.buffer.length;
    } catch {
      if (video) {
        throw new MessageCutEditorCarryoverError("video-unavailable");
      }
      incomplete = true;
    }
  }
  for (const [index, attachment] of attachments.entries()) {
    if (
      !("storedVideo" in attachment) ||
      attachment.sizeBytes > Math.min(maxMediaBytes, inlineSendRemaining)
    ) {
      continue;
    }
    const { mimeType, fileName, sizeBytes, storedVideo } = attachment;
    const extra =
      Buffer.byteLength(JSON.stringify({ mimeType, fileName, data: "" })) +
      Math.ceil(sizeBytes / 3) * 4 -
      Buffer.byteLength(JSON.stringify(attachment));
    if (extra > remainingWireBytes) {
      continue;
    }
    const media = await readMediaBuffer(storedVideo.mediaId, "inbound", sizeBytes).catch(
      () => undefined,
    );
    if (media?.buffer.length !== sizeBytes) {
      throw new MessageCutEditorCarryoverError("video-unavailable");
    }
    attachments[index] = { mimeType, fileName, data: media.buffer.toString("base64") };
    remainingWireBytes -= extra;
    inlineSendRemaining -= sizeBytes;
  }
  return {
    hasStoredVideo: attachments.some((attachment) => "storedVideo" in attachment),
    finish(sessionId: string, controlId?: string) {
      for (const attachment of attachments) {
        if ("storedVideo" in attachment) {
          attachment.storedVideo.targetSessionId = sessionId;
          if (!forkKey) {
            attachment.storedVideo.rewindControlId = controlId;
          }
        }
      }
      return {
        ...payload,
        ...(attachments.length ? { editorAttachments: attachments } : {}),
        ...(incomplete && acceptsWarnings ? { editorAttachmentsIncomplete: true } : {}),
      };
    },
  };
}

export class MessageCutEditorCarryoverError extends Error {
  constructor(reason: "too-large" | "video-unavailable") {
    super(
      reason === "video-unavailable"
        ? "The original video is unavailable. Chat history has not changed. Attach the video to a new message."
        : "This message is too large to carry over. Chat history has not changed. Start a new message with less text or fewer files.",
    );
  }
}
