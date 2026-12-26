export type ReasoningTagTextDelta =
  | { kind: "text"; text: string; bufferedPrefixLength?: number }
  | { kind: "thinking"; text: string };

export const REASONING_TAG_NAMES = [
  "think",
  "thinking",
  "thought",
  "reasoning",
  "internal",
  "antthinking",
  "antml:think",
  "antml:thinking",
  "antml:thought",
  "antml:reasoning",
  "mm:think",
  "mm:thinking",
  "mm:thought",
  "mm:reasoning",
] as const;
const REASONING_TAG_NAME_SET = new Set<string>(REASONING_TAG_NAMES);

type ReasoningTagMatch = {
  index: number;
  text: string;
  isClose: boolean;
  isSelfClosing: boolean;
  isPrivate: boolean;
};

type ReasoningTagScan = {
  tags: ReasoningTagMatch[];
  pendingStart?: number;
};

export function scanReasoningTags(text: string, final = true): ReasoningTagScan {
  const tags: ReasoningTagMatch[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf("<", cursor);
    if (start === -1) {
      break;
    }
    const parsed = parseReasoningTagAt(text, start, final);
    if (parsed.kind === "tag") {
      tags.push(parsed.tag);
      cursor = parsed.tag.index + parsed.tag.text.length;
      continue;
    }
    if (parsed.kind === "pending") {
      return { tags, pendingStart: start };
    }
    cursor = parsed.next;
  }
  return { tags };
}

type ParsedReasoningTag =
  | { kind: "tag"; tag: ReasoningTagMatch }
  | { kind: "pending" }
  | { kind: "invalid"; next: number };

export function parseReasoningTagName(
  text: string,
  start: number,
):
  | { kind: "invalid" | "pending" }
  | { kind: "name"; end: number; isClose: boolean; isPrivate: boolean } {
  let cursor = skipTagWhitespace(text, start + 1);
  let isClose = false;
  if (text.charAt(cursor) === "/") {
    isClose = true;
    cursor = skipTagWhitespace(text, cursor + 1);
  }

  const nameStart = cursor;
  while (cursor < text.length && isTagNameCharacter(text.charCodeAt(cursor))) {
    cursor += 1;
  }
  const partialName = text.slice(nameStart, cursor).toLowerCase();
  if (!partialName) {
    return { kind: cursor === text.length ? "pending" : "invalid" };
  }
  if (!REASONING_TAG_NAME_SET.has(partialName)) {
    const canBecomeKnown = REASONING_TAG_NAMES.some((name) => name.startsWith(partialName));
    return { kind: cursor === text.length && canBecomeKnown ? "pending" : "invalid" };
  }
  if (cursor === text.length) {
    return { kind: "pending" };
  }
  const boundary = text.charAt(cursor);
  if (!isTagWhitespace(boundary) && boundary !== "/" && boundary !== ">") {
    return { kind: "invalid" };
  }
  return { kind: "name", end: cursor, isClose, isPrivate: partialName === "internal" };
}

export function parseReasoningTagAt(
  text: string,
  start: number,
  final: boolean,
): ParsedReasoningTag {
  const name = parseReasoningTagName(text, start);
  if (name.kind !== "name") {
    return name.kind === "pending" && !final ? { kind: "pending" } : invalidTag(text, start);
  }
  let quote: '"' | "'" | undefined;
  let lastSignificant = "";
  for (let cursor = name.end; cursor < text.length; cursor += 1) {
    const char = text.charAt(cursor);
    if (quote) {
      if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "<") {
      return invalidTag(text, start);
    }
    if (char === ">") {
      const end = cursor + 1;
      return {
        kind: "tag",
        tag: {
          index: start,
          text: text.slice(start, end),
          isClose: name.isClose,
          isSelfClosing: !name.isClose && lastSignificant === "/",
          isPrivate: name.isPrivate,
        },
      };
    }
    if (!isTagWhitespace(char)) {
      lastSignificant = char;
    }
  }
  return final ? invalidTag(text, start) : { kind: "pending" };
}

function invalidTag(text: string, start: number): ParsedReasoningTag {
  const nested = text.indexOf("<", start + 1);
  return { kind: "invalid", next: nested === -1 ? text.length : nested };
}

function skipTagWhitespace(text: string, start: number): number {
  let cursor = start;
  while (cursor < text.length && isTagWhitespace(text.charAt(cursor))) {
    cursor += 1;
  }
  return cursor;
}

function isTagWhitespace(char: string): boolean {
  return /\s/u.test(char);
}

function isTagNameCharacter(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x3a
  );
}

export function findNextLineEnding(text: string, start: number): number {
  const carriageReturn = text.indexOf("\r", start);
  const lineFeed = text.indexOf("\n", start);
  if (carriageReturn === -1) {
    return lineFeed;
  }
  return lineFeed === -1 ? carriageReturn : Math.min(carriageReturn, lineFeed);
}

export function isInsideCode(index: number, spans: Array<[number, number]>): boolean {
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const span = spans[middle];
    if (!span) {
      return false;
    }
    if (index < span[0]) {
      high = middle - 1;
    } else if (index >= span[1]) {
      low = middle + 1;
    } else {
      return true;
    }
  }
  return false;
}

export type ReductionState = {
  depth: number;
  visibleEver: boolean;
  pending?: {
    content: string;
    containsPrivate: boolean;
    openTag: string;
    protectedClose: boolean;
    visibleBefore: boolean;
  };
};

export type ReductionCheckpoint = {
  boundary: number;
  rawBefore: boolean;
  terminalLiteral: boolean;
  reset: boolean;
  lastReset: number;
  holdStart: number;
};

export function reduceReasoningText(
  text: string,
  codeSpans: Array<[number, number]>,
  state: ReductionState,
  options: {
    final: boolean;
    recoverUnclosed?: boolean;
    mode: "hide" | "visible" | "static-strict" | "static-preserve";
    scope: "all" | "leading";
    start?: number;
    bufferedBefore?: number;
    checkpoint?: ReductionCheckpoint;
  },
): ReasoningTagTextDelta[] {
  const output: ReasoningTagTextDelta[] = [];
  const checkpoint = options.checkpoint;
  let openStart: number | undefined;
  const emit = (kind: ReasoningTagTextDelta["kind"], value: string, offset?: number) => {
    if (!value) {
      return;
    }
    const previous = output.at(-1);
    const held =
      offset === undefined ? 0 : Math.min(value.length, (options.bufferedBefore ?? 0) - offset);
    if (previous?.kind === kind) {
      if (previous.kind === "text" && held > 0) {
        previous.bufferedPrefixLength = (previous.bufferedPrefixLength ?? 0) + held;
      }
      previous.text += value;
    } else if (kind === "text" && held > 0) {
      output.push({ kind, text: value, bufferedPrefixLength: held });
    } else {
      output.push({ kind, text: value });
    }
    if (kind === "text" && value.trim()) {
      state.visibleEver = true;
    }
  };
  const append = (value: string, offset: number) => {
    if (!value) {
      return;
    }
    if (state.depth > 0 && state.pending) {
      state.pending.content += value;
      state.pending.protectedClose ||= scanReasoningTags(value).tags.some((tag) => tag.isClose);
    } else {
      emit("text", value, offset);
    }
  };

  const start = options.start ?? 0;
  const scan = scanReasoningTags(text.slice(start), options.final);
  const tags: ReasoningTagMatch[] = [];
  for (const scannedTag of scan.tags) {
    const index = scannedTag.index + start;
    if (!isInsideCode(index, codeSpans)) {
      tags.push({ ...scannedTag, index });
    }
  }
  const mustParseRemainder: boolean[] = [];
  if (options.scope === "leading") {
    let mustParse = false;
    for (let index = tags.length - 1; index >= 0; index -= 1) {
      mustParse ||= tags[index]?.isPrivate === true;
      mustParseRemainder[index] = mustParse;
      mustParse ||= tags[index]?.isClose === true;
    }
  }
  let cursor = start;

  for (const [tagIndex, tag] of tags.entries()) {
    const beforeTag = text.slice(cursor, tag.index);
    append(beforeTag, cursor);
    const tagEnd = tag.index + tag.text.length;
    if (checkpoint && tag.index < checkpoint.boundary && tagEnd > checkpoint.boundary) {
      checkpoint.holdStart = Math.min(checkpoint.holdStart, tag.index);
    }

    if (tag.isSelfClosing) {
      if (checkpoint && state.depth === 0 && options.scope === "leading" && state.visibleEver) {
        checkpoint.terminalLiteral = true;
      }
      if (state.depth === 0 && options.scope === "leading" && state.visibleEver) {
        emit("text", text.slice(tag.index));
        cursor = text.length;
        break;
      }
      cursor = tagEnd;
      continue;
    }

    if (!tag.isClose) {
      if (
        state.depth === 0 &&
        options.scope === "leading" &&
        state.visibleEver &&
        !mustParseRemainder[tagIndex]
      ) {
        if (checkpoint) {
          checkpoint.holdStart = Math.min(checkpoint.holdStart, tag.index);
        }
        emit("text", text.slice(tag.index));
        cursor = text.length;
        break;
      }
      if (state.depth === 0) {
        openStart = tag.index;
        state.pending = {
          content: "",
          containsPrivate: tag.isPrivate,
          openTag: tag.text,
          protectedClose: false,
          visibleBefore: state.visibleEver,
        };
      } else if (state.pending) {
        state.pending.containsPrivate ||= tag.isPrivate;
      }
      state.depth += 1;
      cursor = tagEnd;
      continue;
    }

    if (state.depth > 0) {
      state.depth -= 1;
      if (state.depth === 0 && state.pending) {
        if (
          checkpoint &&
          openStart !== undefined &&
          openStart < checkpoint.boundary &&
          tagEnd > checkpoint.boundary
        ) {
          checkpoint.holdStart = Math.min(checkpoint.holdStart, openStart);
        }
        openStart = undefined;
        if (!state.pending.containsPrivate) {
          emit("thinking", state.pending.content);
        }
        state.pending = undefined;
      } else if (state.pending) {
        state.pending.protectedClose = true;
      }
      cursor = tagEnd;
      continue;
    }

    if (options.mode === "visible") {
      append(tag.text, tag.index);
    } else {
      const after = text.slice(tagEnd);
      const rawBefore = Boolean(beforeTag.trim()) || (cursor === start && checkpoint?.rawBefore);
      if (checkpoint && rawBefore && !after.trim()) {
        checkpoint.holdStart = Math.min(checkpoint.holdStart, tag.index);
      }
      if (rawBefore && after.trim()) {
        if (checkpoint) {
          checkpoint.reset = true;
          checkpoint.lastReset = tag.index;
        }
        const thinking = output.filter((delta) => delta.kind === "thinking");
        output.splice(0, output.length, ...thinking);
        state.visibleEver = false;
      }
    }
    cursor = tagEnd;
  }

  append(text.slice(cursor), cursor);
  if (checkpoint) {
    checkpoint.rawBefore =
      Boolean(text.slice(cursor).trim()) || (cursor === start && checkpoint.rawBefore);
    if (openStart !== undefined) {
      checkpoint.holdStart = Math.min(checkpoint.holdStart, openStart);
    }
  }
  if (options.final && state.depth > 0 && state.pending) {
    const pending = state.pending;
    if (!pending.containsPrivate) {
      const recoverAsText =
        options.mode === "static-preserve" ||
        (options.mode === "static-strict" && !pending.visibleBefore && !pending.protectedClose) ||
        (options.mode === "visible" && !pending.protectedClose);
      if (recoverAsText && options.recoverUnclosed !== false) {
        const value =
          options.mode === "visible" && pending.visibleBefore
            ? pending.openTag + pending.content
            : pending.content;
        emit("text", value);
      } else {
        emit("thinking", pending.content);
      }
    }
    state.depth = 0;
    state.pending = undefined;
  }
  return output;
}
