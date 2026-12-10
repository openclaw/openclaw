import { scanReasoningTags } from "../../../packages/markdown-core/src/reasoning-tags-batch.js";
import {
  applyTextPartEdits,
  findCodeRegions,
  indexTextParts,
  isInsideCode,
} from "./code-ranges.js";
import type { TextFilter, TextProjector } from "./text-projection.js";

export const ACTIVITY_RECAP_MAX_CHARS = 450;
export const ACTIVITY_RECAP_OPEN = "<openclaw_activity_recap>";
export const ACTIVITY_RECAP_CLOSE = "</openclaw_activity_recap>";

type RecapEdit = { start: number; end: number; text: string };

export function normalizeActivityRecap(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const text = value.replace(/\s+/gu, " ").trim();
  return text && text.length <= ACTIVITY_RECAP_MAX_CHARS ? text : undefined;
}

function projectActivityRecap(
  source: string,
  partial: boolean,
  insideCode?: (offset: number) => boolean,
) {
  const edits: RecapEdit[] = [];
  let activityRecap: string | undefined;
  let annotations = 0;
  let regions: ReturnType<typeof findCodeRegions> | undefined;
  let from = 0;
  const reasoningTags = scanReasoningTags(source, !partial).tags;
  let reasoningIndex = 0;
  let reasoningDepth = 0;
  const codeAt = (index: number) =>
    insideCode ? insideCode(index) : isInsideCode(index, (regions ??= findCodeRegions(source)));
  for (;;) {
    const start = source.indexOf(ACTIVITY_RECAP_OPEN, from);
    if (start < 0) {
      break;
    }
    from = start + ACTIVITY_RECAP_OPEN.length;
    while (reasoningIndex < reasoningTags.length) {
      const tag = reasoningTags[reasoningIndex]!;
      if (tag.index >= start) {
        break;
      }
      reasoningIndex++;
      const removed = edits.at(-1);
      if (
        !tag.isSelfClosing &&
        !codeAt(tag.index) &&
        !(removed && tag.index >= removed.start && tag.index < removed.end)
      ) {
        reasoningDepth = Math.max(0, reasoningDepth + (tag.isClose ? -1 : 1));
      }
    }
    if (codeAt(start) || reasoningDepth > 0) {
      continue;
    }
    annotations++;
    const tags = /<\/?openclaw_activity_recap>/gu;
    tags.lastIndex = from;
    let depth = 1;
    let close = -1;
    for (let tag = tags.exec(source); tag; tag = tags.exec(source)) {
      depth += tag[0] === ACTIVITY_RECAP_OPEN ? 1 : -1;
      if (depth === 0) {
        close = tag.index;
        break;
      }
    }
    if (close < 0) {
      edits.push({ start, end: source.length, text: "" });
      break;
    }
    const end = close + ACTIVITY_RECAP_CLOSE.length;
    const lineStart =
      Math.max(source.lastIndexOf("\n", start - 1), source.lastIndexOf("\r", start - 1)) + 1;
    const nextBreak = source.slice(end).search(/[\r\n]/u);
    const lineEnd = nextBreak < 0 ? source.length : end + nextBreak;
    const standalone = !source.slice(lineStart, start).trim() && !source.slice(end, lineEnd).trim();
    const value = source.slice(from, close);
    if (standalone && !value.includes(ACTIVITY_RECAP_OPEN)) {
      activityRecap = normalizeActivityRecap(value);
    }
    edits.push({ start, end, text: "" });
    from = end;
  }
  if (partial && !edits.some((edit) => edit.end === source.length)) {
    for (
      let length = Math.min(source.length, ACTIVITY_RECAP_OPEN.length - 1);
      length > 0;
      length--
    ) {
      if (source.endsWith(ACTIVITY_RECAP_OPEN.slice(0, length))) {
        const start = source.length - length;
        edits.push({ start, end: source.length, text: "" });
        break;
      }
    }
  }
  let text = "";
  let cursor = 0;
  for (const edit of edits) {
    text += source.slice(cursor, edit.start);
    cursor = edit.end;
  }
  text += source.slice(cursor);
  return { text, activityRecap: annotations === 1 ? activityRecap : undefined, edits };
}

export function parseAssistantActivityRecap(text: string): {
  text: string;
  activityRecap?: string;
} {
  if (!text.includes(ACTIVITY_RECAP_OPEN)) {
    return { text };
  }
  const result = projectActivityRecap(text, false);
  return result.activityRecap
    ? { text: result.text, activityRecap: result.activityRecap }
    : { text: result.text };
}

export function stripAssistantActivityRecapText(text: string, partial = false): string {
  return projectActivityRecap(text, partial).text;
}

export function stripAssistantActivityRecapSuffix(source: string, suffix: string): string {
  const start = source.length - suffix.length;
  const edits = projectActivityRecap(source, true).edits;
  let cursor = start;
  let text = "";
  for (const edit of edits) {
    if (edit.end <= cursor) {
      continue;
    }
    text += source.slice(cursor, Math.max(cursor, edit.start));
    cursor = edit.end;
  }
  return text + source.slice(cursor);
}

export function stripAssistantActivityRecapParts(parts: readonly string[]): string[] {
  if (!parts.some((part) => part.includes("<"))) {
    return [...parts];
  }
  const display = indexTextParts(parts);
  const regions = findCodeRegions(display.text);
  let offset = 0;
  const spans = display.spans.map((span) => {
    const rawStart = offset;
    offset += span.end - span.start;
    return { ...span, rawStart };
  });
  const result = projectActivityRecap(parts.join(""), false, (start) => {
    const span = spans.findLast((candidate) => candidate.rawStart <= start);
    return span !== undefined && isInsideCode(span.start + start - span.rawStart, regions);
  });
  return result.edits.length ? applyTextPartEdits(parts, result.edits, "") : [...parts];
}

export const activityRecapDisplayTextFilter: TextFilter = {
  transform: (text) => stripAssistantActivityRecapText(text),
  create: (): TextProjector => {
    let visible = "";
    let hasAnnotation = false;
    let pendingPrefix = false;
    return (input) => {
      if (input.delta !== null && !hasAnnotation && !pendingPrefix && !input.delta.includes("<")) {
        visible = input.text;
        return input;
      }
      const previous = visible;
      const result = projectActivityRecap(input.text, true);
      visible = result.text;
      hasAnnotation = input.text.includes(ACTIVITY_RECAP_OPEN);
      pendingPrefix = result.edits.some((edit) => edit.end === input.text.length);
      return {
        text: visible,
        delta:
          input.delta === null
            ? null
            : visible === previous
              ? ""
              : visible.startsWith(previous)
                ? visible.slice(previous.length)
                : null,
      };
    };
  },
};
