import { stripUnsupportedCitationControlMarkers } from "../../../src/shared/text/citation-control-markers.js";
import { truncateText } from "../lib/format.ts";
import { markdownContentHtml, type MarkdownContent } from "../lib/markdown-content.ts";
import { hasFileLabelCollision } from "./file-kind.ts";
import { markdownHighlightingPending, markdownHighlightingReady } from "./markdown-code-blocks.ts";
import {
  MARKDOWN_PARSE_LIMIT,
  normalizeMarkdownRenderOptions,
  type MarkdownRenderOptions,
} from "./markdown-render-options.ts";
import {
  setStreamingMarkdownDisplayPreparer,
  streamingMarkdownState,
  type StreamingMarkdownSegment,
  type StreamingMarkdownState,
} from "./markdown-streaming-state.ts";
import {
  canAppendStreamingMarkdown,
  repairStreamingMarkdownTail,
  splitStableStreamingMarkdown,
  streamingTailParseLimit,
} from "./markdown-streaming.ts";
import { isMarkdownBlockArtText, normalizeMarkdownLineBreaks } from "./markdown-text.ts";
import { renderMarkdownTokens } from "./markdown-tokens.ts";
import {
  appendMarkdownTruncationNotice,
  HIGHLIGHTABLE_CODE_RE,
  MARKDOWN_CHAR_LIMIT,
  markdownRenderKey,
  partitionMarkdownHtml,
  renderSanitizedMarkdown,
  toSanitizedMarkdownHtml,
} from "./markdown.ts";

function normalizeStreamingMarkdownInput(markdownLocal: string, streamKey?: string): string {
  const source = stripUnsupportedCitationControlMarkers(markdownLocal);
  const state = streamingMarkdownState(streamKey);
  const cached = state?.input;
  let normalized: string;
  if (cached && source.startsWith(cached.source)) {
    const appended = source.slice(cached.source.length);
    const normalizedAppend = normalizeMarkdownLineBreaks(appended);
    normalized =
      cached.source.endsWith("\r") && appended.startsWith("\n")
        ? `${cached.normalized.slice(0, -1)}${normalizedAppend}`
        : `${cached.normalized}${normalizedAppend}`;
  } else {
    normalized = normalizeMarkdownLineBreaks(source);
  }
  if (state) {
    state.input = source.length <= MARKDOWN_CHAR_LIMIT ? { source, normalized } : undefined;
  }
  return normalized;
}

function filePaths(html: string): Set<string> {
  return new Set([...html.matchAll(/data-file-path="([^"]*)"/gu)].map((match) => match[1]!));
}

type StreamingDomParts = [MarkdownContent, MarkdownContent];
type StreamingDisplay = {
  key: string;
  highlighting?: string;
  source: string;
  segments: readonly StreamingMarkdownSegment[];
  unclaimed?: StreamingDomParts;
};
const streamingDisplays = new WeakMap<StreamingMarkdownState, StreamingDisplay>();

function highlightingState(): string {
  return `${markdownHighlightingReady()}\0${markdownHighlightingPending()}`;
}

function resolveStreamingDisplay(
  source: string,
  renderOptions: ReturnType<typeof normalizeMarkdownRenderOptions>,
  state: StreamingMarkdownState,
  streamKey?: string,
): StreamingDisplay {
  const key = markdownRenderKey(renderOptions);
  let display = streamingDisplays.get(state);
  if (
    display?.source !== source ||
    display.key !== key ||
    (display.highlighting !== undefined && display.highlighting !== highlightingState())
  ) {
    const { parts, segments } = renderStreamingDisplay(source, renderOptions, streamKey);
    const highlightable = [state.built?.html ?? "", ...parts.map(markdownContentHtml)].some(
      (html) => HIGHLIGHTABLE_CODE_RE.test(html),
    );
    display = {
      key,
      source,
      segments,
      unclaimed: parts,
      highlighting: highlightable ? highlightingState() : undefined,
    };
    streamingDisplays.set(state, display);
  }
  state.display = (next) => resolveStreamingDisplay(next, renderOptions, state, streamKey).segments;
  return display;
}

setStreamingMarkdownDisplayPreparer((source, options, streamKey) => {
  const renderOptions = normalizeMarkdownRenderOptions(options);
  renderOptions.hexPalette = "stream";
  resolveStreamingDisplay(source, renderOptions, streamingMarkdownState(streamKey)!, streamKey);
});

export function toStreamingMarkdownDomParts(
  markdownLocal: string,
  options: MarkdownRenderOptions = {},
  streamKey?: string,
): StreamingDomParts {
  const renderOptions = normalizeMarkdownRenderOptions(options);
  if (renderOptions.humanMentions.length) {
    return partitionMarkdownHtml(toSanitizedMarkdownHtml(markdownLocal, options), streamKey);
  }
  renderOptions.hexPalette = "stream";
  const state = streamingMarkdownState(streamKey);
  if (!state) {
    return renderStreamingDisplay(markdownLocal, renderOptions).parts;
  }
  const display = resolveStreamingDisplay(markdownLocal, renderOptions, state, streamKey);
  const parts =
    display.unclaimed ?? renderStreamingDisplay(markdownLocal, renderOptions, streamKey).parts;
  display.unclaimed = undefined;
  return parts;
}

function renderStreamingDisplay(
  markdownLocal: string,
  renderOptions: ReturnType<typeof normalizeMarkdownRenderOptions>,
  streamKey?: string,
): { parts: StreamingDomParts; segments: StreamingMarkdownSegment[] } {
  const rawInput = normalizeStreamingMarkdownInput(markdownLocal, streamKey);
  const { parseLimit } = renderOptions;
  if (isMarkdownBlockArtText(rawInput)) {
    return {
      parts: ["", renderSanitizedMarkdown(rawInput, renderOptions)],
      segments: [{ markdown: rawInput, parseLimit, stable: false }],
    };
  }

  if (!rawInput.trim()) {
    return { parts: ["", ""], segments: [] };
  }
  const truncated = truncateText(rawInput, MARKDOWN_CHAR_LIMIT);
  const input = appendMarkdownTruncationNotice(truncated);

  const { boundary: candidateBoundary, tailRepairStart } = splitStableStreamingMarkdown(
    input,
    streamKey,
    truncated.text.length,
  );
  let boundary = candidateBoundary;
  const stableMarkdown = input.slice(0, boundary);
  let streamingTail = input.slice(boundary);
  const state = streamingMarkdownState(streamKey);
  const latest = state?.built;
  const previous =
    latest &&
    (latest.highlighted === undefined || latest.highlighted === markdownHighlightingReady())
      ? latest
      : state?.rendered;
  const renderKey = markdownRenderKey(renderOptions);
  const append = previous && stableMarkdown.startsWith(previous.markdown);
  const incremental =
    previous?.options === renderKey &&
    append &&
    (previous.markdown === stableMarkdown ||
      (canAppendStreamingMarkdown(previous.markdown, stableMarkdown) &&
        !isMarkdownBlockArtText(stableMarkdown) &&
        !previous.html.includes('class="markdown-block-art"') &&
        boundary <= renderOptions.parseLimit));
  const held =
    !incremental &&
    previous?.options === renderKey &&
    append &&
    Number.isFinite(renderOptions.parseLimit) &&
    previous.markdown.length > MARKDOWN_PARSE_LIMIT &&
    boundary <= renderOptions.parseLimit;
  if (held) {
    boundary = previous.markdown.length;
    streamingTail = input.slice(boundary);
  }
  const reused = incremental || held;
  let stableHtml = reused ? previous.html : "";
  const mathBudget = { rendered: reused ? previous.mathExpressions : 0 };
  const stableAppend = held ? "" : stableMarkdown.slice(incremental ? previous.markdown.length : 0);
  if (stableAppend) {
    const appendedHtml = markdownContentHtml(
      renderSanitizedMarkdown(stableAppend, {
        ...renderOptions,
        streamingPrefix: true,
        mathBudget,
      }),
    );
    const appendedPaths = renderOptions.fileLinks ? filePaths(appendedHtml) : undefined;
    if (
      (stableHtml.length > 0 && isMarkdownBlockArtText(stableAppend)) ||
      (appendedPaths?.size && hasFileLabelCollision(filePaths(stableHtml), appendedPaths))
    ) {
      mathBudget.rendered = 0;
      stableHtml = markdownContentHtml(
        renderSanitizedMarkdown(stableMarkdown, {
          ...renderOptions,
          streamingPrefix: true,
          mathBudget,
        }),
      );
    } else {
      stableHtml += appendedHtml;
    }
  }
  const built = {
    options: renderKey,
    markdown: held ? previous.markdown : stableMarkdown,
    html: stableHtml,
    mathExpressions: mathBudget.rendered,
  };
  if (state) {
    state.built = {
      ...built,
      highlighted: HIGHLIGHTABLE_CODE_RE.test(stableHtml) ? markdownHighlightingReady() : undefined,
    };
  }
  if (HIGHLIGHTABLE_CODE_RE.test(stableHtml) && markdownHighlightingPending()) {
    const shown = state?.rendered;
    const retained =
      shown?.options === renderKey && stableMarkdown.startsWith(shown.markdown) ? shown : undefined;
    boundary = retained?.markdown.length ?? 0;
    stableHtml = retained?.html ?? "";
    mathBudget.rendered = retained?.mathExpressions ?? 0;
    streamingTail = input.slice(boundary);
  } else if (state) {
    state.rendered = built;
  }
  const segments: StreamingMarkdownSegment[] = boundary
    ? [{ markdown: input.slice(0, boundary), parseLimit, stable: true }]
    : [];
  if (!streamingTail.trim()) {
    return { parts: [stableHtml, ""], segments };
  }
  const tailParseLimit = streamingTailParseLimit(renderOptions.parseLimit, streamingTail.length);
  const tailOptions =
    tailParseLimit === renderOptions.parseLimit
      ? renderOptions
      : { ...renderOptions, parseLimit: tailParseLimit };
  const tail =
    tailRepairStart === null
      ? streamingTail
      : repairStreamingMarkdownTail(streamingTail, tailRepairStart - boundary);
  segments.push({ markdown: tail, parseLimit: tailParseLimit, stable: false });
  const tailHtml = renderSanitizedMarkdown(
    tail,
    {
      ...tailOptions,
      mathBudget: { rendered: mathBudget.rendered },
      streamingOpenFence: tailRepairStart === null,
    },
    false,
    renderMarkdownTokens,
  );
  return { parts: [stableHtml, tailHtml], segments };
}
