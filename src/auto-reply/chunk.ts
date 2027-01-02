import {
  createGraphemeChunkEndFinder,
  findGraphemeChunkEnd,
  firstGraphemeClusterLength,
  skipWhitespaceGraphemes,
  trimEndWhitespaceGraphemes,
} from "@openclaw/normalization-core/grapheme";
import { normalizeChunkLimit } from "../../packages/markdown-core/src/chunk-text.js";
import { findFenceSpanAt } from "../../packages/markdown-core/src/fences.js";
import {
  closesMarkdownFence,
  continueMarkdownFence,
  findCodeLinePrefix,
  findListContinuationEdits,
  findMarkdownSplitSpans,
  findNestedMarkdownSplitSpans,
  findUnclosedCodeEnd,
  type MarkdownSplitFence,
  type MarkdownSplitSpans,
  type MarkdownTextEdit,
} from "../../packages/markdown-core/src/split-spans.js";
import { scanParenAwareBreakpoints } from "../../packages/markdown-core/src/text-breakpoints.js";
import type { ChannelId } from "../channels/plugins/types.core.js";
import { resolveChannelStreamingChunkMode } from "../channels/streaming-config-readers.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveChannelAccountEntry } from "../routing/account-lookup.js";
import { normalizeAccountId } from "../routing/session-key.js";
import { chunkTextByBreakResolver } from "../shared/text-chunking.js";
import { findCodeRegions, isInsideCode } from "../shared/text/code-regions.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";

export type TextChunkProvider = ChannelId;

export type ChunkMode = "length" | "newline";

const DEFAULT_CHUNK_LIMIT = 4000;
const DEFAULT_CHUNK_MODE: ChunkMode = "length";

type ProviderChunkConfig = {
  textChunkLimit?: number;
  streaming?: unknown;
  accounts?: Record<string, { textChunkLimit?: number; streaming?: unknown }>;
};

function resolveChunkConfig(
  cfg: OpenClawConfig | undefined,
  provider?: TextChunkProvider,
  accountId?: string | null,
): { channel?: ProviderChunkConfig; account?: ProviderChunkConfig } {
  if (!provider || provider === INTERNAL_MESSAGE_CHANNEL) {
    return {};
  }
  const channels = cfg?.channels as Record<string, ProviderChunkConfig> | undefined;
  const channel = channels?.[provider];
  const accounts = channel?.accounts;
  const account = accounts
    ? resolveChannelAccountEntry(accounts, normalizeAccountId(accountId), provider)
    : undefined;
  return { channel, account };
}

export function resolveTextChunkLimit(
  cfg: OpenClawConfig | undefined,
  provider?: TextChunkProvider,
  accountId?: string | null,
  opts?: { fallbackLimit?: number },
): number {
  const fallback =
    opts?.fallbackLimit !== undefined && opts.fallbackLimit > 0
      ? opts.fallbackLimit
      : DEFAULT_CHUNK_LIMIT;
  const { channel, account } = resolveChunkConfig(cfg, provider, accountId);
  const providerOverride = account?.textChunkLimit ?? channel?.textChunkLimit;
  if (providerOverride !== undefined && providerOverride > 0) {
    return providerOverride;
  }
  return fallback;
}

export function resolveChunkMode(
  cfg: OpenClawConfig | undefined,
  provider?: TextChunkProvider,
  accountId?: string | null,
): ChunkMode {
  const { channel, account } = resolveChunkConfig(cfg, provider, accountId);
  return (
    resolveChannelStreamingChunkMode(account) ??
    resolveChannelStreamingChunkMode(channel) ??
    DEFAULT_CHUNK_MODE
  );
}

export function chunkByNewline(
  text: string,
  maxLineLength: number,
  opts?: {
    splitLongLines?: boolean;
    trimLines?: boolean;
    isSafeBreak?: (index: number) => boolean;
  },
): string[] {
  if (!text) {
    return [];
  }
  const lineLimit = normalizeChunkLimit(maxLineLength);
  if (lineLimit <= 0) {
    return text.trim() ? [text] : [];
  }
  const splitLongLines = opts?.splitLongLines !== false;
  const trimLines = opts?.trimLines !== false;
  const lines = splitByNewline(text, opts?.isSafeBreak);
  const chunks: string[] = [];
  let pendingBlankLines = 0;

  for (const line of lines) {
    const trimmed = trimEndWhitespaceGraphemes(line.slice(skipWhitespaceGraphemes(line)));
    if (!trimmed) {
      pendingBlankLines += 1;
      continue;
    }

    const lineValue = trimLines ? trimmed : line;
    const maxPrefix = pendingBlankLines
      ? Math.max(0, lineLimit - firstGraphemeClusterLength(lineValue))
      : 0;
    const prefix = "\n".repeat(Math.min(pendingBlankLines, maxPrefix));
    pendingBlankLines = 0;

    if (!splitLongLines || lineValue.length + prefix.length <= lineLimit) {
      chunks.push(prefix + lineValue);
      continue;
    }

    const rawLimit = Math.max(1, lineLimit - prefix.length);
    const firstLimit = findGraphemeChunkEnd(lineValue, 0, rawLimit);
    const first = lineValue.slice(0, firstLimit);
    chunks.push(prefix + first);
    const remaining = lineValue.slice(firstLimit);
    if (remaining) {
      chunks.push(...chunkText(remaining, lineLimit));
    }
  }

  const lastChunk = chunks.at(-1);
  if (pendingBlankLines > 0 && lastChunk !== undefined) {
    const trailingLines = Math.min(pendingBlankLines, Math.max(0, lineLimit - lastChunk.length));
    chunks[chunks.length - 1] = lastChunk + "\n".repeat(trailingLines);
  }

  return chunks;
}

export function chunkByParagraph(
  text: string,
  limit: number,
  opts?: { splitLongParagraphs?: boolean },
): string[] {
  return packParagraphs(text, limit, opts?.splitLongParagraphs !== false);
}

function packParagraphs(
  text: string,
  limit: number,
  splitLongParagraphs: boolean,
  continueLists = false,
): string[] {
  if (!text) {
    return [];
  }
  if (limit <= 0) {
    return [text];
  }

  let normalizationCodeRegions: ReturnType<typeof findCodeRegions> | undefined;
  const paragraphNormalized = text.replace(/\u2029/g, (separator: string, index: number) =>
    isInsideCode(index, (normalizationCodeRegions ??= findCodeRegions(text))) ? separator : "\n\n",
  );
  if (paragraphNormalized !== text) {
    normalizationCodeRegions = undefined;
  }
  const normalized = paragraphNormalized.replace(
    /\r\n?|\u2028/g,
    (separator: string, index: number) =>
      separator === "\u2028" &&
      isInsideCode(index, (normalizationCodeRegions ??= findCodeRegions(paragraphNormalized)))
        ? separator
        : "\n",
  );

  const fits = normalized.length <= limit;
  if (!/\n[\t ]*\n/u.test(normalized)) {
    return fits || !splitLongParagraphs ? [normalized] : chunkText(normalized, limit);
  }
  if (fits && /\S$/u.test(normalized) && !/(?:^|\s)\n[\t ]*\n/u.test(normalized)) {
    return [normalized];
  }

  const nestedSpans = continueLists ? findNestedMarkdownSplitSpans(normalized) : undefined;
  const codeRegions =
    nestedSpans?.codeBlocks ??
    (normalized === paragraphNormalized && normalizationCodeRegions
      ? normalizationCodeRegions
      : findCodeRegions(normalized));

  const parts: Array<{ text: string; start: number }> = [];
  const separators: string[] = [];
  const re = /\n[\t ]*\n+/g;
  let lastIndex = 0;
  for (const match of normalized.matchAll(re)) {
    const idx = match.index;

    if (isInsideCode(idx, codeRegions)) {
      continue;
    }

    parts.push({ text: normalized.slice(lastIndex, idx), start: lastIndex });
    separators.push(match[0]);
    lastIndex = idx + match[0].length;
  }
  parts.push({ text: normalized.slice(lastIndex), start: lastIndex });

  let packed = "";
  const messages: Array<{ start: number; end: number }> = [];

  for (const [index, { text: part, start: partStart }] of parts.entries()) {
    const trimmed = trimEndWhitespaceGraphemes(part);
    const codeEnd =
      nestedSpans && findUnclosedCodeEnd(normalized, nestedSpans, partStart + trimmed.length);
    const paragraph = codeEnd === undefined ? trimmed : part.slice(0, codeEnd - partStart);
    if (!paragraph) {
      continue;
    }
    packed += separators[index - 1] ?? "";
    const start = packed.length;
    packed += paragraph;
    const message = messages.at(-1);
    if (message && packed.length - message.start <= limit) {
      message.end = packed.length;
    } else {
      messages.push({ start, end: packed.length });
    }
  }

  if (nestedSpans) {
    const spansStillFit = normalized === packed || normalized === `${packed}\n`;
    const spans = spansStillFit ? nestedSpans : findMarkdownSplitSpans(packed);
    if (!messages.some(({ start }) => findFenceSpanAt(spans.fences, start))) {
      const source = prepareMarkdownSplit(packed, limit, spans);
      return messages.flatMap(({ start, end }) => splitMarkdownRange(source, start, end));
    }
  }
  return messages.flatMap(({ start, end }) => {
    const paragraph = packed.slice(start, end);
    return paragraph.length <= limit || !splitLongParagraphs
      ? [paragraph]
      : chunkText(paragraph, limit);
  });
}

export function chunkTextWithMode(text: string, limit: number, mode: ChunkMode): string[] {
  if (mode === "newline") {
    return chunkByParagraph(text, limit);
  }
  return chunkText(text, limit);
}

export function chunkMarkdownTextWithMode(text: string, limit: number, mode: ChunkMode): string[] {
  const normalizedLimit = normalizeChunkLimit(limit);
  if (mode === "newline") {
    const paragraphChunks = packParagraphs(text, normalizedLimit, false, true);
    return paragraphChunks.flatMap((chunk) => chunkMarkdownText(chunk, normalizedLimit));
  }
  return chunkMarkdownText(text, normalizedLimit);
}

function splitByNewline(
  text: string,
  isSafeBreak: (index: number) => boolean = () => true,
): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n" && isSafeBreak(i)) {
      lines.push(text.slice(start, i));
      start = i + 1;
    }
  }
  lines.push(text.slice(start));
  return lines;
}

export function chunkText(text: string, limit: number): string[] {
  return chunkTextByBreakResolver(text, limit, (window) => {
    const { lastNewline, lastWhitespace } = scanParenAwareBreakpoints(window, 0, window.length);
    return lastNewline > 0 ? lastNewline : lastWhitespace;
  });
}

export function chunkMarkdownText(text: string, limit: number): string[] {
  const normalizedLimit = normalizeChunkLimit(limit);
  if (!text) {
    return [];
  }
  if (normalizedLimit <= 0 || text.length <= normalizedLimit) {
    return [text];
  }
  const markdown = text.replace(/\r(?!\n)/g, "\n");
  const source = prepareMarkdownSplit(markdown, normalizedLimit, findMarkdownSplitSpans(markdown));
  return splitMarkdownRange(source, 0, markdown.length);
}

function prepareMarkdownSplit(text: string, limit: number, splitSpans: MarkdownSplitSpans) {
  const links = splitSpans.links.filter(([linkStart, linkEnd]) => linkEnd - linkStart <= limit);
  const breakSpans = [
    ...splitSpans.fences,
    ...links.map(([start, end]) => ({ start, end })),
  ].toSorted((left, right) => left.start - right.start);
  const openItems: MarkdownSplitSpans["listItems"] = [];
  return {
    ...splitSpans,
    text,
    normalizedLimit: limit,
    links,
    breakSpans,
    findEnd: createGraphemeChunkEndFinder(text),
    cursor: { link: 0, listItem: 0, openItems },
  };
}

function splitMarkdownRange(
  source: ReturnType<typeof prepareMarkdownSplit>,
  rangeStart: number,
  rangeEnd: number,
): string[] {
  const { text, normalizedLimit, fences: spans, links, listItems, breakSpans, findEnd } = source;
  const { cursor } = source;
  const chunks: string[] = [];
  let start = rangeStart;
  let reopenFence: MarkdownSplitFence | undefined;

  while (start < rangeEnd) {
    let item = listItems[cursor.listItem];
    while (item && item.start < start) {
      cursor.openItems.push(item);
      cursor.listItem += 1;
      item = listItems[cursor.listItem];
    }
    cursor.openItems = cursor.openItems.filter(({ end }) => end > start);
    let edits =
      cursor.openItems.length > 0
        ? findListContinuationEdits(text, source, cursor.openItems, start, normalizedLimit)
        : [];
    const reopened = reopenFence && continueMarkdownFence(reopenFence, start);
    const reopenLine = reopened && resolveFenceReopenLine(reopened, normalizedLimit);
    const cutLinePrefix =
      reopened && reopenLine && isMidLine(text, start, edits)
        ? resolveCutLinePrefix(source, start, reopened)
        : undefined;
    const reopenPrefix = reopenLine ? `${reopenLine}\n${cutLinePrefix?.text ?? ""}` : "";
    const contentLimit = Math.max(1, normalizedLimit - reopenPrefix.length);
    const firstEditExceedsMessage = resolveSourceEnd(start, contentLimit, edits) === start;
    if (firstEditExceedsMessage) {
      edits = [];
    }
    const windowEnd = resolveSourceEnd(start, contentLimit, edits);
    if (rangeEnd <= windowEnd) {
      const finalChunk = `${reopenPrefix}${sliceWithEdits(text, start, rangeEnd, edits)}`;
      if (finalChunk.length > 0) {
        chunks.push(finalChunk);
      }
      break;
    }

    reopenFence = undefined;
    const softBreak = pickSafeBreakIndex(text, start, windowEnd, breakSpans);
    const cutsReplacedPrefix = edits.some((edit) => edit.start < softBreak && softBreak < edit.end);
    let breakIdx = findEnd(start, windowEnd, cutsReplacedPrefix ? -1 : softBreak);
    let link = links[cursor.link];
    while (link && link[1] <= breakIdx) {
      cursor.link += 1;
      link = links[cursor.link];
    }
    if (link && link[0] > start && link[0] < breakIdx) {
      breakIdx = findEnd(start, link[0]);
    }

    const initialFence = findFenceSpanAt(spans, breakIdx);

    let fenceToSplit = initialFence;
    if (initialFence) {
      const closeLine = resolveFenceCloseLine(initialFence, start);
      const nextFence = continueMarkdownFence(initialFence, breakIdx);
      if (!resolveFenceReopenLine(nextFence, normalizedLimit)) {
        breakIdx = findEnd(start, windowEnd);
        fenceToSplit = undefined;
      } else {
        const maxIdxIfNeedNewline = resolveSourceEnd(
          start,
          contentLimit - (closeLine.length + 1),
          edits,
        );
        const minProgressIdx = Math.min(
          rangeEnd,
          reopenPrefix
            ? start + 1
            : Math.max(start + 1, initialFence.start + initialFence.openLine.length + 2),
        );
        const maxIdxIfAlreadyNewline = resolveSourceEnd(
          start,
          contentLimit - closeLine.length,
          edits,
        );

        let pickedNewline = false;
        let lastNewline = text.lastIndexOf("\n", Math.max(start, maxIdxIfAlreadyNewline - 1));
        while (lastNewline >= start) {
          const candidateBreak = lastNewline + 1;
          if (candidateBreak < minProgressIdx) {
            break;
          }
          const candidateFence = findFenceSpanAt(spans, candidateBreak);
          if (candidateFence && candidateFence.start === initialFence.start) {
            breakIdx = candidateBreak;
            pickedNewline = true;
            break;
          }
          lastNewline = text.lastIndexOf("\n", lastNewline - 1);
        }

        if (!pickedNewline && minProgressIdx >= maxIdxIfAlreadyNewline) {
          breakIdx = findEnd(start, windowEnd);
          fenceToSplit = undefined;
          reopenFence = initialFence;
        } else {
          breakIdx = findEnd(
            start,
            pickedNewline ? maxIdxIfAlreadyNewline : maxIdxIfNeedNewline,
            pickedNewline ? breakIdx : maxIdxIfNeedNewline,
          );
          if (!pickedNewline) {
            breakIdx = findEnd(
              start,
              findCodeLineCut(source, start, breakIdx, nextFence, cutLinePrefix),
            );
          }
          const fenceAtBreak = findFenceSpanAt(spans, breakIdx);
          fenceToSplit =
            fenceAtBreak && fenceAtBreak.start === initialFence.start ? fenceAtBreak : undefined;
        }
      }
    }

    if (breakIdx <= start) {
      breakIdx = findEnd(start, windowEnd);
      fenceToSplit = undefined;
    }

    let rawChunk = `${reopenPrefix}${sliceWithEdits(text, start, breakIdx, edits)}`;
    let nextStart = breakIdx;

    if (fenceToSplit) {
      const closeLine = resolveFenceCloseLine(fenceToSplit, start);
      rawChunk = rawChunk.endsWith("\n") ? `${rawChunk}${closeLine}` : `${rawChunk}\n${closeLine}`;
      reopenFence = fenceToSplit;
    } else if (!initialFence) {
      nextStart = skipWhitespaceGraphemes(text, breakIdx, 1);
      nextStart = skipLeadingNewlines(text, nextStart);
    }

    if (rawChunk) {
      chunks.push(rawChunk);
    }
    start = nextStart;
  }
  return chunks;
}

function isMidLine(text: string, start: number, edits: MarkdownTextEdit[]): boolean {
  return start > 0 && text[start - 1] !== "\n" && edits[0]?.start !== start;
}

function resolveSourceEnd(start: number, length: number, edits: MarkdownTextEdit[]): number {
  let end = start + length;
  for (const edit of edits) {
    if (edit.start >= end) {
      break;
    }
    if (edit.start + edit.text.length > end) {
      return edit.start;
    }
    end += edit.end - edit.start - edit.text.length;
  }
  return end;
}

function sliceWithEdits(
  text: string,
  start: number,
  end: number,
  edits: MarkdownTextEdit[],
): string {
  let result = "";
  let offset = start;
  for (const edit of edits) {
    if (edit.start >= end) {
      break;
    }
    result += text.slice(offset, edit.start);
    if (edit.end > end) {
      return result;
    }
    result += edit.text;
    offset = edit.end;
  }
  return result + text.slice(offset, end);
}

function resolveFenceCloseLine(fence: MarkdownSplitFence, start: number): string {
  const { indent, marker } = continueMarkdownFence(fence, start);
  return `${indent}${marker}`;
}

function resolveCodePrefix({ containers, indent, ownIndent = "" }: MarkdownSplitFence) {
  const text = containers ? indent.replace(/>$/, "> ") : "";
  return { text, codeColumn: text.length - ownIndent.length };
}

function resolveCutLinePrefix(
  { text, normalizedLimit: limit }: ReturnType<typeof prepareMarkdownSplit>,
  start: number,
  fence: MarkdownSplitFence,
) {
  const prefix = { end: start, ...resolveCodePrefix(fence) };
  const room = resolveCodeRoom(fence, start, limit) - prefix.text.length;
  const literalIndent = " ".repeat(4);
  return room > literalIndent.length &&
    closesMarkdownFence(fence.marker, prefix, text.slice(start, start + room))
    ? { ...prefix, text: prefix.text.slice(0, prefix.codeColumn) + literalIndent }
    : prefix;
}

function resolveCodeRoom(fence: MarkdownSplitFence, start: number, limit: number): number {
  const fenceLines = `${resolveFenceReopenLine(fence, limit)}\n\n${resolveFenceCloseLine(fence, start)}`;
  return Math.max(0, limit - fenceLines.length);
}

function findCodeLineCut(
  source: ReturnType<typeof prepareMarkdownSplit>,
  start: number,
  end: number,
  fence: MarkdownSplitFence,
  cutLinePrefix?: ReturnType<typeof resolveCutLinePrefix>,
): number {
  const { text, normalizedLimit: limit } = source;
  if (/[\r\n]/.test(text.charAt(end))) {
    return end;
  }
  const lineStart = start + text.slice(start, end).lastIndexOf("\n") + 1;
  const reopened = { end: lineStart, ...resolveCodePrefix(fence) };
  const prefix =
    (lineStart === start ? cutLinePrefix : undefined) ??
    findCodeLinePrefix(text, source, lineStart, start) ??
    reopened;
  const codeStart = prefix.end;
  const endsFence = (cut: number, linePrefix = prefix) =>
    closesMarkdownFence(fence.marker, linePrefix, text.slice(linePrefix.end, cut));
  const closesFence = (cut: number, linePrefix = prefix) =>
    endsFence(cut, linePrefix) ||
    closesMarkdownFence(fence.marker, reopened, text.slice(cut, cut + limit));
  if (!closesFence(end)) {
    return end;
  }
  const skipBack = (from: number, characters: string) => {
    let index = from;
    while (index > codeStart && characters.includes(text.charAt(index - 1))) {
      index -= 1;
    }
    return index;
  };
  const markerStart = skipBack(skipBack(end, " \t"), fence.marker);
  const beforeRun = skipBack(markerStart, " \t") - 1;
  if (beforeRun > codeStart && !closesFence(beforeRun)) {
    return beforeRun;
  }
  const insideRun = markerStart + fence.marker.length - 1;
  if (insideRun < end && !closesFence(insideRun)) {
    return insideRun;
  }
  const ownPrefix = findCodeLinePrefix(text, source, lineStart, lineStart) ?? reopened;
  const lineEnd = ownPrefix.end + text.slice(ownPrefix.end, end + limit).search(/[\r\n]|$/);
  const room = Math.max(0, resolveCodeRoom(fence, lineStart, limit) - ownPrefix.text.length);
  const messageEnd = ownPrefix.end + room;
  const movesWhole =
    lineEnd <= messageEnd || (lineEnd < end + limit && !closesFence(messageEnd, ownPrefix));
  if (lineStart > start && movesWhole) {
    return lineStart;
  }
  return endsFence(end) ? insideRun : end;
}

function resolveFenceReopenLine(fence: MarkdownSplitFence, limit: number): string {
  const markerLine = `${fence.indent}${fence.marker}`;
  const room = limit - markerLine.length - 3 - resolveCodePrefix(fence).text.length;
  if (fence.openLine.length <= room) {
    return fence.openLine;
  }
  return markerLine.length <= room ? markerLine : "";
}

function skipLeadingNewlines(value: string, start = 0): number {
  let i = value[start] === "\n" ? skipWhitespaceGraphemes(value, start, 1) : start;
  if (i === start) {
    return start;
  }
  while (i < value.length && value[i] === "\n") {
    i++;
  }
  return i;
}

function pickSafeBreakIndex(
  text: string,
  start: number,
  end: number,
  spans: ReadonlyArray<{ start: number; end: number }>,
): number {
  let fenceIndex = 0;
  let high = spans.length;
  while (fenceIndex < high) {
    const mid = Math.floor((fenceIndex + high) / 2);
    const span = spans[mid];
    if (span && span.end <= start) {
      fenceIndex = mid + 1;
    } else {
      high = mid;
    }
  }
  let fence = fenceIndex < spans.length ? spans[fenceIndex] : undefined;
  const { lastNewline, lastWhitespace } = scanParenAwareBreakpoints(
    text,
    start,
    end,
    fence && fence.start < end
      ? (index) => {
          while (fence && fence.end <= index) {
            fenceIndex += 1;
            fence = fenceIndex < spans.length ? spans[fenceIndex] : undefined;
          }
          return fence && index > fence.start ? fence.end : undefined;
        }
      : undefined,
  );

  return lastNewline > start ? lastNewline : lastWhitespace > start ? lastWhitespace : -1;
}
