import { stripUnsupportedCitationControlMarkers } from "../../../src/shared/text/citation-control-markers.js";
import { truncateText } from "../lib/format.ts";
import { markdownContentHtml, type MarkdownContent } from "../lib/markdown-content.ts";
import {
  countCodeBlockLines,
  encodeCodeBlockCopyPayload,
  markdownCodeBlockCopyText,
  markdownCodeBlockExpandLabels,
  markdownCodeBlockLayoutFromLines,
  markdownHighlightingPending,
} from "./markdown-code-blocks.ts";
import {
  MARKDOWN_PARSE_LIMIT,
  normalizeMarkdownRenderOptions,
  type MarkdownRenderEnv,
  type MarkdownRenderOptions,
} from "./markdown-render-options.ts";
import { streamingMarkdownState, type StreamingMarkdownTable } from "./markdown-streaming-state.ts";
import {
  hasStreamingMarkdownHtml,
  repairStreamingMarkdownTail,
  splitStreamingMarkdownWithState,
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

const TOP_LEVEL_OPEN_FENCE_RE = /^(`{3,}|~{3,})([^\n]*)$/u;
const BLOCK_ART_CHAR_RE = /[▀▄█]/u;

function countNewlines(text: string): number {
  let count = 0;
  let index = -1;
  while ((index = text.indexOf("\n", index + 1)) >= 0) {
    count += 1;
  }
  return count;
}

function renderOpenFenceTail(
  input: string,
  env: MarkdownRenderEnv,
  options: string,
  initialMath: number,
  state: NonNullable<ReturnType<typeof streamingMarkdownState>>,
  continuedOpenFence: boolean,
): MarkdownContent | undefined {
  if (env.progressBars || env.humanMentions.length) {
    state.fence = undefined;
    return undefined;
  }
  const firstBreak = input.indexOf("\n");
  if (firstBreak < 0) {
    state.fence = undefined;
    return undefined;
  }
  const cached = state.fence;
  const previous =
    continuedOpenFence && cached?.options === options && input.startsWith(cached.markdown)
      ? cached
      : undefined;
  let lang: string;
  let bodyStart: number;
  if (previous) {
    lang = previous.lang;
    bodyStart = previous.bodyStart;
  } else {
    const opener = TOP_LEVEL_OPEN_FENCE_RE.exec(input.slice(0, firstBreak));
    if (!opener) {
      state.fence = undefined;
      return undefined;
    }
    const marker = opener[1]!;
    const info = opener[2]!;
    if (marker[0] === "`" && info.includes("`")) {
      state.fence = undefined;
      return undefined;
    }
    lang = info.trim().split(/\s+/u)[0] ?? "";
    bodyStart = firstBreak + 1;
  }
  const rawBody = input.slice(bodyStart);
  const deltaRaw = previous ? input.slice(previous.markdown.length) : rawBody;
  if (BLOCK_ART_CHAR_RE.test(deltaRaw) || deltaRaw.includes("\0")) {
    state.fence = undefined;
    return undefined;
  }
  const code = rawBody;
  let lineCount: number;
  if (previous) {
    if (!previous.rawBody) {
      lineCount = countCodeBlockLines(code);
    } else if (!deltaRaw) {
      lineCount = previous.lineCount;
    } else {
      const addedBreaks = countNewlines(deltaRaw);
      const prevEndedBreak = previous.rawBody.endsWith("\n") ? 1 : 0;
      const nextEndedBreak = rawBody.endsWith("\n") ? 1 : 0;
      lineCount = previous.lineCount + addedBreaks + prevEndedBreak - nextEndedBreak;
    }
  } else {
    lineCount = countCodeBlockLines(code);
  }
  const { wrapperClass, hiddenLineCount } = markdownCodeBlockLayoutFromLines(lineCount, lang);
  const interactive = env.codeBlockInteraction === "interactive";
  const wrapOnly = env.codeBlockInteraction === "wrap";
  const copyEnabled = env.codeBlockChrome !== "none" && !wrapOnly;
  const version =
    previous && input === previous.markdown ? previous.version : Symbol("streaming-markdown-fence");
  state.fence = {
    options,
    markdown: input,
    bodyStart,
    lang,
    rawBody,
    code,
    lineCount,
    version,
  };
  const renderFull = () =>
    renderSanitizedMarkdown(
      input,
      { ...env, mathBudget: { rendered: initialMath } },
      false,
      renderMarkdownTokens,
    );
  const initialContent = previous ? undefined : renderFull();
  let cachedHtml: string | undefined =
    initialContent === undefined ? undefined : markdownContentHtml(initialContent);
  const delta = deltaRaw;
  const expandLabels =
    interactive && hiddenLineCount > 0 ? markdownCodeBlockExpandLabels(hiddenLineCount) : undefined;
  const copyPayload = copyEnabled
    ? encodeCodeBlockCopyPayload(markdownCodeBlockCopyText(code))
    : undefined;
  return {
    get html() {
      cachedHtml ??= markdownContentHtml(renderFull());
      return cachedHtml;
    },
    fragment: undefined,
    fence: {
      base: previous?.version,
      version,
      delta,
      wrapperClass: `${wrapperClass}${interactive && hiddenLineCount > 0 ? " is-collapsible" : ""}`,
      hiddenLineCount,
      expandAriaLabel: expandLabels?.ariaLabel,
      expandText: expandLabels?.text,
      copyPayload,
      interactive,
      full: () => initialContent ?? renderFull(),
    },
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
    continuedOpenFence,
  } = splitStreamingMarkdownWithState(input, streamKey, truncated.text.length);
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
    state && tailRepairStart === null && tail.length <= MARKDOWN_PARSE_LIMIT
      ? renderOpenFenceTail(
          tail,
          env,
          renderKey,
          mathBudget.rendered,
          state,
          Boolean(continuedOpenFence),
        )
      : undefined;
  if (state && !fence) {
    state.fence = undefined;
  }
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
