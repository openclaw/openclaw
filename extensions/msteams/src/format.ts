import { randomUUID } from "node:crypto";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { getMarkdownTableSource } from "openclaw/plugin-sdk/markdown-table-runtime";
import {
  applyMarkdownTextEdits,
  convertMarkdownTables,
  FormatCapabilityProfile,
  type MarkdownIR,
  type MarkdownTextEdit,
  markdownToIRWithMeta,
  renderMarkdownWithMarkers,
} from "openclaw/plugin-sdk/text-chunking";
import type { MarkdownTableMode } from "../runtime-api.js";

const ESCAPED_MARKDOWN_RE = /\\[\\`*_{}[\]()#+\-.!|>~]/gu;
const MARKDOWN_ENTITY_RE = /&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]+);/giu;
const TOKEN_END = "\u{E002}";

const MSTEAMS_FORMAT_CAPABILITIES = FormatCapabilityProfile.define({
  mechanism: "markdown",
  constructs: {
    underline: "strip",
    spoiler: "fallback",
    codeLanguage: "fallback",
    heading: "fallback",
    bulletList: "fallback",
    orderedList: "fallback",
    taskList: "fallback",
    table: "fallback",
  },
  chunk: { limit: 80_000, unit: "utf16", hardCap: 100_000 },
});

const MSTEAMS_MARKERS = {
  bold: { open: "**", close: "**" },
  italic: { open: "*", close: "*" },
  strikethrough: { open: "~~", close: "~~" },
} as const;

function restoreTokens(text: string, prefix: string, values: readonly string[]): string {
  if (!text.includes(prefix)) {
    return text;
  }
  const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return text.replace(
    new RegExp(`${escapedPrefix}(\\d+)${TOKEN_END}`, "gu"),
    (_token, index: string) => values[Number(index)] ?? "",
  );
}

function rewriteMarkdownIR(ir: MarkdownIR, edits: readonly MarkdownTextEdit[]): MarkdownIR {
  const { text, mapOffset } = applyMarkdownTextEdits(ir.text, edits);
  const exactEdits = new Map(edits.map((edit) => [`${edit.start}:${edit.end}`, edit]));
  const mapRange = <T extends { start: number; end: number }>(range: T): T => {
    const exact = exactEdits.get(`${range.start}:${range.end}`);
    const start = mapOffset(range.start);
    return { ...range, start, end: exact ? start + exact.text.length : mapOffset(range.end) };
  };
  return {
    ...ir,
    text,
    styles: ir.styles.map(mapRange),
    links: ir.links.map(mapRange),
    ...(ir.annotations ? { annotations: ir.annotations.map(mapRange) } : {}),
    ...(ir.listItems
      ? {
          listItems: ir.listItems.map((item) => ({
            ...item,
            ...(item.listMarker ? { listMarker: mapRange(item.listMarker) } : {}),
            ...(item.taskMarker ? { taskMarker: mapRange(item.taskMarker) } : {}),
          })),
        }
      : {}),
  };
}

function blankBlockEnd(text: string, index: number): number | undefined {
  if (text[index] !== "\n" && text[index] !== "\r") {
    return undefined;
  }
  const match = /^(?:\r?\n)[ \t]*(?:\r?\n)/u.exec(text.slice(index));
  return match ? index + match[0].length : undefined;
}

function scanDelimitedMarkdown(
  text: string,
  start: number,
  nestedOpener: "![" | "@[",
): { end: number } | { next: number } | undefined {
  let bracketDepth = 1;
  let altEnd: number | undefined;
  let fallbackNext: number | undefined;
  for (let index = start + 2; index < text.length; index += 1) {
    const blankEnd = blankBlockEnd(text, index);
    if (blankEnd !== undefined) {
      return { next: fallbackNext ?? blankEnd };
    }
    if (text[index] === "\\") {
      index += 1;
    } else if (text.startsWith(nestedOpener, index)) {
      fallbackNext = index;
      bracketDepth += 1;
      index += 1;
    } else if (text[index] === "[") {
      bracketDepth += 1;
    } else if (text[index] === "]" && --bracketDepth === 0) {
      altEnd = index;
      break;
    }
  }
  if (altEnd === undefined || text[altEnd + 1] !== "(") {
    const next =
      fallbackNext ?? text.indexOf(nestedOpener, altEnd === undefined ? start + 2 : altEnd + 1);
    return next < 0 ? undefined : { next };
  }
  let parenDepth = 1;
  for (let index = altEnd + 2; index < text.length; index += 1) {
    const blankEnd = blankBlockEnd(text, index);
    if (blankEnd !== undefined) {
      return { next: fallbackNext ?? blankEnd };
    }
    if (text[index] === "\\") {
      index += 1;
    } else if (text.startsWith(nestedOpener, index)) {
      fallbackNext = index;
    } else if (text[index] === "(") {
      parenDepth += 1;
    } else if (text[index] === ")" && --parenDepth === 0) {
      return { end: index + 1 };
    }
  }
  return fallbackNext === undefined ? undefined : { next: fallbackNext };
}

function protectDelimitedMarkdown(
  text: string,
  opener: "![" | "@[",
  tokenPrefix: string,
  values: string[],
): string {
  let protectedText = "";
  let cursor = 0;
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const start = text.indexOf(opener, searchFrom);
    if (start < 0) {
      break;
    }
    const scan = scanDelimitedMarkdown(text, start, opener);
    if (!scan) {
      break;
    }
    if ("next" in scan) {
      searchFrom = scan.next;
      continue;
    }
    protectedText += text.slice(cursor, start);
    const index = values.push(text.slice(start, scan.end)) - 1;
    protectedText += `${tokenPrefix}${index}${TOKEN_END}`;
    cursor = scan.end;
    searchFrom = scan.end;
  }
  return protectedText + text.slice(cursor);
}

export function formatMSTeamsMarkdown(markdown: string, tableMode: MarkdownTableMode): string {
  if (markdown === "") {
    return markdown;
  }
  const rawTables: string[] = [];
  const escapedMarkdown: string[] = [];
  const codeRegions: string[] = [];
  const images: string[] = [];
  const mentions: string[] = [];
  const entities: string[] = [];
  const tokenPrefix = `\u{E000}msteamsformat-${randomUUID()}\u{E001}`;
  const entitiesProtected = markdown.replace(MARKDOWN_ENTITY_RE, (entity) => {
    const index = entities.push(entity) - 1;
    return `${tokenPrefix}h${index}${TOKEN_END}`;
  });
  const imagesProtected = protectDelimitedMarkdown(
    entitiesProtected,
    "![",
    `${tokenPrefix}i`,
    images,
  );
  const mentionsProtected = protectDelimitedMarkdown(
    imagesProtected,
    "@[",
    `${tokenPrefix}m`,
    mentions,
  );
  const tableInput = convertMarkdownTables(mentionsProtected, tableMode);
  let converted = tableInput;
  if (tableMode === "off" && tableInput.includes("|")) {
    const { tables } = markdownToIRWithMeta(tableInput, {
      autolink: false,
      linkify: false,
      tableMode: "block",
    });
    let result = "";
    let cursor = 0;
    for (const table of tables) {
      const source = expectDefined(getMarkdownTableSource(table), "Markdown table source");
      const lineStart =
        Math.max(
          tableInput.lastIndexOf("\n", source.start - 1),
          tableInput.lastIndexOf("\r", source.start - 1),
        ) + 1;
      const quotePrefix =
        /^(?: {0,3}>[ \t]?)*/u.exec(tableInput.slice(lineStart, source.start))?.[0] ?? "";
      const start = lineStart + quotePrefix.length;
      const end = source.end + (tableInput.slice(source.end, source.end + 2) === "\r\n" ? 1 : 0);
      const index = rawTables.push(tableInput.slice(start, end)) - 1;
      result += tableInput.slice(cursor, start) + `${tokenPrefix}t${index}${TOKEN_END}`;
      cursor = end;
    }
    converted = result + tableInput.slice(cursor);
  }
  const protectedMarkdown = converted.replace(ESCAPED_MARKDOWN_RE, (escaped) => {
    const index = escapedMarkdown.push(escaped) - 1;
    return `${tokenPrefix}e${index}${TOKEN_END}`;
  });
  const { ir: parsed } = markdownToIRWithMeta(protectedMarkdown, {
    autolink: false,
    enableSpoilers: true,
    enableTaskLists: true,
    headingStyle: "rich",
    linkify: false,
    blockquotePrefix: "",
  });
  const protectedValues = [
    { prefix: `${tokenPrefix}e`, values: escapedMarkdown },
    { prefix: `${tokenPrefix}t`, values: rawTables },
    { prefix: `${tokenPrefix}m`, values: mentions },
    { prefix: `${tokenPrefix}i`, values: images },
    { prefix: `${tokenPrefix}h`, values: entities },
  ];
  const codeSpans = parsed.styles.filter(
    (span) => span.style === "code" || span.style === "code_block",
  );
  const codeBlocks = codeSpans.filter((span) => span.style === "code_block");
  const codeQuoteDepths = codeBlocks.length
    ? new Map(
        parsed.blocks
          ?.filter((block) => block.kind === "code_block")
          .map((block) => [block.start, block.blockquoteDepth]),
      )
    : undefined;
  const listMarkerEnds =
    codeBlocks.length && parsed.listItems?.length
      ? new Set(parsed.listItems.flatMap(({ listMarker }) => (listMarker ? [listMarker.end] : [])))
      : undefined;
  const sourceQuotes = codeBlocks.length
    ? parsed.styles.filter((span) => span.style === "blockquote")
    : [];
  const adjustedStyles = parsed.styles.flatMap((span) => {
    if (span.style !== "blockquote" || !codeBlocks.length) {
      return [span];
    }
    let start = span.start;
    const segments: MarkdownIR["styles"] = [];
    for (const codeBlock of codeBlocks) {
      if (codeBlock.start >= span.end) {
        break;
      }
      if (codeBlock.end <= start) {
        continue;
      }
      if (start < codeBlock.start) {
        segments.push({ ...span, start, end: codeBlock.start });
      }
      start = codeBlock.end;
      if (start >= span.end) {
        break;
      }
    }
    if (start < span.end) {
      segments.push(start === span.start ? span : { ...span, start });
    }
    return segments;
  });
  const codeRewritten = rewriteMarkdownIR(
    { ...parsed, styles: adjustedStyles },
    codeSpans.map((span, spanIndex) => {
      const codeStyle = span.style === "code_block" ? "code_block" : "code";
      const source = protectedValues.reduce(
        (text, protectedValue) => restoreTokens(text, protectedValue.prefix, protectedValue.values),
        parsed.text.slice(span.start, span.end),
      );
      const authoredDepth =
        codeStyle === "code_block" ? codeQuoteDepths?.get(span.start) : undefined;
      let quoteDepth = authoredDepth ?? 0;
      let hasTrailingQuotedText = false;
      if (codeStyle === "code_block") {
        for (const quote of sourceQuotes) {
          if (quote.start > span.start) {
            break;
          }
          if (authoredDepth === undefined && span.start < quote.end) {
            quoteDepth++;
          }
          hasTrailingQuotedText ||= quote.end > span.end;
          if (hasTrailingQuotedText && authoredDepth !== undefined) {
            break;
          }
        }
      }
      const marker = "`".repeat(
        Math.max(
          codeStyle === "code_block" ? 3 : 1,
          Math.max(0, ...(source.match(/`+/gu)?.map((run) => run.length) ?? [])) + 1,
        ),
      );
      let rendered: string;
      if (codeStyle === "code_block") {
        rendered = `${marker}\n${source}${marker}`;
      } else {
        const needsPadding =
          source.startsWith("`") ||
          source.endsWith("`") ||
          (source.startsWith(" ") && source.endsWith(" ") && source.trim().length > 0);
        rendered = `${marker}${needsPadding ? " " : ""}${source}${needsPadding ? " " : ""}${marker}`;
      }
      let quoted =
        quoteDepth > 0
          ? `${"> ".repeat(quoteDepth)}${rendered.replaceAll("\n", `\n${"> ".repeat(quoteDepth)}`)}`
          : rendered;
      if (codeStyle === "code_block" && listMarkerEnds?.has(span.start)) {
        quoted = `\n${quoted}`;
      }
      const next = codeSpans[spanIndex + 1];
      const followedByContent =
        codeStyle === "code_block" &&
        span.end < parsed.text.length &&
        (parsed.text[span.end] !== "\n" ||
          (next?.start === span.end && next.style === "code_block"));
      if ((hasTrailingQuotedText || followedByContent) && !quoted.endsWith("\n")) {
        quoted += "\n";
      }
      const index = codeRegions.push(quoted) - 1;
      return { start: span.start, end: span.end, text: `${tokenPrefix}c${index}${TOKEN_END}` };
    }),
  );
  const codeProtected = {
    ...codeRewritten,
    styles: codeRewritten.styles.filter(
      (span) => span.style !== "code" && span.style !== "code_block",
    ),
  };
  const quoteSpans = codeProtected.styles.filter((span) => span.style === "blockquote");
  const edits = quoteSpans.flatMap((span) => {
    const positions = [span.start];
    for (let index = span.start; index < span.end; index += 1) {
      if (codeProtected.text[index] === "\n" && index + 1 < span.end) {
        positions.push(index + 1);
      }
    }
    return positions.map((position) => ({ start: position, end: position, text: "> " }));
  });
  const rewritten = rewriteMarkdownIR(codeProtected, edits);
  const ir = {
    ...rewritten,
    styles: rewritten.styles.filter((span) => span.style !== "blockquote"),
  };
  const rendered = renderMarkdownWithMarkers(
    ir,
    {
      styleMarkers: MSTEAMS_MARKERS,
      escapeText: (text) => text,
      buildLink: (link) => ({
        start: link.start,
        end: link.end,
        open: "[",
        close: `](<${link.href.replace(/([\\<>])/gu, "\\$1")}>)`,
      }),
    },
    MSTEAMS_FORMAT_CAPABILITIES,
  );
  return protectedValues.reduce(
    (text, { prefix, values }) => restoreTokens(text, prefix, values),
    restoreTokens(rendered, `${tokenPrefix}c`, codeRegions),
  );
}
