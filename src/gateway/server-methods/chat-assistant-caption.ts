import {
  isAssistantTextContentBlockType,
  parseAssistantTextSignature,
} from "../../shared/chat-message-content.js";
import {
  sanitizeAssistantDisplayText,
  type AssistantDisplayContentBlock,
} from "./chat-assistant-content.js";

export function withPreservedPhaseTextSignature(
  block: AssistantDisplayContentBlock,
  text: string,
): AssistantDisplayContentBlock {
  const { textSignature: _textSignature, ...rest } = block;
  const phase = parseAssistantTextSignature(block)?.phase;
  return phase
    ? { ...rest, text, textSignature: JSON.stringify({ v: 1, phase }) }
    : { ...rest, text };
}

export function findAssistantCaptionBlocks(params: {
  content: AssistantDisplayContentBlock[];
  caption?: string;
  nativeMirror: boolean;
  responsePrefix?: string;
  usageLine?: string;
  canonicalMedia?: boolean;
  excludedBlocks?: ReadonlySet<AssistantDisplayContentBlock>;
}) {
  const rawPrefix = params.responsePrefix?.trimStart() ?? "";
  const expectedPrefix =
    rawPrefix.trim().length > 0 ? (rawPrefix.endsWith(" ") ? rawPrefix : `${rawPrefix} `) : "";
  const usageLine = params.usageLine && params.usageLine.trim().length > 0 ? params.usageLine : "";
  const preparedUsageLine = usageLine.trimEnd();
  const trimmedUsageLine = usageLine.trim();
  const suffix = usageLine ? `\n${usageLine}` : "";
  const preparedSuffix = preparedUsageLine ? `\n${preparedUsageLine}` : "";
  let prefix = "";
  let usage = "";
  const blocks = params.content.filter((block) => {
    if (
      !isAssistantTextContentBlockType(block.type) ||
      typeof block.text !== "string" ||
      block.openclawStatusNotice === true ||
      params.excludedBlocks?.has(block)
    ) {
      return false;
    }
    const delivered = block.text;
    const hasPrefix = Boolean(expectedPrefix) && delivered.startsWith(expectedPrefix);
    const withoutPrefix = hasPrefix ? delivered.slice(expectedPrefix.length) : delivered;
    const matchedWholeUsage =
      Boolean(usageLine) &&
      (withoutPrefix === usageLine ||
        withoutPrefix === preparedUsageLine ||
        withoutPrefix === trimmedUsageLine);
    const matchedSuffix =
      Boolean(suffix) && delivered.endsWith(suffix)
        ? suffix
        : Boolean(preparedSuffix) && delivered.endsWith(preparedSuffix)
          ? preparedSuffix
          : "";
    const hasUsage = matchedWholeUsage || Boolean(matchedSuffix);
    if (params.canonicalMedia) {
      if (hasPrefix && !prefix) {
        prefix = expectedPrefix;
      }
      if (hasUsage) {
        usage = suffix;
      }
      return true;
    }
    if (!params.caption) {
      return false;
    }
    const strippedBody = matchedWholeUsage
      ? ""
      : matchedSuffix && withoutPrefix.endsWith(matchedSuffix)
        ? withoutPrefix.slice(0, -matchedSuffix.length)
        : withoutPrefix;
    const text = sanitizeAssistantDisplayText(strippedBody);
    const matched =
      text === params.caption ||
      (params.nativeMirror && text?.endsWith(`\n${params.caption}`) === true);
    if (matched) {
      if (hasPrefix && !prefix) {
        prefix = expectedPrefix;
      }
      if (hasUsage) {
        usage = suffix;
      }
    }
    return matched;
  });
  return { blocks, prefix, usage };
}

export function prependCaptionPrefix(
  content: AssistantDisplayContentBlock[],
  prefix: string,
  excludedBlocks?: ReadonlySet<unknown>,
) {
  if (!prefix) {
    return;
  }
  const index = content.findIndex(
    (block) =>
      isAssistantTextContentBlockType(block.type) &&
      typeof block.text === "string" &&
      block.text.trim().length > 0 &&
      block.openclawStatusNotice !== true &&
      !excludedBlocks?.has(block),
  );
  const block = content[index];
  if (!block || typeof block.text !== "string") {
    return;
  }
  const leadingWhitespace = block.text.length - block.text.trimStart().length;
  const leading = block.text.slice(0, leadingWhitespace);
  const body = block.text.slice(leadingWhitespace);
  if (body.startsWith(prefix)) {
    return;
  }
  content[index] = withPreservedPhaseTextSignature(block, `${leading}${prefix}${body}`);
}

export function appendCaptionUsage(
  content: AssistantDisplayContentBlock[],
  usage: string,
  excludedBlocks?: ReadonlySet<unknown>,
) {
  if (!usage) {
    return;
  }
  const usageBody = usage.startsWith("\n") ? usage.slice(1) : usage;
  const preparedUsage = usage.trimEnd();
  const preparedUsageBody = usageBody.trimEnd();
  const trimmedUsageBody = usageBody.trim();
  const index = content.findLastIndex(
    (block) =>
      isAssistantTextContentBlockType(block.type) &&
      typeof block.text === "string" &&
      block.text.trim().length > 0 &&
      block.openclawStatusNotice !== true &&
      !excludedBlocks?.has(block),
  );
  const block = content[index];
  if (block) {
    const raw = String(block.text);
    const trimmed = raw.trimEnd();
    if (
      raw.endsWith(usage) ||
      raw === usageBody ||
      trimmed.endsWith(usage) ||
      trimmed === usageBody ||
      (preparedUsage.length > 0 && trimmed.endsWith(preparedUsage)) ||
      (preparedUsageBody.length > 0 && trimmed === preparedUsageBody) ||
      (trimmedUsageBody.length > 0 && trimmed === trimmedUsageBody)
    ) {
      return;
    }
    content[index] = withPreservedPhaseTextSignature(block, `${trimmed}${usage}`);
    return;
  }
  if (trimmedUsageBody.length > 0) {
    content.push({ type: "text", text: usageBody });
  }
}

export function findBoundaryAnchoredIndex(
  haystack: string,
  needle: string,
  fromIndex: number,
): number {
  let cursor = fromIndex;
  while (cursor <= haystack.length - needle.length) {
    const pos = haystack.indexOf(needle, cursor);
    if (pos < 0) {
      return -1;
    }
    const end = pos + needle.length;
    const beforeOk = pos === 0 || /\s/.test(haystack[pos - 1] ?? "");
    const afterOk = end === haystack.length || /\s/.test(haystack[end] ?? "");
    if (beforeOk && afterOk) {
      return pos;
    }
    cursor = pos + 1;
  }
  return -1;
}

export function hasBoundaryAnchoredText(haystack: string, needle: string): boolean {
  const trimmed = needle.trim();
  return trimmed.length > 0 && findBoundaryAnchoredIndex(haystack, trimmed, 0) >= 0;
}

export function hasExactDisplayBlockOrLine(
  blocks: readonly AssistantDisplayContentBlock[],
  candidateText: string,
  excluded?: ReadonlySet<unknown>,
): boolean {
  const normalized = candidateText.trim();
  if (!normalized) {
    return true;
  }
  const normalizedLines = normalized.split("\n").map((line) => line.trim());
  for (const block of blocks) {
    if (excluded?.has(block) || !isAssistantTextContentBlockType(block.type)) {
      continue;
    }
    if (typeof block.text !== "string") {
      continue;
    }
    const blockTrimmed = block.text.trim();
    if (!blockTrimmed) {
      continue;
    }
    if (blockTrimmed === normalized) {
      return true;
    }
    const blockLines = blockTrimmed.split("\n").map((line) => line.trim());
    if (normalizedLines.length === 1) {
      if (blockLines.includes(normalized)) {
        return true;
      }
      continue;
    }
    if (blockLines.length >= normalizedLines.length) {
      for (let start = 0; start <= blockLines.length - normalizedLines.length; start += 1) {
        if (normalizedLines.every((line, offset) => blockLines[start + offset] === line)) {
          return true;
        }
      }
    }
  }
  return false;
}

function findUnmatchedHeadingSliceEnd(
  editedText: string,
  textCursor: number,
  anchor: string,
): number {
  const leadWhitespace = editedText.slice(textCursor).match(/^\s*/)?.[0].length ?? 0;
  const start = textCursor + leadWhitespace;
  const tail = editedText.slice(start);
  if (!tail) {
    return editedText.length;
  }
  const anchorParagraphCount = anchor.split(/\n[ \t]*\n/).length;
  let blankLineBreaks = 0;
  for (const match of tail.matchAll(/\n[ \t]*\n/g)) {
    blankLineBreaks += 1;
    if (blankLineBreaks === anchorParagraphCount && match.index !== undefined) {
      return start + match.index;
    }
  }
  const anchorLineCount = anchor.split("\n").length;
  let lineBreaks = 0;
  for (const match of tail.matchAll(/\n/g)) {
    lineBreaks += 1;
    if (lineBreaks === anchorLineCount && match.index !== undefined) {
      return start + match.index;
    }
  }
  return editedText.length;
}

export function reconstructEditedInlineMediaSlots(params: {
  segments: readonly ({ type: "text"; text: string } | { type: "media"; url: string })[];
  authoredText?: string;
  editedText: string;
  explicitTrailingSuffix?: string;
  sourceBlock: AssistantDisplayContentBlock;
  resolveMedia: (url: string) => readonly AssistantDisplayContentBlock[];
}): { blocks: AssistantDisplayContentBlock[]; placedMedia: AssistantDisplayContentBlock[] } | null {
  const rawEditedText = params.editedText;
  if (!rawEditedText.trim()) {
    return null;
  }
  const explicitSuffix =
    params.explicitTrailingSuffix &&
    params.explicitTrailingSuffix.trim().length > 0 &&
    rawEditedText.endsWith(params.explicitTrailingSuffix)
      ? params.explicitTrailingSuffix
      : "";
  const editedText = explicitSuffix
    ? rawEditedText.slice(0, rawEditedText.length - explicitSuffix.length)
    : rawEditedText;
  if (!editedText.trim()) {
    return null;
  }
  type SlotEntry =
    | { kind: "text"; anchor: string }
    | { kind: "media"; blocks: AssistantDisplayContentBlock[] };
  const entries: SlotEntry[] = [];
  const provisionallyConsumed = new Set<AssistantDisplayContentBlock>();
  const placedMedia: AssistantDisplayContentBlock[] = [];
  for (const segment of params.segments) {
    if (segment.type === "media") {
      const resolved = params
        .resolveMedia(segment.url)
        .filter((media) => !provisionallyConsumed.has(media));
      if (resolved.length > 0) {
        entries.push({ kind: "media", blocks: resolved });
        for (const media of resolved) {
          provisionallyConsumed.add(media);
          placedMedia.push(media);
        }
      }
      continue;
    }
    const anchor = sanitizeAssistantDisplayText(segment.text)?.trim() ?? "";
    if (anchor) {
      entries.push({ kind: "text", anchor });
    }
  }
  if (placedMedia.length === 0) {
    return null;
  }
  const textIndices = entries
    .map((entry, index) => (entry.kind === "text" ? index : -1))
    .filter((index) => index >= 0);
  if (textIndices.length === 0) {
    return null;
  }
  const authoredCaption = params.authoredText?.trim() ?? "";
  const fullMatch = authoredCaption.length > 0 ? editedText.indexOf(authoredCaption) : -1;
  const matches = new Map<number, { start: number; end: number }>();
  let searchCursor = Math.max(fullMatch, 0);
  for (const index of textIndices) {
    const entry = entries[index];
    if (!entry || entry.kind !== "text") {
      continue;
    }
    const pos =
      fullMatch >= 0
        ? editedText.indexOf(entry.anchor, searchCursor)
        : findBoundaryAnchoredIndex(editedText, entry.anchor, searchCursor);
    if (pos >= 0) {
      const end = pos + entry.anchor.length;
      matches.set(index, { start: pos, end });
      searchCursor = end;
    }
  }
  if (matches.size === 0) {
    return null;
  }
  const endedWithMedia = params.segments.at(-1)?.type === "media";
  const lastEntryIndex = entries.length - 1;
  const blocks: AssistantDisplayContentBlock[] = [];
  let textCursor = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry) {
      continue;
    }
    if (entry.kind === "media") {
      blocks.push(...entry.blocks);
      continue;
    }
    const matched = matches.get(index);
    if (matched) {
      const sliceEnd =
        index === lastEntryIndex && !endedWithMedia ? editedText.length : matched.end;
      const piece = editedText.slice(textCursor, sliceEnd).trim();
      textCursor = sliceEnd;
      if (piece) {
        blocks.push(withPreservedPhaseTextSignature(params.sourceBlock, piece));
      }
      continue;
    }
    const nextMatchedIndex = textIndices.find(
      (candidate) => candidate > index && matches.has(candidate),
    );
    const hasFollowingMedia = entries
      .slice(index + 1)
      .some((candidate) => candidate.kind === "media");
    const hasFollowingText = textIndices.some((candidate) => candidate > index);
    const sliceEnd =
      nextMatchedIndex !== undefined
        ? matches.get(nextMatchedIndex)!.start
        : hasFollowingMedia && (!explicitSuffix || hasFollowingText)
          ? findUnmatchedHeadingSliceEnd(editedText, textCursor, entry.anchor)
          : editedText.length;
    const piece = editedText.slice(textCursor, sliceEnd).trim();
    textCursor = sliceEnd;
    if (piece) {
      blocks.push(withPreservedPhaseTextSignature(params.sourceBlock, piece));
    }
  }
  if (textCursor < editedText.length) {
    const trailing = editedText.slice(textCursor).trim();
    if (trailing) {
      blocks.push(withPreservedPhaseTextSignature(params.sourceBlock, trailing));
    }
  }
  if (explicitSuffix) {
    const trailingSuffix = explicitSuffix.trim();
    if (trailingSuffix) {
      if (!endedWithMedia) {
        const lastBlock = blocks.at(-1);
        if (
          lastBlock &&
          isAssistantTextContentBlockType(lastBlock.type) &&
          typeof lastBlock.text === "string"
        ) {
          lastBlock.text = `${lastBlock.text}${explicitSuffix}`;
          return { blocks, placedMedia };
        }
      }
      blocks.push(withPreservedPhaseTextSignature(params.sourceBlock, trailingSuffix));
    }
  }
  return { blocks, placedMedia };
}
