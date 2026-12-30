import { isUtf8 } from "node:buffer";
import { getFileExtension } from "@openclaw/media-core/mime";

export const PATCH_MIME = "text/x-diff";

const PATCH_EXTENSIONS = new Set([".diff", ".patch"]);
const TEXT_CONTROL_BYTES = new Set([0x09, 0x0a, 0x0c, 0x0d, 0x1b]);

export function isPatchFileName(fileName: string | undefined): boolean {
  return PATCH_EXTENSIONS.has(getFileExtension(fileName) ?? "");
}

/**
 * Outbound-only patch admission: `text/x-diff` for a `.diff` or `.patch` file whose complete bytes are
 * UTF-8 with no control bytes except tab, newline, form feed, carriage return and escape.
 */
export function confirmPatchMime(fileName: string | undefined, bytes: Buffer): string | undefined {
  if (!isPatchFileName(fileName) || !isUtf8(bytes)) {
    return undefined;
  }
  return bytes.some((byte) => byte === 0x7f || (byte < 0x20 && !TEXT_CONTROL_BYTES.has(byte)))
    ? undefined
    : PATCH_MIME;
}
