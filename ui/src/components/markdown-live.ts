import { stripUnsupportedCitationControlMarkers } from "../../../src/shared/text/citation-control-markers.js";
import { truncateText } from "../lib/format.ts";
import { markdownContentHtml, type MarkdownContent } from "../lib/markdown-content.ts";
import {
  markdownCodeBlockCopyAttributes,
  markdownCodeBlockCopyText,
  markdownCodeBlockExpandLabels,
  markdownCodeBlockLayout,
  markdownHighlightingPending,
} from "./markdown-code-blocks.ts";
import {
  MARKDOWN_PARSE_LIMIT,
  normalizeMarkdownRenderOptions,
  type MarkdownRenderEnv,
  type MarkdownRenderOptions,
} from "./markdown-render-options.ts";
import {
  streamingMarkdownState,
  type StreamingMarkdownFence,
  type StreamingMarkdownTable,
} from "./markdown-streaming-state.ts";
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

function renderTableTail(
  input: string,
  env: MarkdownRenderEnv,
  options: string,
  initialMath: number,
  state: { table?: StreamingMarkdownTable },
): MarkdownContent | undefined {
  const cached = state.table;
  state.table = undefined;
  const previous =
    cached?.options === options &&
    cached.initialMath === initialMath &&
    input.startsWith(cached.markdown)
      ? cached
      : undefined;
  const end = input.lastIndexOf("\n") + 1;
  const first = input.indexOf("\n");
  if (first < 0 || !input.slice(0, first).includes("|")) {
    return undefined;
  }
  const headerEnd = input.indexOf("\n", first + 1) + 1;
  if (
    !headerEnd ||
    end <= headerEnd ||
    !/^[ |:\t-]+$/u.test(input.slice(first + 1, headerEnd - 1))
  ) {
    return undefined;
  }
  const header = previous?.header ?? input.slice(0, headerEnd);
  const offset = previous?.markdown.length ?? headerEnd;
  const delta = input.slice(offset);
  if (
    /[<\0]|#[\da-f]{6}/iu.test(previous ? delta : input) ||
    (delta && /^[^|\n]*$/mu.test(delta.trimEnd()))
  ) {
    return undefined;
  }
  const chunks: MarkdownContent[] = [];
  let table = previous;
  let activeHtml = "";
  for (const rows of [input.slice(offset, end), input.slice(end)]) {
    if (!rows) {
      continue;
    }
    const mathBudget = { rendered: table?.math ?? initialMath };
    let cells = table?.cells ?? 0;
    let valid = false;
    let columns = 0;
    const content = renderSanitizedMarkdown(
      (table?.header ?? header) + rows,
      { ...env, mathBudget },
      false,
      (tokens, ...args) => {
        const lines = tokens[0]?.map?.[1];
        if (
          tokens[0]?.type !== "table_open" ||
          tokens.at(-1)?.type !== "table_close" ||
          lines !== 2 + rows.trimEnd().split("\n").length
        ) {
          return null;
        }
        for (const token of tokens) {
          if (token.type === "tbody_open") {
            break;
          }
          if (token.type === "th_open") {
            columns++;
          }
        }
        cells += columns * (lines - 2);
        valid = cells <= 65_536;
        return table && !table.direct ? null : renderMarkdownTokens(tokens, ...args);
      },
    );
    const direct = typeof content !== "string";
    const rendered = markdownContentHtml(content);
    const start = rendered.indexOf("<tbody>\n");
    const close = rendered.lastIndexOf("</tbody>");
    if (
      !valid ||
      start < 0 ||
      close < start ||
      (table && table.direct !== direct) ||
      (env.fileLinks && rendered.includes("markdown-file-link"))
    ) {
      return undefined;
    }
    chunks.push(content);
    const body = rendered.slice(start + "<tbody>\n".length, close);
    if (rows.endsWith("\n")) {
      table = {
        options,
        initialMath,
        math: mathBudget.rendered,
        markdown: input.slice(0, end),
        header: table?.header ?? `|${"x|".repeat(columns)}\n${header.slice(first + 1)}`,
        prefix: table ? table.prefix + body : rendered.slice(0, close),
        suffix: rendered.slice(close),
        direct,
        version: Symbol("streaming-markdown-table"),
        cells,
      };
    } else {
      activeHtml = body;
    }
  }
  if (!table) {
    return undefined;
  }
  state.table = table;
  return {
    html: table.prefix + activeHtml + table.suffix,
    fragment: undefined,
    table: {
      base: previous?.version,
      version: table.version,
      active: end < input.length,
      chunks,
      full: () =>
        !previous && chunks.length === 1
          ? chunks[0]!
          : renderSanitizedMarkdown(
              input,
              { ...env, mathBudget: { rendered: initialMath } },
              false,
              renderMarkdownTokens,
            ),
    },
  };
}

function renderOpenFenceTail(
  tail: string,
  start: number,
  env: MarkdownRenderEnv,
  options: string,
  state: { fence?: StreamingMarkdownFence },
): MarkdownContent | undefined {
  // The parser omits an unfinished last line until it has more than indentation.
  const lastLine = tail.lastIndexOf("\n") + 1;
  const input = /[^ \t]/u.test(tail.slice(lastLine)) ? tail : tail.slice(0, lastLine);
  const cached = state.fence;
  const previous =
    cached?.start === start && cached.options === options && input.startsWith(cached.markdown)
      ? cached
      : undefined;
  const bodyStart = input.indexOf("\n") + 1;
  const delta = input.slice(previous?.markdown.length ?? bodyStart);
  // Block art and NUL change how the whole block renders.
  if (!bodyStart || env.progressBars || /[\0▀▄█]/u.test(delta)) {
    return undefined;
  }
  const version = previous && !delta ? previous.version : Symbol("streaming-markdown-fence");
  state.fence = { options, start, markdown: input, version };
  const body = input.slice(bodyStart);
  const language = input
    .slice(0, bodyStart)
    .replace(/^(?:`+|~+)/u, "")
    .trim()
    .split(/\s+/u)[0]!;
  const { wrapperClass, hiddenLineCount } = markdownCodeBlockLayout(body, language);
  const collapsible = env.codeBlockInteraction === "interactive" && hiddenLineCount > 0;
  const labels = collapsible ? markdownCodeBlockExpandLabels(hiddenLineCount) : undefined;
  const attributes: [key: string | undefined, name: string, value: string][] = [];
  if (
    env.codeBlockInteraction === "interactive" ||
    (env.codeBlockChrome !== "none" && env.codeBlockInteraction !== "wrap")
  ) {
    attributes.push([undefined, "class", `${wrapperClass}${collapsible ? " is-collapsible" : ""}`]);
    if (env.codeBlockChrome !== "none") {
      const copy = markdownCodeBlockCopyAttributes(markdownCodeBlockCopyText(body));
      attributes.push(["copy", "data-code", copy["data-code"]]);
    }
  }
  if (labels) {
    attributes.push(["expand", "aria-label", labels.ariaLabel]);
  }
  let content: MarkdownContent | undefined;
  const full = () => (content ??= renderSanitizedMarkdown(input, env, false, renderMarkdownTokens));
  return {
    get html() {
      return markdownContentHtml(full());
    },
    fragment: undefined,
    fence: { base: previous?.version, version, delta, attributes, expandText: labels?.text, full },
  };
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

  const {
    boundary: candidateBoundary,
    tailRepairStart,
    openFenceStart,
  } = splitStableStreamingMarkdown(input, streamKey, truncated.text.length);
  let boundary = candidateBoundary;
  const stableMarkdown = input.slice(0, boundary);
  let streamingTail = input.slice(boundary);
  const state = streamingMarkdownState(streamKey);
  const previous = state?.rendered;
  const renderKey = markdownRenderKey(renderOptions);
  const append = previous && stableMarkdown.startsWith(previous.markdown);
  const hasHtml = append
    ? previous.hasHtml || hasStreamingMarkdownHtml(stableMarkdown.slice(previous.markdown.length))
    : hasStreamingMarkdownHtml(stableMarkdown);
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
        (renderOptions.mode === "document" || boundary <= MARKDOWN_PARSE_LIMIT)));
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
        stableHtml.includes('class="markdown-file-link"') &&
        appendedHtml.includes('class="markdown-file-link"'))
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
      hasHtml,
      mathExpressions: mathBudget.rendered,
    };
  }
  if (!streamingTail.trim()) {
    return [stableHtml, ""];
  }
  const tail =
    tailRepairStart === null
      ? streamingTail
      : repairStreamingMarkdownTail(streamingTail, tailRepairStart - boundary);
  const env = { ...renderOptions, streamingOpenFence: tailRepairStart === null };
  const table =
    state && tailRepairStart !== null && tail.length <= MARKDOWN_PARSE_LIMIT
      ? renderTableTail(tail, env, renderKey, mathBudget.rendered, state)
      : undefined;
  const fence =
    state && openFenceStart === boundary && tail.length <= MARKDOWN_PARSE_LIMIT
      ? renderOpenFenceTail(tail, boundary, env, renderKey, state)
      : undefined;
  const tailHtml =
    table ??
    fence ??
    renderSanitizedMarkdown(
      tail,
      { ...env, mathBudget: { rendered: mathBudget.rendered } },
      false,
      renderMarkdownTokens,
    );
  return [stableHtml, tailHtml];
}
