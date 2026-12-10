import {
  scanReasoningTags,
  stripReasoningTagsFromMarkdown,
} from "../../../packages/markdown-core/src/reasoning-tags-batch.js";
import { parseInlineDirectives } from "../../utils/directive-tags-batch.js";
import {
  applyTextPartEdits,
  type CodeRegion,
  findCodeRegions,
  indexTextParts,
  isInsideCode,
} from "./code-ranges.js";
import { createCodeRegionResolver } from "./code-regions.js";
import type { TextFilter, TextProjector } from "./text-projection.js";

export const ACTIVITY_RECAP_MAX_CHARS = 450;
export const ACTIVITY_RECAP_OPEN = "<openclaw_activity_recap>";
export const ACTIVITY_RECAP_CLOSE = "</openclaw_activity_recap>";

type RecapEdit = { start: number; end: number; text: string };

export function normalizeActivityRecap(value: unknown): string | undefined {
  if (
    typeof value !== "string" ||
    stripReasoningTagsFromMarkdown(value, {
      mode: "strict",
      scope: "all",
      recoverUnclosed: false,
    }) !== value
  ) {
    return undefined;
  }
  const text = value.replace(/\s+/gu, " ").trim();
  return text && text.length <= ACTIVITY_RECAP_MAX_CHARS ? text : undefined;
}

function isAnnotationLinePrefix(prefix: string): boolean {
  const trimmed = prefix.trim();
  return !trimmed || (trimmed.startsWith("[[") && !parseInlineDirectives(prefix).text.trim());
}

function projectActivityRecap(
  source: string,
  partial: boolean,
  display?: { text: string; offset: (position: number, end?: boolean) => number },
  annotation?: (start: number, from: number, close: number) => void,
  resolveCodeRegions: (text: string) => CodeRegion[] = findCodeRegions,
) {
  const edits: RecapEdit[] = [];
  let regions: CodeRegion[] | undefined;
  let from = 0;
  const reasoningTags = scanReasoningTags(source, !partial).tags;
  let reasoningIndex = 0;
  let reasoningDepth = 0;
  const displayedSource = display?.text ?? source;
  const displayedOffset = (index: number, end = false) => display?.offset(index, end) ?? index;
  const codeAt = (index: number) =>
    isInsideCode(displayedOffset(index), (regions ??= resolveCodeRegions(displayedSource)));
  const startsAnnotation = (index: number) => {
    const start = displayedOffset(index);
    const lineStart =
      Math.max(
        displayedSource.lastIndexOf("\n", start - 1),
        displayedSource.lastIndexOf("\r", start - 1),
      ) + 1;
    return isAnnotationLinePrefix(displayedSource.slice(lineStart, start));
  };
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
    if (!startsAnnotation(start) || codeAt(start) || reasoningDepth > 0) {
      continue;
    }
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
    annotation?.(start, from, close);
    if (close < 0) {
      edits.push({ start, end: source.length, text: "" });
      break;
    }
    const end = close + ACTIVITY_RECAP_CLOSE.length;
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
        if (startsAnnotation(start) && !codeAt(start)) {
          edits.push({ start, end: source.length, text: "" });
          break;
        }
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
  return { text, edits };
}

function extractActivityRecap(
  source: string,
  display?: { text: string; offset: (position: number, end?: boolean) => number },
) {
  let activityRecap: string | undefined;
  let annotations = 0;
  const displayedSource = display?.text ?? source;
  const displayedOffset = (index: number, end = false) => display?.offset(index, end) ?? index;
  const result = projectActivityRecap(source, false, display, (start, from, close) => {
    annotations++;
    if (close < 0) {
      return;
    }
    const end = close + ACTIVITY_RECAP_CLOSE.length;
    const displayedStart = displayedOffset(start);
    const displayedEnd = displayedOffset(end, true);
    const lineStart =
      Math.max(
        displayedSource.lastIndexOf("\n", displayedStart - 1),
        displayedSource.lastIndexOf("\r", displayedStart - 1),
      ) + 1;
    const nextBreak = displayedSource.slice(displayedEnd).search(/[\r\n]/u);
    const lineEnd = nextBreak < 0 ? displayedSource.length : displayedEnd + nextBreak;
    const standalone =
      isAnnotationLinePrefix(displayedSource.slice(lineStart, displayedStart)) &&
      !displayedSource.slice(displayedEnd, lineEnd).trim();
    const value = source.slice(from, close);
    if (standalone && !value.includes(ACTIVITY_RECAP_OPEN)) {
      const normalized = normalizeActivityRecap(value);
      activityRecap =
        display && normalized
          ? normalizeActivityRecap(
              displayedSource.slice(displayedOffset(from, true), displayedOffset(close)),
            )
          : normalized;
    }
  });
  return { ...result, activityRecap: annotations === 1 ? activityRecap : undefined };
}

export function parseAssistantActivityRecap(text: string): {
  text: string;
  activityRecap?: string;
} {
  if (!text.includes(ACTIVITY_RECAP_OPEN)) {
    return { text };
  }
  const result = extractActivityRecap(text);
  return result.activityRecap
    ? { text: result.text, activityRecap: result.activityRecap }
    : { text: result.text };
}

export function stripAssistantActivityRecapText(text: string, partial = false): string {
  return !partial && !text.includes(ACTIVITY_RECAP_OPEN)
    ? text
    : projectActivityRecap(text, partial).text;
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

export function parseAssistantActivityRecapParts(
  parts: readonly string[],
): ReturnType<typeof parseAssistantActivityRecap> & { parts: string[] } {
  const display = indexTextParts(parts);
  let offset = 0;
  const spans = display.spans.map((span) => {
    const rawStart = offset;
    offset += span.end - span.start;
    return { ...span, rawStart };
  });
  const result = extractActivityRecap(parts.join(""), {
    text: display.text,
    offset(position, end) {
      const span = spans.findLast((candidate) =>
        end ? candidate.rawStart < position : candidate.rawStart <= position,
      );
      return span ? span.start + position - span.rawStart : position;
    },
  });
  const stripped = result.edits.length ? applyTextPartEdits(parts, result.edits, "") : [...parts];
  return {
    parts: stripped,
    text: stripped.join(""),
    ...(result.activityRecap ? { activityRecap: result.activityRecap } : {}),
  };
}

export function stripAssistantActivityRecapParts(parts: readonly string[]): string[] {
  return parts.some((part) => part.includes("<"))
    ? parseAssistantActivityRecapParts(parts).parts
    : [...parts];
}

export const activityRecapDisplayTextFilter: TextFilter = {
  transform: (text) => stripAssistantActivityRecapText(text),
  create: (): TextProjector => {
    const resolveCodeRegions = createCodeRegionResolver();
    let visible = "";
    let hasAnnotation = false;
    let pendingPrefix = false;
    return (input) => {
      if (input.delta !== null && !hasAnnotation && !pendingPrefix && !input.delta.includes("<")) {
        visible = input.text;
        return input;
      }
      const previous = visible;
      const result = projectActivityRecap(
        input.text,
        true,
        undefined,
        undefined,
        resolveCodeRegions,
      );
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
