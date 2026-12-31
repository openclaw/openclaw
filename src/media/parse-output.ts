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
import type { parseInlineDirectives } from "../utils/directive-tags-batch.js";
import { parseInboundMediaUri } from "./inbound-media-uri.js";

const MEDIA_TOKEN_RE = /\bMEDIA:\s*([^\n]+)/i;

type MediaDirectiveMode = boolean | "redact-plain" | "redact-all";

function mediaDirectiveLine(
  line: string,
  offset: number,
  region: ReturnType<typeof findCodeRegions>[number] | undefined,
  mode: MediaDirectiveMode,
): string | undefined {
  if (mode === "redact-plain" || mode === "redact-all") {
    if (/^\s*MEDIA:/i.test(line)) {
      return line;
    }
    if (mode === "redact-plain") {
      return undefined;
    }
  }
  const trimmed = line.trim();
  const start = offset + line.length - line.trimStart().length;
  if (region && region.start <= start && start < region.end) {
    if (region.block || region.start !== start || region.end !== start + trimmed.length) {
      return undefined;
    }
    const width = trimmed.search(/[^`]/u);
    const content = trimmed.slice(width, -width).trim();
    return /^MEDIA:/i.test(content) ? content : undefined;
  }
  return unwrapMediaDirective(line);
}

function unwrapMediaDirective(line: string): string | undefined {
  const trimmed = line.trim();
  if (/^MEDIA:/i.test(trimmed)) {
    return line;
  }
  const marker = /^(\*{1,2}|_{1,2})MEDIA:/i.exec(trimmed)?.[1];
  if (!marker) {
    return undefined;
  }
  if (!trimmed.endsWith(marker)) {
    return undefined;
  }
  const inner = trimmed.slice(marker.length, -marker.length);
  if (/\s$/.test(inner) || inner.endsWith(marker.charAt(0))) {
    return undefined;
  }
  const closesEarly = marker.startsWith("_")
    ? (marker === "__" ? /__(?![_\p{L}\p{N}])/u : /_(?![_\p{L}\p{N}])/u).test(inner)
    : inner.includes(marker);
  return closesEarly ? undefined : inner;
}

function isEscapedBacktickRun(text: string, end: number) {
  let start = end - 1;
  while (text[start - 1] === "`") {
    start--;
  }
  let before = start;
  while (text[before - 1] === "\\") {
    before--;
  }
  return (start - before) % 2 === 1;
}

function findMediaCodeRegions(text: string, filenameTicks?: Set<number>) {
  const embedded = new Set<number>();
  const ambiguous = new Set<number>();
  const filenameEnds = new Set<number>();
  for (const { 0: line, index } of text.matchAll(/[^\r\n]+/g)) {
    if (!line.includes("`")) {
      continue;
    }
    const directive = unwrapMediaDirective(line);
    const payload = directive && MEDIA_TOKEN_RE.exec(directive)?.[1];
    if (!payload) {
      continue;
    }
    const base = index + line.indexOf(payload);
    parseMediaReferences(payload, (filename, start, quoted) => {
      for (const tick of filename.matchAll(/`+/g)) {
        const offset = base + start + tick.index;
        const width = tick[0].length;
        filenameTicks?.add(offset);
        if (!quoted && /[\s([{]/.test(filename.charAt(tick.index - 1))) {
          ambiguous.add(offset);
          if (!/\S/.test(filename.charAt(tick.index + width)) && !HAS_FILE_EXT.test(filename)) {
            continue;
          }
        } else {
          embedded.add(offset);
        }
        filenameEnds.add(offset + width - 1);
      }
    });
  }
  if (!embedded.size && !ambiguous.size) {
    return findCodeRegions(text);
  }
  const regions = findCodeRegions(text, {
    ignoreInlineCode: (start, end) =>
      embedded.has(start) ||
      (ambiguous.has(start) && (filenameEnds.has(end - 1) || isEscapedBacktickRun(text, end))),
  });
  if (!regions.some((region) => !region.block && ambiguous.has(region.start))) {
    return regions;
  }
  const literal = findCodeRegions(text, {
    ignoreInlineCode: (start) => embedded.has(start) || ambiguous.has(start),
  });
  return resolveFilenameCodeSpans(text, regions, literal, filenameEnds);
}

function resolveFilenameCodeSpans(
  text: string,
  original: ReturnType<typeof findCodeRegions>,
  literal: ReturnType<typeof findCodeRegions>,
  filenameEnds: ReadonlySet<number>,
) {
  const result: typeof original = [];
  let i = 0;
  let j = 0;
  while (i < original.length || j < literal.length) {
    const first = i;
    const second = j;
    let protectsMedia = false;
    let end = Math.min(original[i]?.start ?? Infinity, literal[j]?.start ?? Infinity) + 1;
    while (true) {
      const left = original[i];
      const right = literal[j];
      if (left && left.start < end) {
        end = Math.max(end, left.end);
        i++;
      } else if (right && right.start < end) {
        protectsMedia ||= text
          .slice(right.start, right.end)
          .split(/\r\n?|\n/)
          .some(
            (line, index) =>
              index > 0 &&
              (unwrapMediaDirective(line) ||
                /^\s*`+\s*MEDIA:|!\[|\]\(\s*<?(?:file:|sandbox:\/)/i.test(line)),
          );
        end = Math.max(end, right.end);
        j++;
      } else {
        break;
      }
    }
    const closesInProse =
      !protectsMedia &&
      original[i - 1]?.end === end &&
      literal[j - 1]?.end !== end &&
      !filenameEnds.has(end - 1);
    const spans = closesInProse ? original.slice(first, i) : literal.slice(second, j);
    for (const span of spans) {
      result.push(span);
    }
  }
  return result;
}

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

function findMediaOutputCodeRegions(
  text: string,
  checkMediaTokens: boolean,
  filenameTicks?: Set<number>,
) {
  return checkMediaTokens && text.includes("`")
    ? findMediaCodeRegions(text, filenameTicks)
    : findCodeRegions(text);
}

function readQuotedMediaReferenceList(rawPayload: string): string[] | null {
  const payload = stripSerializedJsonArrayWrapper(rawPayload).trimEnd();
  const tokens: string[] = [];
  let index = 0;
  let sawUnquoted = false;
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
    if (tokens.length === 0 || payload.at(-1) !== tokens[0]?.charAt(0)) {
      return null;
    }
    let end = index;
    while (end < payload.length && !MEDIA_DIRECTIVE_SPACE_RE.test(payload.charAt(end))) {
      end += 1;
    }
    const rawToken = payload.slice(index, end).replace(/,+$/, "");
    if (!rawToken || [...QUOTE_CHARS].some((quote) => rawToken.includes(quote))) {
      return null;
    }
    tokens.push(rawToken);
    sawUnquoted = true;
    index = end;
  }
  return tokens.length >= 2 &&
    (!sawUnquoted ||
      tokens.some((token) => QUOTE_CHARS.has(token.charAt(0)) && token !== tokens[0]))
    ? tokens
    : null;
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

function parseMediaReferences(
  rawPayload: string,
  onReference?: (filename: string, start: number, quoted: boolean) => void,
) {
  const startsWithTick = rawPayload.startsWith("`");
  const tickList = startsWithTick ? readQuotedMediaReferenceList(rawPayload) : null;
  const offset = startsWithTick && !tickList ? 1 : 0;
  const payload = rawPayload.slice(offset);
  const quotedList = tickList ?? readQuotedMediaReferenceList(payload);
  const stripped = unwrapQuoted(payload);
  const unwrapped = quotedList ? undefined : stripped;
  const payloadValue = unwrapped ?? payload;
  const parts = quotedList ?? (unwrapped ? [unwrapped] : splitMediaDirectiveParts(payload));
  const media: string[] = [];
  const rawReferences: Array<{ url: string; raw: string; quoted: boolean }> = [];
  const orderedTokens: Array<{ url?: string; raw: string }> = [];
  let rejected = 0;
  let cursor = 0;
  const invalidParts: string[] = [];
  for (const part of parts) {
    const quotedPart = unwrapped === undefined ? unwrapQuoted(part) : undefined;
    const candidate = unwrapped ?? quotedPart ?? cleanCandidate(part);
    if (
      isValidMedia(candidate, { allowSpaces: true, allowBareFilename: quotedPart !== undefined })
    ) {
      const raw = unwrapped !== undefined ? payload.trim() : part;
      media.push(candidate);
      rawReferences.push({
        url: candidate,
        raw,
        quoted: unwrapped !== undefined || quotedPart !== undefined,
      });
      orderedTokens.push({ url: candidate, raw });
    } else if (beginsIndependentMediaSource(candidate) || looksLikeLocalFilePath(candidate)) {
      rejected++;
    } else {
      if (!/\s/.test(part) || !hasTraversalOrUnsupportedHomeDirPrefix(candidate)) {
        invalidParts.push(part);
        orderedTokens.push({ raw: part });
      }
      continue;
    }
    if (onReference) {
      const start = payload.indexOf(part, cursor);
      cursor = start + part.length;
      const reference = quotedList ? part : candidate;
      onReference(
        reference,
        offset + start + part.indexOf(reference),
        unwrapped !== undefined || quotedPart !== undefined,
      );
    }
  }

  const trimmedPayload = (stripped ?? payload).trim();
  const looksLikeLocalPath =
    looksLikeLocalFilePath(trimmedPayload) || FILE_URL_PREFIX_RE.test(trimmedPayload);
  if (
    quotedList === null &&
    !unwrapped &&
    media.length === 1 &&
    invalidParts.length > 0 &&
    !parts.slice(1).some(beginsIndependentMediaSource) &&
    /\s/.test(payloadValue) &&
    looksLikeLocalPath
  ) {
    const fallback = cleanCandidate(payloadValue);
    if (isValidMedia(fallback, { allowSpaces: true })) {
      media[0] = fallback;
      rawReferences[0] = { url: fallback, raw: fallback, quoted: false };
      orderedTokens.length = 0;
      orderedTokens.push({ url: fallback, raw: fallback });
      onReference?.(fallback, offset + payload.indexOf(fallback), false);
      invalidParts.length = 0;
    }
  }

  if (quotedList === null && media.length === 0) {
    const fallback = unwrapped ?? cleanCandidate(payloadValue);
    if (isValidMedia(fallback, { allowSpaces: true, allowBareFilename: true })) {
      const raw = unwrapped !== undefined ? payload.trim() : fallback;
      media.push(fallback);
      rawReferences.push({
        url: fallback,
        raw,
        quoted: unwrapped !== undefined,
      });
      orderedTokens.length = 0;
      orderedTokens.push({ url: fallback, raw });
      onReference?.(fallback, offset + payload.indexOf(fallback), unwrapped !== undefined);
      invalidParts.length = 0;
    }
  }
  return { media, rawReferences, orderedTokens, rejected, invalidParts, looksLikeLocalPath };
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

export function createInlineMediaExtractor(
  scan: (text: string) => InlineMediaMatch[],
  options: { markdownImageAllowlist?: readonly string[]; preserveTrailingWhitespace?: boolean },
) {
  const { preserveTrailingWhitespace } = options;
  const markdownImageAllowlist =
    options.markdownImageAllowlist === undefined
      ? undefined
      : new Map(
          options.markdownImageAllowlist.map((source) => [
            normalizeMediaSource(source.trim()),
            source,
          ]),
        );
  const filenameTicks = new Set<number>();
  return {
    filenameTicks,
    scan(trimmedRaw: string, lines: string[], regions: ReturnType<typeof findCodeRegions>) {
      let regionIndex = 0;
      const markdown = !filenameTicks.size
        ? trimmedRaw
        : trimmedRaw.replace(/`+/g, (marker, offset: number) => {
            if (!filenameTicks.has(offset)) {
              return marker;
            }
            let region = regions[regionIndex];
            while (region && region.end <= offset) {
              region = regions[++regionIndex];
            }
            return region && region.start <= offset ? marker : "x".repeat(marker.length);
          });
      const inlineMedia = lines.some(
        (line) =>
          line.length <= MAX_MARKDOWN_IMAGE_LINE_LENGTH &&
          (line.includes("![") || /file:|sandbox:\//i.test(line)),
      )
        ? scan(markdown)
        : [];
      let inlineMediaIndex = 0;

      return (sourceLine: string, lineOffset: number, sourceIndex: number) => {
        if (inlineMediaIndex >= inlineMedia.length) {
          return undefined;
        }
        let line = sourceLine;
        let lineIndex = sourceIndex;
        let lineEnd = lineOffset + line.length;
        const lineMedia: InlineMediaMatch[] = [];
        for (; inlineMediaIndex < inlineMedia.length; inlineMediaIndex += 1) {
          const match = expectDefined(inlineMedia[inlineMediaIndex], "Markdown image span");
          if (match.start >= lineEnd) {
            break;
          }
          if (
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
        return lineMedia.length ? { line, lineIndex, lineMedia } : undefined;
      };
    },
    extractLine(
      line: string,
      lineMedia: InlineMediaMatch[],
      pushTextSegment: (text: string) => void,
      pushMediaSegment: (url: string) => void,
    ) {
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
          pushMediaSegment(mediaTarget);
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
        return undefined;
      }
      const after = line.slice(cursor);
      segmentPieces.push(after);
      visiblePieces.push(after);
      const trailingText = preserveTrailingWhitespace
        ? segmentPieces.join("")
        : cleanLineText(segmentPieces.join(""), segmentVerbatim);
      if (trailingText.trim()) {
        pushTextSegment(trailingText);
      }
      return preserveTrailingWhitespace
        ? removeMarkdownImageSpans(line, extractedMedia)
        : cleanLineText(visiblePieces.join(""), visibleVerbatim);
    },
  };
}

export function splitMediaOutput(
  raw: string,
  options: {
    extractAudioDirectives: false | typeof parseInlineDirectives;
    extractMediaDirectives?: MediaDirectiveMode;
    preserveTrailingWhitespace?: boolean;
    onAudioDirective?: () => void;
  },
  inlineExtraction?: ReturnType<typeof createInlineMediaExtractor>,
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
  const extractInlineMedia = inlineExtraction !== undefined;
  const extractMediaDirectives = options.extractMediaDirectives ?? true;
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
  const pushMediaSegment = (url: string) => {
    media.push(url);
    segments.push({ type: "media", url });
  };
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

  const lines = trimmedRaw.split(/(\r\n|\r|\n)/);
  const codeRegions = findMediaOutputCodeRegions(
    trimmedRaw,
    extractMediaDirectives !== "redact-plain" && mayContainMediaToken,
    inlineExtraction?.filenameTicks,
  );
  const keptLines: string[] = [];
  let keptSeparator = "";
  const keepLine = (text: string) => {
    keptLines.push(keptSeparator, text);
    keptSeparator = lineSeparator;
  };
  const readInline = mayContainInlineMedia
    ? inlineExtraction.scan(trimmedRaw, lines, codeRegions)
    : undefined;

  let lineOffset = 0;
  let regionIndex = 0;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 2) {
    let line = expectDefined(lines[lineIndex], "media output line");
    lineSeparator = lines[lineIndex + 1] ?? "";
    const lineEnd = lineOffset + line.length;
    let region = codeRegions[regionIndex];
    while (region && lineOffset >= region.end) {
      region = codeRegions[++regionIndex];
    }
    const directive = extractMediaDirectives
      ? mediaDirectiveLine(line, lineOffset, region, extractMediaDirectives)
      : undefined;
    if (!directive) {
      const inline = readInline?.(line, lineOffset, lineIndex);
      if (inline) {
        lineIndex = inline.lineIndex;
        line = inline.line;
        lineSeparator = lines[lineIndex + 1] ?? "";
      }
      const cleanedLine =
        inline && !(region?.block && lineOffset + line.length > region.start)
          ? inlineExtraction?.extractLine(line, inline.lineMedia, pushTextSegment, pushMediaSegment)
          : undefined;
      if (cleanedLine === undefined) {
        keepLine(line);
        pushTextSegment(line);
      } else {
        foundMediaToken = true;
        if (options.preserveTrailingWhitespace || cleanedLine) {
          keepLine(cleanedLine);
        }
      }
      lineOffset += line.length + lineSeparator.length;
      continue;
    }

    const match = region?.block && lineEnd > region.start ? null : MEDIA_TOKEN_RE.exec(directive);
    if (!match) {
      keepLine(line);
      pushTextSegment(line);
      lineOffset += line.length + lineSeparator.length;
      continue;
    }

    const payload = expectDefined(match[1], "parse regex capture 1");
    const references = parseMediaReferences(payload);
    rejectedMediaCount += references.rejected;
    let cleanedLine: string;
    if (references.media.length > 0) {
      foundMediaToken = true;
      for (const url of references.media) {
        pushMediaSegment(url);
      }
      cleanedLine = cleanLineText(references.invalidParts.join(" "));
    } else if (references.looksLikeLocalPath || references.rejected > 0) {
      foundMediaToken = true;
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
      : options.extractAudioDirectives(visibleText, {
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

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function formatSurvivingMediaTokens(
  orderedTokens: ReadonlyArray<{ url?: string; raw: string }>,
  survivingRefs: ReadonlyArray<{ url: string; raw: string; quoted: boolean }>,
  invalidParts: readonly string[],
  leadingWhitespace: string,
  lineSeparator: string,
): string {
  if (orderedTokens.length === 0) {
    return "";
  }
  const tokens = orderedTokens.map((entry) => entry.raw);
  const combined = tokens.join(" ");
  const reparsed = parseMediaReferences(combined);
  if (
    sameStringList(
      reparsed.media,
      survivingRefs.map((ref) => ref.url),
    ) &&
    sameStringList(reparsed.invalidParts, invalidParts) &&
    sameStringList(
      reparsed.rawReferences.map((ref) => ref.raw),
      survivingRefs.map((ref) => ref.raw),
    )
  ) {
    return `${leadingWhitespace}MEDIA:${combined}`;
  }
  const eol = lineSeparator || "\n";
  return orderedTokens
    .map((entry) =>
      entry.url !== undefined
        ? `${leadingWhitespace}MEDIA:${entry.raw}`
        : `${leadingWhitespace}${entry.raw}`,
    )
    .join(eol);
}

export function stripMatchingMediaDirectives(
  raw: string,
  shouldStrip: (url: string) => boolean,
): { text: string; stripped: boolean } {
  if (!raw || !/media:/i.test(raw)) {
    return { text: raw, stripped: false };
  }
  const lines = raw.split(/(\r\n|\r|\n)/);
  const codeRegions = findMediaOutputCodeRegions(raw, true);
  const keptLines: string[] = [];
  let keptSeparator = "";
  let lineOffset = 0;
  let regionIndex = 0;
  let stripped = false;
  let removedTrailing = false;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 2) {
    const line = expectDefined(lines[lineIndex], "media output line");
    const lineSeparator = lines[lineIndex + 1] ?? "";
    const lineEnd = lineOffset + line.length;
    let region = codeRegions[regionIndex];
    while (region && lineOffset >= region.end) {
      region = codeRegions[++regionIndex];
    }
    const directive = mediaDirectiveLine(line, lineOffset, region, true);
    const match =
      directive && !(region?.block && lineEnd > region.start)
        ? MEDIA_TOKEN_RE.exec(directive)
        : null;
    if (!match) {
      keptLines.push(keptSeparator, line);
      keptSeparator = lineSeparator;
      removedTrailing = false;
      lineOffset += line.length + lineSeparator.length;
      continue;
    }
    const references = parseMediaReferences(expectDefined(match[1], "parse regex capture 1"));
    const survivingTokens = references.orderedTokens.filter(
      (entry) => entry.url === undefined || !shouldStrip(entry.url),
    );
    const survivingRefs = references.rawReferences.filter((ref) => !shouldStrip(ref.url));
    if (survivingRefs.length === references.rawReferences.length) {
      keptLines.push(keptSeparator, line);
      keptSeparator = lineSeparator;
      removedTrailing = false;
      lineOffset += line.length + lineSeparator.length;
      continue;
    }
    stripped = true;
    const indent = line.slice(0, line.length - line.trimStart().length);
    const replacement = formatSurvivingMediaTokens(
      survivingTokens,
      survivingRefs,
      references.invalidParts,
      indent,
      lineSeparator,
    );
    if (replacement) {
      keptLines.push(keptSeparator, replacement);
      keptSeparator = lineSeparator;
      removedTrailing = false;
    } else {
      removedTrailing = true;
    }
    lineOffset += line.length + lineSeparator.length;
  }

  if (!stripped) {
    return { text: raw, stripped: false };
  }
  const joined = keptLines.join("");
  return {
    text: removedTrailing ? joined.replace(/(?:[ \t]*(?:\r\n|\r|\n))+$/, "") : joined,
    stripped: true,
  };
}
