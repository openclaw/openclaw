import { parse as parseMicromark, postprocess, preprocess } from "micromark";
import { cjkFriendlyExtension } from "micromark-extension-cjk-friendly";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import type { MarkdownTableMode } from "openclaw/plugin-sdk/config-contracts";
import { getMarkdownTableSource } from "openclaw/plugin-sdk/markdown-table-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  applyMarkdownTextEdits,
  findCodeRegions,
  isAutoLinkedFileRef,
  isInsideCode,
  markdownToIRWithMeta,
  type MarkdownTextEdit,
  type MarkdownLinkSpan,
  type MarkdownIR,
  renderMarkdownIRChunksWithinLimit,
  renderMarkdownWithMarkers,
  tokenizeHtmlTags,
} from "openclaw/plugin-sdk/text-chunking";
import {
  protectTelegramAssistantTranscriptRoleHeaders,
  TELEGRAM_ASSISTANT_TRANSCRIPT_PREFIX,
} from "./format-assistant-transcript.js";
import {
  transformUnprotectedTelegramHtmlText,
  wrapFileReferencesInHtml,
} from "./format-html-text.js";
import {
  decodeTelegramHtmlEntities,
  escapeTelegramHtml,
  escapeTelegramHtmlAttr,
  findTelegramHtmlEntityEnd,
  prepareTelegramHtmlTextSplitter,
  TELEGRAM_HTML_BLOCK_ISLAND_TAGS,
  TELEGRAM_TIME_TAG_ATTRS_PATTERN,
  type TelegramHtmlTextSplitter,
} from "./format-html.js";
import {
  isLiteralTelegramHtmlChild,
  isTelegramInlineTag,
  parseHtmlAttrs,
} from "./rich-blocks-html.js";
import { renderTelegramMonospaceGrid } from "./text-width.js";

export { escapeTelegramHtml } from "./format-html.js";

export type TelegramFormattedChunk = {
  html: string;
  text: string;
};

function buildTelegramLink(
  link: MarkdownLinkSpan,
  text: string,
  context: { origin: "authored" | "linkify" },
) {
  const href = link.href.trim();
  if (link.start === link.end || !/^(?:https?:\/\/|tg:\/\/|mailto:|tel:|#)/i.test(href)) {
    return null;
  }
  const label = text.slice(link.start, link.end);
  if (context.origin === "linkify" && isAutoLinkedFileRef(href, label)) {
    return null;
  }
  const safeHref = escapeTelegramHtmlAttr(href);
  return {
    start: link.start,
    end: link.end,
    open: `<a href="${safeHref}">`,
    close: "</a>",
  };
}

function buildTelegramCodeBlockOpen(span: { language?: string }): string {
  const attrs = span.language ? ` class="language-${escapeTelegramHtmlAttr(span.language)}"` : "";
  return `<pre><code${attrs}>`;
}

function renderTelegramHtml(ir: MarkdownIR, wrapFileRefs = true): string {
  const html = renderMarkdownWithMarkers(ir, {
    annotationMarkers: {
      assistant_transcript_role: {
        open: "<code>",
        close: "</code>",
        suppressNestedFormatting: true,
      },
    },
    styleMarkers: {
      bold: { open: "<b>", close: "</b>" },
      italic: { open: "<i>", close: "</i>" },
      strikethrough: { open: "<s>", close: "</s>" },
      code: { open: "<code>", close: "</code>" },
      code_block: { open: buildTelegramCodeBlockOpen, close: "</code></pre>" },
      spoiler: { open: "<tg-spoiler>", close: "</tg-spoiler>" },
      blockquote: { open: "<blockquote>", close: "</blockquote>" },
    },
    escapeText: escapeTelegramHtml,
    buildLink: buildTelegramLink,
  });
  const telegramHtml = renderSupportedTelegramHtml(html);
  return wrapFileRefs ? wrapFileReferencesInHtml(telegramHtml) : telegramHtml;
}

function shouldPreserveTelegramListBoundarySpacing(previous: string, next: string): boolean {
  const previousIndent = /^([ \t]*)[•*+-][ \t]+\S/.exec(previous)?.[1];
  const nextIndent = /^([ \t]*)(?:\d+[.)]|#{1,6})[ \t]+\S/.exec(next)?.[1];
  return (
    previousIndent !== undefined &&
    nextIndent !== undefined &&
    nextIndent.length <= previousIndent.length
  );
}

const TELEGRAM_ORDERED_ITEM_PATTERN = /^([ \t]*)\d+([.)])[ \t]+(?=\S)/;

function continuesEnclosingOrderedList(lines: readonly string[], index: number): boolean {
  const next = TELEGRAM_ORDERED_ITEM_PATTERN.exec(lines[index] ?? "");
  if (!next) {
    return false;
  }
  const nextIndent = next[1]?.length ?? 0;
  const bulletIndent = /^[ \t]*/.exec(lines[index - 1] ?? "")?.[0].length ?? 0;
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const line = lines[cursor] ?? "";
    const indent = /^[ \t]*/.exec(line)?.[0].length ?? 0;
    if (!line.trim() || indent > nextIndent) {
      continue;
    }
    const parent = TELEGRAM_ORDERED_ITEM_PATTERN.exec(line);
    return (
      parent !== null &&
      indent === nextIndent &&
      parent[2] === next[2] &&
      bulletIndent >= parent[0].length
    );
  }
  return false;
}

type TelegramMarkdownOptions = { richLists: boolean; tableMode?: MarkdownTableMode };

function quotePrefix(line: string, depth: number) {
  let end = 0;
  let column = 0;
  for (let i = 0; i < depth; i++) {
    const marker = /^([ \t]*)>[ \t]?/u.exec(line.slice(end));
    if (!marker || markdownColumn(marker[1] ?? "", column) - column > 3) {
      break;
    }
    end += marker[0].length;
    column = markdownColumn(marker[0], column);
  }
  return line.slice(0, end);
}

function spoilerBoundary(char: string, opening: boolean) {
  return (
    /[\s\p{P}\p{S}]/u.test(char) &&
    !/[*_~|`]/u.test(char) &&
    !(opening ? /[)\]}>]/u : /[([{<]/u).test(char)
  );
}

function markdownColumn(prefix: string, start = 0) {
  let column = start;
  for (const char of prefix) {
    column += char === "\t" ? 4 - (column % 4) : 1;
  }
  return column;
}

function quoteColumn(prefix: string) {
  return prefix.endsWith("\t") ? markdownColumn(prefix.slice(0, -1)) + 1 : markdownColumn(prefix);
}

function quoteDepth(prefix: string) {
  return prefix.match(/>/gu)?.length ?? 0;
}

function paragraphSeparators(source: string, kind: "line" | "cell") {
  const parser = parseMicromark({
    extensions: [
      { disable: { null: ["htmlFlow"] } },
      gfmStrikethrough({ singleTilde: false }),
      cjkFriendlyExtension(),
    ],
  });
  const events = postprocess(parser.document().write(preprocess()(source, undefined, true)));
  const protectedPipes = new Set<number>();
  if (kind === "cell") {
    let protectedThrough = 0;
    for (const [phase, token] of events) {
      if (
        phase === "enter" &&
        token.start.offset >= protectedThrough &&
        token.start.line === token.end.line &&
        (token.type === "codeText" || token.type === "link" || token.type === "image")
      ) {
        protectedThrough = token.end.offset;
        for (const match of source.slice(token.start.offset, protectedThrough).matchAll(/\|/gu)) {
          protectedPipes.add(token.start.offset + match.index);
        }
      }
    }
  }
  const lines =
    kind === "cell"
      ? source
          .replace(/\|/gu, (pipe, at: number) => (protectedPipes.has(at) ? "x" : pipe))
          .split("\n")
      : [];
  const breaks: [number, number][] = [];
  let paragraphEnd = 0;
  const parents: string[] = [];
  const tags = new Map<
    string,
    { count: number; line: number; column: number; standalone: boolean }[]
  >();
  let spoiler: { count: number; prose: boolean; line: number; column: number } | undefined;
  let lastPipe = 0;
  let lastFramed = 0;
  let lineStart = 0;
  const rows = lines.map((line, index) => {
    const row = { start: lineStart, last: -1, lastPipe, lastFramed };
    lineStart += line.length + 1;
    if (/^[ \t>]*\|.*(?<!\\)\|[ \t]*$/u.test(line)) {
      lastFramed = index + 1;
    }
    for (const match of line.matchAll(/(?<!\\)\|/gu)) {
      row.last = match.index;
      lastPipe = index + 1;
    }
    return row;
  });
  const priorPipe = (line: number, count = breaks.length) =>
    (breaks[count - 1]?.[0] ?? -1) >= (rows[line - 1]?.start ?? Infinity);
  const spansRows = (
    first: number,
    last: number,
    startColumn: number,
    endColumn: number,
    count = breaks.length,
  ) => {
    const opening = rows[first - 1];
    const closing = rows[last - 1];
    return (
      first !== last &&
      opening &&
      closing &&
      (priorPipe(first, count) ||
        closing.last >= endColumn - 1 ||
        closing.lastFramed > first ||
        (opening.last >= 0 &&
          closing.last >= 0 &&
          /[\p{L}\p{N}]/u.test(lines[first - 1]?.[startColumn - 2] ?? "") &&
          /[\p{L}\p{N}]/u.test(lines[last - 1]?.[endColumn - 1] ?? "")))
    );
  };
  let hardBreak = -1;
  let restoredThrough = 0;
  for (const [phase, token] of events) {
    if (
      token.type === "blockQuote" ||
      (phase === "enter" && token.type === "listItemPrefix") ||
      (phase === "exit" && (token.type === "listOrdered" || token.type === "listUnordered"))
    ) {
      for (const name of tags.keys()) {
        if (name !== "pre" && name !== "code") {
          tags.delete(name);
        }
      }
    }
    if (phase === "exit") {
      parents.pop();
      if (token.type === "paragraph" || token.type === "setextHeadingText") {
        if (kind === "cell") {
          tags.clear();
        }
        spoiler = undefined;
      }
      continue;
    }
    if (token.type === "paragraph") {
      paragraphEnd = token.end.offset;
    }
    const parent = parents.at(-1);
    parents.push(token.type);
    if (token.start.offset < restoredThrough) {
      continue;
    }
    if (
      kind === "cell" &&
      (token.type === "link" ||
        token.type === "image" ||
        token.type === "codeText" ||
        token.type === "htmlText") &&
      token.start.line !== token.end.line &&
      ((token.type === "htmlText" &&
        !tokenizeHtmlTags(source.slice(token.start.offset, token.end.offset)).next().value) ||
        (token.type === "codeText" &&
          (/(?:^|\|)[ \t]*`+[ \t]*(?:\||$)/u.test(lines[token.start.line - 1] ?? "") ||
            findCodeRegions(lines[token.end.line - 1] ?? "").some(
              (span) => span.start === token.end.column - 2,
            ))) ||
        spansRows(token.start.line, token.end.line, token.start.column, token.end.column))
    ) {
      restoredThrough = token.end.offset;
      for (const match of source
        .slice(token.start.offset, restoredThrough)
        .matchAll(/(?<!\\)\|/gu)) {
        breaks.push([token.start.offset + match.index, 0]);
      }
    }
    if (
      !parents.includes("paragraph") &&
      !(kind === "cell" && parents.includes("setextHeadingText"))
    ) {
      continue;
    }
    if (
      parents.includes("resource") ||
      parents.includes("reference") ||
      parents.includes("image")
    ) {
      continue;
    }
    if (token.type === "hardBreakEscape" || token.type === "hardBreakTrailing") {
      hardBreak = token.end.offset;
    } else if (
      token.type === "lineEnding" &&
      kind === "line" &&
      parent === "paragraph" &&
      token.start.offset !== hardBreak
    ) {
      breaks.push([token.end.offset, paragraphEnd]);
    } else if (token.type === "htmlText") {
      for (const tag of tokenizeHtmlTags(source.slice(token.start.offset, token.end.offset))) {
        const literal = tags.get("code")?.length
          ? "code"
          : tags.get("pre")?.length
            ? "pre"
            : undefined;
        if (
          tag.selfClosing ||
          isLiteralTelegramHtmlChild(literal, tag) ||
          (tag.name !== "pre" &&
            !isTelegramInlineTag(tag.name) &&
            !(
              TELEGRAM_HTML_BLOCK_ISLAND_TAGS.includes(tag.name) &&
              (parents.includes("listOrdered") || parents.includes("listUnordered"))
            ))
        ) {
          continue;
        }
        const stack = tags.get(tag.name) ?? [];
        if (tag.closing) {
          const open = stack.pop();
          if (
            open &&
            (kind === "line" ||
              ((open.line === token.end.line || !open.standalone) &&
                !spansRows(open.line, token.end.line, open.column, token.end.column, open.count)))
          ) {
            breaks.length = Math.min(open.count, breaks.length);
          }
        } else {
          const standalone =
            kind === "cell" &&
            (priorPipe(token.start.line) || /^[ \t]*\|/u.test(source.slice(token.end.offset)));
          if (standalone && (tag.name === "code" || tag.name === "pre")) {
            continue;
          }
          stack.push({
            count: breaks.length,
            line: token.start.line,
            column: token.start.column,
            standalone,
          });
          tags.set(tag.name, stack);
        }
      }
    } else if (token.type === "data") {
      const literal = tags.get("code")?.length || tags.get("pre")?.length;
      const text = source.slice(token.start.offset, token.end.offset);
      for (const match of text.matchAll(/\|\||\|/gu)) {
        const at = token.start.offset + match.index;
        if (!literal && match[0] === "||") {
          const styled = parent !== "paragraph" && parent !== "setextHeadingText";
          const before = source.slice(Math.max(0, at - 2), at).match(/.$/su)?.[0] ?? " ";
          const after = String.fromCodePoint(source.codePointAt(at + 2) ?? 32);
          const column = token.start.column + match.index;
          const closes =
            /[^\s|]/u.test(before) &&
            ((styled && /[*_~]/u.test(after)) || spoilerBoundary(after, false));
          if (
            spoiler &&
            (kind === "line" ||
              (closes &&
                !spansRows(
                  spoiler.line,
                  token.start.line,
                  spoiler.column,
                  column + 2,
                  spoiler.count,
                ) &&
                (breaks.length === spoiler.count + 1 ||
                  (spoiler.prose &&
                    ((rows[token.start.line - 1]?.lastPipe ?? 0) <= spoiler.line ||
                      /\p{P}/u.test(after))))))
          ) {
            breaks.length = Math.min(spoiler.count, breaks.length);
            spoiler = undefined;
            continue;
          }
          const placeholder =
            kind === "cell" &&
            /\p{Pd}/u.test(before) &&
            /^[\s>\p{Pd}]+$/u.test(
              lines[token.start.line - 1]?.slice(0, token.start.column - 1 + match.index) ?? "",
            );
          if (
            kind === "line" ||
            (!placeholder &&
              ((styled && /[*_~]/u.test(before)) || spoilerBoundary(before, true)) &&
              /[^\s|]/u.test(after))
          ) {
            spoiler = {
              count: breaks.length,
              line: token.start.line,
              column,
              prose: /^[ \t>]*[^ \t>|]/u.test(lines[token.start.line - 1] ?? ""),
            };
          }
        }
        if (kind === "cell" && !parents.includes("link")) {
          breaks.push([at, 0]);
        }
      }
    }
  }
  return new Map(breaks);
}

function preserveTelegramListBoundarySpacing(markdown: string): string {
  let codeRegions: ReturnType<typeof findCodeRegions> | undefined;
  let previousLine = "";
  let previousOffset = 0;
  let offset = 0;
  const lines = markdown.split("\n");
  return lines
    .map((line, index) => {
      const normalizedLine = line.replace(/\r$/, "");
      const insertBoundary =
        shouldPreserveTelegramListBoundarySpacing(previousLine, normalizedLine) &&
        !continuesEnclosingOrderedList(lines, index) &&
        !isInsideCode(previousOffset, (codeRegions ??= findCodeRegions(markdown))) &&
        !isInsideCode(offset, codeRegions);
      previousLine = normalizedLine;
      previousOffset = offset;
      offset += line.length + 1;
      return insertBoundary ? `\n${line}` : line;
    })
    .join("\n");
}

function telegramTableEdits(
  source: string,
  original?: ReturnType<typeof markdownToIRWithMeta>,
): MarkdownTextEdit[] {
  const lines = source.split("\n");
  if (
    lines.length < 3 ||
    !lines.some((line, index) => index > 0 && line.includes("-") && /^[ \t>:|-]+$/u.test(line))
  ) {
    return [];
  }
  const candidates = new Map<number, string>();
  const starts: number[] = [];
  const listBoundaries = new Set<number>();
  function inspect(existing?: typeof original) {
    let start = 0;
    const positions = new Map<number, number>();
    const probe = lines
      .map((line, index) => {
        starts[index] ??= start;
        const blank = candidates.get(index) ?? "";
        positions.set(start + blank.length, index);
        start += blank.length + line.length + 1;
        return blank + line;
      })
      .join("\n");
    const { tables, ir } =
      existing ??
      markdownToIRWithMeta(probe, {
        tableMode: "block",
        linkify: false,
        autolink: false,
      });
    if (!candidates.size) {
      for (const item of ir.listItems ?? []) {
        if (item.kind === "ordered" && item.sourceStartLine !== undefined) {
          listBoundaries.add(item.sourceStartLine);
        }
        if (item.sourceEndLine !== undefined && item.sourceEndLine < lines.length) {
          listBoundaries.add(item.sourceEndLine);
        }
      }
    }
    const headers = new Map<number, NonNullable<ReturnType<typeof getMarkdownTableSource>>>();
    for (const table of tables) {
      const range = getMarkdownTableSource(table);
      if (!range) {
        continue;
      }
      const line = probe.lastIndexOf("\n", range.start - 1) + 1;
      const header = positions.get(line);
      if (header !== undefined) {
        headers.set(header, range);
      }
    }
    return headers;
  }
  const initial = inspect(original);
  if (!initial.size) {
    return [];
  }
  for (const [header, { rows }] of initial) {
    for (let index = header + 2; index <= header + 1 + rows.length; index++) {
      const line = lines[index] ?? "";
      if (line.includes("|") && /^[ \t>]*[:|-][ \t:|-]*$/u.test(lines[index + 1] ?? "")) {
        candidates.set(index, (/^[ \t>]*/u.exec(line)?.[0] ?? "") + "\n");
      }
    }
  }
  let headers = candidates.size ? inspect() : initial;
  const count = candidates.size;
  for (const index of candidates.keys()) {
    if (!headers.has(index)) {
      candidates.delete(index);
    }
  }
  if (candidates.size !== count) {
    headers = candidates.size ? inspect() : initial;
  }
  const body = lines
    .map((line, index) => {
      const entry = headers.get(index);
      if (!entry) {
        return line;
      }
      const prefix = line.slice(0, entry.prefix.length);
      return prefix.padEnd(line.length, prefix === entry.prefix ? " " : "x");
    })
    .join("\n");
  const pipes = paragraphSeparators(body, "cell");
  const edits: MarkdownTextEdit[] = [];
  for (const [header, { rows, prefix }] of headers) {
    let tail: number | undefined;
    for (let i = header + 1 + rows.length; i > header + 1; i--) {
      const start = starts[i]!;
      if ([...lines[i]!.matchAll(/\|/gu)].some((match) => pipes.has(start + match.index))) {
        break;
      }
      tail = start;
    }
    if (tail !== undefined) {
      edits.push({ start: tail, end: tail, text: prefix + "\n" });
      const next = header + 2 + rows.length;
      if (initial.has(next) || listBoundaries.has(next)) {
        edits.push({ start: starts[next]!, end: starts[next]!, text: prefix + "\n" });
      }
    }
  }
  return edits;
}

export function parseTelegramMarkdown(
  markdown: string,
  { richLists, tableMode }: TelegramMarkdownOptions,
) {
  const source = (richLists ? markdown : preserveTelegramListBoundarySpacing(markdown)).replace(
    /\r\n?/gu,
    "\n",
  );
  const mode = !richLists && tableMode === "block" ? "code" : tableMode;
  const parse = (text: string, renderMode = mode) =>
    markdownToIRWithMeta(text, {
      assistantTranscriptRoleHeaders: true,
      linkify: true,
      enableSpoilers: true,
      enableTaskLists: richLists,
      headingStyle: richLists ? "rich" : "none",
      blockquotePrefix: "",
      tableMode: renderMode,
      allowAllLinkSchemes: true,
    });
  const scanMode = mode && mode !== "off" && source.includes("|") ? "block" : mode;
  const parsed = richLists ? parse(source, scanMode) : undefined;
  const listEdits = parsed ? telegramListEdits(source, parsed) : [];
  const adjusted = applyMarkdownTextEdits(source, listEdits);
  const tableEdits =
    mode && mode !== "off" && adjusted.text.includes("|")
      ? telegramTableEdits(adjusted.text, !listEdits.length ? parsed : undefined)
      : [];
  if (
    parsed &&
    (scanMode === mode || !parsed.tables.length) &&
    !listEdits.length &&
    !tableEdits.length
  ) {
    return parsed;
  }
  const final = applyMarkdownTextEdits(adjusted.text, tableEdits);
  const result = parse(final.text);
  if (!parsed?.ir.listItems || !listEdits.length) {
    return result;
  }
  const original = new Map<number, string>();
  for (const item of parsed.ir.listItems) {
    if (item.kind === "ordered" && item.sourceMarker && item.listMarker) {
      original.set(
        final.mapOffset(adjusted.mapOffset(item.sourceMarker.start)),
        parsed.ir.text.slice(item.listMarker.start, item.listMarker.end),
      );
    }
  }
  const { ir, tables } = result;
  const replacements: MarkdownTextEdit[] = [];
  for (const item of ir.listItems ?? []) {
    if (item.kind === "ordered" && item.sourceMarker && item.listMarker) {
      const text = original.get(item.sourceMarker.start);
      if (text && text !== ir.text.slice(item.listMarker.start, item.listMarker.end)) {
        replacements.push({ ...item.listMarker, text });
      }
    }
  }
  if (!replacements.length) {
    return result;
  }
  const { text, mapOffset } = applyMarkdownTextEdits(ir.text, replacements);
  ir.text = text;
  function remap(span?: { start?: number; end?: number }) {
    if (span?.start !== undefined) {
      span.start = mapOffset(span.start);
    }
    if (span?.end !== undefined) {
      span.end = mapOffset(span.end);
    }
  }
  for (const span of [
    ...ir.styles,
    ...ir.links,
    ...(ir.annotations ?? []),
    ...(ir.blocks ?? []),
    ...(ir.htmlTags ?? []),
  ]) {
    remap(span);
  }
  for (const item of ir.listItems ?? []) {
    remap(item);
    remap(item.listMarker);
    remap(item.taskMarker);
    if (item.contentStart !== undefined) {
      item.contentStart = mapOffset(item.contentStart);
    }
    if (item.contentEnd !== undefined) {
      item.contentEnd = mapOffset(item.contentEnd);
    }
  }
  for (const table of tables) {
    table.placeholderOffset = mapOffset(table.placeholderOffset);
  }
  return result;
}

function telegramListEdits(
  source: string,
  { ir, tables }: ReturnType<typeof markdownToIRWithMeta>,
): MarkdownTextEdit[] {
  if (!ir.listItems?.length) {
    return [];
  }
  const edits: MarkdownTextEdit[] = [];
  const masks: MarkdownTextEdit[] = [];
  for (const table of tables) {
    const range = getMarkdownTableSource(table);
    if (range) {
      const { start, end } = range;
      const text = source.slice(start, end).replace(/[^\n]+/gu, (line) => " ".repeat(line.length));
      masks.push({ start, end, text });
    }
  }
  const listSource = applyMarkdownTextEdits(source, masks).text;
  let breaks: Map<number, number> | undefined;
  type Owner = { start: number; end: number; indent: number; padding?: MarkdownTextEdit };
  const owners = new Map<number, Owner[]>();
  for (const item of ir.listItems) {
    if (item.sourceMarker && item.sourceContent) {
      const { start: marker, end } = item.sourceMarker;
      const line = source.lastIndexOf("\n", marker - 1) + 1;
      const prefix = source.slice(line, marker);
      const quote = quotePrefix(prefix, quoteDepth(prefix));
      const opened = owners.get(line) ?? [];
      const owner: Owner = {
        start: marker,
        end: item.sourceContent.end,
        indent: (item.sourceIndent ?? 0) - quoteColumn(quote),
      };
      const padding = /^[ \t]*/u.exec(source.slice(end))?.[0] ?? "";
      if (padding.includes("\t")) {
        const column = markdownColumn(source.slice(line, end));
        let width = 0;
        let count = 0;
        for (const char of padding) {
          width = markdownColumn(char, column + width) - column;
          count++;
          if (width > 4) {
            break;
          }
        }
        owner.padding = { start: end, end: end + count, text: " ".repeat(width) };
      }
      opened.push(owner);
      owners.set(line, opened);
    }
  }
  const literalIndent = new Map<number, string>();
  for (const block of ir.blocks ?? []) {
    if (block.kind !== "code_block" || block.sourceStartLine === undefined) {
      continue;
    }
    let line = block.sourceStartLine + (block.codeOrigin === "fenced" ? 1 : 0);
    for (const content of ir.text.slice(block.start, block.end).split("\n")) {
      const indent = /^ *(\t[ \t]*)/u.exec(content)?.[1];
      if (indent) {
        literalIndent.set(line, indent);
      }
      line++;
    }
  }
  for (const item of ir.listItems) {
    if (item.depth !== 0 || !item.sourceContent) {
      continue;
    }
    const { start, end } = item.sourceContent;
    const quoted = quoteDepth(source.slice(source.lastIndexOf("\n", start - 1) + 1, start));
    let releasedThrough = start;
    let releasedAt = -1;
    const active = (owners.get(source.lastIndexOf("\n", start - 1) + 1) ?? []).toReversed();
    let lineNumber = item.sourceStartLine ?? 0;
    for (const match of source.slice(start, end).trimEnd().matchAll(/\n/gu)) {
      lineNumber++;
      const at = start + match.index + 1;
      const quote = quotePrefix(source.slice(at), quoted);
      const lineStart = at + quote.length;
      const residual = quote.endsWith("\t") && markdownColumn(quote) > quoteColumn(quote);
      while (active.length && active.at(-1)!.end <= at) {
        active.pop();
      }
      const promotedIndent = active.findLast((owner) => owner.start < releasedAt)?.indent;
      const opened = owners.get(at);
      if (opened) {
        active.push(...opened.toReversed());
      }
      if (promotedIndent) {
        const raw = /^[ \t]*/u.exec(source.slice(lineStart))?.[0] ?? "";
        const literal = literalIndent.get(lineNumber);
        const indent = literal && raw.endsWith(literal) ? raw.slice(0, -literal.length) : raw;
        const remaining = markdownColumn(quote + indent) - quoteColumn(quote) - promotedIndent;
        if (remaining >= 0) {
          for (const owner of opened ?? []) {
            if (owner.padding) {
              edits.push(owner.padding);
            }
          }
          edits.push({
            start: lineStart - Number(residual),
            end: lineStart + indent.length,
            text: " ".repeat(remaining + Number(residual)),
          });
        }
      }
      if (at < releasedThrough || residual || !/[^ \t\n]/u.test(source[lineStart] ?? "")) {
        continue;
      }
      const paragraphEnd = (breaks ??= paragraphSeparators(listSource, "line")).get(at);
      if (paragraphEnd !== undefined) {
        edits.push({ start: at, end: at, text: quote + "\n" });
        releasedThrough = paragraphEnd;
        releasedAt = at;
        const resume = paragraphEnd + 1;
        if (resume < end && owners.has(resume)) {
          edits.push({
            start: resume,
            end: resume,
            text: quotePrefix(source.slice(resume), quoted) + "\n",
          });
        }
      }
    }
    if (releasedAt !== -1 && owners.has(end)) {
      edits.push({ start: end, end, text: quotePrefix(source.slice(end), quoted) + "\n" });
    }
  }
  return edits;
}

function parseTelegramLegacyMarkdown(markdown: string, tableMode?: MarkdownTableMode): MarkdownIR {
  return parseTelegramMarkdown(markdown ?? "", { richLists: false, tableMode }).ir;
}

export function markdownToTelegramHtml(
  markdown: string,
  options: { tableMode?: MarkdownTableMode; wrapFileRefs?: boolean } = {},
): string {
  const ir = parseTelegramLegacyMarkdown(markdown, options.tableMode);
  return renderTelegramHtml(ir, options.wrapFileRefs !== false);
}

const HTML_MODE_TAG_PATTERN = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^<>]*)>$/;
const ESCAPED_HTML_TAG_PATTERN =
  /&lt;(\/?)([a-zA-Z][a-zA-Z0-9-]*)(?![a-zA-Z0-9-])((?:(?!&[lg]t;).)*)&gt;/g;
const TELEGRAM_HTML_ANCHOR_PATTERN =
  /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi;
const TELEGRAM_HTML_BREAK_PATTERN = /<br\s*\/?>/gi;
const TELEGRAM_HTML_TAG_PATTERN = /<[^>]*>/g;
const TELEGRAM_RICH_HTML_TABLE_PATTERN = /<table\b[^>]*>[\s\S]*?<\/table>/gi;
const TELEGRAM_RICH_HTML_TABLE_ROW_PATTERN = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
const TELEGRAM_RICH_HTML_TABLE_CELL_PATTERN = /<(td|th)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
const TELEGRAM_HTML_CAPTION_PATTERN = /<caption\b[^>]*>([\s\S]*?)<\/caption>/i;
const TELEGRAM_HTML_COLSPAN_PATTERN = /(?:^|\s)colspan\s*=\s*(['"]?)\s*(\d+)\s*\1(?=\s|$)/i;
const TELEGRAM_SIMPLE_HTML_TAGS = new Set([
  "b",
  "strong",
  "i",
  "em",
  "u",
  "ins",
  "s",
  "strike",
  "del",
  "code",
  "pre",
  "tg-spoiler",
]);
const TELEGRAM_ATTR_HTML_TAG_PATTERNS = new Map([
  ["a", /^\s+href="[^"]+"\s*$/],
  ["span", /^\s+class="tg-spoiler"\s*$/],
  ["tg-emoji", /^\s+emoji-id="[^"]+"\s*$/],
  ["tg-time", TELEGRAM_TIME_TAG_ATTRS_PATTERN],
  ["blockquote", /^(\s+expandable)?\s*$/],
]);
const TELEGRAM_CODE_LANGUAGE_ATTR_PATTERN = /^\s+class="language-[^"]+"\s*$/;

function popLastTagName(tags: string[], name: string): boolean {
  const index = tags.lastIndexOf(name);
  if (index < 0) {
    return false;
  }
  tags.splice(index, 1);
  return true;
}

function isSupportedTelegramHtmlTag(closing: boolean, name: string, attrs: string): boolean {
  if (TELEGRAM_SIMPLE_HTML_TAGS.has(name)) {
    return attrs.trim() === "";
  }
  const pattern = TELEGRAM_ATTR_HTML_TAG_PATTERNS.get(name);
  return pattern !== undefined && (closing ? attrs.trim() === "" : pattern.test(attrs));
}

type AuthoredTelegramTags = {
  open: Array<{ name: string; ordinal: number }>;
  nextOrdinal: number;
  unmatched?: ReadonlySet<number>;
};

function preserveTelegramHtmlTag(
  rawTag: string,
  tags: AuthoredTelegramTags,
  escapeTag: (rawTag: string) => string,
): string {
  const match = HTML_MODE_TAG_PATTERN.exec(rawTag);
  if (!match) {
    return escapeTag(rawTag);
  }
  const closing = match[1] === "/";
  const tagName = normalizeLowercaseStringOrEmpty(match[2]);
  const attrs = match[3] ?? "";
  const languageCode =
    !closing && tagName === "code" && TELEGRAM_CODE_LANGUAGE_ATTR_PATTERN.test(attrs);
  if (!languageCode && !isSupportedTelegramHtmlTag(closing, tagName, attrs)) {
    return escapeTag(rawTag);
  }
  if (closing) {
    const index = tags.open.findLastIndex((tag) => tag.name === tagName);
    if (index < 0) {
      return escapeTag(rawTag);
    }
    tags.open.splice(index, 1);
    return rawTag;
  }
  const ordinal = tags.nextOrdinal++;
  if (tags.unmatched?.has(ordinal)) {
    return escapeTag(rawTag);
  }
  tags.open.push({ name: tagName, ordinal });
  return languageCode && !tags.open.some((tag) => tag.name === "pre") ? "<code>" : rawTag;
}

function balanceAuthoredTelegramTags(render: (tags: AuthoredTelegramTags) => string): string {
  const tags: AuthoredTelegramTags = { open: [], nextOrdinal: 0 };
  const html = render(tags);
  if (tags.open.length === 0) {
    return html;
  }
  const unmatched = new Set(tags.open.map((tag) => tag.ordinal));
  return render({ open: [], nextOrdinal: 0, unmatched });
}

function findTelegramHtmlTagEnd(text: string, start: number): number {
  for (let index = start + 1; index < text.length; index += 1) {
    if (text[index] === ">") {
      return index;
    }
    if (text[index] === "<") {
      return -1;
    }
  }
  return -1;
}

function escapeUnsupportedTelegramHtml(text: string): string {
  return balanceAuthoredTelegramTags((tags) => {
    let result = "";
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index]!;
      const end =
        char === "&"
          ? findTelegramHtmlEntityEnd(text, index)
          : char === "<"
            ? findTelegramHtmlTagEnd(text, index)
            : -1;
      if (end === -1) {
        result += char === "&" || char === "<" || char === ">" ? escapeTelegramHtml(char) : char;
        continue;
      }
      const raw = text.slice(index, end + 1);
      result += char === "&" ? raw : preserveTelegramHtmlTag(raw, tags, escapeTelegramHtml);
      index = end;
    }
    return result;
  });
}

export function resolveTelegramHtmlVisibleText(html: string): string {
  return decodeTelegramHtmlEntities(
    html.replace(TELEGRAM_HTML_BREAK_PATTERN, "\n").replace(TELEGRAM_HTML_TAG_PATTERN, ""),
  );
}

export function countTelegramHtmlVisibleCharacters(html: string): number {
  return resolveTelegramHtmlVisibleText(html).length;
}

export function telegramHtmlToPlainTextFallback(html: string): string {
  const withPlainTables = html.replace(TELEGRAM_RICH_HTML_TABLE_PATTERN, (tableHtml) => {
    const rows = parseTelegramRichHtmlTableRows(tableHtml);
    return rows.map((row) => row.join(" | ")).join("\n");
  });
  TELEGRAM_HTML_ANCHOR_PATTERN.lastIndex = 0;
  const withPlainLinks = withPlainTables.replace(
    TELEGRAM_HTML_ANCHOR_PATTERN,
    (
      _match: string,
      doubleQuotedHref: string | undefined,
      singleQuotedHref: string | undefined,
      unquotedHref: string | undefined,
      labelHtml: string,
    ) => {
      const href = decodeTelegramHtmlEntities(
        doubleQuotedHref ?? singleQuotedHref ?? unquotedHref ?? "",
      ).trim();
      const label = resolveTelegramHtmlVisibleText(labelHtml).trim();
      if (!href) {
        return escapeTelegramHtml(label);
      }
      return escapeTelegramHtml(!label || label === href ? href : `${label} (${href})`);
    },
  );
  return resolveTelegramHtmlVisibleText(withPlainLinks);
}

function promoteEscapedSupportedTelegramTags(text: string, tags: AuthoredTelegramTags): string {
  ESCAPED_HTML_TAG_PATTERN.lastIndex = 0;
  return text.replace(
    ESCAPED_HTML_TAG_PATTERN,
    (match, closing: string, name: string, attrs: string) =>
      preserveTelegramHtmlTag(`<${closing}${name}${attrs}>`, tags, () => match),
  );
}

function renderSupportedTelegramHtml(html: string): string {
  const promoted = html.includes("&lt;")
    ? balanceAuthoredTelegramTags((tags) =>
        transformUnprotectedTelegramHtmlText(html, ["code", "pre"], (text) =>
          promoteEscapedSupportedTelegramTags(text, tags),
        ),
      )
    : html;
  return protectTelegramAssistantTranscriptRoleHeaders(promoted);
}

function downgradeRichBlockTags(text: string, markdown: boolean): string {
  if (!text.includes("<")) {
    return text;
  }
  const codeRegions = markdown ? findCodeRegions(text) : [];
  const lists: Array<{ name: string; next: number }> = [];
  const items: number[] = [];
  const parts: string[] = [];
  let codeDepth = 0;
  let cursor = 0;
  let lineStart = true;
  let trailingBoundary = -1;
  const append = (value: string) => {
    parts.push(value);
    if (value) {
      if (trailingBoundary >= 0 && value.startsWith("\n")) {
        parts[trailingBoundary] = "";
      }
      trailingBoundary = -1;
      lineStart = value.endsWith("\n");
    }
  };
  const boundary = () => {
    if (!lineStart) {
      append("\n");
      trailingBoundary = parts.length - 1;
    }
  };
  for (const tag of tokenizeHtmlTags(text)) {
    const raw = tag.raw;
    append(text.slice(cursor, tag.start));
    cursor = tag.end;
    let escapeStart = tag.start;
    if (markdown) {
      while (escapeStart > 0 && text[escapeStart - 1] === "\\") {
        escapeStart -= 1;
      }
    }
    if (isInsideCode(tag.start, codeRegions) || (tag.start - escapeStart) % 2 === 1) {
      append(raw);
      continue;
    }
    if (tag.name === "code" || tag.name === "pre") {
      codeDepth = tag.closing ? Math.max(0, codeDepth - 1) : codeDepth + 1;
      append(raw);
      continue;
    }
    if (codeDepth > 0) {
      append(raw);
      continue;
    }
    switch (tag.name) {
      case "ul":
      case "ol":
        boundary();
        if (tag.closing) {
          lists.pop();
        } else {
          const listStart =
            tag.name === "ol" ? Number(parseHtmlAttrs(tag.raw).get("start") ?? 1) : 1;
          lists.push({
            name: tag.name,
            next: Number.isInteger(listStart) && listStart > 0 ? listStart : 1,
          });
        }
        break;
      case "li":
        if (tag.closing) {
          items.pop();
        } else {
          boundary();
          const list = lists.at(-1);
          const indent = "  ".repeat(Math.max(0, lists.length - 1));
          append(markdown ? indent.replaceAll(" ", "&#32;") : indent);
          items.push(parts.length);
          const marker = list?.name === "ol" ? `${list.next++}. ` : "• ";
          append(markdown ? marker.replace(/^\d/, (digit) => `&#${digit.charCodeAt(0)};`) : marker);
        }
        break;
      case "input": {
        const attrs = parseHtmlAttrs(tag.raw);
        if (!tag.closing && attrs.get("type")?.toLowerCase() === "checkbox") {
          const marker = attrs.has("checked") ? "[x] " : "[ ] ";
          const item = items.at(-1);
          if (item !== undefined) {
            parts[item] = marker;
          } else {
            append(marker);
          }
        } else {
          append(raw);
        }
        break;
      }
      case "aside":
        append(tag.closing ? "</blockquote>" : "<blockquote>");
        break;
      case "hr":
        break;
      default:
        append(raw);
    }
  }
  append(text.slice(cursor));
  if (trailingBoundary >= 0) {
    parts[trailingBoundary] = "";
  }
  return parts.join("");
}

export function renderTelegramHtmlText(
  text: string,
  options: {
    textMode?: "markdown" | "html";
    tableMode?: MarkdownTableMode;
    downgradeRichPromptTags?: boolean;
  } = {},
): string {
  const source =
    options.downgradeRichPromptTags === true
      ? downgradeRichBlockTags(text, options.textMode !== "html")
      : text;
  return options.textMode === "html"
    ? escapeUnsupportedTelegramHtml(normalizeTelegramLegacyHtmlTables(source))
    : markdownToTelegramHtml(source, { tableMode: options.tableMode });
}

function normalizeTelegramLegacyHtmlTables(html: string): string {
  const tags = tokenizeHtmlTags(html);
  const depth = { code: 0, pre: 0 };
  let nextTag: ReturnType<typeof tags.next> | undefined;
  TELEGRAM_RICH_HTML_TABLE_PATTERN.lastIndex = 0;
  return html.replace(TELEGRAM_RICH_HTML_TABLE_PATTERN, (tableHtml, offset: number) => {
    nextTag ??= tags.next();
    while (!nextTag.done && nextTag.value.start < offset) {
      const { name, closing } = nextTag.value;
      if (name === "code" || name === "pre") {
        depth[name] = closing ? Math.max(0, depth[name] - 1) : depth[name] + 1;
      }
      nextTag = tags.next();
    }
    if (depth.code > 0 || depth.pre > 0) {
      return tableHtml;
    }
    const rows = parseTelegramRichHtmlTableRows(tableHtml);
    return rows.length ? renderTelegramRichHtmlRawTableFallback(tableHtml, rows) : tableHtml;
  });
}

function parseTelegramHtmlColspan(attrs: string): number {
  const raw = TELEGRAM_HTML_COLSPAN_PATTERN.exec(attrs)?.[2];
  const value = raw ? Number.parseInt(raw, 10) : 1;
  return Number.isFinite(value) && value > 1 ? Math.min(value, 21) : 1;
}

function parseTelegramRichHtmlTableRows(tableHtml: string): string[][] {
  const rows: string[][] = [];
  TELEGRAM_RICH_HTML_TABLE_ROW_PATTERN.lastIndex = 0;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = TELEGRAM_RICH_HTML_TABLE_ROW_PATTERN.exec(tableHtml)) !== null) {
    const rowHtml = rowMatch[1] ?? "";
    const row: string[] = [];
    TELEGRAM_RICH_HTML_TABLE_CELL_PATTERN.lastIndex = 0;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = TELEGRAM_RICH_HTML_TABLE_CELL_PATTERN.exec(rowHtml)) !== null) {
      const attrs = cellMatch[2] ?? "";
      const text = telegramHtmlToPlainTextFallback(cellMatch[3] ?? "")
        .replace(/\s+/g, " ")
        .trim();
      row.push(text, ...Array.from({ length: parseTelegramHtmlColspan(attrs) - 1 }, () => ""));
    }
    if (row.length) {
      rows.push(row);
    }
  }
  return rows;
}

function renderTelegramRichHtmlRawTableFallback(
  tableHtml: string,
  rows: readonly string[][],
): string {
  const caption = telegramHtmlToPlainTextFallback(
    TELEGRAM_HTML_CAPTION_PATTERN.exec(tableHtml)?.[1] ?? "",
  ).trim();
  const tableText = renderTelegramMonospaceGrid(rows);
  return `<pre><code>${escapeTelegramHtml([caption, tableText].filter(Boolean).join("\n"))}</code></pre>\n\n`;
}

type TelegramHtmlTag = {
  name: string;
  raw: string;
};

function buildTelegramHtmlOpenPrefix(tags: TelegramHtmlTag[]): string {
  return tags.map((tag) => tag.raw).join("");
}

function buildTelegramHtmlCloseSuffix(tags: TelegramHtmlTag[]): string {
  return tags
    .toReversed()
    .map((tag) => `</${tag.name}>`)
    .join("");
}

function buildTelegramHtmlCloseSuffixLength(tags: TelegramHtmlTag[]): number {
  return tags.reduce((total, tag) => total + tag.name.length + 3, 0);
}

function splitTelegramHtmlChunksRaw(html: string, normalizedLimit: number): string[] {
  if (!html) {
    return [];
  }
  if (html.length <= normalizedLimit) {
    return [html];
  }

  const chunks: string[] = [];
  const openTags: TelegramHtmlTag[] = [];
  const suppressedTagNames: string[] = [];
  let current = "";
  let chunkHasPayload = false;

  const resetCurrent = () => {
    current = buildTelegramHtmlOpenPrefix(openTags);
    chunkHasPayload = false;
  };

  const flushCurrent = () => {
    if (!chunkHasPayload) {
      return;
    }
    chunks.push(`${current}${buildTelegramHtmlCloseSuffix(openTags)}`);
    resetCurrent();
  };

  const appendText = (segment: string) => {
    let findSplitIndex: TelegramHtmlTextSplitter | undefined;
    let start = 0;
    while (start < segment.length) {
      const available =
        normalizedLimit - current.length - buildTelegramHtmlCloseSuffixLength(openTags);
      let splitAt = start;
      if (available > 0) {
        if (segment.length - start <= available) {
          splitAt = segment.length;
        } else {
          findSplitIndex ??= prepareTelegramHtmlTextSplitter(segment);
          splitAt = findSplitIndex(start, available, current.length === 0);
        }
      }
      if (chunkHasPayload && splitAt <= start) {
        flushCurrent();
        continue;
      }
      if (current.length > 0 && (splitAt <= start || splitAt - start > available)) {
        suppressedTagNames.push(...openTags.map((tag) => tag.name));
        openTags.length = 0;
        resetCurrent();
        continue;
      }
      if (splitAt <= start) {
        throw new Error(
          `Telegram HTML chunk limit exceeded by leading entity (limit=${normalizedLimit})`,
        );
      }
      current += segment.slice(start, splitAt);
      chunkHasPayload = true;
      start = splitAt;
      if (start < segment.length) {
        flushCurrent();
      }
    }
  };

  resetCurrent();
  let lastIndex = 0;
  for (const tag of tokenizeHtmlTags(html)) {
    const tagStart = tag.start;
    const tagEnd = tag.end;
    appendText(html.slice(lastIndex, tagStart));

    const rawTag = tag.raw;
    const isClosing = tag.closing;
    const tagName = tag.name;
    const isSelfClosing = !isClosing && rawTag.trimEnd().endsWith("/>");

    if (!isClosing) {
      const nextCloseLength = isSelfClosing ? 0 : `</${tagName}>`.length;
      if (
        chunkHasPayload &&
        current.length +
          rawTag.length +
          buildTelegramHtmlCloseSuffixLength(openTags) +
          nextCloseLength >
          normalizedLimit
      ) {
        flushCurrent();
      }
    }

    const closingTagIndex = isClosing
      ? openTags.findLastIndex((openTag) => openTag.name === tagName)
      : -1;
    const closesSuppressedTag =
      isClosing && closingTagIndex < 0 && popLastTagName(suppressedTagNames, tagName);
    if (!closesSuppressedTag) {
      current += rawTag;
    }
    if (isSelfClosing) {
      chunkHasPayload = true;
    }
    if (closingTagIndex >= 0) {
      openTags.splice(closingTagIndex, 1);
    } else if (!isClosing && !isSelfClosing) {
      openTags.push(tag);
    }
    lastIndex = tagEnd;
  }

  appendText(html.slice(lastIndex));
  flushCurrent();
  return chunks.length > 0 ? chunks : [html];
}

export function splitTelegramHtmlChunks(html: string, limit: number): string[] {
  const normalizedLimit = Math.max(1, Math.floor(limit));
  if (Number.isNaN(normalizedLimit)) {
    throw new TypeError("Telegram HTML chunk limit must be numeric");
  }
  const chunks = splitTelegramHtmlChunksRaw(html, normalizedLimit);
  if (chunks.every((chunk) => protectTelegramAssistantTranscriptRoleHeaders(chunk) === chunk)) {
    return chunks;
  }

  const protectedContentLimit = normalizedLimit - TELEGRAM_ASSISTANT_TRANSCRIPT_PREFIX.length;
  if (protectedContentLimit < 1) {
    throw new Error(
      `Telegram HTML chunk limit cannot fit assistant transcript marker (limit=${normalizedLimit})`,
    );
  }
  return splitTelegramHtmlChunksRaw(html, protectedContentLimit).map((chunk) =>
    protectTelegramAssistantTranscriptRoleHeaders(chunk),
  );
}

export function markdownToTelegramChunks(
  markdown: string,
  limit: number,
  options: { tableMode?: MarkdownTableMode } = {},
): TelegramFormattedChunk[] {
  const ir = parseTelegramLegacyMarkdown(markdown, options.tableMode);
  return renderMarkdownIRChunksWithinLimit({
    ir,
    limit,
    renderChunk: renderTelegramHtml,
    measureRendered: (html) => html.length,
  }).map(({ source, rendered }) => ({
    html: rendered,
    text: source.text,
  }));
}

export function markdownToTelegramHtmlChunks(
  markdown: string,
  limit: number,
  options: { tableMode?: MarkdownTableMode } = {},
): string[] {
  return markdownToTelegramChunks(markdown, limit, options).map((chunk) => chunk.html);
}
