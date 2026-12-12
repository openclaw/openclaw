import { safeParseJson, safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { jsonUtf8Bytes } from "../infra/json-utf8-bytes.js";
import { TRANSCRIPT_OVERSIZED_MESSAGE_PLACEHOLDER } from "../sessions/transcript-display-row.js";

export type TranscriptRecord = {
  byteLength: number;
  id?: string;
  /** Private provenance; synthesized oversized placeholders must never qualify. */
  recoveredImageData?: true;
  record: Record<string, unknown>;
};

export const MAX_TRANSCRIPT_PARSE_LINE_BYTES = 256 * 1024;
const OVERSIZED_TRANSCRIPT_METADATA_PREFIX_CHARS = 64 * 1024;
const OVERSIZED_TRANSCRIPT_METADATA_SUFFIX_CHARS = 64 * 1024;
const MAX_OVERSIZED_TRANSCRIPT_RECOVERY_CANDIDATES = 32;

const TRANSCRIPT_STRING_FIELD_REGEXES = {
  id: /"id"\s*:\s*"((?:\\.|[^"\\])*)"/,
  parentId: /"parentId"\s*:\s*"((?:\\.|[^"\\])*)"/,
  type: /"type"\s*:\s*"((?:\\.|[^"\\])*)"/,
  timestamp: /"timestamp"\s*:\s*"((?:\\.|[^"\\])*)"/,
  role: /"role"\s*:\s*"((?:\\.|[^"\\])*)"/,
  idempotencyKey: /"idempotencyKey"\s*:\s*"((?:\\.|[^"\\])*)"/,
};
const TRANSCRIPT_PARENT_ID_NULL_RE = /"parentId"\s*:\s*null/;
const TRANSCRIPT_TIMESTAMP_NUMBER_RE = /"timestamp"\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/;

function extractJsonStringFieldPrefix(
  prefix: string,
  field: keyof typeof TRANSCRIPT_STRING_FIELD_REGEXES,
): string | undefined {
  const match = TRANSCRIPT_STRING_FIELD_REGEXES[field].exec(prefix);
  if (!match) {
    return undefined;
  }
  return readNonBlankString(safeParseJson(`"${match[1]}"`));
}

function extractJsonNumberFieldPrefix(prefix: string): number | undefined {
  const match = TRANSCRIPT_TIMESTAMP_NUMBER_RE.exec(prefix);
  if (!match) {
    return undefined;
  }
  const decoded = Number(match[1]);
  return Number.isFinite(decoded) ? decoded : undefined;
}

function isJsonObjectFieldToken(source: string, tokenIndex: number): boolean {
  for (let index = tokenIndex - 1; index >= 0; index--) {
    const char = source.charAt(index);
    if (/\s/.test(char)) {
      continue;
    }
    return char === "{" || char === ",";
  }
  return true;
}

function extractJsonStringFieldSuffix(source: string, field: string): string | undefined {
  const fieldToken = JSON.stringify(field);
  let searchIndex = Math.max(0, source.length - OVERSIZED_TRANSCRIPT_METADATA_SUFFIX_CHARS);
  while (searchIndex < source.length) {
    const tokenIndex = source.indexOf(fieldToken, searchIndex);
    if (tokenIndex < 0) {
      return undefined;
    }
    searchIndex = tokenIndex + fieldToken.length;
    if (!isJsonObjectFieldToken(source, tokenIndex)) {
      continue;
    }
    const match = /^\s*:\s*"((?:\\.|[^"\\])*)"/.exec(source.slice(searchIndex));
    if (!match) {
      continue;
    }
    return readNonBlankString(safeParseJson(`"${match[1]}"`));
  }
  return undefined;
}

const JSON_WS = new Set([9, 10, 13, 32]);
const JSON_VALUE_DELIMITERS = new Set([9, 10, 13, 32, 34, 44, 58, 91, 93, 123, 125]);

function extractOversizedMessageTransport(line: string): Record<string, unknown> | undefined {
  const ws = (start: number) => {
    let pos = start;
    while (pos >= 0 && pos < line.length && JSON_WS.has(line.charCodeAt(pos))) {
      pos++;
    }
    return pos;
  };
  const scanString = (start: number, limit = line.length) => {
    for (let i = start + 1; i < limit; i++) {
      const code = line.charCodeAt(i);
      if (code === 34) {
        return i + 1;
      }
      i += code === 92 ? 1 : 0;
    }
    return -1;
  };
  const skipValue = (start: number, limit = line.length) => {
    let pos = start;
    const first = pos < limit ? line.charCodeAt(pos) : -1;
    if (first === 34) {
      return scanString(pos, limit);
    }
    if (first !== 123 && first !== 91) {
      while (pos < limit && !JSON_VALUE_DELIMITERS.has(line.charCodeAt(pos))) {
        pos++;
      }
      return pos > start ? pos : -1;
    }
    const stack = [first === 123 ? 125 : 93];
    for (pos++; pos < limit && stack.length > 0; pos++) {
      const code = line.charCodeAt(pos);
      if (code === 34) {
        pos = scanString(pos, limit) - 1;
        if (pos < 0) {
          return -1;
        }
      } else if (code === 123 || code === 91) {
        stack.push(code === 123 ? 125 : 93);
      } else if ((code === 125 || code === 93) && stack.pop() !== code) {
        return -1;
      }
    }
    return stack.length === 0 ? pos : -1;
  };

  let pos = ws(0);
  outer: for (const targetKey of ["message", "__openclaw", "transport"]) {
    if (line.charCodeAt(pos) !== 123) {
      return undefined;
    }
    pos = ws(pos + 1);
    while (pos < line.length && line.charCodeAt(pos) === 34) {
      const keyEnd = scanString(pos);
      const colon = ws(keyEnd);
      if (line.charCodeAt(colon) !== 58) {
        return undefined;
      }
      const valueStart = ws(colon + 1);
      if (
        (keyEnd - pos - 2 === targetKey.length && line.startsWith(targetKey, pos + 1)) ||
        (keyEnd - pos <= targetKey.length * 6 + 2 &&
          line.slice(pos, keyEnd).includes("\\") &&
          safeParseJson(line.slice(pos, keyEnd)) === targetKey)
      ) {
        pos = valueStart;
        continue outer;
      }
      pos = ws(skipValue(valueStart));
      if (line.charCodeAt(pos) !== 44) {
        return undefined;
      }
      pos = ws(pos + 1);
    }
    return undefined;
  }
  const maxBytes = MAX_TRANSCRIPT_PARSE_LINE_BYTES / 8;
  const end =
    line.charCodeAt(pos) === 123 ? skipValue(pos, Math.min(line.length, pos + maxBytes)) : -1;
  const raw = end > pos ? line.slice(pos, end) : "";
  const transport =
    raw && Buffer.byteLength(raw, "utf8") <= maxBytes ? safeParseJsonRecord(raw) : undefined;
  return transport && jsonUtf8Bytes(transport) <= maxBytes ? transport : undefined;
}

function recoverOversizedMultimodalTranscriptRecord(
  line: string,
  byteLength: number,
): Record<string, unknown> | undefined {
  const markerPrefix = "__openclaw_omitted_image_";
  if (line.includes(markerPrefix)) {
    return undefined;
  }
  const payloads: Array<{ start: number; end: number; marker: string; bytes: number }> = [];
  const dataPattern = /"data"\s*:\s*"/g;
  let scannedCandidates = 0;
  for (let dataMatch = dataPattern.exec(line); dataMatch; dataMatch = dataPattern.exec(line)) {
    if (!isJsonObjectFieldToken(line, dataMatch.index)) {
      continue;
    }
    if (++scannedCandidates > MAX_OVERSIZED_TRANSCRIPT_RECOVERY_CANDIDATES) {
      return undefined;
    }
    const start = dataMatch.index + dataMatch[0].length;
    let end = start;
    let padding = 0;
    let valid = true;
    for (; end < line.length && line.charCodeAt(end) !== 34; end++) {
      const code = line.charCodeAt(end);
      if (code === 92) {
        valid = false;
        end++;
        continue;
      }
      if (!valid) {
        continue;
      }
      if (code === 61) {
        if (++padding > 2) {
          valid = false;
        }
      } else if (
        padding > 0 ||
        (((code | 32) < 97 || (code | 32) > 122) &&
          (code < 48 || code > 57) &&
          code !== 43 &&
          code !== 47)
      ) {
        valid = false;
      }
    }
    if (end >= line.length) {
      return undefined;
    }
    dataPattern.lastIndex = end + 1;
    if (!valid || (end - start) % 4 !== 0) {
      continue;
    }
    payloads.push({
      start,
      end,
      marker: `${markerPrefix}${payloads.length}__`,
      bytes: ((end - start) * 3) / 4 - padding,
    });
  }
  if (payloads.length === 0) {
    return undefined;
  }
  try {
    const parseBoundedRedaction = (
      selected: typeof payloads,
    ): Record<string, unknown> | undefined => {
      const bytes = selected.reduce(
        (remaining, payload) => remaining - (payload.end - payload.start - payload.marker.length),
        byteLength,
      );
      if (selected.length === 0 || bytes > MAX_TRANSCRIPT_PARSE_LINE_BYTES) {
        return undefined;
      }
      let cursor = 0;
      const parts: string[] = [];
      for (const payload of selected) {
        parts.push(line.slice(cursor, payload.start), payload.marker);
        cursor = payload.end;
      }
      parts.push(line.slice(cursor));
      const markers = new Set(selected.map((payload) => payload.marker));
      const parsed = JSON.parse(parts.join(""), (_key: string, value: unknown) => {
        if (typeof value === "string" && value.startsWith(markerPrefix) && !markers.delete(value)) {
          throw new Error("invalid transcript image recovery marker");
        }
        return value;
      }) as unknown;
      if (markers.size > 0 || !isRecord(parsed)) {
        return undefined;
      }
      return parsed;
    };
    const imageDataOwners = (block: Record<string, unknown>): Record<string, unknown>[] => {
      const source = asOptionalRecord(block.source);
      return source?.type === "base64" ? [block, source] : [block];
    };

    // Parse all bounded candidates once, then classify image ownership from real JSON structure.
    const preview = parseBoundedRedaction(payloads);
    const previewContent = asOptionalRecord(preview?.message)?.content;
    if (!Array.isArray(previewContent)) {
      return undefined;
    }
    const payloadByMarker = new Map(payloads.map((payload) => [payload.marker, payload]));
    const imageMarkers = new Set<string>();
    for (const candidate of previewContent) {
      if (!isRecord(candidate) || candidate.type !== "image") {
        continue;
      }
      for (const owner of imageDataOwners(candidate)) {
        if (typeof owner.data !== "string") {
          continue;
        }
        if (!payloadByMarker.has(owner.data) || imageMarkers.has(owner.data)) {
          return undefined;
        }
        imageMarkers.add(owner.data);
      }
    }
    if (imageMarkers.size === 0) {
      return undefined;
    }

    // Rebuild from the original line so document and metadata bytes remain untouched.
    const imagePayloads = payloads.filter((payload) => imageMarkers.has(payload.marker));
    const record = parseBoundedRedaction(imagePayloads);
    const content = asOptionalRecord(record?.message)?.content;
    if (!record || !Array.isArray(content)) {
      return undefined;
    }
    const remaining = new Map(imagePayloads.map((payload) => [payload.marker, payload]));
    for (const block of content) {
      if (!isRecord(block) || block.type !== "image") {
        continue;
      }
      let imageBytes: number | undefined;
      for (const owner of imageDataOwners(block)) {
        if (typeof owner.data !== "string") {
          continue;
        }
        const payload = remaining.get(owner.data);
        if (!payload) {
          return undefined;
        }
        remaining.delete(payload.marker);
        imageBytes ??= payload.bytes;
        delete owner.data;
      }
      if (imageBytes !== undefined) {
        block.omitted = true;
        block.bytes = imageBytes;
      }
    }
    // Parsed numeric spellings can expand, so both archive readers need the final UTF-8 bound.
    return remaining.size === 0 && jsonUtf8Bytes(record) <= MAX_TRANSCRIPT_PARSE_LINE_BYTES
      ? record
      : undefined;
  } catch {
    return undefined;
  }
}

export function parseTranscriptRecord(
  line: string,
  options?: { includeOversizedTransport?: boolean },
): TranscriptRecord | null {
  const byteLength = Buffer.byteLength(line, "utf8");
  const oversized = byteLength > MAX_TRANSCRIPT_PARSE_LINE_BYTES;
  const recoveredRecord = oversized
    ? recoverOversizedMultimodalTranscriptRecord(line, byteLength)
    : undefined;
  if (!oversized || recoveredRecord) {
    try {
      const record = recoveredRecord ?? (JSON.parse(line) as unknown);
      if (!isRecord(record)) {
        return null;
      }
      const id = readNonBlankString(record.id);
      return {
        byteLength,
        ...(id ? { id } : {}),
        ...(recoveredRecord ? { recoveredImageData: true as const } : {}),
        record,
      };
    } catch {
      return null;
    }
  }
  const prefix = line.slice(0, OVERSIZED_TRANSCRIPT_METADATA_PREFIX_CHARS);
  const messageMatch = /"message"\s*:/.exec(prefix);
  const recordPrefix = messageMatch ? prefix.slice(0, messageMatch.index) : prefix;
  const id = extractJsonStringFieldPrefix(prefix, "id");
  const parentId = TRANSCRIPT_PARENT_ID_NULL_RE.test(prefix)
    ? null
    : extractJsonStringFieldPrefix(prefix, "parentId");
  const type = extractJsonStringFieldPrefix(prefix, "type");
  const timestamp =
    extractJsonStringFieldPrefix(recordPrefix, "timestamp") ??
    extractJsonNumberFieldPrefix(recordPrefix);
  const role = extractJsonStringFieldPrefix(prefix, "role") ?? "assistant";
  const idempotencyKey =
    extractJsonStringFieldPrefix(prefix, "idempotencyKey") ??
    extractJsonStringFieldSuffix(line, "idempotencyKey");
  const transport = options?.includeOversizedTransport
    ? extractOversizedMessageTransport(line)
    : undefined;
  const record: Record<string, unknown> = {
    ...(type ? { type } : {}),
    ...(id ? { id } : {}),
    ...(parentId !== undefined ? { parentId } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    message: {
      role,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      content: [{ type: "text", text: TRANSCRIPT_OVERSIZED_MESSAGE_PLACEHOLDER }],
      __openclaw: { ...(transport ? { transport } : {}), truncated: true, reason: "oversized" },
    },
  };
  return {
    byteLength,
    ...(id ? { id } : {}),
    record,
  };
}
