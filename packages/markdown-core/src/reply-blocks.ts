import {
  consumeJsonish,
  stripTraceLinesBeforeDelivery,
  toolArgumentsStart,
} from "./assistant-text-transforms.js";
import { buildCodeSpanIndex } from "./code-spans.js";
import { stripBlockToolResults, toolResultSpans } from "./downgraded-tool-call-text.js";
import {
  isMarkdownFenceOpener,
  scanFenceSpans,
  startsCompleteFence,
  type FenceScanState,
} from "./fences.js";
import { findFinalTagMatches } from "./final-tags.js";
import { createInlineReplyTagReader, matchDeliveryAudioDirectiveEnd } from "./inline-reply-tags.js";
import { findMarkdownCodeRegions } from "./markdown-code-regions.js";
import { parseReasoningTagAt } from "./reasoning-tag-syntax.js";
import { isSilentReplyText } from "./reply-tokens.js";
import { parseToolCallTagAt, TOOL_CALL_QUICK_RE } from "./tool-call-xml-transform.js";
import { parseXmlTagAt } from "./xml-tag-at.js";

function isPotentialTrailingFinalTagFragment(fragment: string): boolean {
  if (!fragment.startsWith("<") || fragment.includes(">")) {
    return false;
  }
  const body = fragment.toLowerCase().slice(1).trimStart().replace(/^\//, "").trimStart();
  if (!body) {
    return true;
  }
  const namePart = body.split(/[\s/>]/, 1)[0] ?? "";
  if (!namePart) {
    return true;
  }
  return "final".startsWith(namePart);
}

export function splitTrailingBlockTagFragment(
  text: string,
  isInsideCodeSpan: (index: number) => boolean,
): { text: string; pendingTagFragment?: string } {
  for (let cursor = 0; cursor < text.length;) {
    const start = text.indexOf("<", cursor);
    if (start === -1) {
      break;
    }
    cursor = start + 1;
    if (isInsideCodeSpan(start)) {
      continue;
    }
    const parsed = parseReasoningTagAt(text, start, false);
    if (parsed.kind === "pending") {
      return { text: text.slice(0, start), pendingTagFragment: text.slice(start) };
    }
    if (parsed.kind === "tag") {
      cursor = start + parsed.tag.text.length;
    }
  }
  const fragmentStart = text.lastIndexOf("<");
  if (fragmentStart === -1 || isInsideCodeSpan(fragmentStart)) {
    return { text };
  }
  const fragment = text.slice(fragmentStart);
  if (!isPotentialTrailingFinalTagFragment(fragment)) {
    return { text };
  }
  return {
    text: text.slice(0, fragmentStart),
    pendingTagFragment: fragment,
  };
}

export function splitTrailingFenceFragment(
  text: string,
  startsAtLineStart: boolean,
): { text: string; pendingFenceFragment?: string } {
  const lineStart = text.lastIndexOf("\n") + 1;
  const line = text.slice(lineStart);
  if ((!startsAtLineStart && lineStart === 0) || !/^(?: {0,3})(?:`+|~+)$/.test(line)) {
    return { text };
  }
  return {
    text: text.slice(0, lineStart),
    pendingFenceFragment: line,
  };
}

type ReplyBlockState = {
  pendingTagFragment?: string;
  pendingFenceFragment?: string;
  fence?: FenceScanState;
};

const SPLIT_FENCE_LABEL = /^[a-z][a-z0-9+#._-]*$/i;

export function replyBlockSeparator(
  state: ReplyBlockState,
  next: string,
  remaining?: (width?: number) => string,
): string {
  if (state.pendingTagFragment) {
    return "";
  }
  if (!state.pendingFenceFragment) {
    return "\n";
  }
  const open = state.fence?.open;
  const line = next.split("\n", 1)[0] ?? "";
  if (!open) {
    if (!isMarkdownFenceOpener(state.pendingFenceFragment) || !line.trim()) {
      return "";
    }
    if (line.startsWith(state.pendingFenceFragment.trimStart().charAt(0))) {
      return startsCompleteFence(state.pendingFenceFragment + (remaining?.() ?? next)) ? "" : "\n";
    }
    const body = next.split("\n", 2)[1];
    return SPLIT_FENCE_LABEL.test(line.trimEnd()) && body?.trim() && !isMarkdownFenceOpener(body)
      ? ""
      : "\n";
  }
  if (
    !state.pendingFenceFragment.trimStart().startsWith(open.markerChar) ||
    !next.startsWith(open.markerChar)
  ) {
    return "\n";
  }
  if (scanFenceSpans(state.pendingFenceFragment + line, state.fence).state.open) {
    if (!remaining || next !== line || !/^(?:`+|~+)$/.test(line)) {
      return "\n";
    }
    const rest = remaining(open.markerLen).split("\n", 1)[0] ?? "";
    return scanFenceSpans(state.pendingFenceFragment + rest, state.fence).state.open ? "\n" : "";
  }
  if (scanFenceSpans(state.pendingFenceFragment, state.fence).state.open) {
    return "";
  }
  return isMarkdownFenceOpener(line) && startsCompleteFence(remaining?.() ?? next) ? "\n" : "";
}

export function joinFenceLookahead(blocks: readonly string[], activeWidth?: number): string {
  const width = activeWidth ?? blocks[0]?.match(/^ {0,3}(`{3,}|~{3,})/)?.[1]?.length ?? 3;
  let text = "";
  for (const block of blocks) {
    const pending = splitTrailingFenceFragment(text, true).pendingFenceFragment?.trim();
    const continued = pending && pending.length < width && block.startsWith(pending.charAt(0));
    text += (text && !continued ? "\n" : "") + block;
  }
  return text;
}

function replyBlockSeparators(
  source: readonly string[],
  remainingFromLast?: () => string,
  startsItem?: (index: number) => boolean,
): readonly string[] {
  const separators: string[] = [];
  let pendingTagFragment: string | undefined;
  let pendingFenceFragment: string | undefined;
  let code: ReturnType<typeof buildCodeSpanIndex> | undefined;
  for (const [index, block] of source.entries()) {
    const state = {
      pendingTagFragment,
      pendingFenceFragment,
      fence: code?.fenceState,
    };
    const separator =
      (pendingFenceFragment || pendingTagFragment) && startsItem?.(index)
        ? "\n"
        : index > 0
          ? replyBlockSeparator(state, block, (width) =>
              remainingFromLast
                ? joinFenceLookahead([...source.slice(index, -1), remainingFromLast()], width)
                : joinFenceLookahead(source.slice(index), width),
            )
          : "";
    separators.push(separator);
    if (index === source.length - 1) {
      break;
    }
    const input = (pendingFenceFragment ?? "") + (pendingTagFragment ?? "") + separator + block;
    const fence = splitTrailingFenceFragment(input, code?.fenceState.atLineStart ?? true);
    pendingFenceFragment = fence.pendingFenceFragment;
    const spans = buildCodeSpanIndex(fence.text, code?.inlineState, code?.fenceState);
    const tag = splitTrailingBlockTagFragment(fence.text, spans.isInside);
    pendingTagFragment = tag.pendingTagFragment;
    code = pendingTagFragment
      ? buildCodeSpanIndex(tag.text, code?.inlineState, code?.fenceState)
      : spans;
  }
  return controlSeparators(source, separators, startsItem);
}

function controlSeparators(
  parts: readonly string[],
  separators: readonly string[],
  startsItem?: (index: number) => boolean,
): readonly string[] {
  if (parts.length < 2 || !parts.some((part) => /[<[]/.test(part))) {
    return separators;
  }
  const text = parts.join("");
  const reply = createInlineReplyTagReader(text);
  let code: ReturnType<typeof buildCodeSpanIndex> | undefined;
  let adjusted: string[] | undefined;
  let index = 0;
  let boundary = parts[0]?.length ?? 0;
  let padding = 0;
  for (const match of text.matchAll(
    /<|\[\[|\[\s*\/?\s*TOOL_(?:CALL|RESULT)\s*\]|\[Tool Call:[^\]]*\]/gi,
  )) {
    const start = match.index;
    let end: number | undefined;
    if (match[0] === "<") {
      const tag = parseXmlTagAt(text, start);
      if (
        !tag ||
        tag.isTruncated ||
        !TOOL_CALL_QUICK_RE.test(text.slice(start, tag.contentStart))
      ) {
        continue;
      }
      end = tag.end;
      if (!tag.isClose && !tag.isSelfClosing && /^\s*[{[]/.test(text.slice(end))) {
        end = consumeJsonish(text, end) ?? end;
      }
    } else if (match[0] === "[[") {
      end = matchDeliveryAudioDirectiveEnd(text, start) ?? reply(start)?.end;
    } else {
      end = start + match[0].length;
      if (/^\[Tool Call:/i.test(match[0])) {
        end = toolArgumentsStart(text, end) ?? end;
      }
      if (!match[0].includes("/") && /^\s*[{[]/.test(text.slice(end))) {
        end = consumeJsonish(text, end) ?? end;
      }
    }
    if (end === undefined) {
      continue;
    }
    while (boundary <= start && index + 1 < parts.length) {
      index++;
      padding += separators[index]?.length ?? 0;
      boundary += parts[index]?.length ?? 0;
    }
    if (boundary >= end) {
      continue;
    }
    code ??= buildCodeSpanIndex(parts.map((part, i) => (separators[i] ?? "") + part).join(""));
    if (code.isInside(start + padding)) {
      continue;
    }
    adjusted ??= separators.slice();
    while (boundary < end && index + 1 < parts.length) {
      index++;
      padding += separators[index]?.length ?? 0;
      if (!startsItem?.(index)) {
        adjusted[index] = "";
      }
      boundary += parts[index]?.length ?? 0;
    }
  }
  return adjusted ?? separators;
}

function separateFinalFence(
  parts: readonly string[],
  separators: readonly string[],
): readonly string[] {
  if (!parts.some((part) => part.includes("<")) || !parts.some((part) => /[`~]/.test(part))) {
    return parts;
  }
  const text = parts.map((part, index) => (separators[index] ?? "") + part).join("");
  if (!text.includes(">~~~") && !text.includes(">```")) {
    return parts;
  }
  const breaks: number[] = [];
  const results = toolResultSpans(text);
  let cursor = 0;
  let code: ReturnType<typeof buildCodeSpanIndex> | undefined;
  for (const tag of findFinalTagMatches(text)) {
    const end = tag.index + tag.text.length;
    if (
      tag.isClose ||
      tag.isSelfClosing ||
      results.some((range) => tag.index >= range.start && tag.index < range.end) ||
      (!text.startsWith("~~~", end) && !text.startsWith("```", end))
    ) {
      continue;
    }
    code = buildCodeSpanIndex(text.slice(cursor, end), code?.inlineState, code?.fenceState);
    if (!code.isInside(tag.index - cursor)) {
      breaks.push(end);
      code = buildCodeSpanIndex("\n", code.inlineState, code.fenceState);
    }
    cursor = end;
  }
  if (!breaks.length) {
    return parts;
  }
  let offset = 0;
  let next = 0;
  return parts.map((part, index) => {
    const start = offset + (separators[index]?.length ?? 0);
    offset = start + part.length;
    let result = "";
    let from = 0;
    for (let pos = breaks[next]; pos !== undefined && pos < offset; pos = breaks[++next]) {
      const at = pos - start;
      result += part.slice(from, at) + "\n";
      from = at;
    }
    return result + part.slice(from);
  });
}

export function assembleReplyBlocks(
  parts: readonly string[],
  remainingFromLast?: () => string,
  startsItem?: (index: number) => boolean,
): readonly string[] {
  let separators = replyBlockSeparators(parts, remainingFromLast, startsItem);
  const source = separateFinalFence(parts, separators);
  if (source !== parts) {
    separators = replyBlockSeparators(source, remainingFromLast, startsItem);
  }
  const blocks = source.some((part) => part.includes("["))
    ? stripBlockToolResults(source, separators, startsItem)
    : source;
  if (blocks !== source) {
    separators = replyBlockSeparators(blocks, remainingFromLast, startsItem);
  }
  return mergeReplyFragments(blocks, separators, startsItem);
}

export function assembleReplyFences(
  parts: readonly string[],
  startsItem?: (index: number) => boolean,
  source: "snapshot" | "history" = "snapshot",
): readonly string[] {
  if (parts.length < 2 || !parts.some((part) => /[`~]$/.test(part))) {
    return preserveItemBoundaries(parts, startsItem);
  }
  const separators = replyBlockSeparators(parts, undefined, startsItem).map((separator, index) => {
    const previous = parts[index - 1] ?? "";
    if (source === "history") {
      const marker = splitTrailingFenceFragment(previous, true).pendingFenceFragment?.trim();
      return marker && marker.length < 3 && parts[index]?.startsWith(marker.charAt(0))
        ? separator
        : "\n";
    }
    return /[`~]$/.test(previous) ? separator : "\n";
  });
  return mergeReplyFragments(parts, separators, startsItem);
}

function preserveItemBoundaries(parts: readonly string[], startsItem?: (index: number) => boolean) {
  if (!startsItem || !parts.some((part) => /[:=<]/.test(part))) {
    return parts;
  }
  let filtered: string[] | undefined;
  let first = 0;
  let offset = 0;
  let regions: ReturnType<typeof findMarkdownCodeRegions> | undefined;
  for (let end = 1; end <= parts.length; end++) {
    if (!startsItem(end)) {
      continue;
    }
    const source = parts.slice(first, end).filter(Boolean).join("\n");
    regions ??= findMarkdownCodeRegions(parts.filter(Boolean).join("\n"));
    const carried = regions.find((region) => region.start < offset && region.end > offset);
    const prefix = carried ? source.slice(0, carried.end - offset) : "";
    const body = source.slice(prefix.length);
    let visible = stripTraceLinesBeforeDelivery(body, true);
    const trimmed = visible.trimEnd();
    const lineStart = trimmed.lastIndexOf("\n") + 1;
    const line = trimmed.slice(lineStart).trimStart();
    const tag = line.startsWith("<") ? parseToolCallTagAt(line, 0) : null;
    if (
      tag &&
      !tag.isClose &&
      !tag.isTruncated &&
      tag.end === line.length &&
      !buildCodeSpanIndex(visible).isInside(lineStart)
    ) {
      visible = visible.slice(0, lineStart);
    }
    if (body !== visible) {
      filtered ??= parts.slice();
      filtered.fill("", first, end);
      filtered[first] = (prefix + visible).replace(/\r?\n$/, "");
    }
    offset += source ? source.length + 1 : 0;
    first = end;
  }
  return filtered ?? parts;
}

function mergeReplyFragments(
  blocks: readonly string[],
  separators: readonly string[],
  startsItem?: (index: number) => boolean,
): readonly string[] {
  let assembled: string[] | undefined;
  let owner = 0;
  for (let index = 1; index < blocks.length; index++) {
    if (separators[index]) {
      owner = index;
      continue;
    }
    assembled ??= blocks.slice();
    assembled[owner] = (assembled[owner] ?? "") + (blocks[index] ?? "");
    assembled[index] = "";
  }
  return preserveItemBoundaries(assembled ?? blocks, startsItem);
}

export function startsReplyItem<T>(
  blocks: readonly T[],
  index: number,
  itemId: (block: T) => string | undefined,
): boolean {
  const left = blocks[index - 1];
  const right = blocks[index];
  if (left === undefined || right === undefined) {
    return false;
  }
  const previous = itemId(left);
  const current = itemId(right);
  return Boolean(previous && current && previous !== current);
}

export function joinSelectedReplyBlocks<T>(
  content: readonly unknown[],
  selected: readonly T[],
  text: (block: T) => string,
  itemId: (block: T) => string | undefined,
  enforceFinalTag = false,
) {
  const groups: string[] = [];
  let parts: string[] = [];
  let index = 0;
  const joinGroup = () => {
    const startsItem = (at: number) => startsReplyItem(selected, index - parts.length + at, itemId);
    if (parts.length > 1 && !parts.some((_, at) => at > 0 && startsItem(at))) {
      const joined = parts.join("");
      if (isSilentReplyText(joined)) {
        return joined;
      }
    }
    return joinReplyBlocks(parts, undefined, startsItem);
  };
  const flush = () => {
    const group = joinGroup();
    groups.push(
      enforceFinalTag && index < selected.length && group.includes("<")
        ? splitTrailingBlockTagFragment(group, buildCodeSpanIndex(group).isInside).text
        : group,
    );
    parts = [];
  };
  for (const block of content) {
    const next = selected[index];
    if (
      parts.length &&
      (next !== block || (enforceFinalTag && startsReplyItem(selected, index, itemId)))
    ) {
      flush();
    }
    if (next !== undefined && next === block) {
      parts.push(text(next));
      index++;
    }
  }
  if (parts.length) {
    flush();
  }
  return groups.filter(Boolean).join("\n");
}

export function joinReplyBlocks(
  blocks: readonly string[],
  remainingFromLast?: () => string,
  startsItem?: (index: number) => boolean,
): string {
  return assembleReplyBlocks(blocks, remainingFromLast, startsItem).filter(Boolean).join("\n");
}
