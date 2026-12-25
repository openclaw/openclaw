import {
  createGraphemeChunkEndFinder,
  findGraphemeChunkEnd,
  firstGraphemeClusterLength,
  skipWhitespaceGraphemes,
  trimEndWhitespaceGraphemes,
} from "@openclaw/normalization-core/grapheme";
import { normalizeChunkLimit } from "../../packages/markdown-core/src/chunk-text.js";
import { findFenceSpanAt, type FenceSpan } from "../../packages/markdown-core/src/fences.js";
import {
  findMarkdownSplitSpans,
  type MarkdownListItemSpan,
} from "../../packages/markdown-core/src/link-spans.js";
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
  if (!text) {
    return [];
  }
  if (limit <= 0) {
    return [text];
  }
  const splitLongParagraphs = opts?.splitLongParagraphs !== false;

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

  const paragraphRe = /\n[\t ]*\n+/;
  if (!paragraphRe.test(normalized)) {
    if (normalized.length <= limit || !splitLongParagraphs) {
      return [normalized];
    }
    return chunkText(normalized, limit);
  }

  const codeRegions =
    normalized === paragraphNormalized && normalizationCodeRegions
      ? normalizationCodeRegions
      : findCodeRegions(normalized);

  const parts: string[] = [];
  const separators: string[] = [];
  const re = /\n[\t ]*\n+/g;
  let lastIndex = 0;
  for (const match of normalized.matchAll(re)) {
    const idx = match.index;

    if (isInsideCode(idx, codeRegions)) {
      continue;
    }

    parts.push(normalized.slice(lastIndex, idx));
    separators.push(match[0]);
    lastIndex = idx + match[0].length;
  }
  parts.push(normalized.slice(lastIndex));

  const chunks: string[] = [];
  let currentChunk = "";

  for (const [index, part] of parts.entries()) {
    const paragraph = trimEndWhitespaceGraphemes(part);
    if (!paragraph) {
      continue;
    }
    if (currentChunk) {
      const candidate = `${currentChunk}${separators[index - 1] ?? "\n\n"}${paragraph}`;
      if (candidate.length <= limit) {
        currentChunk = candidate;
        continue;
      }
      chunks.push(currentChunk);
      currentChunk = "";
    }
    if (paragraph.length <= limit) {
      currentChunk = paragraph;
    } else {
      chunks.push(...(splitLongParagraphs ? chunkText(paragraph, limit) : [paragraph]));
    }
  }

  if (currentChunk) {
    chunks.push(currentChunk);
  }

  return chunks;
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
    const paragraphChunks = chunkByParagraph(text, normalizedLimit, {
      splitLongParagraphs: false,
    });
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

  const chunks: string[] = [];
  const findEnd = createGraphemeChunkEndFinder(text);
  const { fences: spans, links: linkSpans, listItems } = findMarkdownSplitSpans(text);
  const links = linkSpans.filter(([linkStart, linkEnd]) => linkEnd - linkStart <= normalizedLimit);
  const breakSpans = [...spans, ...links.map(([start, end]) => ({ start, end }))].toSorted(
    (left, right) => left.start - right.start,
  );
  let linkIndex = 0;
  let itemIndex = 0;
  let openItems: MarkdownListItemSpan[] = [];
  let start = 0;
  let reopenFence: FenceSpan | undefined;

  while (start < text.length) {
    for (let item = listItems[itemIndex]; item && item.start < start; item = listItems[itemIndex]) {
      openItems.push(item);
      itemIndex += 1;
    }
    openItems = openItems.filter((item) => item.end > start);
    const listIndents = openItems.map((item) => item.indent);
    const startFence = findFenceSpanAt(spans, start + 1);
    if (startFence && listIndents.length > 0) {
      listIndents.push(startFence.indent.length);
    }
    const midLine = start > 0 && text[start - 1] !== "\n";
    const reopenLine = reopenFence ? resolveFenceReopenLine(reopenFence, normalizedLimit) : "";
    const reopenPrefix = reopenLine
      ? dropListIndent(`${reopenLine}\n${midLine ? reopenFence?.indent : ""}`, listIndents)
      : "";
    const contentLimit = Math.max(1, normalizedLimit - reopenPrefix.length);
    if (text.length - start <= contentLimit) {
      const finalChunk = `${reopenPrefix}${dropListIndent(text.slice(start), listIndents, midLine)}`;
      if (finalChunk.length > 0) {
        chunks.push(finalChunk);
      }
      break;
    }

    reopenFence = undefined;
    const windowEnd = Math.min(text.length, start + contentLimit);
    const softBreak = pickSafeBreakIndex(text, start, windowEnd, breakSpans);
    let breakIdx = findEnd(start, windowEnd, softBreak);
    let link = links[linkIndex];
    while (link && link[1] <= breakIdx) {
      linkIndex += 1;
      link = links[linkIndex];
    }
    if (link && link[0] > start && link[0] < breakIdx) {
      breakIdx = findEnd(start, link[0]);
    }

    const initialFence = findFenceSpanAt(spans, breakIdx);

    let fenceToSplit = initialFence;
    if (initialFence) {
      const closeLine = `${initialFence.indent}${initialFence.marker}`;
      if (!resolveFenceReopenLine(initialFence, normalizedLimit)) {
        breakIdx = findEnd(start, windowEnd);
        fenceToSplit = undefined;
      } else {
        const maxIdxIfNeedNewline = start + (contentLimit - (closeLine.length + 1));
        const minProgressIdx = Math.min(
          text.length,
          reopenPrefix
            ? start + 1
            : Math.max(start + 1, initialFence.start + initialFence.openLine.length + 2),
        );
        const maxIdxIfAlreadyNewline = start + (contentLimit - closeLine.length);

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
          const fenceAtBreak = findFenceSpanAt(spans, breakIdx);
          fenceToSplit =
            fenceAtBreak && fenceAtBreak.start === initialFence.start ? fenceAtBreak : undefined;
        }
      }
    }

    const rawContent = text.slice(start, breakIdx);
    if (!rawContent) {
      break;
    }

    let content = rawContent;
    let nextStart = breakIdx;

    if (fenceToSplit) {
      const closeLine = `${fenceToSplit.indent}${fenceToSplit.marker}`;
      content = content.endsWith("\n") ? `${content}${closeLine}` : `${content}\n${closeLine}`;
      reopenFence = fenceToSplit;
    } else if (!initialFence) {
      nextStart = skipWhitespaceGraphemes(text, breakIdx, 1);
      nextStart = skipLeadingNewlines(text, nextStart);
    }

    chunks.push(`${reopenPrefix}${dropListIndent(content, listIndents, midLine)}`);
    start = nextStart;
  }
  return chunks;
}

function dropListIndent(content: string, listIndents: number[], midLine = false): string {
  const indents = [...listIndents];
  let afterItemText = false;
  const lines = content.split("\n").map((line, index) => {
    if (index === 0 && midLine) {
      return line;
    }
    const level = indents.findLastIndex((indent) => dropColumns(line, indent) !== undefined);
    const endsItem = indents.splice(level + 1).length > 0;
    const rest = dropColumns(line, indents.at(-1) ?? 0) ?? line;
    const separator = endsItem && afterItemText && /^ {0,3}\d+[.)]\s/.test(rest) ? "\n" : "";
    afterItemText = indents.length > 0 && rest.trim() !== "";
    return `${separator}${rest}`;
  });
  return lines.join("\n");
}

function dropColumns(line: string, count: number): string | undefined {
  let columns = 0;
  let index = 0;
  while (columns < count && (line[index] === " " || line[index] === "\t")) {
    columns += line[index] === "\t" ? 4 - (columns % 4) : 1;
    index += 1;
  }
  const rest = line.slice(index);
  return columns < count && rest.trim() ? undefined : rest;
}

function resolveFenceReopenLine(fence: FenceSpan, limit: number): string {
  const markerLine = `${fence.indent}${fence.marker}`;
  if (fence.openLine.length + markerLine.length + 3 <= limit) {
    return fence.openLine;
  }
  return markerLine.length * 2 + 3 <= limit ? markerLine : "";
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
    spans.length > 0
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
