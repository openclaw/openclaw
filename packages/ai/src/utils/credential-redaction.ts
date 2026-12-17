import { estimateBase64DecodedBytes } from "@openclaw/media-core/base64";
import {
  expectDefined,
  extractBalancedJsonFragments,
  stableStringify,
} from "@openclaw/normalization-core";
import { parseRetryAfterHeadersSeconds } from "../internal/retry-after.js";

const NON_CREDENTIAL_FIELD_NAMES = new Set([
  "passwordfile",
  "tokenbudget",
  "tokencount",
  "tokenfield",
  "tokenlimit",
  "tokens",
]);
const SYMBOLIC_TOKENIZER_VALUES: Readonly<Record<string, string>> = {
  padtoken: "<pad>",
  bostoken: "<bos>",
  eostoken: "<eos>",
  unktoken: "<unk>",
};
const CREDENTIAL_FIELD_SUFFIX_RE =
  /(?:apikey|cookie|credential|passphrase|passwd|password|privatekey|secret|secret(?:access)?key|signingkey|token)$/u;
const MEDIA_PAYLOAD_SUFFIXES =
  "base64|blob|buffer|bytes|data|delta|frames?|output|result|(?:file|media|source)?(?:uri|url)";
const MEDIA_FIELD_NAME_RE = new RegExp(
  `^(?:input|output)?(?:audio|image|video)s?(?:${MEDIA_PAYLOAD_SUFFIXES})*$`,
  "u",
);
const MEDIA_PAYLOAD_SUFFIX_RE = new RegExp(`^(?:${MEDIA_PAYLOAD_SUFFIXES})$`, "u");
const MEDIA_WRAPPER_NAME_RE = /^(?:input_|output_)?(?:audio|image|video)s?(?:_|$)/iu;
const DIAGNOSTIC_FIELD_SEPARATOR_RE = /[^a-z0-9]/g;
const MEDIA_TYPE_RE = /^(?:input|output)?(?:audio|image|video)/u;
const MEDIA_MIME_RE = /^(?:audio|image|video)\//iu;
const MEDIA_ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/u;
const MEDIA_URL_SUFFIX_RE = /(?:uri|url)$/u;
const MEDIA_MIME_FIELDS = [
  "mimeType",
  "mime_type",
  "mediaType",
  "media_type",
  "contentType",
  "content_type",
];
const AUTHORIZATION_VALUE_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9+/._~=-]{8,}/giu;
const JWT_VALUE_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu;
const COOKIE_HEADER_RE = /\b((?:set-)?cookie\s*:\s*)([^\r\n]+)/giu;
const CONDITIONAL_COMPARISON_PREFIX = String.raw`^[ \t]*(?:if|elif)[ \t]+[A-Za-z_][A-Za-z0-9_.]*[ \t]*(?:==|!=|<=|>=)[ \t]*`;
const QUOTED_CREDENTIAL_HEADER_RE = new RegExp(
  String.raw`(?<!${CONDITIONAL_COMPARISON_PREFIX})(["'])((?:[A-Za-z][A-Za-z0-9_.-]*[_.-])?(?:api[_.-]?key|authorization|passphrase|passwd|password|private[_.-]?key|secret(?:[_.-]?access)?[_.-]?key|signing[_.-]?key|token))\1\s*:\s*([^,}\r\n]+)`,
  "gimu",
);
const CREDENTIAL_HEADER_NAME = String.raw`api[_.-]?key|authorization|passphrase|passwd|password|private[_.-]?key|secret(?:[_.-]?access)?[_.-]?key|signing[_.-]?key|token`;
const CREDENTIAL_HEADER_RE = new RegExp(
  String.raw`(?=(?:${CREDENTIAL_HEADER_NAME})\s*:)(?<!${CONDITIONAL_COMPARISON_PREFIX}(?:[A-Za-z_][A-Za-z0-9_.]*[_.])?)(?<=\b|\b[A-Za-z][A-Za-z0-9_.-]*[_.-])(${CREDENTIAL_HEADER_NAME})\s*:\s*([^\r\n]+)`,
  "gimu",
);
const SOURCE_TYPE_REFERENCE = String.raw`(?:int|float|str|bool|bytes|None|(?:np|numpy)\.ndarray)`;
const SOURCE_ANNOTATION_VALUE_RE = new RegExp(
  String.raw`^${SOURCE_TYPE_REFERENCE}(?:[ \t]*,[ \t]*[A-Za-z_]\w*[ \t]*:[ \t]*${SOURCE_TYPE_REFERENCE})*[ \t]*,?[ \t]*(?:\)[ \t]*(?:->[ \t]*${SOURCE_TYPE_REFERENCE})?[ \t]*:)?[ \t]*$`,
  "u",
);
const LOOSE_QUOTED_CREDENTIAL_PAIR_RE =
  /\b((?!(?:api|endpoint|method|model|provider|status|type)=)[A-Za-z][A-Za-z0-9_.-]{0,64})=(["'])([A-Za-z0-9+/._~%=-]{16,})\2/giu;
const LOOSE_CREDENTIAL_PAIR_RE =
  /\b((?!(?:api|endpoint|method|model|provider|status|type)=)[A-Za-z][A-Za-z0-9_.-]{0,64})=([A-Za-z0-9+/._~%=-]{16,})(?=[;&#'"\s]|$)/giu;
const MEDIA_DATA_URL_RE =
  /data:(?:audio|image|video)\/[a-z0-9.+-]+(?:;[^,;\s]+)*;base64,[ \t]*(?:\r?\n[ \t]*)?[a-z0-9+/_=-]+(?:[ \t]*\r?\n[ \t]*[a-z0-9+/_=-]+)*/giu;
const MAX_DIAGNOSTIC_JSON_LENGTH = 16 * 1024;
const UNCHANGED_DIAGNOSTIC_TEXT_MAX_ENTRIES = 2_048;
const UNCHANGED_DIAGNOSTIC_TEXT_MAX_LENGTH = 2_048;
const unchangedDiagnosticText = new Set<string>();
const BRACKET_PROSE_PATTERN = String.raw`(\[+)([A-Za-z][A-Za-z0-9 _.-]*|\s*\d+\s+(?!(?:true|false|null)(?![\w-]))[A-Za-z][A-Za-z0-9 _.=-]*)(\]+)`;
const BRACKET_PROSE_RE = new RegExp(`^${BRACKET_PROSE_PATTERN}$`, "u");
const BRACKET_PROSE_PART_RE = new RegExp(String.raw`(?<!\[)${BRACKET_PROSE_PATTERN}`, "gu");
const JSON_LITERAL_PROSE_START_RE = /^(?:true|false|null)\b(?!-)/u;
const PROSE_ASSIGNMENT_RE =
  /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)\s*(?:=\s*)+(?=([^=;&\s\]'"},]+))/gu;
const PRIVATE_KEY_HEADER_RE = /-----BEGIN [A-Z ]*PRIVATE KEY/iu;
const JSON_ARRAY_START_RE = /\[\s*(?:[{"\d\]-]|true\b|false\b|null\b)/u;
const MALFORMED_JSON_RE = new RegExp(
  String.raw`\{|(?:(?<!${CONDITIONAL_COMPARISON_PREFIX})"[^"]+"|\b(?:b64_json|data|(?:input|output)?(?:audio|image|video)[\w-]*))\s*:`,
  "imu",
);

const UNPARSED_DISCRIMINATOR_RE = /\\*"(?:name|key)\\*"\s*:\s*\\*"([^"\\]{1,128})/giu;
const UNPARSED_MEDIA_TYPE_RE =
  /\\*"(?:type|mime_?type|media_?type|content_?type)\\*"\s*:\s*\\*"(?:input_?|output_?)?(?:audio|image|video)/iu;
const UNPARSED_FIELD_NAME_RE = /\\*"([^"\\]{1,128})\\*"\s*:/gu;

function hasUnparsedSensitiveRecord(text: string): boolean {
  if (UNPARSED_MEDIA_TYPE_RE.test(text)) {
    return true;
  }
  for (const match of text.matchAll(UNPARSED_DISCRIMINATOR_RE)) {
    if (isCredentialFieldName(expectDefined(match[1], "record discriminator"))) {
      return true;
    }
  }
  for (const match of text.matchAll(UNPARSED_FIELD_NAME_RE)) {
    const key = expectDefined(match[1], "record field");
    const normalized = normalizeDiagnosticFieldName(key);
    if (
      normalized === "b64json" ||
      MEDIA_FIELD_NAME_RE.test(normalized) ||
      MEDIA_WRAPPER_NAME_RE.test(key)
    ) {
      return true;
    }
  }
  return false;
}

function looksLikeDiagnosticJson(value: string): boolean {
  return JSON_ARRAY_START_RE.test(value) || MALFORMED_JSON_RE.test(value);
}

function isPlainBracketProse(value: string): boolean {
  const match = BRACKET_PROSE_RE.exec(value);
  return (
    match !== null &&
    expectDefined(match[1], "opening brackets").length ===
      expectDefined(match[3], "closing brackets").length &&
    !JSON_LITERAL_PROSE_START_RE.test(expectDefined(match[2], "bracket prose"))
  );
}

function hasSensitiveProseContent(value: string): boolean {
  if (PRIVATE_KEY_HEADER_RE.test(value)) {
    return true;
  }
  let mediaContext = false;
  let contextualPayload = false;
  for (const match of value.matchAll(PROSE_ASSIGNMENT_RE)) {
    const assigned = expectDefined(match[2], "diagnostic assignment value");
    const valueEnd = match.index + match[0].length + assigned.length;
    if (assigned === "<redacted>" && value[valueEnd] !== "=") {
      continue;
    }
    const key = expectDefined(match[1], "diagnostic assignment field");
    const normalized = normalizeDiagnosticFieldName(key);
    if (
      isCredentialFieldName(normalized) ||
      extractDiagnosticMediaField(key, normalized, undefined, false)
    ) {
      return true;
    }
    mediaContext ||= isDiagnosticMediaPayload({ [key]: assigned });
    contextualPayload ||= Boolean(extractDiagnosticMediaField(key, normalized, undefined, true));
    if (mediaContext && contextualPayload) {
      return true;
    }
  }
  return false;
}

const normalizedDiagnosticFieldNames = new Map<string, string>();
const NORMALIZED_DIAGNOSTIC_FIELD_NAMES_MAX_ENTRIES = 4_096;

function normalizeDiagnosticFieldName(value: string): string {
  let normalized = normalizedDiagnosticFieldNames.get(value);
  if (normalized === undefined) {
    normalized = value.toLowerCase().replaceAll(DIAGNOSTIC_FIELD_SEPARATOR_RE, "");
    if (normalizedDiagnosticFieldNames.size >= NORMALIZED_DIAGNOSTIC_FIELD_NAMES_MAX_ENTRIES) {
      normalizedDiagnosticFieldNames.clear();
    }
    normalizedDiagnosticFieldNames.set(value, normalized);
  }
  return normalized;
}

export function isCredentialFieldName(name: string): boolean {
  const normalized = normalizeDiagnosticFieldName(name);
  if (!normalized || NON_CREDENTIAL_FIELD_NAMES.has(normalized)) {
    return false;
  }
  return (
    normalized === "authorization" ||
    normalized === "proxyauthorization" ||
    CREDENTIAL_FIELD_SUFFIX_RE.test(normalized)
  );
}

function isSymbolicTokenizerValue(name: string, value: unknown): boolean {
  return (
    typeof value === "string" &&
    SYMBOLIC_TOKENIZER_VALUES[normalizeDiagnosticFieldName(name)] === value
  );
}

type SourceLineContext = {
  start: number;
  parentAllowsAnnotation: boolean;
  parentOpensMapping: boolean;
  parameterStart: number;
  parameterEnd: number;
  firstMappingOpener: number;
};

function sourceLineContexts(text: string): SourceLineContext[] {
  const lines: SourceLineContext[] = [];
  const stack: Array<{ indentation: number; allowsAnnotation: boolean; opensMapping: boolean }> =
    [];
  let offset = 0;
  for (const original of text.split("\n")) {
    const line = original.replace(/\r$/u, "");
    const content = line.trim();
    const indentation = line.length - line.trimStart().length;
    if (content) {
      while ((stack.at(-1)?.indentation ?? -1) >= indentation) {
        stack.pop();
      }
    }
    const parent = stack.at(-1);
    const parameters = /^[ \t]*(?:async[ \t]+)?def[ \t]+[A-Za-z_]\w*\(/u.exec(line);
    const parameterStart = parameters ? parameters[0].length : -1;
    const closing = parameterStart < 0 ? -1 : line.indexOf(")", parameterStart);
    const mapping = /^[ \t]*(?:return\b|[A-Za-z_][\w.]*[ \t]*=)[^\r\n]*?[[{]/u.exec(line);
    lines.push({
      start: offset,
      parentAllowsAnnotation: parent?.allowsAnnotation ?? false,
      parentOpensMapping: parent?.opensMapping ?? false,
      parameterStart,
      parameterEnd: closing < 0 ? line.length : closing,
      firstMappingOpener: mapping ? mapping[0].length - 1 : Number.POSITIVE_INFINITY,
    });
    if (content) {
      stack.push({
        indentation,
        allowsAnnotation:
          /^[ \t]*(?:async[ \t]+)?def[ \t]+[A-Za-z_]\w*\([^)]*$/u.test(line) ||
          /^[ \t]*class[ \t]+[A-Za-z_]\w*\((?:typing\.)?NamedTuple\):[ \t]*$/u.test(line),
        opensMapping: /^[ \t]*(?:return\b|[A-Za-z_][\w.]*[ \t]*=)[ \t]*[[{][ \t]*$/u.test(line),
      });
    }
    offset += original.length + 1;
  }
  return lines;
}

function isSourceCredentialValue(
  text: string,
  offset: number,
  raw: string,
  lineAt: (text: string, offset: number) => SourceLineContext,
): boolean {
  const annotation = SOURCE_ANNOTATION_VALUE_RE.test(raw);
  const mapping =
    raw.trim() === "(" || /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+\[[A-Za-z_]\w*\][ \t]*$/u.test(raw);
  if (!annotation && !mapping) {
    return false;
  }
  const line = lineAt(text, offset);
  const column = offset - line.start;
  return (
    (annotation &&
      (line.parentAllowsAnnotation ||
        (line.parameterStart >= 0 &&
          column >= line.parameterStart &&
          column <= line.parameterEnd))) ||
    (mapping && (line.parentOpensMapping || line.firstMappingOpener < column))
  );
}

function preserveCredentialTextValue(
  text: string,
  offset: number,
  key: string,
  raw: string,
  lineAt: (text: string, offset: number) => SourceLineContext,
): boolean {
  const quoted = /^(["'])([^"']*)\1[ \t]*$/u.exec(raw);
  const symbolic = quoted?.[2] ?? raw.trim();
  let prefix = "";
  if (key === "token" && /^<(?:pad|bos|eos|unk)>$/u.test(symbolic)) {
    let start = offset;
    while (start > 0 && /[A-Za-z0-9_.-]/u.test(text[start - 1] ?? "")) {
      start--;
    }
    prefix = text.slice(start, offset);
  }
  return (
    isSymbolicTokenizerValue(prefix + key, symbolic) ||
    (!quoted && isSourceCredentialValue(text, offset, raw, lineAt))
  );
}

function redactCredentialText(value: string): string {
  let sourceContext: { text: string; lines: SourceLineContext[] } | undefined;
  const lineAt = (text: string, offset: number) => {
    if (sourceContext?.text !== text) {
      sourceContext = { text, lines: sourceLineContexts(text) };
    }
    const lines = sourceContext.lines;
    let low = 0;
    let high = lines.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (expectDefined(lines[middle], "source line").start <= offset) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    return expectDefined(lines[low], "source line");
  };
  return value
    .replace(AUTHORIZATION_VALUE_RE, "$1 <redacted>")
    .replace(JWT_VALUE_RE, "<redacted-jwt>")
    .replace(COOKIE_HEADER_RE, "$1<redacted>")
    .replace(
      QUOTED_CREDENTIAL_HEADER_RE,
      (match: string, quote: string, key: string, raw: string, offset: number, text: string) =>
        preserveCredentialTextValue(text, offset, key, raw, lineAt)
          ? match
          : `${quote}${key}${quote}: <redacted>`,
    )
    .replace(
      CREDENTIAL_HEADER_RE,
      (match: string, key: string, raw: string, offset: number, text: string) =>
        preserveCredentialTextValue(text, offset, key, raw, lineAt) ? match : `${key}: <redacted>`,
    )
    .replace(LOOSE_QUOTED_CREDENTIAL_PAIR_RE, "$1=$2<redacted>$2")
    .replace(LOOSE_CREDENTIAL_PAIR_RE, "$1=<redacted>");
}

function diagnosticBytes(value: unknown, numericArrays = false): Uint8Array | undefined {
  return value instanceof ArrayBuffer
    ? new Uint8Array(value)
    : ArrayBuffer.isView(value)
      ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      : numericArrays &&
          Array.isArray(value) &&
          value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
        ? Uint8Array.from(value)
        : undefined;
}

function readDiagnosticField(
  value: object,
  descriptors: PropertyDescriptorMap | undefined,
  key: string,
): unknown {
  return descriptors
    ? descriptors[key]?.value
    : Object.hasOwn(value, key)
      ? Reflect.get(value, key)
      : undefined;
}

function isDiagnosticMediaPayload(value: object, descriptors?: PropertyDescriptorMap): boolean {
  const type = readDiagnosticField(value, descriptors, "type");
  if (typeof type === "string" && MEDIA_TYPE_RE.test(normalizeDiagnosticFieldName(type))) {
    return true;
  }
  for (const key of MEDIA_MIME_FIELDS) {
    const mime = readDiagnosticField(value, descriptors, key);
    if (typeof mime === "string" && MEDIA_MIME_RE.test(mime)) {
      return true;
    }
  }
  return false;
}

type DiagnosticMediaField =
  | { kind: "context" }
  | {
      kind: "redacted";
      bytes?: number;
      source?: string | Uint8Array;
    };
export type DiagnosticProjectionPolicy = {
  maxNodes?: number;
  maxKeys?: number;
  unbounded?: boolean;
  redactCredentials?: boolean;
  omitField?: (key: string) => boolean;
  propertyScope?: "enumerable" | "error";
  projectBinary?: (binary: Uint8Array) => unknown;
  projectMedia?: (
    key: string,
    media: Extract<DiagnosticMediaField, { kind: "redacted" }>,
  ) => Record<string, unknown>;
};

function extractDiagnosticMediaField(
  key: string,
  normalized: string,
  value: unknown,
  parentMedia: boolean,
): DiagnosticMediaField | undefined {
  const privateField = normalized === "b64json";
  const mediaField = MEDIA_FIELD_NAME_RE.test(normalized) || MEDIA_WRAPPER_NAME_RE.test(key);
  const contextualPayload = parentMedia && MEDIA_PAYLOAD_SUFFIX_RE.test(normalized);
  if (!privateField && !mediaField && !contextualPayload) {
    return parentMedia &&
      value !== null &&
      (typeof value === "object" || MEDIA_ARRAY_INDEX_RE.test(key))
      ? { kind: "context" }
      : undefined;
  }
  if (MEDIA_URL_SUFFIX_RE.test(normalized)) {
    return { kind: "redacted" };
  }
  const encoded = diagnosticBytes(value, true) ?? (typeof value === "string" ? value : undefined);
  if (encoded === undefined) {
    return { kind: privateField || Array.isArray(value) ? "redacted" : "context" };
  }
  const bytes =
    typeof encoded === "string" ? estimateBase64DecodedBytes(encoded) : encoded.byteLength;
  return { kind: "redacted", bytes, source: encoded };
}

export function projectDiagnosticValue(
  value: unknown,
  policy: DiagnosticProjectionPolicy = {},
  seen?: WeakSet<object>,
  mediaPayload?: boolean,
  state?: { changed: boolean; nodesRemaining: number },
): unknown {
  return projectValue(false, value, policy, seen, mediaPayload, state);
}

export function projectPreparedDiagnosticValue(
  value: unknown,
  policy?: DiagnosticProjectionPolicy,
): unknown {
  return projectValue(true, value, policy);
}

function projectValue(
  producerOwned: boolean,
  value: unknown,
  policy: DiagnosticProjectionPolicy = {},
  seen = new WeakSet<object>(),
  mediaPayload = false,
  state = {
    changed: false,
    nodesRemaining: policy.unbounded ? Number.POSITIVE_INFINITY : (policy.maxNodes ?? 64),
  },
): unknown {
  try {
    if (typeof value === "string") {
      const projected =
        policy.redactCredentials === false
          ? value.replace(MEDIA_DATA_URL_RE, "<redacted>")
          : policy.unbounded
            ? projectDiagnosticText(value, false)
            : redactDiagnosticText(value);
      state.changed ||= projected !== value;
      return projected;
    }
    if (!value || typeof value !== "object") {
      return value;
    }
    const binary = diagnosticBytes(value);
    if (binary) {
      state.changed = true;
      return (
        policy.projectBinary?.(binary) ?? {
          redacted: "<redacted>",
          bytes: binary.byteLength,
        }
      );
    }
    if (seen.has(value)) {
      return "[Circular]";
    }
    if (state.nodesRemaining-- <= 0) {
      state.changed = true;
      return "[Truncated]";
    }
    const array = Array.isArray(value);
    if (!array && (!producerOwned || Object.getPrototypeOf(value) !== Object.prototype)) {
      try {
        Headers.prototype.has.call(value, "retry-after");
        const seconds = parseRetryAfterHeadersSeconds(value);
        state.changed = true;
        return seconds === undefined ? {} : { "retry-after-ms": seconds * 1000 };
      } catch {}
    }
    const keys = Reflect.ownKeys(value);
    const maxKeys = policy.unbounded ? Number.POSITIVE_INFINITY : (policy.maxKeys ?? 64);
    const trusted =
      keys.length <= maxKeys &&
      producerOwned &&
      Object.getPrototypeOf(value) === (array ? Array.prototype : Object.prototype);
    let descriptors: PropertyDescriptorMap | undefined;
    if (!trusted) {
      const snapshot: PropertyDescriptorMap = Object.create(null);
      for (let index = 0; index < Math.min(keys.length, maxKeys); index += 1) {
        const key = keys[index];
        if (typeof key !== "string") {
          continue;
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor) {
          snapshot[key] = descriptor;
        }
      }
      descriptors = snapshot;
    }
    state.changed ||= keys.length > maxKeys;
    seen.add(value);
    const out = (Array.isArray(value) ? (trusted && !policy.omitField ? value : []) : {}) as Record<
      string,
      unknown
    >;
    let redactValueField = false;
    if (policy.redactCredentials !== false) {
      const name = readDiagnosticField(value, descriptors, "name");
      const rawName =
        typeof name === "string" ? name : readDiagnosticField(value, descriptors, "key");
      redactValueField =
        keys.length > maxKeys ||
        (typeof rawName === "string" &&
          isCredentialFieldName(normalizeDiagnosticFieldName(rawName)) &&
          !isSymbolicTokenizerValue(rawName, readDiagnosticField(value, descriptors, "value")));
    }
    const redactMedia =
      mediaPayload || keys.length > maxKeys || isDiagnosticMediaPayload(value, descriptors);
    for (const key of descriptors ? Object.keys(descriptors) : keys) {
      if (typeof key !== "string" || key === "length") {
        continue;
      }
      let child: unknown;
      if (descriptors) {
        const descriptor = expectDefined(descriptors[key], "diagnostic descriptor");
        if (
          !("value" in descriptor) ||
          (!descriptor.enumerable &&
            (policy.propertyScope === "enumerable" ||
              !["cause", "errors", "message", "name", "stack"].includes(key)))
        ) {
          continue;
        }
        child = descriptor.value;
      } else {
        child = Reflect.get(value, key);
      }
      const normalized = policy.omitField?.(key) ? undefined : normalizeDiagnosticFieldName(key);
      if (
        normalized === undefined ||
        (policy.redactCredentials !== false &&
          isCredentialFieldName(normalized) &&
          !isSymbolicTokenizerValue(normalized, child))
      ) {
        state.changed = true;
        continue;
      }
      if (redactValueField && key === "value") {
        out[key] = "<redacted>";
        state.changed = true;
        continue;
      }
      const media = extractDiagnosticMediaField(key, normalized, child, redactMedia);
      if (media?.kind === "redacted") {
        const redacted =
          media.bytes === undefined ? "<redacted>" : { redacted: "<redacted>", bytes: media.bytes };
        Object.assign(out, policy.projectMedia?.(key, media) ?? { [key]: redacted });
        state.changed = true;
        continue;
      }
      out[key] = projectValue(producerOwned, child, policy, seen, media?.kind === "context", state);
    }
    return out;
  } catch {
    state.changed = true;
    return "[Unserializable]";
  }
}

export function redactDiagnosticText(value: string): string {
  if (unchangedDiagnosticText.has(value)) {
    return value;
  }
  const projected = projectDiagnosticText(value);
  if (projected === value && value.length <= UNCHANGED_DIAGNOSTIC_TEXT_MAX_LENGTH) {
    if (unchangedDiagnosticText.size >= UNCHANGED_DIAGNOSTIC_TEXT_MAX_ENTRIES) {
      unchangedDiagnosticText.clear();
    }
    unchangedDiagnosticText.add(value);
  }
  return projected;
}

function projectDiagnosticText(value: string, bounded = true): string {
  const text = redactCredentialText(value).replace(MEDIA_DATA_URL_RE, "<redacted>");
  if (!looksLikeDiagnosticJson(text)) {
    return text;
  }
  const allowProse = !hasSensitiveProseContent(text);
  if (bounded && text.length > MAX_DIAGNOSTIC_JSON_LENGTH) {
    const remaining =
      allowProse && !MALFORMED_JSON_RE.test(text)
        ? text.replace(BRACKET_PROSE_PART_RE, (part) => (isPlainBracketProse(part) ? "" : part))
        : text;
    if (allowProse && !/[[\]{}]/u.test(remaining) && !MALFORMED_JSON_RE.test(text)) {
      return text;
    }
    return "[Oversized diagnostic JSON redacted]";
  }
  let cursor = 0;
  let redacted = "";
  let unstructured = "";
  for (const fragment of extractBalancedJsonFragments(text)) {
    const plainText = text.slice(cursor, fragment.startIndex);
    unstructured += plainText;
    redacted += plainText;
    if (allowProse && isPlainBracketProse(fragment.json)) {
      redacted += fragment.json;
      cursor = fragment.endIndex + 1;
      continue;
    }
    try {
      const policy = { unbounded: !bounded };
      const state = { changed: false, nodesRemaining: bounded ? 64 : Number.POSITIVE_INFINITY };
      const parsed = JSON.parse(fragment.json);
      const projected = projectValue(true, parsed, policy, new WeakSet(), false, state);
      redacted += state.changed ? stableStringify(projected) : fragment.json;
    } catch {
      if (bounded) {
        return "[Malformed diagnostic JSON redacted]";
      }
      unstructured += fragment.json;
      redacted += fragment.json;
    }
    cursor = fragment.endIndex + 1;
  }
  const remainder = text.slice(cursor);
  if (!bounded) {
    return hasUnparsedSensitiveRecord(unstructured + remainder)
      ? "[Malformed diagnostic JSON redacted]"
      : redacted + remainder;
  }
  return looksLikeDiagnosticJson(unstructured + remainder)
    ? "[Malformed diagnostic JSON redacted]"
    : redacted + remainder;
}
