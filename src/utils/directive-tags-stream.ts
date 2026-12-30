import { buildCodeSpanIndex } from "../../packages/markdown-core/src/code-spans.js";
import { scanFenceSpans } from "../../packages/markdown-core/src/fences.js";
import {
  canReuseMarkdownOwnershipForAppend,
  findCodeRegions,
  findCodeOwnership,
} from "../shared/text/code-regions.js";
import type {
  TextFilter,
  TextProjectionEvictionPrefix,
  TextProjector,
} from "../shared/text/text-projection.js";
import { stripInlineDirectiveTagsForDisplay } from "./directive-tags-batch.js";

/** Raw offsets for literal directives whose Markdown code ownership is settled. */
export type StreamDirectiveCodePrefix = {
  end: number;
  checkedRawLength: number;
};

function hasDirectiveCodePrefixOpportunity(source: string, delta: string): boolean {
  if (!delta) {
    return false;
  }
  const deltaStart = source.length - delta.length;
  const start = Math.max(0, deltaStart - 4);
  let separator = -1;
  // A following line can close block code without a blank separator; ownership proves stability.
  for (const match of source.slice(start).matchAll(/(?:\r\n|\n|\r)[^\S\r\n]*\S/g)) {
    if (start + match.index + match[0].length > deltaStart) {
      separator = start + match.index;
    }
  }
  if (separator === -1) {
    return false;
  }
  const lastMarker = source.lastIndexOf("[[");
  return lastMarker !== -1 && separator > lastMarker;
}

export function findDirectiveCodePrefix(
  source: string,
  delta: string,
): StreamDirectiveCodePrefix | undefined {
  if (!hasDirectiveCodePrefixOpportunity(source, delta)) {
    return undefined;
  }
  const { regions, retainStart, completedParagraphs } = findCodeOwnership(source);
  let regionIndex = 0;
  let paragraphIndex = 0;
  let end = 0;
  for (
    let marker = source.indexOf("[[");
    marker !== -1;
    marker = source.indexOf("[[", marker + 1)
  ) {
    let region = regions[regionIndex];
    while (region && region.end <= marker) {
      region = regions[++regionIndex];
    }
    let paragraph = completedParagraphs[paragraphIndex];
    while (paragraph && paragraph.end <= marker) {
      paragraph = completedParagraphs[++paragraphIndex];
    }
    if (!region || region.start > marker || region.end < marker + 2) {
      return undefined;
    }
    if (region.block) {
      if (region.end > retainStart) {
        return undefined;
      }
      end = region.end;
      continue;
    }
    if (
      !paragraph ||
      paragraph.hasReferenceCandidate ||
      paragraph.start > region.start ||
      paragraph.end < region.end
    ) {
      return undefined;
    }
    end = paragraph.end;
  }
  return end ? { end, checkedRawLength: source.length } : undefined;
}

/** Prose appends cannot open directive syntax or change Markdown code ownership. */
const APPEND_SAFE_DELTA = /^[^[`~]*$/u;

/** Removing an audio directive can change Markdown ownership before reply tags are parsed. */
const AUDIO_DIRECTIVE = /\[\[\s*audio_as_voice\s*\]\]/iu;

function hasProvisionalDirectiveOwnership(source: string): boolean {
  const ownership = buildCodeSpanIndex(source);
  if (ownership.inlineState.open) {
    for (const marker of source.matchAll(/\[\[/gu)) {
      if (ownership.isInside(marker.index)) {
        return true;
      }
    }
  }
  const lineStart = Math.max(source.lastIndexOf("\n"), source.lastIndexOf("\r")) + 1;
  const delimiterLine = source.slice(lineStart);
  if (!/^[ \t>|:-]*$/u.test(delimiterLine) || !/[-|:]/u.test(delimiterLine)) {
    return false;
  }
  const headerEnd = lineStart - 1;
  const headerStart =
    Math.max(source.lastIndexOf("\n", headerEnd - 1), source.lastIndexOf("\r", headerEnd - 1)) + 1;
  return source.slice(headerStart, headerEnd).trim().length > 0;
}

function hasUnsettledDirectiveMarker(source: string): boolean {
  const marker = source.lastIndexOf("[[");
  return marker !== -1 && source.lastIndexOf("]]") < marker;
}

function openCodeEvictionPrefix(source: string): TextProjectionEvictionPrefix | undefined {
  const last = findCodeRegions(source).at(-1);
  if (!last || !last.block || last.end !== source.length) {
    return undefined;
  }
  const openFence = scanFenceSpans(source.slice(last.start)).state.open;
  if (openFence) {
    const markerLength = Math.min(openFence.markerLen, 64);
    const opener = `${openFence.indent}${openFence.markerChar.repeat(markerLength)}\n`;
    // A retained suffix can complete a closing fence whose prefix was evicted. Keep
    // only that marker run, never the payload between the opener and the current line.
    const lineBreak = Math.max(source.lastIndexOf("\n"), source.lastIndexOf("\r"));
    const currentLine = lineBreak >= last.start ? source.slice(lineBreak + 1) : "";
    const closingPrefix = /^( {0,3})([`~]+)[ \t]*$/u.exec(currentLine);
    const marker = closingPrefix?.[2];
    const partialCloser =
      marker?.[0] === openFence.markerChar
        ? `${closingPrefix?.[1] ?? ""}${openFence.markerChar.repeat(
            Math.min(marker.length, markerLength),
          )}`
        : "";
    return {
      prefix: `${opener}${partialCloser}`.slice(0, 512),
      order: last.start,
    };
  }
  // Indented code has no explicit closer. When the cap cuts inside an indented line,
  // a synthetic four-space prefix keeps the retained continuation in the same block.
  if (!/^(?: {4}| {0,3}\t)/u.test(source.slice(last.start)) || /[\r\n]$/u.test(source)) {
    return undefined;
  }
  return { prefix: "    ", order: last.start };
}

function partialInlineDirectivePrefix(source: string, marker: number): string | undefined {
  const tail = source.slice(marker + 2);
  const trimmedStart = tail.trimStart();
  if (!trimmedStart) {
    return "[[";
  }
  const trimmed = trimmedStart.trimEnd();
  if (trimmed.includes("\n") || trimmed.includes("\r")) {
    return undefined;
  }
  // A visible closing bracket can be split from its pair at the eviction edge.
  const closingBracket = trimmed.endsWith("]");
  const content = closingBracket ? trimmed.slice(0, -1).trimEnd() : trimmed;
  if (content.includes("]")) {
    return undefined;
  }
  const suffix = closingBracket ? "]" : "";
  const word = /^[A-Za-z_]*/u.exec(content)?.[0] ?? "";
  const rest = content.slice(word.length);
  const lowerWord = word.toLowerCase();
  if (
    !rest &&
    ["audio_as_voice", "reply_to_current", "reply_to"].some((candidate) =>
      candidate.startsWith(lowerWord),
    )
  ) {
    return `[[${word}${suffix}`;
  }
  if (lowerWord === "reply_to" && /^\s*:/u.test(rest)) {
    // Reply IDs are not visible. A placeholder keeps the explicit tag valid when the
    // retained suffix starts immediately at the closing brackets.
    return `[[reply_to:x${suffix}`;
  }
  return undefined;
}

function inlineDirectiveEvictionPrefix(source: string): TextProjectionEvictionPrefix | undefined {
  const marker = source.lastIndexOf("[[");
  if (marker >= 0 && source.lastIndexOf("]]") < marker) {
    const openCode = openCodeEvictionPrefix(source);
    if (openCode) {
      return openCode;
    }
    const prefix = partialInlineDirectivePrefix(source, marker);
    if (prefix) {
      return { prefix, order: marker };
    }
  }
  // Carry an open fence or indented block so a literal directive in the retained
  // window is still recognized as Markdown code after its opener is evicted.
  return openCodeEvictionPrefix(source);
}

/** Retain only literal directives whose Markdown ownership cannot change on append. */
export const inlineDirectiveDisplayTextFilter: TextFilter = {
  transform: (text) => stripInlineDirectiveTagsForDisplay(text).text,
  create: (): TextProjector => {
    let prefix: StreamDirectiveCodePrefix | undefined;
    let hasMarker = false;
    let previousChar = "";
    let source = "";
    let visible = "";
    let identity = true;
    // A settled reply only re-parses when a delta can still change directive syntax.
    let settledMarker = true;
    let visibleMarker = false;
    let visibleHasMarker = false;
    let audioDirective = false;
    let audioOwnershipProvisional = false;
    let ownership: ReturnType<typeof findCodeOwnership> | undefined;
    let visibleOwnership: ReturnType<typeof findCodeOwnership> | undefined;
    const projector: TextProjector = (input) => {
      const appended = input.delta;
      if (appended === null) {
        source = input.text;
        visible = stripInlineDirectiveTagsForDisplay(source).text;
        prefix = visible === source ? findDirectiveCodePrefix(source, source) : undefined;
        hasMarker = source.includes("[[");
        settledMarker = !hasUnsettledDirectiveMarker(source);
        visibleMarker = hasUnsettledDirectiveMarker(visible);
        visibleHasMarker = visible.includes("[[");
        audioDirective = AUDIO_DIRECTIVE.test(source);
        audioOwnershipProvisional = hasProvisionalDirectiveOwnership(source);
        identity = visible === source;
        ownership = undefined;
        visibleOwnership = undefined;
        previousChar = source.slice(-1);
        return { text: visible, delta: null };
      }
      if (appended === "") {
        return { text: visible, delta: "" };
      }
      // The projection owner extends its settled result instead of re-parsing the whole
      // reply per delta once no `[`, code marker, or open directive can still change it.
      const audioAppendSafe =
        audioDirective &&
        !(visible.slice(-1) + appended).includes("[[") &&
        (!audioOwnershipProvisional ||
          canReuseMarkdownOwnershipForAppend(
            source,
            appended,
            (ownership ??= findCodeOwnership(source)),
          )) &&
        (!visibleHasMarker ||
          canReuseMarkdownOwnershipForAppend(
            visible,
            appended,
            (visibleOwnership ??= findCodeOwnership(visible)),
          ));
      const proseAppendSafe =
        !audioDirective &&
        APPEND_SAFE_DELTA.test(appended) &&
        (!hasMarker ||
          canReuseMarkdownOwnershipForAppend(
            source,
            appended,
            (ownership ??= findCodeOwnership(source)),
          ));
      if (
        (prefix !== undefined || (settledMarker && !visibleMarker)) &&
        source.length + appended.length === input.text.length &&
        (audioAppendSafe || proseAppendSafe)
      ) {
        source = input.text;
        previousChar = appended.slice(-1);
        if (identity) {
          visible = source;
          return input;
        }
        visible += appended;
        return { text: visible, delta: appended };
      }
      const previousVisible = visible;
      if ((previousChar + appended).includes("[[")) {
        hasMarker = true;
        prefix = undefined;
      }
      previousChar = appended.slice(-1);
      source = input.text;
      if (hasMarker && !prefix) {
        visible = stripInlineDirectiveTagsForDisplay(source).text;
        prefix = visible === source ? findDirectiveCodePrefix(source, appended) : undefined;
      } else {
        visible = source;
      }
      settledMarker = !hasUnsettledDirectiveMarker(source);
      visibleMarker = hasUnsettledDirectiveMarker(visible);
      visibleHasMarker = visible.includes("[[");
      audioDirective = AUDIO_DIRECTIVE.test(source);
      audioOwnershipProvisional = hasProvisionalDirectiveOwnership(source);
      identity = visible === source;
      ownership = undefined;
      visibleOwnership = undefined;
      if (identity) {
        return input;
      }
      return {
        text: visible,
        delta:
          visible === previousVisible
            ? ""
            : visible.startsWith(previousVisible)
              ? visible.slice(previousVisible.length)
              : null,
      };
    };
    projector.getEvictionPrefix = () => inlineDirectiveEvictionPrefix(source);
    return projector;
  },
};
