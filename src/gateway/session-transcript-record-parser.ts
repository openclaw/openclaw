import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { jsonUtf8Bytes } from "../infra/json-utf8-bytes.js";
import { TRANSCRIPT_OVERSIZED_MESSAGE_PLACEHOLDER } from "../sessions/transcript-display-row.js";

export type TranscriptRecord = {
  byteLength: number;
  id?: string;
  recoveredImageData?: true;
  record: Record<string, unknown>;
};

export const MAX_TRANSCRIPT_PARSE_LINE_BYTES = 256 * 1024;
const OVERSIZED_TRANSCRIPT_METADATA_PREFIX_CHARS = 64 * 1024;
const OVERSIZED_TRANSCRIPT_METADATA_SUFFIX_CHARS = 64 * 1024;
const MAX_OVERSIZED_TRANSCRIPT_RECOVERY_CANDIDATES = 32;
const MAX_OVERSIZED_TRANSCRIPT_TRANSPORT_BYTES = 8 * 1024;
const MAX_OVERSIZED_TRANSCRIPT_JSON_DEPTH = 128;
const TRANSCRIPT_TRANSPORT_PATH = ["message", "__openclaw", "transport"] as const;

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
    return remaining.size === 0 && jsonUtf8Bytes(record) <= MAX_TRANSCRIPT_PARSE_LINE_BYTES
      ? record
      : undefined;
  } catch {
    return undefined;
  }
}

function recoverOversizedTranscriptTransport(line: string): Record<string, unknown> | undefined {
  const whitespace = /[\t\n\r ]*/y;
  const stringPart = /["\\]|[^ -\uFFFF]/g;
  const escape = /(?:["\\/bfnrt]|u[\da-fA-F]{4})/y;
  const scalar = /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
  let cursor = 0;
  let transport: string | undefined;

  const skipWhitespace = () => {
    whitespace.lastIndex = cursor;
    whitespace.test(line);
    cursor = whitespace.lastIndex;
  };

  const skipString = () => {
    stringPart.lastIndex = ++cursor;
    for (let part = stringPart.exec(line); part; part = stringPart.exec(line)) {
      cursor = stringPart.lastIndex;
      if (part[0] === '"') {
        return true;
      }
      escape.lastIndex = cursor;
      if (part[0] !== "\\" || !escape.test(line)) {
        return false;
      }
      stringPart.lastIndex = escape.lastIndex;
    }
    return false;
  };

  const scanValue = (depth: number, pathIndex: number): boolean => {
    if (depth > MAX_OVERSIZED_TRANSCRIPT_JSON_DEPTH) {
      return false;
    }
    skipWhitespace();
    const start = cursor;
    const token = line[cursor];
    if (token === '"') {
      return skipString();
    }
    if (token !== "{" && token !== "[") {
      scalar.lastIndex = cursor;
      if (!scalar.test(line)) {
        return false;
      }
      cursor = scalar.lastIndex;
      return true;
    }
    const close = token === "{" ? "}" : "]";
    const expectedKey = pathIndex >= 0 ? TRANSCRIPT_TRANSPORT_PATH[pathIndex] : undefined;
    cursor++;
    skipWhitespace();
    if (line[cursor] !== close) {
      while (cursor < line.length) {
        let nextPathIndex = -1;
        if (token === "{") {
          const keyStart = cursor;
          if (line[cursor] !== '"' || !skipString()) {
            return false;
          }
          if (
            expectedKey &&
            cursor - keyStart <= 2 + 6 * expectedKey.length &&
            safeParseJson(line.slice(keyStart, cursor)) === expectedKey
          ) {
            transport = undefined;
            nextPathIndex = pathIndex + 1;
          }
          skipWhitespace();
          if (line[cursor++] !== ":") {
            return false;
          }
        }
        if (!scanValue(depth + 1, nextPathIndex)) {
          return false;
        }
        skipWhitespace();
        if (line[cursor] === close) {
          break;
        }
        if (line[cursor++] !== ",") {
          return false;
        }
        skipWhitespace();
      }
    }
    if (line[cursor++] !== close) {
      return false;
    }
    if (
      token === "{" &&
      pathIndex === TRANSCRIPT_TRANSPORT_PATH.length &&
      cursor - start <= MAX_OVERSIZED_TRANSCRIPT_TRANSPORT_BYTES
    ) {
      const candidate = line.slice(start, cursor);
      if (Buffer.byteLength(candidate, "utf8") <= MAX_OVERSIZED_TRANSCRIPT_TRANSPORT_BYTES) {
        transport = candidate;
      }
    }
    return true;
  };

  if (!scanValue(0, 0)) {
    return undefined;
  }
  skipWhitespace();
  return cursor === line.length && transport
    ? asOptionalRecord(safeParseJson(transport))
    : undefined;
}

export function parseTranscriptRecord(
  line: string,
  { recoverTransport = true }: { recoverTransport?: boolean } = {},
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
  const transport = recoverTransport ? recoverOversizedTranscriptTransport(line) : undefined;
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
