import { estimateBase64DecodedBytes } from "@openclaw/media-core/base64";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { formatMediaSize } from "./store.shared.js";

function estimateWrappedBase64Bytes(b64: string): number {
  let length = 0;
  let prev = 0;
  let last = 0;
  for (let i = 0; i < b64.length; i += 1) {
    const code = b64.charCodeAt(i);
    if (code !== 0x0d && code !== 0x0a) {
      prev = last;
      last = code;
      length += 1;
    }
  }
  const padding = length % 4 === 0 && last === 0x3d ? (prev === 0x3d ? 2 : 1) : 0;
  return Math.max(0, Math.floor((length * 3) / 4) - padding);
}

export function decodeDataUrl(
  dataUrl: string,
  opts?: { maxBytes?: number },
): {
  buffer: Buffer;
  mimeType: string;
  kind: "image";
} {
  const trimmed = dataUrl.trim();
  const match = /^data:([^;,]+)(?:;[^,]*)?;base64,/i.exec(trimmed);
  const b64 = match ? trimmed.slice(match[0].length) : "";
  if (!match || !b64 || /[^a-z0-9+/=\r\n]/i.test(b64)) {
    throw new Error("Invalid data URL (expected base64 data: URL).");
  }
  const mimeType = normalizeLowercaseStringOrEmpty(match[1]);
  if (!mimeType.startsWith("image/")) {
    throw new Error(`Unsupported data URL type: ${mimeType || "unknown"}`);
  }
  const hasLineBreak = b64.includes("\n") || b64.includes("\r");
  const estimatedBytes = hasLineBreak
    ? estimateWrappedBase64Bytes(b64)
    : estimateBase64DecodedBytes(b64);
  if (typeof opts?.maxBytes === "number" && estimatedBytes > opts.maxBytes) {
    throw new Error(
      `Invalid data URL: payload exceeds size limit (${formatMediaSize(estimatedBytes)}, limit ${formatMediaSize(opts.maxBytes)}).`,
    );
  }
  const raw = hasLineBreak ? Buffer.allocUnsafe(estimatedBytes) : Buffer.from(b64, "base64");
  const buffer = hasLineBreak ? raw.subarray(0, raw.write(b64, 0, "base64")) : raw;
  if (buffer.length === 0) {
    throw new Error("Invalid data URL: empty payload.");
  }
  return { buffer, mimeType, kind: "image" };
}
