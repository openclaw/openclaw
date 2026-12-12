import { asNonNegativeFiniteNumber as normalizeAttachmentNumber } from "@openclaw/normalization-core/number-coercion";
import { Value } from "typebox/value";
import { StoredVideoReferenceSchema } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { ChatAttachment } from "../chat-attachments.js";

/** RPC attachment payload shape accepted by chat-like gateway methods. */
export type RpcAttachmentInput = Partial<Record<keyof ChatAttachment | "source", unknown>>;

function normalizeAttachmentContent(content: unknown): string | undefined {
  // RPC callers may send browser ArrayBuffers, typed-array slices, or base64
  // strings. Normalize all accepted forms to the chat attachment wire shape.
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

export function normalizeRpcAttachmentsToChatAttachments(
  attachments: RpcAttachmentInput[] | undefined,
): ChatAttachment[] {
  // Accept both the OpenClaw attachment fields and Anthropic-style
  // source:{type:"base64",media_type,data} payloads used by some clients.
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
          ...(typeof a?.videoUploadId === "string" ? { videoUploadId: a.videoUploadId } : {}),
          ...(a?.storedVideo !== undefined && Value.Check(StoredVideoReferenceSchema, a.storedVideo)
            ? { storedVideo: a.storedVideo }
            : {}),
          type: typeof a?.type === "string" ? a.type : undefined,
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
          a.content !== undefined || a.videoUploadId !== undefined || a.storedVideo !== undefined,
      ) ?? []
  );
}
