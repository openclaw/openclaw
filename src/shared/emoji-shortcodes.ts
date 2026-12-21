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

export function isPlainEmojiLiteralContext(value: string, start: number, caret: number): boolean {
  const trimmedStart = value.trimStart();
  if (trimmedStart.startsWith("/") || trimmedStart.startsWith("!")) {
    return true;
  }
  const draft = value.slice(0, caret);
  const lines = draft.split("\n");
  let fenceChar = "";
  let fenceLength = 0;
  let previousWasBlankOrCode = true;
  let paragraphStartLine = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const isLast = index === lines.length - 1;
    if (fenceChar) {
      if (!isLast) {
        const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line);
        if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLength) {
          fenceChar = "";
          fenceLength = 0;
          previousWasBlankOrCode = true;
          paragraphStartLine = index + 1;
        }
      }
      continue;
    }
    const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (openMatch && (openMatch[1]![0] !== "`" || !openMatch[2]!.includes("`"))) {
      if (isLast) {
        return true;
      }
      fenceChar = openMatch[1]![0]!;
      fenceLength = openMatch[1]!.length;
      paragraphStartLine = index + 1;
      continue;
    }
    const isIndentedCode: boolean = /^(?: {4}|\t)/u.test(line) && previousWasBlankOrCode;
    if (isLast && isIndentedCode) {
      return true;
    }
    const isBlank = line.trim().length === 0;
    previousWasBlankOrCode = isBlank || isIndentedCode;
    if (isBlank || isIndentedCode) {
      paragraphStartLine = index + 1;
    }
  }
  if (fenceChar) {
    return true;
  }
  const activeParagraph = lines.slice(paragraphStartLine).join("\n");
  return isInlineEmojiLiteralContext(activeParagraph, caret - start);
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
