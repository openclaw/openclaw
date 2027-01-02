import { fromMarkdown } from "mdast-util-from-markdown";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { resolveIntegerOption } from "openclaw/plugin-sdk/number-runtime";
import { chunkByParagraph, type ChunkMode } from "openclaw/plugin-sdk/reply-chunking";
import { chunkTextForOutbound, findCodeRegions } from "openclaw/plugin-sdk/text-chunking";
import { createGraphemeChunkEndFinder } from "openclaw/plugin-sdk/text-grapheme";

type ChunkDiscordTextOpts = {
  maxChars?: number;
  maxLines?: number;
  tablePrefix?: string;
};

type OpenFence = {
  marker: string;
  closeLine: string;
  reopenLine: string | null;
  quotePrefix: string;
};

const DEFAULT_MAX_CHARS = 2000;
const DEFAULT_MAX_LINES = 17;
const REASONING_ITALICS_MARKER_CHARS = 2;
const MIN_REASONING_ITALICS_CHUNK_CHARS = 4;
const FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;

function hasReasoningItalics(text: string): boolean {
  return /^(?:Reasoning:|Thinking\.{0,3})\n+_/u.test(text) && text.trimEnd().endsWith("_");
}

function countLines(text: string) {
  if (!text) {
    return 0;
  }
  let count = 1;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    count += 1;
  }
  return count;
}

function quotedTablePrefix(lines: string[], index: number): string {
  const line = lines[index];
  if (!line?.endsWith("```") || !line.includes(">")) {
    return "";
  }
  const prefix = /^([> \t]+)`{3,}$/u.exec(line)?.[1];
  if (
    !prefix ||
    !lines[index + 1]?.startsWith(prefix + "| ") ||
    !lines[index + 2]?.startsWith(prefix + "| ---")
  ) {
    return "";
  }
  for (let end = index + 3; end < lines.length; end++) {
    const row = lines[end];
    if (!row?.startsWith(prefix + "| ")) {
      return row === line ? prefix : "";
    }
  }
  return "";
}

function parseFenceLine(
  line: string,
  maxChars = Number.POSITIVE_INFINITY,
  quotePrefix = "",
): OpenFence | null {
  const match = line.startsWith(quotePrefix) && line.slice(quotePrefix.length).match(FENCE_RE);
  if (!match) {
    return null;
  }
  const marker = match[2] ?? "";
  const closeLine = quotePrefix + (match[1] ?? "") + marker;
  const overhead = closeLine.length + quotePrefix.length + 3;
  const canBalance = closeLine.length + overhead <= maxChars;
  const reopenLine = line.length + overhead <= maxChars ? line : closeLine;
  return { marker, closeLine, reopenLine: canBalance ? reopenLine : null, quotePrefix };
}

function closesFence(open: OpenFence, close: OpenFence): boolean {
  return open.marker[0] === close.marker[0] && close.marker.length >= open.marker.length;
}

export function resolveDiscordChunkLimits(opts: ChunkDiscordTextOpts) {
  return {
    maxChars: resolveIntegerOption(opts.maxChars, DEFAULT_MAX_CHARS, {
      min: 1,
      max: DEFAULT_MAX_CHARS,
    }),
    maxLines: resolveIntegerOption(opts.maxLines, DEFAULT_MAX_LINES, { min: 1 }),
  };
}

type DiscordFrame = { start: number; end: number };
function chunkDiscordText(text: string, opts: ChunkDiscordTextOpts = {}): string[] {
  const { maxChars: hardMaxChars, maxLines } = resolveDiscordChunkLimits(opts);
  if (!text) {
    return [];
  }
  if (text.length <= hardMaxChars && countLines(text) <= maxLines) {
    return [text];
  }
  const maxChars =
    hardMaxChars >= MIN_REASONING_ITALICS_CHUNK_CHARS && hasReasoningItalics(text)
      ? hardMaxChars - REASONING_ITALICS_MARKER_CHARS
      : hardMaxChars;
  const ranges = createDiscordRanges(text, maxChars, maxLines, opts.tablePrefix);
  const chunks: string[] = [];
  let current: DiscordFrame | undefined;
  let consumed = 0;
  let lineStart = 0;
  const raw = (frame: DiscordFrame, body = text.slice(frame.start, frame.end)) => {
    const fence = ranges.fenceAt(frame.start);
    if (!fence?.reopenLine) {
      return body;
    }
    const quote = text[frame.start - 1] === "\n" ? "" : fence.quotePrefix;
    return fence.reopenLine + "\n" + quote + body;
  };
  const render = (frame: DiscordFrame) => {
    const body = ranges.render(frame.start, frame.end);
    if (body === undefined) {
      return undefined;
    }
    const result = raw(frame, body);
    const close = ranges.fenceAt(frame.end);
    return close?.reopenLine
      ? result + (result.endsWith("\n") ? "" : "\n") + close.closeLine
      : result;
  };
  const fits = (frame: DiscordFrame) => {
    const payload = render(frame);
    return (
      payload !== undefined &&
      payload.length <= maxChars &&
      countLines(payload) <=
        Math.max(
          maxLines,
          ranges.fenceAt(frame.start)?.reopenLine || ranges.fenceAt(frame.end)?.reopenLine ? 3 : 1,
        )
    );
  };
  const flush = (frame: DiscordFrame) => {
    let end = ranges.overlaps(frame.start, frame.end)
      ? ranges.cutBoundary(frame.start, frame.end)
      : ranges.boundary(frame.start, frame.end);
    if (frame.end > frame.start && end <= frame.start) {
      return frame;
    }
    const minimum = ranges.boundary(frame.start, frame.start + 1);
    while (end > minimum && !fits({ ...frame, end })) {
      const cut = ranges.cutBoundary(frame.start, end - 1);
      end = cut > frame.start ? cut : minimum;
    }
    const dropsCrLf =
      end === frame.end - 1 &&
      text[end] === "\r" &&
      text[end + 1] === "\n" &&
      !ranges.cutsSpan(end);
    const payload = expectDefined(render({ ...frame, end }), "renderable Discord source range");
    if (payload.trim()) {
      chunks.push(payload);
    }
    consumed = end;
    return dropsCrLf || end >= frame.end ? undefined : { start: end, end: frame.end };
  };
  for (const line of text.split("\n")) {
    const openFence = ranges.fenceAt(lineStart - 1);
    const candidateFence = ranges.fenceAt(lineStart + line.length) ?? openFence;
    const fence = candidateFence?.reopenLine ? candidateFence : null;
    const charLimit = maxChars - (fence ? fence.closeLine.length + 1 : 0);
    const lineLimit = Math.max(1, maxLines - (fence ? 1 : 0));
    const content = current ? raw(current) : (ranges.fenceAt(consumed)?.reopenLine ?? "");
    const segmentLimit =
      openFence?.reopenLine &&
      openFence.closeStart === lineStart &&
      fits({ start: lineStart, end: lineStart + line.length })
        ? maxChars
        : Math.max(
            1,
            charLimit -
              Math.max(
                content ? content.length + 1 : 0,
                fence?.reopenLine ? fence.reopenLine.length + 1 : 0,
              ),
          );
    let segmentStart = lineStart;
    for (const segment of chunkTextForOutbound(line, segmentLimit, {
      preserveWhitespace: Boolean(openFence),
    })) {
      const end = segmentStart + segment.length;
      const start =
        current?.start ?? (ranges.joins(consumed, segmentStart) ? consumed : segmentStart);
      const candidate = { start, end };
      const closesBlock = openFence && !ranges.fenceAt(end);
      let candidateText = raw(candidate);
      const exceeds = closesBlock
        ? !fits(candidate)
        : candidateText.length > charLimit ||
          countLines(candidateText) > lineLimit ||
          (ranges.overlaps(start, end) && !fits(candidate));
      if (current && exceeds) {
        current = flush(current);
        candidate.start =
          current?.start ?? (ranges.joins(consumed, segmentStart) ? consumed : segmentStart);
        candidateText = raw(candidate);
      }
      current = candidateText ? candidate : undefined;
      segmentStart = end;
    }
    lineStart += line.length + 1;
  }
  while (current) {
    current = flush(current);
  }
  return rebalanceReasoningItalics(text, chunks, hardMaxChars);
}

export function chunkDiscordTextWithMode(
  text: string,
  opts: ChunkDiscordTextOpts & { chunkMode?: ChunkMode },
): string[] {
  const chunkMode = opts.chunkMode ?? "length";
  if (chunkMode !== "newline") {
    return chunkDiscordText(text, opts);
  }
  const lineChunks = chunkByParagraph(
    text,
    resolveIntegerOption(opts.maxChars, DEFAULT_MAX_CHARS, { min: 1, max: DEFAULT_MAX_CHARS }),
    { splitLongParagraphs: false },
  );
  return lineChunks.flatMap((line) => {
    const chunks = chunkDiscordText(line, opts);
    return chunks.length || !line ? chunks : [line];
  });
}

function leadingCodePrefixEnd(body: string): number {
  let offset = 0;
  let prefixEnd = -1;
  while (offset < body.length) {
    const rest = body.slice(offset);
    const fence = parseFenceLine(rest.split("\n", 1)[0] ?? "");
    const marker = fence?.marker ?? /^`+/.exec(rest)?.[0];
    if (!marker) {
      return prefixEnd;
    }
    const pattern = fence
      ? `\\n( {0,3}${marker[0]}{${marker.length},} *)(?=[\\t ]*_?[\\t ]*(?:\\n|$))`
      : "(?<!`)`{" + marker.length + "}(?!`)";
    const delimiter = new RegExp(pattern, "g");
    delimiter.lastIndex = fence ? 0 : marker.length;
    const match = delimiter.exec(rest);
    if (!match) {
      return fence ? body.length : prefixEnd;
    }
    prefixEnd = offset + match.index + match[0].length;
    const separator = /^\s+/u.exec(body.slice(prefixEnd))?.[0];
    if (!separator) {
      return prefixEnd;
    }
    offset = prefixEnd + separator.length;
  }
  return prefixEnd;
}

function rebalanceReasoningItalics(source: string, chunks: string[], maxChars: number): string[] {
  if (
    chunks.length <= 1 ||
    maxChars < MIN_REASONING_ITALICS_CHUNK_CHARS ||
    !hasReasoningItalics(source)
  ) {
    return chunks;
  }
  return chunks.map((chunk, index) => {
    const leadingWhitespace = chunk.length - chunk.trimStart().length;
    const codeEnd = leadingCodePrefixEnd(chunk.slice(leadingWhitespace));
    const prefixEnd = leadingWhitespace + Math.max(0, codeEnd);
    const prefix = chunk.slice(0, prefixEnd);
    let body = chunk.slice(prefixEnd);
    if (index > 0) {
      if (codeEnd >= 0 && /^\s*_\s*$/.test(body)) {
        return prefix;
      }
      const content = body.trimStart();
      if (content && !content.startsWith("_")) {
        body = `${body.slice(0, body.length - content.length)}_${content}`;
      }
    }
    if (
      !body.trimEnd().endsWith("_") &&
      /^(?:_|(?:Reasoning:|Thinking\.{0,3})\n+_)/u.test(body.trimStart())
    ) {
      body += "_";
    }
    return prefix + body;
  });
}

function renderInlineCode(body: string, delimiter: string): string | undefined {
  const runs = body.includes("`") ? new Set(body.match(/`+/g)) : undefined;
  let marker = delimiter;
  if (runs?.has(marker) || (marker.length >= 3 && /[\r\n]/.test(body))) {
    marker = "`";
    while (runs?.has(marker)) {
      marker += "`";
    }
  }
  if (
    marker.length >= 3 &&
    /[\r\n]/.test(body) &&
    !body.split(/\r\n|[\r\n]/, 1)[0]?.includes("`")
  ) {
    return undefined;
  }
  const normalized = body.replace(/\r\n|[\r\n]/g, " ");
  const padding =
    body.startsWith("`") ||
    body.endsWith("`") ||
    (normalized.startsWith(" ") && normalized.endsWith(" ") && /[^ ]/.test(normalized))
      ? " "
      : "";
  return marker + padding + body + padding + marker;
}

type FenceRange = DiscordFrame &
  OpenFence & {
    bodyStart: number;
    closeStart: number;
  };
function createDiscordRanges(
  source: string,
  maxChars: number,
  maxLines: number,
  tablePrefix?: string,
) {
  const spans: (DiscordFrame & {
    code: NonNullable<ReturnType<typeof findCodeRegions>[number]["source"]>;
    base: number;
    marker: string;
    atomicTicks: boolean;
  })[] = [];
  const fences: FenceRange[] = [];
  let offset = 0;
  let plainStart = 0;
  let fence: FenceRange | undefined;
  const collect = (end: number) => {
    for (const span of findCodeRegions(source.slice(plainStart, end), {
      includeSource: true,
      syntax: "commonmark",
    })) {
      if (span.block) {
        continue;
      }
      const start = plainStart + span.start;
      const finish = plainStart + span.end;
      const marker = /^`+/.exec(source.slice(start, finish))?.[0];
      if (!marker) {
        continue;
      }
      const code = expectDefined(span.source, "inline code source map");
      const budget = maxChars - code.prefix.text.length;
      const atomicTicks = (renderInlineCode("`", marker)?.length ?? Infinity) > budget;
      let fits = true;
      const paddedLength = code.value.length + 2 * (marker.length + 1);
      if (paddedLength > budget || /[`\r\n]/.test(code.value)) {
        const pattern = atomicTicks ? /`+|\r\n|[\s\S]/gu : /\r\n|[\s\S]/gu;
        for (const { index, 0: raw } of source.slice(start, finish).matchAll(pattern)) {
          const value = code.value.slice(code.offsets[index], code.offsets[index + raw.length]);
          if (value && (renderInlineCode(value, marker)?.length ?? Infinity) > budget) {
            fits = false;
            break;
          }
        }
      }
      if (fits && (maxLines > 1 || !code.value.includes("\n"))) {
        spans.push({ start, end: finish, code, base: plainStart, marker, atomicTicks });
      }
    }
  };
  const lines = source.split("\n");
  for (const [index, line] of lines.entries()) {
    const info =
      index === 0 && tablePrefix
        ? parseFenceLine(tablePrefix + line.slice(tablePrefix.length), maxChars, tablePrefix)
        : parseFenceLine(line, maxChars, fence?.quotePrefix ?? quotedTablePrefix(lines, index));
    if (info && !fence) {
      collect(offset);
      fence = {
        start: offset,
        bodyStart: offset + line.length + 1,
        closeStart: source.length,
        end: source.length,
        ...info,
      };
      fences.push(fence);
    } else if (info && fence && closesFence(fence, info)) {
      fence.closeStart = offset;
      fence.end = offset + line.length;
      fence = undefined;
      plainStart = offset + line.length + 1;
    }
    offset += line.length + 1;
  }
  if (!fence) {
    collect(source.length);
  }
  const firstMatchingIndex = (length: number, before: (index: number) => boolean) => {
    let low = 0;
    let high = length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (before(middle)) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return low;
  };
  const labels: DiscordFrame[] = [];
  if (maxChars >= 6 && /^\*\*\S.*\*\*\r?$/mu.test(source)) {
    for (const block of fromMarkdown(source).children) {
      if (block.type !== "paragraph") {
        continue;
      }
      for (const child of block.children) {
        const start = child.position?.start.offset;
        const end = child.position?.end.offset;
        if (
          child.type === "strong" &&
          start !== undefined &&
          end !== undefined &&
          child.position?.start.column === 1 &&
          child.position.start.line === child.position.end.line &&
          source.startsWith("**", start) &&
          source.startsWith("**", end - 2) &&
          (end === source.length || source[end] === "\n" || source[end] === "\r")
        ) {
          labels.push({ start, end });
        }
      }
    }
  }
  const labelAtCut = (position: number) => {
    const label =
      labels[
        firstMatchingIndex(
          labels.length,
          (index) => expectDefined(labels[index], "Discord row label").end <= position,
        )
      ];
    return label && label.start < position ? label : undefined;
  };
  const firstSpanEndingAfter = (position: number) =>
    firstMatchingIndex(
      spans.length,
      (index) => expectDefined(spans[index], "Discord inline span").end <= position,
    );
  const firstPrefixEndingAfter = (position: number) =>
    spans[
      firstMatchingIndex(spans.length, (index) => {
        const span = expectDefined(spans[index], "Discord inline span");
        return span.base + span.code.prefix.end <= position;
      })
    ];
  const overlaps = (start: number, end: number) => {
    const span = spans[firstSpanEndingAfter(start)];
    return Boolean((span && span.start < end) || labelAtCut(start) || labelAtCut(end));
  };
  const joins = (end: number, start: number) => {
    if (end > start) {
      return false;
    }
    const span = spans[firstSpanEndingAfter(end)];
    return Boolean(span && span.start < end && start < span.end);
  };
  const cutsSpan = (position: number) => {
    const span = spans[firstSpanEndingAfter(position)];
    return Boolean(span && span.start < position && position < span.end);
  };
  const findEnd = createGraphemeChunkEndFinder(source);
  const boundary = (start: number, end: number) => {
    let safe = findEnd(start, end);
    const quote = fenceAt(safe)?.quotePrefix;
    if (quote) {
      const left = Math.max(start, safe - quote.length);
      const newline = source.slice(left, safe).lastIndexOf("\n");
      if (newline >= 0) {
        safe = left + newline + 1;
      }
    }
    const prefixSpan = firstPrefixEndingAfter(safe);
    if (prefixSpan && prefixSpan.base + prefixSpan.code.prefix.start < safe) {
      return prefixSpan.base + prefixSpan.code.prefix.start;
    }
    const span = spans[firstSpanEndingAfter(safe)];
    if (span && span.start < safe) {
      if (source[safe - 1] === "\r" && source[safe] === "\n") {
        safe -= 1;
      }
      if (span.atomicTicks) {
        while (source[safe - 1] === "`" && source[safe] === "`") {
          safe -= 1;
        }
      }
    }
    return safe;
  };
  const render = (start: number, end: number) => {
    let cursor = start,
      text = "";
    for (let index = firstSpanEndingAfter(start); index < spans.length; index += 1) {
      const span = expectDefined(spans[index], "Discord inline span");
      if (span.start >= end) {
        break;
      }
      const prefix = span.code.prefix;
      const prefixStart = span.base + prefix.start;
      if (start > span.base + prefix.ownerStart && cursor <= prefixStart) {
        text += source.slice(cursor, prefixStart) + prefix.text;
        cursor = span.base + prefix.end;
      }
      text += source.slice(cursor, Math.max(cursor, span.start));
      if (span.start >= start && span.end <= end) {
        text += source.slice(span.start, span.end);
      } else {
        const body = span.code.value.slice(
          span.code.offsets[Math.max(start, span.start) - span.start],
          span.code.offsets[Math.min(end, span.end) - span.start],
        );
        if (body) {
          const value = renderInlineCode(body, span.marker);
          if (value === undefined) {
            return undefined;
          }
          text += (span.start < start ? span.code.prefix.text : "") + value;
        }
      }
      cursor = Math.min(end, span.end);
    }
    let body = text + source.slice(cursor, end);
    if (labelAtCut(start)) {
      body = body.replace(/^(\s*)(?=\S)/u, "$1**");
    }
    if (labelAtCut(end)) {
      body = body.replace(/(?<=\S)(\s*)$/u, "**$1");
    }
    return body;
  };
  const fenceEndingAtOrAfter = (position: number) =>
    fences[
      firstMatchingIndex(
        fences.length,
        (index) => expectDefined(fences[index], "Discord fence range").end < position,
      )
    ];
  const fenceAt = (position: number) => {
    const range = fenceEndingAtOrAfter(position);
    return range &&
      range.bodyStart - 1 <= position &&
      (position < range.end || (position === range.end && range.closeStart === range.end))
      ? range
      : undefined;
  };
  const cutBoundary = (start: number, end: number) => {
    let safe = boundary(start, end);
    const label = labelAtCut(safe);
    if (label) {
      if (start < label.start) {
        return label.start;
      }
      const floor = Math.max(start, label.start + 2);
      let cut = boundary(start, Math.min(safe, label.end - 3));
      const fallback = cut;
      while (cut > floor) {
        let slash = cut;
        while (slash > start && source[slash - 1] === "\\") {
          slash--;
        }
        if ((cut - slash) % 2 === 0 && !/\s/u.test(source.slice(cut - 1, cut + 1))) {
          break;
        }
        const previous = boundary(start, cut - 1);
        if (previous >= cut) {
          break;
        }
        cut = previous;
      }
      safe = cut > floor ? cut : fallback;
      if (safe <= label.start + 2) {
        return label.start;
      }
    }
    const range = fenceEndingAtOrAfter(safe);
    if (range) {
      if (start < range.start && range.start < safe && safe <= range.bodyStart) {
        return range.start;
      }
      if (range.closeStart < safe && safe < range.end) {
        return range.closeStart;
      }
    }
    return safe;
  };
  return { render, overlaps, joins, cutsSpan, boundary, fenceAt, cutBoundary };
}
