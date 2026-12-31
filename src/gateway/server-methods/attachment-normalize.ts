import { estimateBase64DecodedBytes } from "@openclaw/media-core/base64";
import { MAX_AUDIO_BYTES } from "@openclaw/media-core/constants";
import { asNonNegativeFiniteNumber as normalizeAttachmentNumber } from "@openclaw/normalization-core/number-coercion";
import type { Static } from "typebox";
import type { SchemaContract } from "../../../packages/gateway-protocol/src/schema-contract.js";
import type { ChatAttachmentSchema } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { MediaFact } from "../../media/media-facts.js";

export type ChatAttachment = SchemaContract<Omit<Static<typeof ChatAttachmentSchema>, "origin">> & {
  origin?: MediaFact["origin"];
  imageUploadId?: string;
  sha256?: string;
};

export type RpcAttachmentInput = Partial<Record<keyof ChatAttachment | "source", unknown>>;

export const INCOMPLETE_RECORDING_MESSAGE =
  "Remove the incomplete recording and record it again before sending.";

export function recordingAdmissionError(
  cfg: OpenClawConfig,
  hasRecording: boolean,
): string | undefined {
  return hasRecording && cfg.gateway?.controlUi?.experimental?.audioRecordings !== true
    ? "Enable Audio recordings in Settings → Labs before sending a recording."
    : undefined;
}

export function normalizeAttachmentBase64(content: string): string {
  const base64 = content.trim();
  const header = /^data:[^;,]*(?:;[^,]*)?;base64,/i.exec(base64);
  return header ? base64.slice(header[0].length) : base64;
}

export function isAudioInputCandidate(attachment: ChatAttachment): boolean {
  return (
    attachment.type === "native-audio" ||
    (attachment.origin !== undefined && attachment.videoUploadId === undefined)
  );
}

export function initialAudioInspection(attachments: readonly ChatAttachment[], maxBytes: number) {
  const candidates = attachments.filter(isAudioInputCandidate);
  const recordings = candidates.filter((item) => item.type === "native-audio");
  let total = 0;
  for (const { content } of candidates) {
    const size = typeof content === "string" ? estimateBase64DecodedBytes(content) : 0;
    total += size;
    if (size > maxBytes || (recordings.length > 0 && total > MAX_AUDIO_BYTES)) {
      return candidates;
    }
  }
  return recordings;
}

export function hasIncompleteRecording(normalizedAttachments: readonly ChatAttachment[]): boolean {
  return normalizedAttachments.some(
    (item) =>
      item.type === "native-audio" &&
      (typeof item.content !== "string" ||
        !normalizeAttachmentBase64(item.content) ||
        item.videoUploadId !== undefined),
  );
}

function normalizeAttachmentContent(content: unknown): string | undefined {
  if (typeof content === "string") {
    return content;
  }
  if (ArrayBuffer.isView(content)) {
    return Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString("base64");
  }
  if (content instanceof ArrayBuffer) {
    return Buffer.from(content).toString("base64");
  }
  return undefined;
}

export function isStagedChatPhoto(
  item: RpcAttachmentInput | undefined,
): item is RpcAttachmentInput & { imageUploadId: string } {
  return (
    typeof item?.imageUploadId === "string" &&
    item.content === undefined &&
    item.source === undefined
  );
}

export function normalizeRpcAttachmentsToChatAttachments(
  attachments: RpcAttachmentInput[] | undefined,
): ChatAttachment[] {
  return (
    attachments
      ?.map((a): ChatAttachment => {
        const source = a?.source && typeof a.source === "object" ? a.source : undefined;
        const sourceRecord = source as
          | { type?: unknown; media_type?: unknown; data?: unknown }
          | undefined;
        const sourceMimeType =
          typeof sourceRecord?.media_type === "string" ? sourceRecord.media_type : undefined;
        const sourceContent =
          sourceRecord?.type === "base64"
            ? normalizeAttachmentContent(sourceRecord.data)
            : undefined;
        const sizeBytes = normalizeAttachmentNumber(a?.sizeBytes);
        const durationMs = normalizeAttachmentNumber(a?.durationMs);
        const width = normalizeAttachmentNumber(a?.width);
        const height = normalizeAttachmentNumber(a?.height);

        return {
          ...(isStagedChatPhoto(a)
            ? {
                imageUploadId: a.imageUploadId,
                sha256: typeof a.sha256 === "string" ? a.sha256 : undefined,
              }
            : {}),
          ...(typeof a?.videoUploadId === "string" ? { videoUploadId: a.videoUploadId } : {}),
          type: typeof a?.type === "string" ? a.type : undefined,
          ...(a?.type === "native-audio" && typeof a.recordingRevision === "string"
            ? { recordingRevision: a.recordingRevision }
            : {}),
          mimeType: typeof a?.mimeType === "string" ? a.mimeType : sourceMimeType,
          fileName: typeof a?.fileName === "string" ? a.fileName : undefined,
          content: normalizeAttachmentContent(a?.content) ?? sourceContent,
          ...(a?.origin === "paste" || a?.origin === "file" ? { origin: a.origin } : {}),
          ...(sizeBytes !== undefined ? { sizeBytes } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
        };
      })
      .filter(
        (a) =>
          a.type === "native-audio" ||
          a.content !== undefined ||
          a.videoUploadId !== undefined ||
          a.imageUploadId !== undefined,
      ) ?? []
  );
}
