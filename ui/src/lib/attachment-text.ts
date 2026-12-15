export const TEXT_ATTACHMENT_PREVIEW_MAX_BYTES = 256 * 1024;

export function decodeAttachmentText(bytes: ArrayBuffer, excerpt = false) {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, {
    stream: excerpt,
  });
  if (text.includes("\0")) {
    throw new Error("Binary attachment");
  }
  return text;
}
