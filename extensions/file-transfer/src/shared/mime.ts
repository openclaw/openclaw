import { mimeTypeFromFilePath } from "openclaw/plugin-sdk/media-mime";

export const IMAGE_MIME_INLINE_SET = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export const TEXT_INLINE_MAX_BYTES = 8 * 1024;

export function mimeFromExtension(filePath: string): string {
  return mimeTypeFromFilePath(filePath) ?? "application/octet-stream";
}
