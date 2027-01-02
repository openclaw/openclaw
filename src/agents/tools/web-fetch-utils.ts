import { stripInlineLinks } from "@openclaw/normalization-core/markdown-plain-text";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  RAW_TEXT_TAGS,
  readRawTextOpenTagName,
  findRawTextOpenTagStart,
  startsLikeHtmlTag,
  readTagToken,
  readRawTextBounds,
  skipRawTextElement,
} from "../../../packages/markdown-core/src/html-scanner.js";
import { findMarkdownCodeRegions } from "../../../packages/markdown-core/src/markdown-code-regions.js";
import { stripInvisibleUnicode } from "../../infra/unicode-visibility.js";
import { decodeHtmlEntities } from "../../shared/html-entities.js";
import { readHtmlAttribute } from "./web-fetch-attributes.js";
import { sanitizeHtml } from "./web-fetch-visibility.js";

export type ExtractMode = "markdown" | "text";

const BLOCK_BREAK_TAGS = new Set([
  "p",
  "div",
  "section",
  "article",
  "header",
  "footer",
  "pre",
  "table",
  "tr",
  "ul",
  "ol",
  "dl",
  "dt",
  "dd",
  "address",
  "aside",
  "blockquote",
  "caption",
  "center",
  "details",
  "dialog",
  "dir",
  "fieldset",
  "figcaption",
  "figure",
  "form",
  "hgroup",
  "legend",
  "main",
  "menu",
  "nav",
  "search",
  "summary",
]);
const MAX_RENDER_CONTEXT_DEPTH = 32;
const MAX_BLOCK_BREAK_LOOKBACK = 64;

type RenderContext =
  | { kind: "root"; parts: string[] }
  | { kind: "title"; parts: string[] }
  | { kind: "anchor"; href: string | undefined; hasText: boolean; parts: string[] }
  | { kind: "heading"; level: number; parts: string[] }
  | { kind: "list-item"; parts: string[] }
  | { kind: "pre"; parts: string[] };

type RenderState = {
  extractMode?: ExtractMode;
  linksAsText?: boolean;
  title?: string;
  preBlocks: string[];
};

function decodeEntities(value: string): string {
  return decodeHtmlEntities(value.replace(/&nbsp;/gi, "\u00a0")).replaceAll("\u00a0", " ");
}

function readAnchorHref(rawTag: string): string | undefined {
  const value = readHtmlAttribute(rawTag, "href", "render");
  return value === undefined ? undefined : decodeEntities(value);
}

function escapePreMarkerText(value: string): string {
  return value.replaceAll("\u0000", "\u0000\u0000");
}

function escapeMarkdownLinkLabel(value: string): string {
  return value.replace(/[\\[\]]/g, "\\$&");
}

function escapeMarkdownLinkDestination(href: string): string {
  let depth = 0;
  for (const character of href) {
    depth += character === "(" ? 1 : character === ")" ? -1 : 0;
    if (depth < 0) {
      break;
    }
  }
  const destination = escapePreMarkerText(href)
    .replace(/[\\<>]/g, "\\$&")
    .replace(/\s/g, encodeURIComponent);
  return depth === 0 && !/\s/.test(href) ? destination : `<${destination}>`;
}

function appendText(stack: RenderContext[], value: string): void {
  const context = stack[stack.length - 1];
  context?.parts.push(context.kind === "pre" ? value : escapePreMarkerText(value));
  if (context?.kind === "anchor" && /\S/.test(value)) {
    context.hasText = true;
  }
}

function breakLineBeforeBlock(stack: RenderContext[]): void {
  const parts = stack[stack.length - 1]?.parts ?? [];
  let budget = MAX_BLOCK_BREAK_LOOKBACK;
  for (let i = parts.length - 1; i >= 0 && budget > 0; i -= 1, budget -= 1) {
    const part = parts[i]!;
    for (let j = part.length - 1; j >= 0 && budget > 0; j -= 1, budget -= 1) {
      if (part[j] !== " " && part[j] !== "\t") {
        if (part[j] !== "\n") {
          appendText(stack, "\n");
        }
        return;
      }
    }
  }
}

function formatPreformattedBlock(value: string, extractMode?: ExtractMode): string {
  const code = value.replace(/\r\n?/g, "\n");
  if (extractMode === "text") {
    return code;
  }
  let longestBacktickRun = 0;
  let currentBacktickRun = 0;
  for (const character of code) {
    if (character === "`") {
      currentBacktickRun += 1;
      longestBacktickRun = Math.max(longestBacktickRun, currentBacktickRun);
    } else {
      currentBacktickRun = 0;
    }
  }
  const fence = "`".repeat(Math.max(3, longestBacktickRun + 1));
  return `${fence}\n${code}${code.endsWith("\n") ? "" : "\n"}${fence}`;
}

function restorePreformattedBlocks(value: string, state: RenderState): string {
  return value.replace(/\0(?:\0|openclaw-pre-(\d+)\0)/g, (_match, index: string | undefined) =>
    index === undefined
      ? "\0"
      : formatPreformattedBlock(state.preBlocks[Number(index)]!, state.extractMode),
  );
}

function closeContext(context: RenderContext, parent: RenderContext, state: RenderState): void {
  if (context.kind === "pre") {
    const code = context.parts.join("");
    if (code.trim()) {
      const index = state.preBlocks.push(code) - 1;
      parent.parts.push(`\n\n\0openclaw-pre-${index}\0\n\n`);
    } else {
      parent.parts.push("\n");
    }
    return;
  }
  const label = normalizeWhitespace(context.parts.join(""));
  if (!label && context.kind !== "title" && !(context.kind === "anchor" && context.href)) {
    return;
  }
  if (context.kind === "title") {
    state.title ??= label || undefined;
    return;
  }
  if (parent.kind === "title") {
    parent.parts.push(label);
    return;
  }
  switch (context.kind) {
    case "root":
      return;
    case "anchor":
      parent.parts.push(
        state.extractMode !== "text" && !state.linksAsText && context.href && label
          ? `[${escapeMarkdownLinkLabel(label)}](${escapeMarkdownLinkDestination(context.href)})`
          : label || escapePreMarkerText(context.href || ""),
      );
      return;
    case "heading":
      if (parent.kind === "anchor") {
        parent.parts.push(label);
        parent.hasText ||= Boolean(label);
      } else {
        const prefix = state.extractMode === "text" ? "" : `${"#".repeat(context.level)} `;
        parent.parts.push(`\n${prefix}${label}\n`);
      }
      return;
    case "list-item":
      if (parent.kind === "anchor") {
        parent.hasText ||= Boolean(label);
      }
      parent.parts.push(`\n${state.extractMode === "text" ? "" : "- "}${label}`);
  }
}

function closeTopContext(stack: RenderContext[], state: RenderState): void {
  const context = stack.pop()!;
  closeContext(context, stack[stack.length - 1]!, state);
}

function closeThroughContext(
  stack: RenderContext[],
  kind: RenderContext["kind"],
  state: RenderState,
  requireAnchorText = false,
): boolean {
  for (let i = stack.length - 1; i > 0; i -= 1) {
    const context = stack[i];
    if (context?.kind === kind) {
      if (requireAnchorText && context.kind === "anchor" && !context.hasText) {
        return false;
      }
      while (stack.length > i) {
        closeTopContext(stack, state);
      }
      return true;
    }
  }
  return false;
}

function pushContext(
  stack: RenderContext[],
  context: Exclude<RenderContext, { kind: "root" }>,
  state: RenderState,
): void {
  while (stack.length >= MAX_RENDER_CONTEXT_DEPTH) {
    closeTopContext(stack, state);
  }
  stack.push(context);
}

export function htmlToMarkdown(
  html: string,
  options?: { linksAsText?: boolean; extractMode?: ExtractMode },
): { text: string; title?: string } {
  const root: RenderContext = { kind: "root", parts: [] };
  const stack: RenderContext[] = [root];
  const state: RenderState = {
    preBlocks: [],
    linksAsText: options?.linksAsText,
    extractMode: options?.extractMode,
  };
  const tableRowCellCounts: number[] = [];

  for (let i = 0; i < html.length;) {
    const ch = html[i];
    if (ch !== "<") {
      const nextTag = html.indexOf("<", i);
      const end = nextTag === -1 ? html.length : nextTag;
      appendText(stack, decodeEntities(html.slice(i, end)));
      i = end;
      continue;
    }

    const rawTextTagName = readRawTextOpenTagName(html, i);
    if (rawTextTagName) {
      i = skipRawTextElement(html, i, rawTextTagName);
      continue;
    }

    if (!startsLikeHtmlTag(html, i)) {
      appendText(stack, "<");
      i += 1;
      continue;
    }

    const read = readTagToken(html, i);
    if (!read) {
      const rawTextStart = findRawTextOpenTagStart(html, i + 1, html.length);
      if (rawTextStart !== -1) {
        i = rawTextStart;
        continue;
      }
      break;
    }
    const { token, next } = read;
    i = next;
    if (!token) {
      continue;
    }

    if (stack[stack.length - 1]?.kind === "pre" && token.name !== "pre") {
      if (token.name === "br" && !token.closing) {
        appendText(stack, "\n");
      }
      continue;
    }
    const kind =
      token.name === "title"
        ? "title"
        : token.name === "pre"
          ? "pre"
          : token.name === "a"
            ? "anchor"
            : /^h[1-6]$/.test(token.name)
              ? "heading"
              : token.name === "li"
                ? "list-item"
                : undefined;
    if (token.closing) {
      if (token.name === "tr") {
        tableRowCellCounts.pop();
      }
      if (kind) {
        closeThroughContext(stack, kind, state);
      } else if (BLOCK_BREAK_TAGS.has(token.name)) {
        appendText(stack, "\n");
      }
      continue;
    }

    if (RAW_TEXT_TAGS.has(token.name)) {
      i = readRawTextBounds(html, token.name, i).end;
      continue;
    }
    if (token.name === "tr" && !token.selfClosing) {
      tableRowCellCounts.push(0);
    }
    if ((token.name === "td" || token.name === "th") && !token.selfClosing) {
      const rowIndex = tableRowCellCounts.length - 1;
      if (rowIndex >= 0) {
        const cellCount = tableRowCellCounts[rowIndex] ?? 0;
        if (cellCount > 0) {
          appendText(stack, " | ");
        }
        tableRowCellCounts[rowIndex] = cellCount + 1;
      }
    }
    if (BLOCK_BREAK_TAGS.has(token.name)) {
      if (closeThroughContext(stack, "anchor", state, true)) {
        appendText(stack, " ");
      } else {
        breakLineBeforeBlock(stack);
      }
    }
    if (token.name === "pre") {
      appendText(stack, "\n");
    }
    if (token.name === "br" || token.name === "hr") {
      appendText(stack, "\n");
      continue;
    }
    if (!kind || token.selfClosing) {
      continue;
    }
    if (kind !== "title") {
      closeThroughContext(stack, "anchor", state, kind !== "anchor");
    }
    const context: Exclude<RenderContext, { kind: "root" }> =
      kind === "anchor"
        ? { kind, href: readAnchorHref(token.raw), hasText: false, parts: [] }
        : kind === "heading"
          ? { kind, level: Number.parseInt(token.name[1] ?? "1", 10), parts: [] }
          : { kind, parts: [] };
    pushContext(stack, context, state);
  }

  while (stack.length > 1) {
    closeTopContext(stack, state);
  }

  return {
    text: restorePreformattedBlocks(normalizeWhitespace(root.parts.join("")), state),
    title: state.title ? restorePreformattedBlocks(state.title, state) : state.title,
  };
}

function normalizeWhitespace(value: string): string {
  return value
    .replace(/\r/g, "")
    .replace(/(?<![ \t])[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function readBacktickRunEnd(value: string, start: number): number {
  let end = start + 1;
  while (value[end] === "`") {
    end += 1;
  }
  return end;
}

export function markdownToText(input: string): string {
  const markdown = input.replace(/^\uFEFF+/u, "");
  const codeBlocks: string[] = [];
  const hide = (literal: string) => (literal ? `\0${codeBlocks.push(literal) - 1}\0` : "");
  const hideBlock = (code: string) => {
    const ending = code.match(/\r?\n$/)?.[0] ?? "";
    return hide(code.slice(0, code.length - ending.length)) + ending;
  };
  let pos = 0;
  let text = "";
  for (const region of findMarkdownCodeRegions(markdown, {
    includeFenceBounds: true,
    includeIndentedText: true,
  })) {
    const { start, end, fence, indented } = region;
    const prose = markdown.slice(pos, indented?.lineStart ?? start);
    text += (fence ? prose.replace(/(^|[\r\n]) {1,3}$/, "$1") : prose).replaceAll("\0", "\0\0");
    pos = end;
    if (indented) {
      text += hide(indented.text);
      continue;
    }
    if (!fence) {
      const body = readBacktickRunEnd(markdown, start);
      text += hide(markdown.slice(body, end - (body - start)));
      continue;
    }
    const openEnd = fence.openEnd;
    const newline = /^(?:\r\n|[\r\n])/.exec(markdown.slice(openEnd, openEnd + 2));
    if (!newline && markdown[start] === "`") {
      text += markdown.slice(start, end).replaceAll("\0", "\0\0");
      continue;
    }
    let bodyStart = openEnd + (newline?.[0].length ?? 0);
    let bodyEnd = fence.closeStart ?? end;
    if (fence.closeStart === undefined && markdown[start] === "`") {
      let width = readBacktickRunEnd(markdown, start) - start;
      const parts: string[] = [];
      let from = bodyStart;
      const body = markdown.slice(bodyStart, bodyEnd);
      for (const match of body.matchAll(/^(`{3,})[^`\r\n]*(?:\r?\n|$)/gm)) {
        const at = bodyStart + match.index;
        const run = match[1]!.length;
        if (run >= width + 3) {
          parts.push(markdown.slice(from, at));
          from = at + match[0].length;
          width = run - width;
        } else if (parts.length && run === width && at + match[0].length === bodyEnd) {
          for (const part of parts) {
            text += hideBlock(part);
          }
          bodyStart = from;
          bodyEnd = at;
          pos = at + width;
          break;
        }
      }
    }
    text += hideBlock(markdown.slice(bodyStart, bodyEnd));
  }
  text += markdown.slice(pos).replaceAll("\0", "\0\0");
  text = stripInlineLinks(text, { images: "omit" });
  text = text.replace(/^#{1,6}\s+/gm, "");
  text = text.replace(/^[^\S\r\n\u2028\u2029]*[-*+]\s+/gm, "");
  text = text.replace(/^[^\S\r\n\u2028\u2029]*\d+\.\s+/gm, "");
  text = text.replace(/\\([!-/:-@[-`{-~])/g, "$1");
  return normalizeWhitespace(text).replace(
    /\0(?:\0|(\d+)\0)/g,
    (_match, index: string | undefined) =>
      index === undefined ? "\0" : codeBlocks[Number(index)]!,
  );
}

export function truncateWebFetchText(
  value: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (value.length <= maxChars) {
    return { text: value, truncated: false };
  }
  return { text: truncateUtf16Safe(value, maxChars), truncated: true };
}

export async function extractBasicHtmlContent(params: {
  html: string;
  extractMode: ExtractMode;
}): Promise<{ text: string; title?: string } | null> {
  const cleanHtml = await sanitizeHtml(params.html);
  const rendered = htmlToMarkdown(cleanHtml, { extractMode: params.extractMode });
  const text = stripInvisibleUnicode(rendered.text) || stripInvisibleUnicode(rendered.title ?? "");
  return text ? { text, title: rendered.title } : null;
}

export function sanitizeWebFetchUrl(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) <= 0x20) {
    end -= 1;
  }
  const trimmed = raw.slice(0, end).replace(/^\s+/, "");
  const repaired = trimmed.replace(/^(https?:\/\/)\s+/i, "$1");
  return repaired.replace(/^(https?:\/\/[^/?#\s]+)\s+$/i, "$1");
}
