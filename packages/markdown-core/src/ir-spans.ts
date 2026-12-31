import type {
  AssistantTranscriptRole,
  AssistantTranscriptRoleHeaderKind,
} from "./assistant-transcript-headers.js";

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
  if (spans.length <= 1) {
    return spans[0] ? [{ ...spans[0] }] : [];
  }
  const compareStyleSpans = (a: MarkdownStyleSpan, b: MarkdownStyleSpan) => {
    if (a.start !== b.start) {
      return a.start - b.start;
    }
    if (a.end !== b.end) {
      return a.end - b.end;
    }
    return a.style.localeCompare(b.style);
  };
  const sorted = spans.toSorted(compareStyleSpans);

  const merged: MarkdownStyleSpan[] = [];
  const lastByKey = new Map<string, MarkdownStyleSpan>();
  let extended = false;
  for (const span of sorted) {
    const key = span.language === undefined ? span.style : `${span.style}\0${span.language}`;
    const previous = lastByKey.get(key);
    if (
      previous &&
      (span.start < previous.end || (span.start === previous.end && span.style !== "blockquote"))
    ) {
      extended ||= span.end > previous.end;
      previous.end = Math.max(previous.end, span.end);
      continue;
    }
    const next = { ...span };
    merged.push(next);
    lastByKey.set(key, next);
  }
  return extended ? merged.toSorted(compareStyleSpans) : merged;
}

export function sliceStyleSpans(
  spans: MarkdownStyleSpan[],
  start: number,
  end: number,
): MarkdownStyleSpan[] {
  return mergeStyleSpans(clipSpans(spans, start, end, createStyleSpan));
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
