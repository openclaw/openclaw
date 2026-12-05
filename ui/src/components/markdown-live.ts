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
import { streamingMarkdownState } from "./markdown-streaming-state.ts";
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
  const optionsKey = markdownRenderKey(renderOptions);
  const candidate = input.slice(0, candidateBoundary);
  let stable: NonNullable<typeof previous> =
    previous?.options === optionsKey && candidate.startsWith(previous.markdown)
      ? previous
      : { options: optionsKey, markdown: "", html: "", hasHtml: false };
  if (candidate !== stable.markdown && candidate !== stable.pendingColor) {
    const appended = candidate.slice(stable.markdown.length);
    const hasHtml = stable.hasHtml || hasStreamingMarkdownHtml(appended);
    // Containers, block art, and the message parse guard depend on the complete prefix.
    const incremental =
      stable.markdown.endsWith("\n") &&
      !/^(?: {4}| {0,3}[\t>])/mu.test(candidate) &&
      !/^ {0,3}(?:[-+*]|\d{1,9}[.)])$/mu.test(candidate) &&
      !hasHtml &&
      !isMarkdownBlockArtText(candidate) &&
      !stable.html.includes('class="markdown-block-art"') &&
      (renderOptions.mode === "document" || candidateBoundary <= MARKDOWN_PARSE_LIMIT);
    let prefix: MarkdownRenderEnv = {
      ...renderOptions,
      streamingPrefix: true,
      colorContext: incremental ? stable.colorContext : undefined,
    };
    let html = markdownContentHtml(
      renderSanitizedMarkdown(incremental ? appended : candidate, prefix),
    );
    if (incremental) {
      // File-label collisions and standalone block art require a full render.
      if (
        (stable.html && isMarkdownBlockArtText(appended)) ||
        (renderOptions.fileLinks &&
          stable.html.includes('class="markdown-file-link"') &&
          html.includes('class="markdown-file-link"'))
      ) {
        prefix = { ...renderOptions, streamingPrefix: true };
        html = markdownContentHtml(renderSanitizedMarkdown(candidate, prefix));
      } else {
        html = stable.html + html;
      }
    }
    // Keep provisional content in the mutable tail rather than promoting its DOM.
    if (prefix.unresolvedColor) {
      stable.pendingColor = candidate;
    } else if (!(HIGHLIGHTABLE_CODE_RE.test(html) && markdownHighlightingPending())) {
      stable = {
        options: optionsKey,
        markdown: candidate,
        html,
        hasHtml,
        colorContext: prefix.colorContext,
      };
    }
  }
  if (state) {
    state.rendered = stable;
  }
  renderOptions.colorContext = stable.colorContext;
  const stableHtml = stable.html;
  const boundary = stable.markdown.length;
  const streamingTail = input.slice(boundary);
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
