import emojiDefinitions from "markdown-it-emoji/lib/data/full.mjs";

export type EmojiTarget = { start: number; end: number; query: string };

export type EmojiLiteralContextCheck = (value: string, start: number, caret: number) => boolean;

export type EmojiTargetResolverOptions = {
  allowSegmentMatch?: boolean;
  isLiteralContext?: EmojiLiteralContextCheck;
};

const emojiNames = Object.keys(emojiDefinitions).toSorted();
const maxShortcodeLength = emojiNames.reduce((longest, name) => Math.max(longest, name.length), 0);

function emojiPrefixIndex(query: string): number {
  let lower = 0;
  let upper = emojiNames.length;
  while (lower < upper) {
    const middle = (lower + upper) >>> 1;
    if (emojiNames[middle]! < query) {
      lower = middle + 1;
    } else {
      upper = middle;
    }
  }
  return lower;
}

function isSegmentMatch(name: string, query: string): boolean {
  return name.includes(`_${query}`) || name.includes(`-${query}`);
}

function hasEmojiMatch(query: string, allowSegmentMatch: boolean): boolean {
  if (emojiNames[emojiPrefixIndex(query)]?.startsWith(query)) {
    return true;
  }
  if (!allowSegmentMatch) {
    return false;
  }
  for (const name of emojiNames) {
    if (isSegmentMatch(name, query)) {
      return true;
    }
  }
  return false;
}

export function isInlineEmojiLiteralContext(
  inline: string,
  tokenLengthBeforeCaret: number,
): boolean {
  let ticks = 0;
  let labels = 0;
  let destination = 0;
  let quote = "";
  let angleDestination = false;
  let tag = false;
  let autolink = false;
  let literalEnd = 0;
  for (let index = 0; index < inline.length;) {
    const character = inline[index++];
    if (ticks) {
      if (character !== "`") {
        continue;
      }
      let length = 1;
      while (inline[index] === "`") {
        length += 1;
        index += 1;
      }
      if (ticks === length) {
        ticks = 0;
        literalEnd = index;
      }
      continue;
    }
    if (tag) {
      if (autolink) {
        if (character === ">") {
          tag = false;
          literalEnd = index;
        }
      } else if (quote) {
        if (character === quote) {
          quote = "";
        }
      } else if (character === '"' || character === "'") {
        quote = character;
      } else if (character === ">") {
        tag = false;
        literalEnd = index;
      }
      continue;
    }
    if (character === "\\") {
      index += 1;
      continue;
    }
    if (destination) {
      if (angleDestination) {
        if (character === ">") {
          angleDestination = false;
        }
      } else if (quote) {
        if (character === quote) {
          quote = "";
        }
      } else if ((character === '"' || character === "'") && /\s/u.test(inline[index - 2] ?? "")) {
        quote = character;
      } else if (character === "<" && inline[index - 2] === "(") {
        angleDestination = true;
      } else if (character === "(") {
        destination += 1;
      } else if (character === ")" && --destination === 0) {
        literalEnd = index;
      }
      continue;
    }
    if (character === "`") {
      ticks = 1;
      while (inline[index] === "`") {
        ticks += 1;
        index += 1;
      }
    } else if (character === "[") {
      labels += 1;
    } else if (character === "]" && labels > 0) {
      labels -= 1;
      if (inline[index] === "(") {
        destination = 1;
        index += 1;
      }
    } else if (character === "<") {
      const rest = inline.slice(index);
      autolink = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(rest) || /^[^\s<>]*@/u.test(rest);
      tag = autolink || /^[a-zA-Z!?/]/u.test(rest);
    }
  }
  if (ticks || destination || tag) {
    return true;
  }
  const end = inline.length - tokenLengthBeforeCaret;
  let begin = end;
  const whitespace = /\s/u;
  while (begin > literalEnd && !whitespace.test(inline[begin - 1]!)) {
    begin -= 1;
  }
  const tail = inline.slice(begin, end);
  if (tail.toLowerCase().includes("www.") || /[/?#]/u.test(tail)) {
    return true;
  }
  let scheme = false;
  for (let index = 0; index < tail.length; index += 1) {
    const code = tail.charCodeAt(index);
    if (code === 58 && scheme && index + 1 < tail.length) {
      return true;
    }
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
      scheme = true;
    } else if (
      !(scheme && ((code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46))
    ) {
      scheme = false;
    }
  }
  return false;
}

function leadingIndentWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    if (ch === " ") {
      width += 1;
    } else if (ch === "\t") {
      width += 4 - (width % 4);
    } else {
      break;
    }
  }
  return width;
}

function stripLeadingIndentColumns(text: string, columns: number): string {
  let remaining = columns;
  let index = 0;
  while (index < text.length && remaining > 0) {
    const ch = text[index];
    if (ch === " ") {
      remaining -= 1;
      index += 1;
    } else if (ch === "\t") {
      const tabWidth = 4 - ((columns - remaining) % 4);
      if (tabWidth <= remaining) {
        remaining -= tabWidth;
        index += 1;
      } else {
        return " ".repeat(tabWidth - remaining) + text.slice(index + 1);
      }
    } else {
      break;
    }
  }
  return text.slice(index);
}

type StrippedContainerLine = {
  quoteDepth: number;
  content: string;
  listIndents: number[];
  startsListIndentedCode: boolean;
  startsNewContainerBlock: boolean;
};

function stripMarkdownContainers(
  rawLine: string,
  activeListIndents: readonly number[],
): StrippedContainerLine {
  let rest = rawLine;
  let quoteDepth = 0;
  while (true) {
    const quoteMatch = /^ {0,3}> ?/u.exec(rest);
    if (!quoteMatch) {
      break;
    }
    quoteDepth += 1;
    rest = rest.slice(quoteMatch[0].length);
  }

  const nextListIndents: number[] = [];
  for (const requiredIndent of activeListIndents) {
    if (rest.trim().length === 0) {
      nextListIndents.push(requiredIndent);
      continue;
    }
    if (leadingIndentWidth(rest) >= requiredIndent) {
      rest = stripLeadingIndentColumns(rest, requiredIndent);
      nextListIndents.push(requiredIndent);
    } else {
      break;
    }
  }

  let startsListIndentedCode = false;
  let startsNewContainerBlock = false;
  while (true) {
    const quoteMatch = /^ {0,3}> ?/u.exec(rest);
    if (quoteMatch) {
      quoteDepth += 1;
      rest = rest.slice(quoteMatch[0].length);
      continue;
    }
    const listMatch = /^( {0,3})([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*)|$)/u.exec(rest);
    if (!listMatch) {
      break;
    }
    const markerIndent = listMatch[1]!.length;
    const markerLength = listMatch[2]!.length;
    const whitespace = listMatch[3] ?? "";
    const afterWhitespace = listMatch[4] ?? "";
    startsNewContainerBlock = true;
    if (afterWhitespace.length === 0) {
      nextListIndents.push(markerIndent + markerLength + 1);
      rest = "";
      break;
    }
    const wsWidth = leadingIndentWidth(whitespace);
    if (wsWidth >= 5) {
      nextListIndents.push(markerIndent + markerLength + 1);
      rest = stripLeadingIndentColumns(whitespace, 1) + afterWhitespace;
      startsListIndentedCode = true;
      break;
    }
    nextListIndents.push(markerIndent + markerLength + wsWidth);
    rest = afterWhitespace;
  }

  return {
    quoteDepth,
    content: rest,
    listIndents: nextListIndents,
    startsListIndentedCode,
    startsNewContainerBlock,
  };
}

export function isPlainEmojiLiteralContext(value: string, start: number, caret: number): boolean {
  const trimmedStart = value.trimStart();
  if (trimmedStart.startsWith("/") || trimmedStart.startsWith("!")) {
    return true;
  }
  const draft = value.slice(0, caret);
  const rawLines = draft.split("\n");
  let fenceChar = "";
  let fenceLength = 0;
  let fenceQuoteDepth = 0;
  let fenceListDepth = 0;
  let previousQuoteDepth = 0;
  let activeListIndents: number[] = [];
  let previousWasBlankOrCode = true;
  const paragraphLines: string[] = [];

  for (let index = 0; index < rawLines.length; index += 1) {
    const rawLine = rawLines[index] ?? "";
    const isLast = index === rawLines.length - 1;
    const stripped = stripMarkdownContainers(rawLine, index === 0 ? [] : activeListIndents);
    const { quoteDepth, content, startsListIndentedCode, startsNewContainerBlock } = stripped;
    if (quoteDepth !== previousQuoteDepth) {
      activeListIndents = stripped.listIndents;
      previousWasBlankOrCode = true;
      paragraphLines.length = 0;
    } else {
      activeListIndents = stripped.listIndents;
    }
    previousQuoteDepth = quoteDepth;

    if (fenceChar) {
      if (quoteDepth < fenceQuoteDepth || activeListIndents.length < fenceListDepth) {
        fenceChar = "";
        fenceLength = 0;
        previousWasBlankOrCode = true;
        paragraphLines.length = 0;
      } else {
        if (!isLast) {
          const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(content);
          if (
            closeMatch &&
            closeMatch[1]![0] === fenceChar &&
            closeMatch[1]!.length >= fenceLength
          ) {
            fenceChar = "";
            fenceLength = 0;
            previousWasBlankOrCode = true;
            paragraphLines.length = 0;
          }
        }
        continue;
      }
    }

    if (startsNewContainerBlock) {
      previousWasBlankOrCode = true;
      paragraphLines.length = 0;
    }

    if (startsListIndentedCode) {
      if (isLast) {
        return true;
      }
      previousWasBlankOrCode = true;
      paragraphLines.length = 0;
      continue;
    }

    const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(content);
    if (openMatch && (openMatch[1]![0] !== "`" || !openMatch[2]!.includes("`"))) {
      if (isLast) {
        return true;
      }
      fenceChar = openMatch[1]![0]!;
      fenceLength = openMatch[1]!.length;
      fenceQuoteDepth = quoteDepth;
      fenceListDepth = activeListIndents.length;
      paragraphLines.length = 0;
      continue;
    }

    const isIndentedCode: boolean = /^(?: {4}|\t)/u.test(content) && previousWasBlankOrCode;
    if (isLast && isIndentedCode) {
      return true;
    }
    const isBlank = content.trim().length === 0;
    previousWasBlankOrCode = isBlank || isIndentedCode;
    if (isBlank || isIndentedCode) {
      paragraphLines.length = 0;
    } else {
      paragraphLines.push(content);
    }
  }
  if (fenceChar) {
    return true;
  }
  return isInlineEmojiLiteralContext(paragraphLines.join("\n"), caret - start);
}

export class EmojiTargetResolver {
  private readonly allowSegmentMatch: boolean;
  private readonly literalContextCheck: EmojiLiteralContextCheck;
  private context: { prefix: string; literal: boolean } | null = null;
  private snapshot: { value: string; caret: number; target: EmojiTarget | null } | null = null;

  constructor(options: EmojiTargetResolverOptions = {}) {
    this.allowSegmentMatch = options.allowSegmentMatch ?? false;
    this.literalContextCheck = options.isLiteralContext ?? isPlainEmojiLiteralContext;
  }

  reset() {
    this.context = null;
    this.snapshot = null;
  }

  find(value: string, caret: number): EmojiTarget | null {
    if (this.snapshot?.value === value && this.snapshot.caret === caret) {
      return this.snapshot.target;
    }
    const target = this.resolve(value, caret);
    this.snapshot = { value, caret, target };
    return target;
  }

  private resolve(value: string, caret: number): EmojiTarget | null {
    const before = value.slice(Math.max(0, caret - maxShortcodeLength - 1), caret);
    const match = /:([a-z0-9_+-]+)$/u.exec(before);
    if (!match || !hasEmojiMatch(match[1]!, this.allowSegmentMatch)) {
      this.context = null;
      return null;
    }
    const start = caret - match[0].length;
    if (/[\p{L}\p{N}_/:\\]$/u.test(value.slice(Math.max(0, start - 2), start))) {
      return null;
    }
    let end = caret;
    while (end - start <= maxShortcodeLength && /[a-z0-9_+-]/u.test(value[end] ?? "")) {
      end += 1;
    }
    if (/[a-z0-9_+-]/u.test(value[end] ?? "")) {
      return null;
    }
    if (value[end] === ":") {
      end += 1;
    }
    const prefix = value.slice(0, start);
    if (this.context?.prefix !== prefix) {
      this.context = { prefix, literal: this.literalContextCheck(value, start, caret) };
    }
    if (this.context.literal) {
      return null;
    }
    return { start, end, query: match[1]! };
  }
}

export function emojiForShortcode(name: string): string | undefined {
  return Object.hasOwn(emojiDefinitions, name) ? emojiDefinitions[name] : undefined;
}

export function suggestEmoji(query: string, limit = 12): string[] {
  const names: string[] = [];
  for (
    let index = emojiPrefixIndex(query);
    index < emojiNames.length && names.length < limit;
    index += 1
  ) {
    const name = emojiNames[index]!;
    if (!name.startsWith(query)) {
      break;
    }
    names.push(name);
  }
  return names;
}

function compareByLengthThenAlpha(left: string, right: string): number {
  return left.length - right.length || (left < right ? -1 : left > right ? 1 : 0);
}

export function suggestRankedEmoji(query: string, limit = 12): string[] {
  const prefixMatches: string[] = [];
  for (let index = emojiPrefixIndex(query); index < emojiNames.length; index += 1) {
    const name = emojiNames[index]!;
    if (!name.startsWith(query)) {
      break;
    }
    prefixMatches.push(name);
  }
  prefixMatches.sort(compareByLengthThenAlpha);
  if (prefixMatches.length >= limit) {
    return prefixMatches.slice(0, limit);
  }
  const segmentMatches: string[] = [];
  for (const name of emojiNames) {
    if (!name.startsWith(query) && isSegmentMatch(name, query)) {
      segmentMatches.push(name);
    }
  }
  segmentMatches.sort(compareByLengthThenAlpha);
  return [...prefixMatches, ...segmentMatches].slice(0, limit);
}
