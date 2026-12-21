import type { AutocompleteItem, AutocompleteSuggestions } from "@earendil-works/pi-tui";
import {
  EmojiTargetResolver,
  emojiForShortcode,
  suggestRankedEmoji,
  type EmojiTarget,
} from "../shared/emoji-shortcodes.js";

export const TUI_EMOJI_MIN_AUTO_QUERY_LENGTH = 2;
const TUI_EMOJI_MAX_SUGGESTIONS = 12;

export type TuiEmojiLineTarget = {
  target: EmojiTarget;
  lineStart: number;
  lineEnd: number;
  caret: number;
};

export type TuiClosingEmojiReplacement = {
  emoji: string;
  tokenLength: number;
};

function linesCursorToOffset(lines: readonly string[], cursorLine: number, cursorCol: number) {
  let lineStartOffset = 0;
  for (let index = 0; index < cursorLine; index += 1) {
    lineStartOffset += (lines[index]?.length ?? 0) + 1;
  }
  const currentLine = lines[cursorLine] ?? "";
  const clampedCol = Math.max(0, Math.min(cursorCol, currentLine.length));
  return {
    text: lines.join("\n"),
    caret: lineStartOffset + clampedCol,
    lineStartOffset,
  };
}

export function findTuiEmojiTarget(
  resolver: EmojiTargetResolver,
  lines: readonly string[],
  cursorLine: number,
  cursorCol: number,
): TuiEmojiLineTarget | null {
  const { text, caret, lineStartOffset } = linesCursorToOffset(lines, cursorLine, cursorCol);
  const target = resolver.find(text, caret);
  if (!target) {
    return null;
  }
  const lineStart = target.start - lineStartOffset;
  const lineEnd = target.end - lineStartOffset;
  const lineLength = (lines[cursorLine] ?? "").length;
  if (lineStart < 0 || lineEnd < lineStart || lineEnd > lineLength) {
    return null;
  }
  return { target, lineStart, lineEnd, caret };
}

export function createTuiEmojiResolver(): EmojiTargetResolver {
  return new EmojiTargetResolver({ allowSegmentMatch: true });
}

export function getTuiEmojiSuggestions(
  resolver: EmojiTargetResolver,
  lines: readonly string[],
  cursorLine: number,
  cursorCol: number,
  options: { force?: boolean } = {},
): AutocompleteSuggestions | null {
  const resolved = findTuiEmojiTarget(resolver, lines, cursorLine, cursorCol);
  if (!resolved) {
    return null;
  }
  if (!options.force && resolved.target.query.length < TUI_EMOJI_MIN_AUTO_QUERY_LENGTH) {
    return null;
  }
  const names = suggestRankedEmoji(resolved.target.query, TUI_EMOJI_MAX_SUGGESTIONS);
  const items: AutocompleteItem[] = [];
  for (const name of names) {
    const emoji = emojiForShortcode(name);
    if (!emoji) {
      continue;
    }
    items.push({
      value: emoji,
      label: `${emoji} :${name}:`,
    });
  }
  if (items.length === 0) {
    return null;
  }
  return {
    prefix: `:${resolved.target.query}`,
    items,
  };
}

export function applyTuiEmojiCompletion(
  resolver: EmojiTargetResolver,
  lines: string[],
  cursorLine: number,
  cursorCol: number,
  emoji: string,
  prefix: string,
): { lines: string[]; cursorLine: number; cursorCol: number } {
  const currentLine = lines[cursorLine] ?? "";
  const resolved = findTuiEmojiTarget(resolver, lines, cursorLine, cursorCol);
  const replaceStart = resolved ? resolved.lineStart : Math.max(0, cursorCol - prefix.length);
  const replaceEnd = resolved ? resolved.lineEnd : cursorCol;
  const nextLines = [...lines];
  nextLines[cursorLine] =
    currentLine.slice(0, replaceStart) + emoji + currentLine.slice(replaceEnd);
  return {
    lines: nextLines,
    cursorLine,
    cursorCol: replaceStart + emoji.length,
  };
}

export function resolveTuiClosingEmojiShortcode(
  resolver: EmojiTargetResolver,
  lines: readonly string[],
  cursorLine: number,
  cursorCol: number,
): TuiClosingEmojiReplacement | null {
  const resolved = findTuiEmojiTarget(resolver, lines, cursorLine, cursorCol);
  if (!resolved || resolved.target.end !== resolved.caret) {
    return null;
  }
  const emoji = emojiForShortcode(resolved.target.query);
  if (!emoji) {
    return null;
  }
  return {
    emoji,
    tokenLength: resolved.target.end - resolved.target.start,
  };
}
