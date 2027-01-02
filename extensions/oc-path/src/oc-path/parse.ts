import MarkdownIt, { type MarkdownIt as MarkdownItParser } from "markdown-it";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import {
  isCollection,
  isMap,
  isScalar,
  LineCounter,
  parseDocument,
  stringify,
  type Pair,
  type Scalar,
} from "yaml";
import type { AstBlock, AstItem, FrontmatterEntry, MdAst } from "./ast.js";
import { slugify } from "./slug.js";

type Token = ReturnType<MarkdownItParser["parse"]>[number];

const FENCE = "---";
const BOM = "﻿";

const md = new MarkdownIt({ html: true });

export function parseMdItemKeyValue(text: string): AstItem["kv"] {
  const match = /^([^:\r\n]+?)[ \t]*:\s*(.+)$/s.exec(text);
  const value = match === null ? "" : expectDefined(match[2], "item value capture").trim();
  return match === null || value === ""
    ? undefined
    : {
        key: expectDefined(match[1], "item key capture").trim(),
        value,
      };
}

export function parseMd(raw: string): MdAst {
  const withoutBom = raw.startsWith(BOM) ? raw.slice(BOM.length) : raw;
  const lines = withoutBom.split(/\r\n?|\n/);

  const fm = detectFrontmatter(lines);
  const bodyStartIdx = fm === null ? 0 : fm.endLine + 1;
  const bodyLines = lines.slice(bodyStartIdx);
  const bodyFileLine = bodyStartIdx + 1;

  const tokens = md.parse(bodyLines.join("\n"), {});
  const { preamble, blocks } = walkBlocks(tokens, bodyLines, bodyFileLine);

  return {
    kind: "md",
    raw,
    frontmatter: fm?.entries ?? [],
    ...(fm === null ? {} : { frontmatterEndLine: fm.endLine + 1 }),
    preamble,
    blocks,
  };
}

interface FrontmatterRange {
  readonly entries: readonly FrontmatterEntry[];
  readonly endLine: number;
}

function detectFrontmatter(lines: readonly string[]): FrontmatterRange | null {
  if (lines.length < 2 || lines.at(0) !== FENCE) {
    return null;
  }
  let closeIndex = -1;
  for (const [offset, line] of lines.slice(1).entries()) {
    if (line === FENCE) {
      closeIndex = offset + 1;
      break;
    }
  }
  if (closeIndex === -1) {
    return null;
  }
  const frontmatter = lines.slice(1, closeIndex);
  const lineCounter = new LineCounter();
  const frontmatterSource = frontmatter.join("\n") + "\n";
  const doc = parseDocument(frontmatterSource, {
    prettyErrors: false,
    lineCounter,
    keepSourceTokens: true,
  });
  const entries: FrontmatterEntry[] = [];
  if (doc.errors.length === 0 && isMap(doc.contents)) {
    for (const pair of doc.contents.items) {
      const { key } = pair;
      if (!isScalar(key) || !key.range) {
        continue;
      }
      const { line: keyLine, col } = lineCounter.linePos(key.range[0]);
      const source = expectDefined(frontmatter.at(keyLine - 1), "frontmatter key source line");
      if (col === 1 && key.source !== undefined && /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(key.source)) {
        const capture = source
          .slice(key.range[1] - key.range[0])
          .replace(/^\s*:/, "")
          .trim();
        entries.push({
          key: key.source,
          value: frontmatterText(pair, frontmatterSource, capture),
          line: keyLine + 1,
        });
      }
    }
    return { entries, endLine: closeIndex };
  }
  for (const [offset, line] of frontmatter.entries()) {
    const m = /^([a-zA-Z_][a-zA-Z0-9_-]*)\s*:\s*(.*)$/.exec(line);
    if (m !== null) {
      const key = expectDefined(m[1], "frontmatter key capture");
      const capture = expectDefined(m[2], "frontmatter value capture").trim();
      const prefixed = /^[&!]/.test(capture);
      const blockScalar = BLOCK_SCALAR_HEADER_RE.test(capture);
      const value =
        capture === "" ||
        capture.startsWith("#") ||
        (prefixed && /[ \t]#/.test(capture)) ||
        blockScalar
          ? (readIndentedValue(frontmatter, offset, { prefixed, blockScalar }) ?? unquote(capture))
          : unquote(capture);
      entries.push({ key, value, line: offset + 2 });
    }
  }
  return { entries, endLine: closeIndex };
}

const BLOCK_SCALAR_HEADER_RE = /^[|>](?:[+-]?\d*|\d*[+-]?)\s*(?:#.*)?$/;

function readIndentedValue(
  lines: readonly string[],
  keyIndex: number,
  { prefixed, blockScalar }: { prefixed: boolean; blockScalar: boolean },
): string | undefined {
  const sequenceItem = /^-(?:\s|$)/;
  let indentless: boolean | undefined;
  let boundary = lines.length;
  let stop = keyIndex + 1;
  for (; stop < lines.length; stop++) {
    const next = expectDefined(lines[stop], "frontmatter value line");
    if (!blockScalar && indentless === undefined && !/^\s*(?:#|$)/.test(next)) {
      indentless = sequenceItem.test(next);
    }
    if (next === "" || /^\s/.test(next)) {
      continue;
    }
    boundary = Math.min(boundary, stop);
    if (blockScalar || (!next.startsWith("#") && !(indentless && sequenceItem.test(next)))) {
      break;
    }
  }
  let source = lines.slice(keyIndex, stop).join("\n") + "\n";
  const options = { prettyErrors: false, keepSourceTokens: true };
  let doc = parseDocument(source, options);
  const closer = lines[stop];
  const addCloser =
    !blockScalar && doc.errors.length > 0 && closer !== undefined && /^[}\]]/.test(closer);
  if (addCloser) {
    source += closer + "\n";
    doc = parseDocument(source, options);
  }
  const error = doc.errors[0];
  if (error) {
    const firstPair = isMap(doc.contents) ? doc.contents.items[0] : undefined;
    const firstValue = firstPair?.value;
    const token = source[error.pos[0]];
    const unexpectedCloser = error.code === "UNEXPECTED_TOKEN" && (token === "]" || token === "}");
    const end =
      isCollection(firstValue) &&
      firstValue.flow &&
      (addCloser || (unexpectedCloser && firstPair && keyLineComment(firstPair)))
        ? firstValue.range?.[1]
        : (addCloser || boundary < stop) && (isCollection(firstValue) || isScalar(firstValue))
          ? firstValue.range?.[2]
          : undefined;
    if (end !== undefined && end < source.length && end <= error.pos[0]) {
      source = source.slice(0, end);
      doc = parseDocument(source, options);
    }
    if (doc.errors.length && boundary < stop) {
      source = lines.slice(keyIndex, boundary).join("\n") + "\n";
      doc = parseDocument(source, options);
    }
  }
  const pair = doc.errors.length === 0 && isMap(doc.contents) ? doc.contents.items[0] : undefined;
  if (pair?.value == null) {
    return undefined;
  }
  const { value } = pair;
  if (prefixed && isCollection(value) && value.flow && value.range && !keyLineComment(pair)) {
    return source.slice(source.indexOf(":") + 1, value.range[2]).trim();
  }
  return frontmatterText(pair, source);
}

function keyLineComment({ srcToken }: Pair) {
  const firstBreak = srcToken?.sep?.find((t) => t.type === "comment" || t.type === "newline");
  return firstBreak?.type === "comment" ? firstBreak : undefined;
}

function rawCollectionText(pair: Pair, source: string): string | undefined {
  const { key, value } = pair;
  if (!isScalar(key) || !key.range || !isCollection(value) || !value.range) {
    return undefined;
  }
  const comment = keyLineComment(pair);
  const raw = comment
    ? source.slice(key.range[1], comment.offset).replace(/[ \t]+$/, "") +
      source.slice(comment.offset + comment.source.length, value.range[1])
    : source.slice(key.range[1], value.range[1]);
  return raw.replace(/^\s*:\s*/, "").trimEnd();
}

function frontmatterText(pair: Pair, source: string, capture?: string): string {
  const { value } = pair;
  if (isScalar(value)) {
    return scalarText(value);
  }
  const comment = keyLineComment(pair);
  if (isCollection(value) && value.flow && (comment || capture !== undefined)) {
    const raw = rawCollectionText(pair, source);
    if (raw !== undefined) {
      return raw;
    }
  }
  if (isCollection(value) && comment) {
    value.commentBefore = value.commentBefore?.split("\n").slice(1).join("\n") || null;
  } else if (capture) {
    return unquote(capture);
  }
  try {
    return stringify(value, { verifyAliasOrder: false }).trimEnd();
  } catch {
    return rawCollectionText(pair, source) ?? unquote(capture ?? "");
  }
}

function scalarText(value: Scalar): string {
  return typeof value.value === "string" ? value.value : (value.source ?? "");
}

function unquote(value: string): string {
  const doc = parseDocument(value, { prettyErrors: false });
  if (doc.errors.length === 0 && isScalar(doc.contents)) {
    return doc.contents.value === null && doc.contents.source === ""
      ? value
      : scalarText(doc.contents);
  }
  if (doc.errors.length === 0 && doc.contents === null && value.startsWith("#")) {
    return "";
  }
  if (value.length >= 2) {
    const f = value.charCodeAt(0);
    const l = value.charCodeAt(value.length - 1);
    if (f === 34 || f === 39) {
      return f === l ? value.slice(1, -1) : value;
    }
  }
  return value;
}

function walkBlocks(
  tokens: readonly Token[],
  bodyLines: readonly string[],
  bodyFileLine: number,
): { preamble: string; blocks: AstBlock[] } {
  const h2: { tokenIdx: number; lineIdx: number; text: string }[] = [];
  for (const [i, t] of tokens.entries()) {
    if (t.type === "heading_open" && t.tag === "h2" && t.markup === "##" && t.map !== null) {
      const inline = tokens[i + 1];
      h2.push({
        tokenIdx: i,
        lineIdx: expectDefined(t.map.at(0), "heading token map start"),
        text: inline?.content ?? "",
      });
    }
  }

  if (h2.length === 0) {
    return { preamble: bodyLines.join("\n"), blocks: [] };
  }

  const firstHeading = expectDefined(h2.at(0), "non-empty heading list");
  const preamble = bodyLines.slice(0, firstHeading.lineIdx).join("\n");
  const blocks: AstBlock[] = [];

  for (const [h, heading] of h2.entries()) {
    const nextHeading = h2.at(h + 1);
    const start = heading.lineIdx;
    const end = nextHeading?.lineIdx ?? bodyLines.length;
    const tokenStart = heading.tokenIdx + 3;
    const tokenEnd = nextHeading?.tokenIdx ?? tokens.length;
    const blockTokens = tokens.slice(tokenStart, tokenEnd);
    const items: AstItem[] = [];
    for (const [i, t] of blockTokens.entries()) {
      if (t.type !== "list_item_open" || t.map === null) {
        continue;
      }
      let nestedDepth = 0;
      let text = "";
      let textLine: number | null = null;
      for (let j = i + 1; j < blockTokens.length; j++) {
        const x = expectDefined(blockTokens[j], "item scan index is in bounds");
        if (x.type === "list_item_close" && nestedDepth === 0) {
          break;
        }
        if (x.type === "bullet_list_open" || x.type === "ordered_list_open") {
          nestedDepth++;
        } else if (x.type === "bullet_list_close" || x.type === "ordered_list_close") {
          nestedDepth--;
        } else if (x.type === "inline" && nestedDepth === 0 && text === "") {
          text = x.content;
          textLine =
            x.map === null ? null : bodyFileLine + expectDefined(x.map.at(0), "inline source line");
        }
      }
      const kv = parseMdItemKeyValue(text);
      items.push({
        text,
        slug: slugify(kv?.key ?? text),
        line: bodyFileLine + expectDefined(t.map.at(0), "list item token map start"),
        textLine,
        ...(kv === undefined ? {} : { kv }),
      });
    }
    blocks.push({
      heading: heading.text,
      slug: slugify(heading.text),
      line: bodyFileLine + start,
      bodyText: bodyLines.slice(start + 1, end).join("\n"),
      items,
    });
  }

  return { preamble, blocks };
}
