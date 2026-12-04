import { stripUnsupportedCitationControlMarkers } from "../../../src/shared/text/citation-control-markers.js";
import { truncateText } from "../lib/format.ts";
import { markdownContentHtml, type MarkdownContent } from "../lib/markdown-content.ts";
import { markdownHighlightingPending } from "./markdown-code-blocks.ts";
import {
  MARKDOWN_PARSE_LIMIT,
  normalizeMarkdownRenderOptions,
  type MarkdownRenderEnv,
  type MarkdownRenderOptions,
} from "./markdown-render-options.ts";
import { streamingMarkdownState, type RenderedMarkdownPrefix } from "./markdown-streaming-state.ts";
import {
  hasStreamingMarkdownHtml,
  repairStreamingMarkdownTail,
  splitStableStreamingMarkdown,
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

function renderStablePrefix(
  candidate: string,
  renderOptions: MarkdownRenderEnv,
  renderKey: string,
  previous?: RenderedMarkdownPrefix,
): RenderedMarkdownPrefix {
  // An unresolved number only needs another promotion attempt at a new block boundary.
  if (previous?.options === renderKey && previous.candidate === candidate) {
    return previous;
  }
  let stableMarkdown = candidate;
  for (;;) {
    const append = previous && stableMarkdown.startsWith(previous.markdown);
    // Literal code cannot acquire HTML ownership after its block is complete.
    const hasHtml = append
      ? previous.hasHtml || hasStreamingMarkdownHtml(stableMarkdown.slice(previous.markdown.length))
      : hasStreamingMarkdownHtml(stableMarkdown);
    // Containers and block-art classification can outlive a completed boundary.
    // The message parse guard also keeps applying to the complete prefix.
    const incremental =
      previous?.options === renderKey &&
      append &&
      (previous.markdown === stableMarkdown ||
        (previous.markdown.endsWith("\n") &&
          !/^(?: {4}| {0,3}[\t>])/mu.test(stableMarkdown) &&
          !/^ {0,3}(?:[-+*]|\d{1,9}[.)])$/mu.test(stableMarkdown) &&
          !hasHtml &&
          !isMarkdownBlockArtText(stableMarkdown) &&
          !previous.html.includes('class="markdown-block-art"') &&
          (renderOptions.mode === "document" || stableMarkdown.length <= MARKDOWN_PARSE_LIMIT)));
    let stableHtml = incremental ? previous.html : "";
    let start = incremental ? previous.markdown.length : 0;
    let env: MarkdownRenderEnv = {
      ...renderOptions,
      streamingPrefix: true,
      colorContext: incremental ? previous.colorContext : undefined,
    };
    const stableAppend = stableMarkdown.slice(start);
    if (stableAppend) {
      const appendedHtml = markdownContentHtml(renderSanitizedMarkdown(stableAppend, env));
      // File-label collisions and standalone block art depend on the whole prefix.
      if (
        (stableHtml.length > 0 && isMarkdownBlockArtText(stableAppend)) ||
        (renderOptions.fileLinks &&
          stableHtml.includes('class="markdown-file-link"') &&
          appendedHtml.includes('class="markdown-file-link"'))
      ) {
        start = 0;
        env = { ...renderOptions, streamingPrefix: true };
        stableHtml = markdownContentHtml(renderSanitizedMarkdown(stableMarkdown, env));
      } else {
        stableHtml += appendedHtml;
      }
    }
    if (env.unresolvedColorLine !== undefined) {
      // Only the splitter knows whether the candidate's block can retire its predecessors.
      let offset = start;
      for (let line = 0; line < env.unresolvedColorLine; line++) {
        offset = stableMarkdown.indexOf("\n", offset) + 1;
      }
      const before = splitStableStreamingMarkdown(stableMarkdown.slice(start, offset));
      stableMarkdown = stableMarkdown.slice(0, start + before.boundary);
      continue;
    }
    return {
      candidate,
      markdown: stableMarkdown,
      html: stableHtml,
      options: renderKey,
      hasHtml,
      colorContext: env.colorContext,
    };
  }
}

export function toStreamingMarkdownDomParts(
  markdownLocal: string,
  options: MarkdownRenderOptions = {},
  streamKey?: string,
): [MarkdownContent, MarkdownContent] {
  const renderOptions = normalizeMarkdownRenderOptions(options);
  // Explicit selections are complete user input, not incremental assistant text.
  if (renderOptions.humanMentions.length) {
    return partitionMarkdownHtml(toSanitizedMarkdownHtml(markdownLocal, options), streamKey);
  }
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
  const state = streamingMarkdownState(streamKey);
  const previous = state?.rendered;
  const renderKey = markdownRenderKey(renderOptions);
  let stable: RenderedMarkdownPrefix | undefined = renderStablePrefix(
    input.slice(0, candidateBoundary),
    renderOptions,
    renderKey,
    previous,
  );
  if (HIGHLIGHTABLE_CODE_RE.test(stable.html) && markdownHighlightingPending()) {
    // Keep provisional code in the mutable tail so highlighting can arrive
    // before its DOM is promoted to stable content, preserving reader controls.
    stable =
      previous?.options === renderKey && stable.markdown.startsWith(previous.markdown)
        ? previous
        : undefined;
  } else if (state) {
    state.rendered = stable;
  }
  const boundary = stable?.markdown.length ?? 0;
  const stableHtml = stable?.html ?? "";
  const streamingTail = input.slice(boundary);
  renderOptions.colorContext = stable?.colorContext;
  if (!streamingTail.trim()) {
    return [stableHtml, ""];
  }
  // Only the live tail uses direct construction; settled messages and the
  // completed prefix retain the bulk HTML + DOMPurify path.
  // The whole input was classified above; an isolated tail is not block art.
  const tailHtml = renderSanitizedMarkdown(
    tailRepairStart === null
      ? streamingTail
      : repairStreamingMarkdownTail(streamingTail, tailRepairStart - boundary),
    tailRepairStart === null ? { ...renderOptions, streamingOpenFence: true } : renderOptions,
    false,
    renderMarkdownTokens,
  );
  return [stableHtml, tailHtml];
}
