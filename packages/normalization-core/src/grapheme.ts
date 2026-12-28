import { avoidTrailingHighSurrogateBreak } from "./utf16-slice.js";

let graphemeSegmenter: Intl.Segmenter | undefined;

function getGraphemeSegmenter(): Intl.Segmenter {
  graphemeSegmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return graphemeSegmenter;
}

export function findGraphemeChunkEnd(
  text: string,
  start: number,
  maxEnd: number,
  preferredEnd = maxEnd,
  allowPartial = true,
): number {
  return graphemeChunkEndFinder(text, false)(start, maxEnd, preferredEnd, allowPartial);
}

function indexGraphemeBoundaries(text: string) {
  const starts = new Uint32Array(Math.ceil(text.length / 32));
  for (const { index } of getGraphemeSegmenter().segment(text)) {
    const word = Math.floor(index / 32);
    starts[word] = (starts[word] ?? 0) | (1 << (index % 32));
  }
  const preceding = new Uint32Array(starts.length);
  let last = 0;
  for (const [word, bits] of starts.entries()) {
    preceding[word] = last;
    if (bits !== 0) {
      last = word * 32 + 31 - Math.clz32(bits);
    }
  }
  return (offset: number) => {
    const word = Math.floor(offset / 32);
    const throughOffset = 0xffffffff >>> (31 - (offset & 31));
    const bits = (starts[word] ?? 0) & throughOffset;
    return bits === 0 ? (preceding[word] ?? 0) : word * 32 + 31 - Math.clz32(bits);
  };
}

export function createGraphemeChunkEndFinder(text: string) {
  return graphemeChunkEndFinder(text, true);
}

function isAsciiGraphemeBoundary(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return (
    Number.isInteger(offset) &&
    before <= 0x7f &&
    after <= 0x7f &&
    !(before === 0x0d && after === 0x0a)
  );
}

function graphemeChunkEndFinder(text: string, reuse: boolean) {
  let lastBoundary: number | undefined = 0;
  let indexed: ReturnType<typeof indexGraphemeBoundaries> | undefined;
  return (start: number, maxEnd: number, preferredEnd = maxEnd, allowPartial = true): number => {
    const hardEnd = Math.min(maxEnd, text.length);
    if (hardEnd <= start) {
      return start;
    }
    const preferred =
      Number.isInteger(preferredEnd) && preferredEnd > start && preferredEnd <= hardEnd
        ? preferredEnd
        : hardEnd;
    if (preferred === text.length) {
      return preferred;
    }

    if (isAsciiGraphemeBoundary(text, preferred)) {
      lastBoundary = preferred;
      return preferred;
    }

    const from = start === 0 ? 0 : (lastBoundary ?? 0);
    if (
      reuse &&
      start !== 0 &&
      (lastBoundary === undefined || from > start || start - from > hardEnd - start)
    ) {
      indexed ??= indexGraphemeBoundaries(text);
    }
    const segments = indexed
      ? undefined
      : getGraphemeSegmenter().segment(text.slice(from, hardEnd + 2));
    const boundaryAt =
      indexed ??
      ((position: number) =>
        from + (segments?.containing(position - from)?.index ?? position - from));
    let end = boundaryAt(preferred);
    if (end <= start && preferred < hardEnd) {
      end = hardEnd === text.length ? hardEnd : boundaryAt(hardEnd);
    }
    if (end > start) {
      lastBoundary = end;
      return end;
    }
    if (allowPartial) {
      lastBoundary = undefined;
      return avoidTrailingHighSurrogateBreak(text, start, hardEnd);
    }
    return start;
  };
}

export function firstGraphemeClusterLength(text: string): number {
  if (!text) {
    return 0;
  }
  return getGraphemeSegmenter().segment(text).containing(0)?.segment.length ?? 0;
}

const WHITESPACE_GRAPHEME_RE = /^\s+$/u;
const INITIAL_WINDOW = 256;

function whitespaceContinuesCluster(text: string, start: number): boolean {
  const lead = Math.min(start, 2);
  const owner = getGraphemeSegmenter()
    .segment(text.slice(start - lead, start + 1))
    .containing(lead);
  return Boolean(owner && owner.index < lead);
}

export function skipWhitespaceGraphemes(
  text: string,
  start = 0,
  maxGraphemes = Number.POSITIVE_INFINITY,
): number {
  if (!/\s/u.test(text.charAt(start))) {
    return start;
  }
  if (
    maxGraphemes > 0 &&
    isAsciiGraphemeBoundary(text, start) &&
    isAsciiGraphemeBoundary(text, start + 1) &&
    !/\s/u.test(text.charAt(start + 1))
  ) {
    return start + 1;
  }
  if (whitespaceContinuesCluster(text, start)) {
    return start;
  }
  let cursor = start;
  let count = 0;
  for (let span = INITIAL_WINDOW; count < maxGraphemes && cursor < text.length; span *= 2) {
    let windowEnd = Math.min(text.length, cursor + span);
    if ((text.codePointAt(windowEnd - 1) ?? 0) > 0xffff) {
      windowEnd += 1;
    }
    for (const { segment } of getGraphemeSegmenter().segment(text.slice(cursor, windowEnd))) {
      if (count >= maxGraphemes) {
        return cursor;
      }
      if (cursor + segment.length === windowEnd && windowEnd < text.length) {
        break;
      }
      if (!WHITESPACE_GRAPHEME_RE.test(segment)) {
        return cursor;
      }
      cursor += segment.length;
      count += 1;
    }
  }
  return cursor;
}

export function trimEndWhitespaceGraphemes(text: string, end = text.length): string {
  if (end === text.length) {
    const trimmed = text.trimEnd();
    const start = trimmed.length;
    if (start === end || start === 0 || trimmed.charCodeAt(start - 1) <= 0x7f) {
      return trimmed;
    }
    return whitespaceContinuesCluster(text, start) ? text.slice(0, start + 1) : trimmed;
  }
  if (!/\s/u.test(text.charAt(end - 1))) {
    return text.slice(0, end);
  }
  for (let span = INITIAL_WINDOW; ; span *= 2) {
    let from = Math.max(0, end - span);
    if ((text.codePointAt(from - 1) ?? 0) > 0xffff) {
      from -= 1;
    }
    const segments = getGraphemeSegmenter().segment(text.slice(from, end + 2));
    let cursor = end - from;
    while (cursor > 0) {
      const cluster = segments.containing(cursor - 1);
      if (
        !cluster ||
        cluster.index + cluster.segment.length > cursor ||
        !WHITESPACE_GRAPHEME_RE.test(cluster.segment)
      ) {
        return text.slice(0, from + cursor);
      }
      if (cluster.index === 0 && from > 0) {
        break;
      }
      cursor = cluster.index;
    }
    if (cursor === 0) {
      return text.slice(0, from);
    }
  }
}
