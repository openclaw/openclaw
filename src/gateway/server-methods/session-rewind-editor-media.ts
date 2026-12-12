import { stat } from "node:fs/promises";
import path from "node:path";
import type { StoredVideoReference } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { SessionsForkResult } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import type { readMessageCutEditorFields } from "../../config/sessions/session-message-cut-plan.js";
import { parseInboundMediaUri } from "../../media/media-reference.js";
import { MEDIA_MAX_BYTES, readMediaBuffer, resolveMediaBufferPath } from "../../media/store.js";
import { MAX_PAYLOAD_BYTES } from "../payload-limits.js";

const EDITOR_MEDIA_REF_LIMIT = 10;

type EditorMediaRefs = ReturnType<typeof readMessageCutEditorFields>["editorMediaRefs"];

function* editorMedia(refs: EditorMediaRefs) {
  const seen = new Set<string>();
  for (const ref of refs ?? []) {
    let inbound: ReturnType<typeof parseInboundMediaUri>;
    try {
      inbound = parseInboundMediaUri(ref.path);
    } catch {
      continue;
    }
    const id = inbound?.id ?? path.basename(ref.path);
    if (seen.has(id)) {
      continue;
    }
    const overLimit = seen.size === EDITOR_MEDIA_REF_LIMIT;
    if (!overLimit) {
      seen.add(id);
    }
    yield {
      id,
      overLimit,
      managedVideo: Boolean(inbound && ref.contentType.startsWith("video/")),
      fields: { mimeType: ref.contentType, ...(ref.fileName ? { fileName: ref.fileName } : {}) },
    };
  }
}

export async function resolveEditorMediaAttachments(refs: EditorMediaRefs) {
  const attachments = [];
  for (const { id, fields, overLimit } of editorMedia(refs)) {
    if (overLimit) {
      break;
    }
    const media = await readMediaBuffer(id, "inbound", MEDIA_MAX_BYTES).catch(() => undefined);
    if (media) {
      attachments.push({ ...fields, data: media.buffer.toString("base64") });
    }
  }
  return attachments;
}

export async function prepareMessageCutEditorReply(options: {
  requestId: string;
  rewind: boolean;
  allowStoredVideo: boolean;
  inlineSendMaxBytes?: number;
  editor: ReturnType<typeof readMessageCutEditorFields>;
  source: Omit<StoredVideoReference, "mediaId" | "targetSessionId">;
}) {
  type Attachment = NonNullable<SessionsForkResult["editorAttachments"]>[number];
  const { editor, source, requestId } = options;
  const attachments: Attachment[] = [];
  let inlineSendRemaining = options.inlineSendMaxBytes ?? Infinity;
  const payload: SessionsForkResult = {
    sessionKey: source.targetSessionKey,
    ...(editor.editorText ? { editorText: editor.editorText } : {}),
    editorAttachments: attachments,
  };
  let remaining =
    MAX_PAYLOAD_BYTES -
    Buffer.byteLength(
      JSON.stringify({
        type: "res",
        id: requestId,
        ok: true,
        payload: options.rewind
          ? { editorText: payload.editorText, editorAttachments: attachments }
          : payload,
      }),
    );
  if (remaining < 0) {
    throw new MessageCutEditorCarryoverError("too-large");
  }
  const wireBytes = (attachment: Attachment) => Buffer.byteLength(JSON.stringify(attachment)) + 1;
  remaining += 1;
  const reserve = (bytes: number) => {
    remaining -= bytes;
    if (remaining < 0) {
      throw new MessageCutEditorCarryoverError("too-large");
    }
  };
  for (const attachment of editor.editorAttachments ?? []) {
    reserve(wireBytes(attachment));
    inlineSendRemaining -= Buffer.byteLength(attachment.data, "base64");
    attachments.push(attachment);
  }
  const available = [];
  for (const { id, fields, managedVideo, overLimit } of editorMedia(editor.editorMediaRefs)) {
    if (overLimit) {
      if (managedVideo) {
        throw new MessageCutEditorCarryoverError("too-large");
      }
      continue;
    }
    const sizeBytes = await resolveMediaBufferPath(id, "inbound")
      .then((file) => stat(file))
      .then((file) => file.size)
      .catch(() => 0);
    if (sizeBytes <= 0) {
      if (managedVideo) {
        throw new MessageCutEditorCarryoverError("video-unavailable");
      }
      continue;
    }
    const stored =
      options.allowStoredVideo && managedVideo
        ? {
            ...fields,
            sizeBytes,
            storedVideo: {
              ...source,
              mediaId: id,
              targetSessionId: options.rewind
                ? source.sessionId
                : "00000000-0000-0000-0000-000000000000",
              ...(options.rewind ? { rewindControlId: "00000000" } : {}),
            },
          }
        : undefined;
    const inlineBytes =
      sizeBytes <= MEDIA_MAX_BYTES
        ? wireBytes({ ...fields, data: "" }) + Math.ceil(sizeBytes / 3) * 4
        : Infinity;
    const reserved = Math.min(inlineBytes, stored ? wireBytes(stored) : Infinity);
    if (!Number.isFinite(reserved)) {
      if (managedVideo) {
        throw new MessageCutEditorCarryoverError("too-large");
      }
      continue;
    }
    reserve(reserved);
    if (!stored) {
      inlineSendRemaining -= sizeBytes;
    }
    available.push({ id, sizeBytes, fields, stored, inlineBytes, reserved, managedVideo });
  }
  for (const { id, sizeBytes, fields, stored, inlineBytes, reserved, managedVideo } of available) {
    if (inlineBytes - reserved <= remaining && (!stored || sizeBytes <= inlineSendRemaining)) {
      const media = await readMediaBuffer(id, "inbound", sizeBytes).catch(() => undefined);
      if (managedVideo && !media?.buffer.length) {
        throw new MessageCutEditorCarryoverError("video-unavailable");
      }
      if (media) {
        const attachment = { ...fields, data: media.buffer.toString("base64") };
        reserve(wireBytes(attachment) - reserved);
        if (stored) {
          inlineSendRemaining -= media.buffer.length;
        }
        attachments.push(attachment);
        continue;
      }
    }
    if (stored) {
      reserve(wireBytes(stored) - reserved);
      attachments.push(stored);
    } else {
      remaining += reserved;
    }
  }
  return {
    hasStoredVideo: attachments.some((attachment) => "storedVideo" in attachment),
    finish(sessionId: string, controlId?: string) {
      for (const attachment of attachments) {
        if ("storedVideo" in attachment) {
          attachment.storedVideo.targetSessionId = sessionId;
          if (options.rewind) {
            attachment.storedVideo.rewindControlId = controlId;
          }
        }
      }
      return {
        ...(!options.rewind ? { sessionKey: payload.sessionKey } : {}),
        ...(payload.editorText ? { editorText: payload.editorText } : {}),
        ...(attachments.length ? { editorAttachments: attachments } : {}),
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
