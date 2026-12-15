import { CANVAS_DOCUMENT_PREVIEW_MAX_BYTES } from "../../../../../packages/gateway-protocol/src/canvas-limits.js";
import {
  decodeAttachmentText,
  TEXT_ATTACHMENT_PREVIEW_MAX_BYTES,
} from "../../../lib/attachment-text.ts";
import { readResponseBytesWithinLimit } from "./chat-response-bytes.ts";

export async function readAttachmentText(
  src: string,
  sizeBytes: number | undefined,
  signal: AbortSignal,
  preview: "full" | "excerpt" | "html" = "full",
): Promise<string> {
  const excerpt = preview === "excerpt";
  const maxBytes =
    preview === "html" ? CANVAS_DOCUMENT_PREVIEW_MAX_BYTES : TEXT_ATTACHMENT_PREVIEW_MAX_BYTES;
  if (!excerpt && sizeBytes !== undefined && sizeBytes > maxBytes) {
    throw new Error("Text attachment exceeds preview limit");
  }
  const timeoutController = new AbortController();
  const timeout = setTimeout(() => timeoutController.abort(), 10_000);
  const combinedSignal = AbortSignal.any([signal, timeoutController.signal]);
  const isDataUrl = src.startsWith("data:");
  try {
    const response = await fetch(src, {
      credentials: "same-origin",
      redirect: "error",
      signal: isDataUrl ? undefined : combinedSignal,
    });
    if (isDataUrl && combinedSignal.aborted) {
      await response.body?.cancel().catch(() => undefined);
      throw combinedSignal.reason;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Text attachment unavailable");
    }
    const bytes = await readResponseBytesWithinLimit(response, maxBytes, { truncate: excerpt });
    if (isDataUrl && combinedSignal.aborted) {
      throw combinedSignal.reason;
    }
    if (!bytes) {
      throw new Error("Text attachment exceeds preview limit");
    }
    return decodeAttachmentText(bytes, excerpt);
  } finally {
    clearTimeout(timeout);
  }
}
