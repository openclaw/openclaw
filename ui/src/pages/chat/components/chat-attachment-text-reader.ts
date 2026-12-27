import { CANVAS_DOCUMENT_PREVIEW_MAX_BYTES } from "../../../../../packages/gateway-protocol/src/canvas-limits.js";
import { resolveUiTimeoutMs } from "../../../lib/ui-timeouts.ts";
import { readResponseBytesWithinLimit } from "./chat-response-bytes.ts";

export const TEXT_ATTACHMENT_PREVIEW_MAX_BYTES = 256 * 1024;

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
  const timeout = setTimeout(
    () => timeoutController.abort(),
    resolveUiTimeoutMs("ui.chat.attachment-text", 10_000),
  );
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
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, {
      stream: excerpt,
    });
    if (text.includes("\0")) {
      throw new Error("Binary attachment");
    }
    return text;
  } finally {
    clearTimeout(timeout);
  }
}
