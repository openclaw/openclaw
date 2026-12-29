import { stripUnsupportedCitationControlMarkers } from "../../../src/shared/text/citation-control-markers.js";
import { truncateText } from "../lib/format.ts";
import { markdownContentHtml, type MarkdownContent } from "../lib/markdown-content.ts";
import { markdownHighlightingPending } from "./markdown-code-blocks.ts";
import {
  normalizeMarkdownRenderOptions,
  type MarkdownRenderOptions,
} from "./markdown-render-options.ts";
import { streamingMarkdownState } from "./markdown-streaming-state.ts";
import {
  canAppendStreamingMarkdown,
  hasFileLabelCollision,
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

export function toStreamingMarkdownDomParts(
  markdownLocal: string,
  options: MarkdownRenderOptions = {},
  streamKey?: string,
): [MarkdownContent, MarkdownContent] {
  const renderOptions = normalizeMarkdownRenderOptions(options);
  if (renderOptions.humanMentions.length) {
    return partitionMarkdownHtml(toSanitizedMarkdownHtml(markdownLocal, options), streamKey);
  }
  renderOptions.hexPalette = "stream";
  const rawInput = normalizeStreamingMarkdownInput(markdownLocal, streamKey);
  if (isMarkdownBlockArtText(rawInput)) {
    return ["", renderSanitizedMarkdown(rawInput, renderOptions)];
  }

  if (!rawInput.trim()) {
    return ["", ""];
  }
  const truncated = truncateText(rawInput, MARKDOWN_CHAR_LIMIT);
  const input = appendMarkdownTruncationNotice(truncated);

  const { boundary: candidateBoundary, tailRepairStart } = splitStableStreamingMarkdown(
    input,
    streamKey,
    truncated.text.length,
  );
  const tailParseLimit = streamingTailParseLimit(
    renderOptions.parseLimit,
    input.length - candidateBoundary,
  );
  const tailOptions =
    tailParseLimit === renderOptions.parseLimit
      ? renderOptions
      : { ...renderOptions, parseLimit: tailParseLimit };
  let boundary = candidateBoundary;
  const stableMarkdown = input.slice(0, boundary);
  let streamingTail = input.slice(boundary);
  const state = streamingMarkdownState(streamKey);
  const previous = state?.rendered;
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
  let stableHtml = incremental ? previous.html : "";
  const mathBudget = { rendered: incremental ? previous.mathExpressions : 0 };
  const stableAppend = stableMarkdown.slice(incremental ? previous.markdown.length : 0);
  if (stableAppend) {
    const appendedHtml = markdownContentHtml(
      renderSanitizedMarkdown(stableAppend, {
        ...renderOptions,
        streamingPrefix: true,
        mathBudget,
      }),
    );
    if (
      (stableHtml.length > 0 && isMarkdownBlockArtText(stableAppend)) ||
      (renderOptions.fileLinks &&
        hasFileLabelCollision(filePaths(stableHtml), filePaths(appendedHtml)))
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
  if (HIGHLIGHTABLE_CODE_RE.test(stableHtml) && markdownHighlightingPending()) {
    const retained = previous?.options === renderKey && append ? previous : undefined;
    boundary = retained?.markdown.length ?? 0;
    stableHtml = retained?.html ?? "";
    mathBudget.rendered = retained?.mathExpressions ?? 0;
    streamingTail = input.slice(boundary);
  } else if (state) {
    state.rendered = {
      options: renderKey,
      markdown: stableMarkdown,
      html: stableHtml,
      mathExpressions: mathBudget.rendered,
    };
  }
  if (!streamingTail.trim()) {
    return [stableHtml, ""];
  }
  const tailHtml = renderSanitizedMarkdown(
    tailRepairStart === null
      ? streamingTail
      : repairStreamingMarkdownTail(streamingTail, tailRepairStart - boundary),
    {
      ...tailOptions,
      mathBudget: { rendered: mathBudget.rendered },
      streamingOpenFence: tailRepairStart === null,
    },
    false,
    renderMarkdownTokens,
  );
  return [stableHtml, tailHtml];
}
