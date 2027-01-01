import type {
  AssistantTranscriptRole,
  AssistantTranscriptRoleHeaderKind,
} from "./assistant-transcript-headers.js";
import type { MarkdownBlockSpan } from "./ir-metadata.js";

export type MarkdownTextEdit = { start: number; end: number; text: string };

export function applyMarkdownTextEdits(text: string, edits: readonly MarkdownTextEdit[]) {
  let output = "";
  let cursor = 0;
  const shifts = edits
    .toSorted((a, b) => a.start - b.start || a.end - b.end)
    .map((edit) => {
      output += text.slice(cursor, edit.start) + edit.text;
      cursor = edit.end;
      return { end: edit.end, shift: output.length - cursor };
    });
  return {
    text: output + text.slice(cursor),
    mapOffset: (offset: number): number => {
      let low = 0;
      let high = shifts.length;
      while (low < high) {
        const middle = low + Math.floor((high - low) / 2);
        if ((shifts[middle]?.end ?? Number.POSITIVE_INFINITY) <= offset) {
          low = middle + 1;
        } else {
          high = middle;
        }
      }
      return offset + (shifts[low - 1]?.shift ?? 0);
    },
  };
}

export const MARKDOWN_STYLE_ORDER = [
  "blockquote",
  "code_block",
  "code",
  "heading_1",
  "heading_2",
  "heading_3",
  "heading_4",
  "heading_5",
  "heading_6",
  "bold",
  "italic",
  "underline",
  "strikethrough",
  "spoiler",
] as const;

export type MarkdownStyle = (typeof MARKDOWN_STYLE_ORDER)[number];

export type MarkdownStyleSpan = {
  start: number;
  end: number;
  style: MarkdownStyle;
  language?: string;
};

export type MarkdownLinkSpan = {
  start: number;
  end: number;
  href: string;
};

const autoLinkedMarkdownLinks = new WeakSet<MarkdownLinkSpan>();

export function createMarkdownLinkSpan(
  span: MarkdownLinkSpan,
  autoLinked: boolean,
): MarkdownLinkSpan {
  if (autoLinked) {
    autoLinkedMarkdownLinks.add(span);
  }
  return span;
}

export function copyMarkdownLinkSpan(
  span: MarkdownLinkSpan,
  overrides?: Partial<MarkdownLinkSpan>,
): MarkdownLinkSpan {
  return createMarkdownLinkSpan({ ...span, ...overrides }, autoLinkedMarkdownLinks.has(span));
}

export function isAutoLinkedMarkdownLink(span: MarkdownLinkSpan): boolean {
  return autoLinkedMarkdownLinks.has(span);
}

export type MarkdownAnnotationSpan = {
  start: number;
  end: number;
  type: "assistant_transcript_role";
  kind: AssistantTranscriptRoleHeaderKind;
  role: AssistantTranscriptRole;
};

export function createStyleSpan(params: MarkdownStyleSpan): MarkdownStyleSpan {
  const span: MarkdownStyleSpan = {
    start: params.start,
    end: params.end,
    style: params.style,
  };
  if (params.language) {
    span.language = params.language;
  }
  return span;
}

function clipSpans<T extends { start: number; end: number }>(
  spans: T[],
  start: number,
  end: number,
  copySpan: (span: T) => T,
): T[] {
  const clipped: T[] = [];
  for (const span of spans) {
    const sliceStart = Math.max(span.start, start);
    const sliceEnd = Math.min(span.end, end);
    if (sliceEnd > sliceStart) {
      const copy = copySpan(span);
      copy.start = sliceStart - start;
      copy.end = sliceEnd - start;
      clipped.push(copy);
    }
  }
  return clipped;
}

export function mergeAnnotationSpans(spans: MarkdownAnnotationSpan[]): MarkdownAnnotationSpan[] {
  const sorted = spans.toSorted((a, b) => a.start - b.start || a.end - b.end);
  const merged: MarkdownAnnotationSpan[] = [];
  for (const span of sorted) {
    const previous = merged.at(-1);
    if (
      previous &&
      previous.end === span.start &&
      previous.kind === span.kind &&
      previous.role === span.role
    ) {
      previous.end = span.end;
      continue;
    }
    merged.push({ ...span });
  }
  return merged;
}

export function mergeStyleSpans(spans: MarkdownStyleSpan[]): MarkdownStyleSpan[] {
  return mergeOwnedStyleSpans(spans.map((span) => ({ ...span })));
}

function compareStyleSpans(a: MarkdownStyleSpan, b: MarkdownStyleSpan): number {
  return a.start - b.start || a.end - b.end || a.style.localeCompare(b.style);
}

function codeQuoteTransitions(blocks: readonly MarkdownBlockSpan[]): Set<number> {
  const boundaries = new Set<number>();
  let previous: MarkdownBlockSpan | undefined;
  for (const block of blocks) {
    if (block.kind === "code_block") {
      if (previous?.end === block.start && previous.blockquoteDepth !== block.blockquoteDepth) {
        boundaries.add(block.start);
      }
      previous = block;
    }
  }
  return boundaries;
}

function isInlineDecoration(style: MarkdownStyle): boolean {
  return (
    style === "bold" ||
    style === "italic" ||
    style === "underline" ||
    style === "strikethrough" ||
    style === "spoiler"
  );
}

function mergeOwnedStyleSpans(
  spans: MarkdownStyleSpan[],
  parseBlocks?: readonly MarkdownBlockSpan[],
): MarkdownStyleSpan[] {
  if (spans.length < 2) {
    return spans;
  }
  let disjoint = true;
  let prior: MarkdownStyleSpan | undefined;
  for (const span of spans) {
    if (prior && compareStyleSpans(prior, span) > 0) {
      spans.sort(compareStyleSpans);
      disjoint = false;
      break;
    }
    if (prior && span.start <= prior.end) {
      disjoint = false;
    }
    prior = span;
  }
  // Sorted spans with a gap between each pair need no decoration index.
  if (disjoint) {
    return spans;
  }
  let codeBoundaries: Set<number> | undefined;
  const canJoinAtBoundary = (span: MarkdownStyleSpan): boolean => {
    if (span.style === "code_block") {
      if (!parseBlocks) {
        return false;
      }
      codeBoundaries ??= codeQuoteTransitions(parseBlocks);
      return !codeBoundaries.has(span.start);
    }
    return span.style !== "blockquote";
  };
  let count = 0;
  let extended = false;
  let inline: Map<string, MarkdownStyleSpan> | undefined;
  let last: MarkdownStyleSpan | undefined;
  for (const span of spans) {
    const decoration = isInlineDecoration(span.style);
    const key =
      decoration && span.language !== undefined ? `${span.style}\0${span.language}` : span.style;
    const previous = decoration ? inline?.get(key) : last;
    if (previous?.style === span.style && previous.language === span.language) {
      const overlaps =
        span.start < previous.end &&
        (parseBlocks !== undefined || (span.style !== "blockquote" && span.style !== "code_block"));
      const touches =
        span.start === previous.end && previous === spans[count - 1] && canJoinAtBoundary(span);
      if (overlaps || touches) {
        extended ||= span.end > previous.end;
        previous.end = Math.max(previous.end, span.end);
        last = previous;
        continue;
      }
    }
    last = span;
    spans[count++] = span;
    if (decoration) {
      (inline ??= new Map()).set(key, last);
    }
  }
  if (count < spans.length) {
    spans.length = count;
  }
  if (!extended) {
    return spans;
  }
  // An extended span can move past another with the same start. Join any
  // newly adjacent decorations now so a second projection is a no-op.
  spans.sort(compareStyleSpans);
  count = 0;
  for (const span of spans) {
    const previous = spans[count - 1];
    if (
      previous &&
      previous.end === span.start &&
      previous.style === span.style &&
      previous.language === span.language &&
      isInlineDecoration(span.style)
    ) {
      previous.end = span.end;
    } else {
      spans[count++] = span;
    }
  }
  spans.length = count;
  return spans;
}

export function sliceStyleSpans(
  spans: MarkdownStyleSpan[],
  start: number,
  end: number,
  parseBlocks?: readonly MarkdownBlockSpan[],
): MarkdownStyleSpan[] {
  return mergeOwnedStyleSpans(clipSpans(spans, start, end, createStyleSpan), parseBlocks);
}

export function sliceLinkSpans(
  spans: MarkdownLinkSpan[],
  start: number,
  end: number,
): MarkdownLinkSpan[] {
  return clipSpans(spans, start, end, copyMarkdownLinkSpan);
}

export function sliceAnnotationSpans(
  spans: MarkdownAnnotationSpan[],
  start: number,
  end: number,
): MarkdownAnnotationSpan[] {
  return mergeAnnotationSpans(clipSpans(spans, start, end, (span) => ({ ...span })));
}
