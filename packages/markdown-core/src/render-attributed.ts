import { applyConstructFallbacks } from "./construct-fallbacks.js";
import type { FormatCapabilityProfile } from "./format-capabilities.js";
import { isAutoLinkedMarkdownLink, type MarkdownAnnotationSpan } from "./ir-spans.js";
import type { MarkdownIR, MarkdownLinkSpan, MarkdownStyle } from "./ir.js";
import { collectBlockquoteLineStarts } from "./render.js";

type AttributedRange<TStyle extends string> = {
  start: number;
  length: number;
  style: TStyle;
};

export type AttributedRenderOptions<TStyle extends string> = {
  styleMap: Partial<Record<MarkdownStyle, TStyle>>;
  annotationStyleMap?: Partial<Record<MarkdownAnnotationSpan["type"], TStyle>>;
  renderLink?: (
    link: MarkdownLinkSpan,
    text: string,
    context: { origin: "authored" | "linkify" },
  ) => string;
  blockquotePrefix?: string;
  trimEnd?: boolean;
};

export function renderMarkdownWithAttributedRanges<TStyle extends string>(
  ir: MarkdownIR,
  options: AttributedRenderOptions<TStyle>,
  profile?: FormatCapabilityProfile,
): { text: string; ranges: AttributedRange<TStyle>[] } {
  const projected = profile ? applyConstructFallbacks(ir, profile) : ir;
  const text = projected.text;
  const insertions: Array<{ pos: number; text: string }> = [];
  if (options.renderLink) {
    let cursor = 0;
    for (const link of projected.links.toSorted((a, b) => a.start - b.start)) {
      if (link.start < cursor) {
        continue;
      }
      const origin = isAutoLinkedMarkdownLink(link) ? "linkify" : "authored";
      const suffix = options.renderLink(link, text, { origin });
      if (suffix) {
        insertions.push({ pos: link.end, text: suffix });
      }
      cursor = link.end;
    }
  }
  if (options.blockquotePrefix) {
    for (const [pos, depth] of collectBlockquoteLineStarts(projected)) {
      insertions.push({ pos, text: options.blockquotePrefix.repeat(depth) });
    }
    insertions.sort((a, b) => a.pos - b.pos);
  }
  let rendered = "";
  let textCursor = 0;
  for (const insertion of insertions) {
    rendered += text.slice(textCursor, insertion.pos) + insertion.text;
    textCursor = insertion.pos;
  }
  rendered += text.slice(textCursor);
  rendered = options.trimEnd ? rendered.trimEnd() : rendered;

  const ranges: AttributedRange<TStyle>[] = [];
  const appendRange = (offset: number, end: number, style: TStyle) => {
    const start = Math.max(0, Math.min(offset, rendered.length));
    const length = Math.min(end, rendered.length) - start;
    if (length > 0) {
      ranges.push({ start, length, style });
    }
  };
  const appendSpan = (span: { start: number; end: number }, style: TStyle | undefined) => {
    if (style === undefined) {
      return;
    }
    let cursor = span.start;
    let shift = 0;
    for (const insertion of insertions) {
      if (insertion.pos <= cursor) {
        shift += insertion.text.length;
      } else if (insertion.pos >= span.end) {
        break;
      } else {
        appendRange(cursor + shift, insertion.pos + shift, style);
        cursor = insertion.pos;
        shift += insertion.text.length;
      }
    }
    appendRange(cursor + shift, span.end + shift, style);
  };
  projected.styles.forEach((span) => appendSpan(span, options.styleMap[span.style]));
  for (const annotation of projected.annotations ?? []) {
    appendSpan(annotation, options.annotationStyleMap?.[annotation.type]);
  }
  ranges.sort((a, b) => a.start - b.start || a.length - b.length || a.style.localeCompare(b.style));

  let retained = 0;
  for (const range of ranges) {
    const previous = ranges[retained - 1];
    if (
      previous &&
      previous.style === range.style &&
      range.start <= previous.start + previous.length
    ) {
      previous.length =
        Math.max(previous.start + previous.length, range.start + range.length) - previous.start;
    } else {
      ranges[retained] = range;
      retained += 1;
    }
  }
  ranges.length = retained;
  return { text: rendered, ranges };
}
