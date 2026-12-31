import { DOCUMENT_PREVIEW_MAX_BYTES } from "./chat-file-preview-match.ts";
import { readResponseBytesWithinLimit } from "./chat-response-bytes.ts";
import type { FilePreviewSource } from "./chat-sidebar-content-types.ts";

export { DOCUMENT_PREVIEW_MAX_BYTES };
export const DOCUMENT_PREVIEW_TIMEOUT_MS = 10_000;

export async function readDocumentPreviewBytes(
  source: FilePreviewSource | string,
  signal: AbortSignal,
): Promise<ArrayBuffer> {
  const original = typeof source === "string" ? { url: source } : await source.download(signal);
  signal.throwIfAborted();
  if (!original) {
    throw new Error("Document file unavailable");
  }
  const response =
    "blob" in original
      ? new Response(original.blob)
      : await fetch(original.url, {
          credentials: "same-origin",
          redirect: "error",
          signal,
        });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("Document attachment unavailable");
  }
  const bytes = await readResponseBytesWithinLimit(response, DOCUMENT_PREVIEW_MAX_BYTES);
  if (!bytes) {
    throw new Error("Document attachment exceeds preview limit");
  }
  signal.throwIfAborted();
  return bytes;
}
