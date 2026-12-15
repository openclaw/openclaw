import { estimateBase64DecodedBytes } from "@openclaw/media-core/base64";
import { isRecord } from "@openclaw/normalization-core/record-coerce";

export function normalizeClaudeCliStreamJsonRecord(
  parsed: Record<string, unknown>,
): { line: string; omittedRawChars: number } | undefined {
  if (parsed.type !== "user" || !isRecord(parsed.message)) {
    return undefined;
  }
  let normalized = false;
  let omittedRawChars = 0;
  const pending: unknown[] = [parsed];
  while (pending.length > 0) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      for (const item of node) {
        pending.push(item);
      }
      continue;
    }
    if (!isRecord(node)) {
      continue;
    }
    const source = node.source;
    if (
      isRecord(source) &&
      source.type === "base64" &&
      typeof source.data === "string" &&
      (node.type === "image" ||
        (node.type === "document" && source.media_type === "application/pdf"))
    ) {
      const { data, ...rest } = source;
      node.source = rest;
      node.omitted = true;
      node.bytes = estimateBase64DecodedBytes(data);
      omittedRawChars += data.length;
      normalized = true;
    }
    const directBase64Outputs = [
      node.file,
      ...(Array.isArray(node.images) ? node.images : []),
      ...(Array.isArray(node.documents) ? node.documents : []),
    ];
    for (const output of directBase64Outputs) {
      if (!isRecord(output) || typeof output.base64 !== "string") {
        continue;
      }
      const base64 = output.base64;
      delete output.base64;
      output.omitted = true;
      output.bytes = estimateBase64DecodedBytes(base64);
      omittedRawChars += base64.length;
      normalized = true;
    }
    for (const value of Object.values(node)) {
      pending.push(value);
    }
  }
  if (!normalized) {
    return undefined;
  }
  try {
    return { line: JSON.stringify(parsed), omittedRawChars };
  } catch {
    return undefined;
  }
}
