import {
  extractEmbeddedIpv4FromIpv6,
  isBlockedSpecialUseIpv4Address,
  isBlockedSpecialUseIpv6Address,
  isCanonicalDottedDecimalIPv4,
  isIpv4Address,
  isLegacyIpv4Literal,
  parseCanonicalIpAddress,
  parseLooseIpAddress,
} from "@openclaw/net-policy/ip";
import { hasHttpUrlPrefix } from "@openclaw/net-policy/url-protocol";
import { expectDefined } from "@openclaw/normalization-core";
import type { MarkdownImageSpan as MarkdownImageMatch } from "../../packages/markdown-core/src/image-spans.js";
import { findCodeRegions } from "../shared/text/code-ranges.js";
import { parseInlineDirectives } from "../utils/directive-tags-batch.js";
import { parseInboundMediaUri } from "./inbound-media-uri.js";

const MEDIA_TOKEN_RE = /\bMEDIA:\s*`?([^\n]+)`?/i;

const RENDERABLE_ASSISTANT_MEDIA_PREFIX_RE =
  /^(?:https?:\/\/|data:(?:image|audio|video)\/|file:|~|\/|[a-z]:[\\/])/iu;

export function isRelativeAssistantMediaReference(url: string): boolean {
  const trimmed = url.trim();
  return Boolean(trimmed) && !RENDERABLE_ASSISTANT_MEDIA_PREFIX_RE.test(trimmed);
}

type InlineMediaMatch = MarkdownImageMatch & { fileLink?: true; keep?: boolean };

type ParsedMediaOutputSegment =
  | {
      type: "text";
      text: string;
    }
  | {
      type: "media";
      url: string;
    };

const FILE_URL_PREFIX_RE = /^file:(?:\/\/)?/i;

function normalizeMediaSource(src: string): string {
  return src.replace(FILE_URL_PREFIX_RE, "");
}

const TRAILING_SERIALIZED_JSON_AFTER_EXT_RE = /^(.*\.\w{1,10})\\?"(?=[\]},:]|$).*/s;

function cleanCandidate(raw: string) {
  const stripped = raw.replace(/^[`"'[{(]+/, "").replace(/[`"'\\})\],]+$/, "");
  const jsonSuffixMatch = TRAILING_SERIALIZED_JSON_AFTER_EXT_RE.exec(stripped);
  return jsonSuffixMatch?.[1] ?? stripped;
}

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const MEDIA_SOURCE_ROOT_RE = /^(?:[a-z]:[\\/]|[/~]|\.{1,2}[\\/]|\\\\)/i;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const HAS_FILE_EXT = /\.\w{1,10}$/;

const TRAVERSAL_SEGMENT_RE = /(?:^|[/\\])\.\.(?:[/\\]|$)/;

function hasTraversalOrUnsupportedHomeDirPrefix(candidate: string): boolean {
  return (
    (candidate.startsWith("~") && !/^~[/\\]/.test(candidate)) ||
    TRAVERSAL_SEGMENT_RE.test(candidate)
  );
}

function looksLikeLocalFilePath(candidate: string): boolean {
  return (
    candidate.startsWith("/") ||
    candidate.startsWith("./") ||
    candidate.startsWith("../") ||
    candidate.startsWith("~") ||
    WINDOWS_DRIVE_RE.test(candidate) ||
    candidate.startsWith("\\\\") ||
    (!SCHEME_RE.test(candidate) && (candidate.includes("/") || candidate.includes("\\")))
  );
}

function normalizeRemoteMediaHostname(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (normalized.split(".").some((label) => label.length === 0)) {
    return "";
  }
  return normalized;
}

function isBlockedRemoteMediaHostname(hostname: string): boolean {
  const normalized = normalizeRemoteMediaHostname(hostname);
  if (!normalized) {
    return true;
  }
  const strictIp = parseCanonicalIpAddress(normalized);
  if (strictIp) {
    if (isIpv4Address(strictIp)) {
      return isBlockedSpecialUseIpv4Address(strictIp);
    }
    if (isBlockedSpecialUseIpv6Address(strictIp)) {
      return true;
    }
    const embeddedIpv4 = extractEmbeddedIpv4FromIpv6(strictIp);
    return embeddedIpv4 ? isBlockedSpecialUseIpv4Address(embeddedIpv4) : false;
  }
  if (!normalized.includes(".")) {
    return true;
  }
  if (
    normalized === "localhost.localdomain" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized.endsWith(".internal")
  ) {
    return true;
  }

  if (normalized.includes(":") && !parseLooseIpAddress(normalized)) {
    return true;
  }
  return !isCanonicalDottedDecimalIPv4(normalized) && isLegacyIpv4Literal(normalized);
}

function isAllowedRemoteMediaUrl(candidate: string): boolean {
  try {
    const parsed = new URL(candidate);
    return (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      !isBlockedRemoteMediaHostname(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function isValidMedia(
  source: string,
  opts?: { allowSpaces?: boolean; allowBareFilename?: boolean },
) {
  const candidate = normalizeMediaSource(source);
  if (!candidate) {
    return false;
  }
  if (candidate.length > 4096) {
    return false;
  }
  if (!opts?.allowSpaces && /\s/.test(candidate)) {
    return false;
  }
  if (hasHttpUrlPrefix(candidate)) {
    return isAllowedRemoteMediaUrl(candidate);
  }

  if (/^media:\/\//i.test(candidate)) {
    try {
      return parseInboundMediaUri(candidate) !== null;
    } catch {
      return false;
    }
  }

  if (hasTraversalOrUnsupportedHomeDirPrefix(candidate)) {
    return false;
  }
  if (looksLikeLocalFilePath(candidate)) {
    return true;
  }

  return Boolean(
    opts?.allowBareFilename && !SCHEME_RE.test(candidate) && HAS_FILE_EXT.test(candidate),
  );
}

function beginsIndependentMediaSource(raw: string): boolean {
  const candidate = normalizeMediaSource(cleanCandidate(raw));
  return MEDIA_SOURCE_ROOT_RE.test(candidate) || SCHEME_RE.test(candidate);
}

const QUOTE_CHARS = new Set(['"', "'", "`"]);
const MEDIA_DIRECTIVE_SPACE_RE = /\s/;

function isQuotedMediaReferenceBoundary(payload: string, afterQuote: number): boolean {
  if (afterQuote >= payload.length) {
    return true;
  }
  const char = payload.charAt(afterQuote);
  if (MEDIA_DIRECTIVE_SPACE_RE.test(char)) {
    return true;
  }
  if (char !== ",") {
    return false;
  }
  let index = afterQuote + 1;
  while (index < payload.length && MEDIA_DIRECTIVE_SPACE_RE.test(payload.charAt(index))) {
    index += 1;
  }
  return index < payload.length && QUOTE_CHARS.has(payload.charAt(index));
}

function findQuotedMediaReferenceEnd(payload: string, start: number, quote: string): number {
  for (let index = start + 1; index < payload.length; index += 1) {
    if (payload.charAt(index) === quote && isQuotedMediaReferenceBoundary(payload, index + 1)) {
      return index;
    }
  }
  return -1;
}

function stripSerializedJsonArrayWrapper(payload: string): string {
  const trimmed = payload.trim();
  if (
    trimmed.length < 2 ||
    trimmed.charAt(0) !== "[" ||
    trimmed.charAt(trimmed.length - 1) !== "]"
  ) {
    return payload;
  }
  return trimmed.slice(1, -1);
}

function readQuotedMediaReferenceList(rawPayload: string): string[] | null {
  const payload = stripSerializedJsonArrayWrapper(rawPayload).trimEnd();
  const tokens: string[] = [];
  let index = 0;
  while (index < payload.length) {
    const char = payload.charAt(index);
    if (MEDIA_DIRECTIVE_SPACE_RE.test(char) || char === ",") {
      index += 1;
      continue;
    }
    if (QUOTE_CHARS.has(char)) {
      const end = findQuotedMediaReferenceEnd(payload, index, char);
      if (end !== -1) {
        tokens.push(payload.slice(index, end + 1));
        index = end + 1;
        continue;
      }
      return null;
    }
    if (tokens.length === 0 || !QUOTE_CHARS.has(payload.at(-1) ?? "")) {
      return null;
    }
    const start = index;
    while (index < payload.length && !MEDIA_DIRECTIVE_SPACE_RE.test(payload.charAt(index))) {
      index += 1;
    }
    const token = payload.slice(start, index);
    if (/["'`]/.test(token) || !isValidMedia(token)) {
      return null;
    }
    tokens.push(token);
  }
  return tokens.length >= 2 ? tokens : null;
}

function splitMediaDirectiveParts(payload: string): string[] {
  const parts: string[] = [];
  let previousEnd = 0;
  for (const match of payload.matchAll(/\S+/g)) {
    const candidate = normalizeMediaSource(cleanCandidate(match[0]));
    const previous = parts.at(-1);
    const previousCandidate = previous ? normalizeMediaSource(cleanCandidate(previous)) : "";
    if (
      MEDIA_SOURCE_ROOT_RE.test(previousCandidate) &&
      !beginsIndependentMediaSource(candidate) &&
      (!HAS_FILE_EXT.test(previousCandidate) || !isValidMedia(candidate))
    ) {
      parts[parts.length - 1] = `${previous}${payload.slice(previousEnd, match.index)}${match[0]}`;
    } else {
      parts.push(match[0]);
    }
    previousEnd = match.index + match[0].length;
  }
  return parts;
}

function unwrapQuoted(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length < 2) {
    return undefined;
  }
  const first = trimmed.charAt(0);
  if (first !== trimmed.at(-1) || !QUOTE_CHARS.has(first)) {
    return undefined;
  }
  return trimmed.slice(1, -1).trim();
}

function cleanLineText(
  text: string,
  verbatim: readonly (readonly [number, number])[] = [],
): string {
  return text
    .replace(/[ \t]{2,}/g, (gap, offset: number) =>
      verbatim.some(([start, end]) => offset >= start && offset < end) ? gap : " ",
    )
    .trim();
}

const MAX_MARKDOWN_IMAGE_LINE_LENGTH = 20_000;
const MAX_MARKDOWN_IMAGE_MATCHES_PER_LINE = 50;

function removeMarkdownImageSpans(line: string, matches: MarkdownImageMatch[]): string {
  const pieces: string[] = [];
  let cursor = 0;
  for (let index = 0; index < matches.length; index += 1) {
    const match = expectDefined(matches[index], "Markdown image span");
    let end = match.end;
    let next = matches[index + 1];
    let internalGap = "";
    while (next) {
      const gap = line.slice(end, next.start);
      if (!/^[ \t]*$/.test(gap)) {
        break;
      }
      internalGap ||= gap;
      end = next.end;
      index += 1;
      next = matches[index + 1];
    }
    let start = match.start;
    let left = start;
    while (left > cursor && /[ \t]/.test(line.charAt(left - 1))) {
      left -= 1;
    }
    let right = end;
    while (right < line.length && /[ \t]/.test(line.charAt(right))) {
      right += 1;
    }
    const hasTextBefore = left > 0 && line.charAt(left - 1) !== "\r";
    const hasTextAfter = right < line.length && line.charAt(right) !== "\r";
    let separator = "";
    if (!hasTextBefore) {
      if (hasTextAfter) {
        end = right;
      }
    } else {
      start = left;
      if (hasTextAfter) {
        separator = line.slice(end, right) || line.slice(left, match.start) || internalGap;
        end = right;
      }
    }
    pieces.push(line.slice(cursor, start), separator);
    cursor = end;
  }
  pieces.push(line.slice(cursor));
  return pieces.join("");
}

type MediaDirectiveLineItem =
  | { kind: "media"; url: string; rawToken: string; leadingBacktickConsumed?: boolean }
  | { kind: "rejected" | "text"; rawToken: string; leadingBacktickConsumed?: boolean };

type ParsedMediaDirectiveLine = {
  prefix: string;
  items: MediaDirectiveLineItem[];
  mediaUrls: string[];
  rejectedCount: number;
  invalidParts: string[];
  looksLikeLocalPath: boolean;
  foundMediaToken: boolean;
  wholePayloadBacktickWrapped: boolean;
};

function leadingMediaToken({ rawToken, leadingBacktickConsumed }: MediaDirectiveLineItem): string {
  if (
    leadingBacktickConsumed ||
    rawToken.length < 2 ||
    !rawToken.startsWith("`") ||
    !rawToken.endsWith("`")
  ) {
    return rawToken;
  }
  const inner = rawToken.slice(1, -1);
  if (!inner.includes('"')) {
    return `"${inner}"`;
  }
  if (!inner.includes("'")) {
    return `'${inner}'`;
  }
  return `\`${rawToken}`;
}

function parseMediaDirectiveLine(line: string): ParsedMediaDirectiveLine | null {
  const match = MEDIA_TOKEN_RE.exec(line);
  if (!match) {
    return null;
  }
  const prefix = /^(\s*MEDIA:\s*)/i.exec(line)?.[1] ?? "";
  const payload = expectDefined(match[1], "parse regex capture 1");
  const hasLeadingBacktick = line.slice(prefix.length).startsWith("`") && !payload.startsWith("`");
  const quotedList = readQuotedMediaReferenceList(payload);
  const stripped = unwrapQuoted(payload);
  const unwrapped = quotedList ? undefined : stripped;
  const payloadValue = unwrapped ?? payload;
  const parts = quotedList ?? (unwrapped ? [unwrapped] : splitMediaDirectiveParts(payload));
  const lastPart = parts.at(-1);
  const wholePayloadBacktickWrapped =
    hasLeadingBacktick &&
    quotedList === null &&
    unwrapped === undefined &&
    parts.length > 1 &&
    !parts.slice(0, -1).some((part) => part.includes("`")) &&
    Boolean(lastPart?.endsWith("`")) &&
    !lastPart!.slice(0, -1).includes("`");
  const items: MediaDirectiveLineItem[] = [];
  const mediaUrls: string[] = [];
  let rejectedCount = 0;
  let foundMediaToken = false;
  const invalidParts: string[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = expectDefined(parts[index], "media directive part");
    const leadingBacktickConsumed =
      unwrapped === undefined && !wholePayloadBacktickWrapped && index === 0 && hasLeadingBacktick;
    const rawToken =
      unwrapped !== undefined
        ? payload.trim()
        : wholePayloadBacktickWrapped
          ? index === parts.length - 1
            ? part.slice(0, -1)
            : part
          : leadingBacktickConsumed
            ? `\`${part}`
            : part;
    const base = leadingBacktickConsumed
      ? { rawToken, leadingBacktickConsumed: true }
      : { rawToken };
    const quotedPart = unwrapped === undefined ? unwrapQuoted(part) : undefined;
    const candidate = unwrapped ?? quotedPart ?? cleanCandidate(part);
    if (isValidMedia(candidate, { allowSpaces: true, allowBareFilename: quotedList !== null })) {
      mediaUrls.push(candidate);
      items.push({ kind: "media", url: candidate, ...base });
    } else if (beginsIndependentMediaSource(candidate) || looksLikeLocalFilePath(candidate)) {
      rejectedCount += 1;
      foundMediaToken = true;
      items.push({ kind: "rejected", ...base });
    } else if (!/\s/.test(part) || !hasTraversalOrUnsupportedHomeDirPrefix(candidate)) {
      invalidParts.push(part);
      items.push({ kind: "text", ...base });
    }
  }

  const trimmedPayload = (stripped ?? payload).trim();
  const looksLikeLocalPath =
    looksLikeLocalFilePath(trimmedPayload) || FILE_URL_PREFIX_RE.test(trimmedPayload);
  const replaceWithWholePayload = (url: string) => {
    mediaUrls.splice(0, mediaUrls.length, url);
    invalidParts.length = 0;
    items.splice(0, items.length, {
      kind: "media",
      url,
      rawToken: hasLeadingBacktick ? `\`${payload}` : payload,
    });
  };
  if (
    quotedList === null &&
    !unwrapped &&
    mediaUrls.length === 1 &&
    invalidParts.length > 0 &&
    !parts.slice(1).some(beginsIndependentMediaSource) &&
    /\s/.test(payloadValue) &&
    looksLikeLocalPath
  ) {
    const fallback = cleanCandidate(payloadValue);
    if (isValidMedia(fallback, { allowSpaces: true })) {
      replaceWithWholePayload(fallback);
    }
  }

  if (quotedList === null && mediaUrls.length === 0) {
    const fallback = unwrapped ?? cleanCandidate(payloadValue);
    if (isValidMedia(fallback, { allowSpaces: true, allowBareFilename: true })) {
      replaceWithWholePayload(fallback);
    }
  }

  if (mediaUrls.length > 0 || looksLikeLocalPath || rejectedCount > 0) {
    foundMediaToken = true;
  }

  return {
    prefix,
    items,
    mediaUrls,
    rejectedCount,
    invalidParts,
    looksLikeLocalPath,
    foundMediaToken,
    wholePayloadBacktickWrapped,
  };
}

function createCodeBlockChecker(raw: string) {
  const blocks = findCodeRegions(raw).filter((region) => region.block);
  let index = 0;
  return (lineOffset: number, lineEnd: number) => {
    let block = blocks[index];
    while (block && lineOffset >= block.end) {
      block = blocks[++index];
    }
    return Boolean(block && lineEnd > block.start);
  };
}

export function stripMatchingMediaDirectives(
  raw: string,
  shouldStrip: (url: string) => boolean,
): { text: string; stripped: boolean } {
  if (!/media:/i.test(raw)) {
    return { text: raw, stripped: false };
  }
  const inCodeBlock = createCodeBlockChecker(raw);
  const lines = raw.split(/(\r\n|\r|\n)/);
  const entries: Array<{ text: string; sep: string; dropped: boolean }> = [];
  let lineOffset = 0;
  let stripped = false;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 2) {
    const line = expectDefined(lines[lineIndex], "media output line");
    const sep = lines[lineIndex + 1] ?? "";
    const lineEnd = lineOffset + line.length;
    const fenced = inCodeBlock(lineOffset, lineEnd);
    lineOffset = lineEnd + sep.length;

    if (fenced || !/^\s*MEDIA:/i.test(line)) {
      entries.push({ text: line, sep, dropped: false });
      continue;
    }
    const parsedLine = parseMediaDirectiveLine(line);
    if (!parsedLine || !parsedLine.mediaUrls.some(shouldStrip)) {
      entries.push({ text: line, sep, dropped: false });
      continue;
    }
    stripped = true;
    const survivingItems = parsedLine.items.filter(
      (item) => item.kind !== "media" || !shouldStrip(item.url),
    );
    const survivingMediaAndRejected = survivingItems.filter((item) => item.kind !== "text");
    const survivingText = survivingItems
      .filter((item) => item.kind === "text")
      .map((item) => item.rawToken)
      .join(" ")
      .trim();
    if (survivingMediaAndRejected.length > 0) {
      const separator = sep || (raw.includes("\r\n") ? "\r\n" : "\n");
      let payload = survivingMediaAndRejected
        .map((item, index) => (index === 0 ? leadingMediaToken(item) : item.rawToken))
        .join(" ");
      if (parsedLine.wholePayloadBacktickWrapped) {
        payload = `\`${payload}\``;
      }
      const reparsed = parseMediaDirectiveLine(parsedLine.prefix + payload);
      if (
        reparsed?.items.length !== survivingMediaAndRejected.length ||
        survivingMediaAndRejected.some((item, index) => {
          const next = reparsed.items[index];
          return item.kind === "media"
            ? next?.kind !== "media" || next.url !== item.url
            : next?.kind !== item.kind;
        })
      ) {
        payload = survivingMediaAndRejected
          .map(leadingMediaToken)
          .join(`${separator}${parsedLine.prefix}`);
      }
      const mediaLine = parsedLine.prefix + payload;
      if (survivingText) {
        entries.push({
          text: mediaLine,
          sep: separator,
          dropped: false,
        });
        entries.push({ text: survivingText, sep, dropped: false });
      } else {
        entries.push({ text: mediaLine, sep, dropped: false });
      }
      continue;
    }
    entries.push(
      survivingText
        ? { text: survivingText, sep, dropped: false }
        : { text: "", sep, dropped: true },
    );
  }

  if (!stripped) {
    return { text: raw, stripped: false };
  }

  const firstContent = entries.findIndex((entry) => !entry.dropped && entry.text.trim().length > 0);
  if (firstContent === -1) {
    return { text: "", stripped: true };
  }
  let lastContent = entries.length - 1;
  while (
    lastContent > firstContent &&
    (entries[lastContent]!.dropped || !entries[lastContent]!.text.trim())
  ) {
    lastContent -= 1;
  }

  const droppedLeading = entries.slice(0, firstContent).some((entry) => entry.dropped);
  const droppedTrailing = entries.slice(lastContent + 1).some((entry) => entry.dropped);
  const firstKept = droppedLeading ? firstContent : 0;
  const lastKept = droppedTrailing ? lastContent : entries.length - 1;

  const pieces: string[] = [];
  let skippedDropped = false;
  let lastKeptWasBlank = false;
  for (let index = firstKept; index <= lastKept; index += 1) {
    const entry = entries[index]!;
    if (entry.dropped) {
      skippedDropped = true;
      continue;
    }
    const isBlank = entry.text.trim().length === 0;
    if (skippedDropped && lastKeptWasBlank && isBlank) {
      continue;
    }
    skippedDropped = false;
    lastKeptWasBlank = isBlank;
    pieces.push(entry.text);
    if (index < lastKept || !droppedTrailing) {
      pieces.push(entry.sep);
    }
  }
  return { text: pieces.join(""), stripped: true };
}

export function splitMediaOutput(
  raw: string,
  options: {
    extractAudioDirectives?: boolean;
    extractMediaDirectives?: boolean;
    preserveTrailingWhitespace?: boolean;
    onAudioDirective?: () => void;
  } = {},
  inlineExtraction?: {
    scan: (text: string) => InlineMediaMatch[];
    allowlist?: readonly string[];
  },
): {
  text: string;
  mediaUrls?: string[];
  rejectedMediaCount?: number;
  audioAsVoice?: boolean;
  segments?: ParsedMediaOutputSegment[];
} {
  const trimmedRaw = options.preserveTrailingWhitespace ? raw : raw.trimEnd();
  if (!trimmedRaw.trim()) {
    return { text: options.preserveTrailingWhitespace ? trimmedRaw : "" };
  }
  const markdownImageAllowlist =
    inlineExtraction?.allowlist === undefined
      ? undefined
      : new Map(
          inlineExtraction.allowlist.map((source) => [normalizeMediaSource(source.trim()), source]),
        );
  const extractInlineMedia = inlineExtraction !== undefined;
  const extractMediaDirectives = options.extractMediaDirectives !== false;
  const mayContainMediaToken = extractMediaDirectives && /media:/i.test(trimmedRaw);
  const mayContainInlineMedia =
    extractInlineMedia && (trimmedRaw.includes("![") || /file:|sandbox:\//i.test(trimmedRaw));
  const mayContainAudioTag = trimmedRaw.includes("[[");
  if (!mayContainMediaToken && !mayContainInlineMedia && !mayContainAudioTag) {
    return { text: trimmedRaw };
  }

  const media: string[] = [];
  let rejectedMediaCount = 0;
  let foundMediaToken = false;
  const segments: ParsedMediaOutputSegment[] = [];
  let lastTextSegment: Extract<ParsedMediaOutputSegment, { type: "text" }> | undefined;
  let lineSeparator = "";
  let lastTextSeparator = "";

  const pushTextSegment = (text: string) => {
    const last = segments[segments.length - 1];
    if (last?.type === "text") {
      last.text = `${last.text}${lastTextSeparator}${text.trim() ? text : ""}`;
      lastTextSeparator = lineSeparator;
    } else if (!text.trim()) {
      if (last?.type === "media" && lastTextSegment && !/[\r\n]$/.test(lastTextSegment.text)) {
        lastTextSegment.text += lastTextSeparator;
      }
    } else {
      lastTextSegment = { type: "text", text };
      lastTextSeparator = lineSeparator;
      segments.push(lastTextSegment);
    }
  };

  const inCodeBlock = createCodeBlockChecker(trimmedRaw);

  const lines = trimmedRaw.split(/(\r\n|\r|\n)/);
  const keptLines: string[] = [];
  let keptSeparator = "";
  const keepLine = (text: string) => {
    keptLines.push(keptSeparator, text);
    keptSeparator = lineSeparator;
  };
  const inlineMedia =
    mayContainInlineMedia &&
    lines.some(
      (line) =>
        line.length <= MAX_MARKDOWN_IMAGE_LINE_LENGTH &&
        (line.includes("![") || /file:|sandbox:\//i.test(line)),
    )
      ? inlineExtraction.scan(trimmedRaw)
      : [];
  let inlineMediaIndex = 0;

  let lineOffset = 0;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 2) {
    let line = expectDefined(lines[lineIndex], "media output line");
    lineSeparator = lines[lineIndex + 1] ?? "";
    let lineEnd = lineOffset + line.length;
    const isMediaDirective = extractMediaDirectives && /^\s*MEDIA:/i.test(line);
    const lineMedia: InlineMediaMatch[] = [];
    for (; inlineMediaIndex < inlineMedia.length; inlineMediaIndex += 1) {
      const match = expectDefined(inlineMedia[inlineMediaIndex], "Markdown image span");
      if (match.start >= lineEnd) {
        break;
      }
      if (
        !isMediaDirective &&
        match.start >= lineOffset &&
        match.end > lineEnd &&
        match.end - lineOffset <= MAX_MARKDOWN_IMAGE_LINE_LENGTH &&
        lineMedia.length < MAX_MARKDOWN_IMAGE_MATCHES_PER_LINE
      ) {
        let endIndex = lineIndex;
        let endOffset = lineEnd;
        while (endOffset < match.end && endIndex + 2 < lines.length) {
          endOffset += (lines[endIndex + 1]?.length ?? 0) + (lines[endIndex + 2]?.length ?? 0);
          endIndex += 2;
        }
        if (endOffset - lineOffset <= MAX_MARKDOWN_IMAGE_LINE_LENGTH) {
          lineIndex = endIndex;
          lineEnd = endOffset;
          line = trimmedRaw.slice(lineOffset, lineEnd);
          lineSeparator = lines[lineIndex + 1] ?? "";
        }
      }
      if (
        line.length <= MAX_MARKDOWN_IMAGE_LINE_LENGTH &&
        lineMedia.length < MAX_MARKDOWN_IMAGE_MATCHES_PER_LINE &&
        match.start >= lineOffset &&
        match.end <= lineEnd
      ) {
        lineMedia.push({
          ...match,
          start: match.start - lineOffset,
          end: match.end - lineOffset,
        });
      }
    }
    if (inCodeBlock(lineOffset, lineEnd) || (!isMediaDirective && lineMedia.length === 0)) {
      keepLine(line);
      pushTextSegment(line);
      lineOffset += line.length + lineSeparator.length;
      continue;
    }

    if (!isMediaDirective) {
      const preserveTrailingWhitespace = options.preserveTrailingWhitespace;
      const segmentPieces: string[] = [];
      const visiblePieces: string[] = [];
      const extractedMedia: MarkdownImageMatch[] = [];
      const segmentVerbatim: [number, number][] = [];
      const visibleVerbatim: [number, number][] = [];
      let cursor = 0;

      for (const mediaMatch of lineMedia) {
        const before = line.slice(cursor, mediaMatch.start);
        segmentPieces.push(before);
        visiblePieces.push(before);

        const target = normalizeMediaSource(mediaMatch.destination.trim());
        const selectedTarget = markdownImageAllowlist?.get(target);
        if (
          !mediaMatch.keep &&
          ((mediaMatch.fileLink && isValidMedia(mediaMatch.destination, { allowSpaces: true })) ||
            selectedTarget ||
            (!markdownImageAllowlist && hasHttpUrlPrefix(target) && isValidMedia(target)))
        ) {
          extractedMedia.push(mediaMatch);
          const beforeText = preserveTrailingWhitespace
            ? segmentPieces.join("")
            : cleanLineText(segmentPieces.join(""), segmentVerbatim);
          if (beforeText.trim()) {
            pushTextSegment(beforeText);
          }
          segmentPieces.length = 0;
          segmentVerbatim.length = 0;
          const mediaTarget = mediaMatch.fileLink
            ? mediaMatch.destination
            : (selectedTarget ?? target);
          media.push(mediaTarget);
          segments.push({ type: "media", url: mediaTarget });
        } else {
          const original = line.slice(mediaMatch.start, mediaMatch.end);
          if (mediaMatch.keep) {
            const segmentStart = segmentPieces.join("").length;
            const visibleStart = visiblePieces.join("").length;
            segmentVerbatim.push([segmentStart, segmentStart + original.length]);
            visibleVerbatim.push([visibleStart, visibleStart + original.length]);
          }
          segmentPieces.push(original);
          visiblePieces.push(original);
        }
        cursor = mediaMatch.end;
      }

      if (extractedMedia.length === 0) {
        keepLine(line);
        pushTextSegment(line);
      } else {
        foundMediaToken = true;
        const after = line.slice(cursor);
        segmentPieces.push(after);
        visiblePieces.push(after);
        const trailingText = preserveTrailingWhitespace
          ? segmentPieces.join("")
          : cleanLineText(segmentPieces.join(""), segmentVerbatim);
        if (trailingText.trim()) {
          pushTextSegment(trailingText);
        }
        const cleanedLine = preserveTrailingWhitespace
          ? removeMarkdownImageSpans(line, extractedMedia)
          : cleanLineText(visiblePieces.join(""), visibleVerbatim);
        if (preserveTrailingWhitespace || cleanedLine) {
          keepLine(cleanedLine);
        }
      }
      lineOffset += line.length + lineSeparator.length;
      continue;
    }

    const parsedLine = parseMediaDirectiveLine(line);
    if (!parsedLine) {
      keepLine(line);
      pushTextSegment(line);
      lineOffset += line.length + lineSeparator.length;
      continue;
    }

    rejectedMediaCount += parsedLine.rejectedCount;
    if (parsedLine.foundMediaToken) {
      foundMediaToken = true;
    }

    let cleanedLine: string;
    if (parsedLine.mediaUrls.length > 0) {
      for (const url of parsedLine.mediaUrls) {
        media.push(url);
        segments.push({ type: "media", url });
      }
      cleanedLine = cleanLineText(parsedLine.invalidParts.join(" "));
    } else if (parsedLine.looksLikeLocalPath || parsedLine.rejectedCount > 0) {
      cleanedLine = "";
    } else {
      cleanedLine = cleanLineText(line);
    }
    if (cleanedLine) {
      keepLine(cleanedLine);
      pushTextSegment(cleanedLine);
    }
    lineOffset += line.length + lineSeparator.length;
  }

  const visibleText = keptLines.join("").replace(/^(?:[ \t]*(?:\r\n|\r|\n))+/, "");
  const audioTagResult =
    options.extractAudioDirectives === false
      ? { text: visibleText, audioAsVoice: false }
      : parseInlineDirectives(visibleText, {
          stripReplyTags: false,
          preserveTrailingWhitespace: options.preserveTrailingWhitespace,
          onAudioDirective: options.onAudioDirective,
        });
  const cleanedText = options.preserveTrailingWhitespace
    ? audioTagResult.text
    : audioTagResult.text.trimEnd();
  const hasAudioAsVoice = audioTagResult.audioAsVoice;

  if (media.length === 0) {
    const parsedText = foundMediaToken || hasAudioAsVoice ? cleanedText : trimmedRaw;
    const result: ReturnType<typeof splitMediaOutput> = {
      text: parsedText,
      segments: parsedText ? [{ type: "text", text: parsedText }] : [],
      ...(rejectedMediaCount > 0 ? { rejectedMediaCount } : {}),
    };
    if (hasAudioAsVoice) {
      result.audioAsVoice = true;
    }
    return result;
  }

  return {
    text: cleanedText,
    mediaUrls: media,
    ...(rejectedMediaCount > 0 ? { rejectedMediaCount } : {}),
    segments: segments.length > 0 ? segments : [{ type: "text", text: cleanedText }],
    ...(hasAudioAsVoice ? { audioAsVoice: true } : {}),
  };
}
