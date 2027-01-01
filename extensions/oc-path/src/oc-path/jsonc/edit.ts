import {
  applyEdits,
  findNodeAtLocation,
  format,
  type FormattingOptions,
  modify,
  type Node as JsoncParserNode,
  parseTree,
  visit,
} from "jsonc-parser/lib/esm/main.js";
import { OcPathEditError } from "../edit-error.js";
import { emitJsoncObjectEntries, guardedJsoncKeyPath } from "../emit.js";
import type { OcPath } from "../oc-path.js";
import { splitOcPathSlots } from "../oc-path.js";
import { guardSentinel } from "../sentinel.js";
import type { JsoncAst, JsoncValue } from "./ast.js";
import { findEffectiveJsoncNode, parseJsonc } from "./parse.js";
import { resolveJsoncValueOcPath } from "./resolve-value.js";

type JsoncEditPath = Array<string | number>;
const FORMATTING: FormattingOptions = { insertSpaces: true, tabSize: 2 };

type JsoncEditTarget = { readonly path: JsoncEditPath; readonly value: JsoncValue };

export function setJsoncOcPath(ast: JsoncAst, path: OcPath, newValue: JsoncValue): JsoncAst {
  if (ast.root === null) {
    throw new OcPathEditError("no-root");
  }

  const target = resolveEditTarget(ast.root, splitOcPathSlots(path.section, path.item, path.field));
  if (target === null) {
    throw new OcPathEditError("unresolved");
  }
  const tree = parseTree(ast.raw, [], { allowTrailingComma: true });
  const node = tree && findEffectiveJsoncNode(tree, target.path);
  if (!node) {
    throw new OcPathEditError("unresolved");
  }
  const content = JSON.stringify(
    jsoncValueToJson(newValue, `oc://${path.file}/${target.path.join("/")}`),
  );
  const replaced = applyEdits(ast.raw, [{ offset: node.offset, length: node.length, content }]);
  const range = { offset: node.offset, length: content.length };
  return reparse(
    applyEdits(replaced, format(replaced, range, { ...FORMATTING, keepLines: false })),
  );
}

export function insertJsoncOcPath(
  ast: JsoncAst,
  parentPath: OcPath,
  indexOrKey: number | string,
  newValue: JsoncValue,
): JsoncAst {
  if (ast.root === null) {
    throw new OcPathEditError("no-root");
  }

  const target = resolveEditTarget(
    ast.root,
    splitOcPathSlots(parentPath.section, parentPath.item, parentPath.field),
  );
  if (target === null) {
    throw new OcPathEditError("unresolved");
  }
  if (typeof indexOrKey === "string") {
    if (
      target.value.kind !== "object" ||
      target.value.entries.some((entry) => entry.key === indexOrKey)
    ) {
      throw new OcPathEditError("unresolved");
    }
    guardedJsoncKeyPath(indexOrKey, `oc://${[parentPath.file, ...target.path].join("/")}`);
  } else if (target.value.kind !== "array") {
    throw new OcPathEditError("unresolved");
  }

  const tree = parseTree(ast.raw, [], { allowTrailingComma: true });
  if (tree && findNodeAtLocation(tree, target.path) !== findEffectiveJsoncNode(tree, target.path)) {
    throw new OcPathEditError(
      "not-writable",
      "insertion under a duplicated key is ambiguous; merge the duplicate keys into one (keeping the last, effective value), then retry the insertion",
    );
  }
  const segment = typeof indexOrKey === "number" && indexOrKey < 0 ? -1 : indexOrKey;
  const editPath = [...target.path, segment];
  const value = jsoncValueToJson(newValue, `oc://${parentPath.file}/${editPath.join("/")}`);
  const container = tree && findEffectiveJsoncNode(tree, target.path);
  const ownLine = container && insertEntryOnOwnLine(ast.raw, container, segment, value);
  if (ownLine) {
    return reparse(ownLine);
  }
  const edits = modify(ast.raw, editPath, value, {
    formattingOptions: FORMATTING,
    isArrayInsertion: typeof segment === "number",
  });
  if (edits.length === 0) {
    throw new OcPathEditError("unresolved");
  }
  return reparse(applyEdits(ast.raw, edits));
}

function commentRanges(raw: string, from: number, to = raw.length): Array<[number, number]> {
  const comments: Array<[number, number]> = [];
  visit(
    raw,
    {
      onComment: (offset, length) => {
        if (offset >= from && offset + length <= to) {
          comments.push([offset, offset + length]);
        }
      },
    },
    { allowTrailingComma: true },
  );
  return comments;
}

function lineStartBefore(raw: string, offset: number): number {
  let index = offset;
  while (index > 0 && raw[index - 1] !== "\n" && raw[index - 1] !== "\r") {
    index -= 1;
  }
  return index;
}

const BLANK_LINE = /(?:\r\n|\r(?!\n)|\n)[ \t]*(?:\r\n|\r(?!\n)|\n)/;

function isLineBreak(char: string | undefined): boolean {
  return char === "\n" || char === "\r";
}

function lineBreakAt(raw: string, index: number): string {
  if (raw[index] === "\r") {
    return raw[index + 1] === "\n" ? "\r\n" : "\r";
  }
  return raw[index - 1] === "\r" ? "\r\n" : "\n";
}

function leadingCommentStart(raw: string, from: number, lineStart: number): number {
  let insertAt = lineStart;
  let cursor = lineStart;
  let commentLine = lineStart;
  let lineText = lineStart;
  for (const [start, end] of commentRanges(raw, from, lineStart).toReversed()) {
    const gap = cursor === insertAt ? /^[ \t]*(?:\r\n?|\n)$/ : /^[ \t]*$/;
    if (!gap.test(raw.slice(end, cursor))) {
      break;
    }
    if (start < commentLine) {
      commentLine = lineStartBefore(raw, start);
      lineText = commentLine;
      while (raw[lineText] === " " || raw[lineText] === "\t") {
        lineText += 1;
      }
    }
    cursor = start === lineText ? commentLine : start;
    if (cursor === commentLine) {
      insertAt = commentLine;
    }
  }
  return insertAt;
}

function commentAfterOpener(raw: string, from: number, lineStart: number): number | undefined {
  let index = from;
  while (raw[index] === " " || raw[index] === "\t") {
    index += 1;
  }
  const comments = new Map(commentRanges(raw, from, lineStart));
  const start = index;
  let end = comments.get(index);
  if (end === undefined) {
    return undefined;
  }
  for (;;) {
    let next = end;
    while (next < lineStart && /[ \t\r\n]/.test(raw[next] ?? "")) {
      next += 1;
    }
    if (BLANK_LINE.test(raw.slice(end, next))) {
      return undefined;
    }
    const nextEnd = comments.get(next);
    if (nextEnd === undefined) {
      return start;
    }
    end = nextEnd;
  }
}

function findSeparator(
  raw: string,
  from: number,
): { index: number; lineBreak: boolean; nextGroup?: number } | null {
  const comments = new Map(commentRanges(raw, from));
  let index = from;
  let lineBreak = false;
  let gapBreak = false;
  let nextGroup: number | undefined;
  let gapStart = from;
  for (;;) {
    const char = raw[index];
    if (char === ",") {
      if (BLANK_LINE.test(raw.slice(gapStart, index))) {
        nextGroup = undefined;
      }
      return { index, lineBreak: lineBreak || gapBreak, nextGroup };
    }
    if (char === " " || char === "\t" || char === "\r" || char === "\n") {
      gapBreak ||= isLineBreak(char);
      index += 1;
      continue;
    }
    const end = comments.get(index);
    if (end === undefined) {
      return null;
    }
    if (gapBreak) {
      if (nextGroup === undefined || BLANK_LINE.test(raw.slice(gapStart, index))) {
        nextGroup = index;
      }
    } else {
      lineBreak ||= /[\r\n]/.test(raw.slice(index, end));
    }
    index = end;
    gapStart = end;
  }
}

function commentsBeforeLineEnd(
  raw: string,
  from: number,
  comments = new Map(commentRanges(raw, from)),
): number | undefined {
  let index = from;
  for (;;) {
    while (raw[index] === " " || raw[index] === "\t") {
      index += 1;
    }
    if (isLineBreak(raw[index])) {
      return index;
    }
    const end = comments.get(index);
    if (end === undefined) {
      return undefined;
    }
    index = end;
  }
}

function separatorGroupEnd(
  raw: string,
  from: number,
): { lineEnd: number; detached: boolean } | undefined {
  const comments = new Map(commentRanges(raw, from));
  let lineEnd = commentsBeforeLineEnd(raw, from, comments);
  if (lineEnd === undefined) {
    return undefined;
  }
  for (;;) {
    let next: number = lineEnd;
    while (/[ \t\r\n]/.test(raw[next] ?? "")) {
      next += 1;
    }
    if (BLANK_LINE.test(raw.slice(lineEnd, next))) {
      return { lineEnd, detached: true };
    }
    const continuation = commentsBeforeLineEnd(raw, next, comments);
    if (continuation === undefined || continuation === next) {
      return { lineEnd, detached: false };
    }
    lineEnd = continuation;
  }
}

function indentBeforeComments(raw: string, lineStart: number, offset: number): string | undefined {
  const indent = /^[ \t]*/.exec(raw.slice(lineStart, offset))?.[0] ?? "";
  const comments = new Map(commentRanges(raw, lineStart, offset));
  let index = lineStart + indent.length;
  while (index < offset) {
    const end = comments.get(index);
    if (end === undefined) {
      return undefined;
    }
    index = end;
    while (raw[index] === " " || raw[index] === "\t") {
      index += 1;
    }
  }
  return indent;
}

function commentRunSpansLines(raw: string, from: number, to: number): boolean {
  const comments = new Map(commentRanges(raw, from, to));
  let index = from;
  for (;;) {
    const end = comments.get(index);
    if (end === undefined) {
      return false;
    }
    if (/[\r\n]/.test(raw.slice(index, end))) {
      return true;
    }
    index = end;
    while (raw[index] === " " || raw[index] === "\t") {
      index += 1;
    }
  }
}

function insertEntryOnOwnLine(
  raw: string,
  container: JsoncParserNode,
  segment: string | number,
  value: unknown,
): string | undefined {
  const entries = container.children ?? [];
  const appending = typeof segment === "string" || segment < 0 || segment >= entries.length;
  const anchor = appending ? entries.at(-1) : entries[segment];
  if (!anchor) {
    return undefined;
  }
  const anchorLine = lineStartBefore(raw, anchor.offset);
  const leading = commentRanges(raw, container.offset, anchor.offset);
  const spanning = leading.find(([start, end]) => start < anchorLine && end > anchorLine);
  const anchorOnOwnLine =
    indentBeforeComments(raw, spanning?.[1] ?? anchorLine, anchor.offset) !== undefined;
  let lineStart = anchorLine;
  for (const [start, end] of leading.toReversed()) {
    if (start < lineStart && end > lineStart) {
      lineStart = lineStartBefore(raw, start);
    }
  }
  const pastOpener = anchorLine > container.offset && lineStart <= container.offset;
  const indentLine = pastOpener ? anchorLine : lineStart;
  const indent = /^[ \t]*/.exec(raw.slice(indentLine, anchor.offset))?.[0] ?? "";
  const anchorEnd = anchor.offset + anchor.length;
  const newline = raw.slice(anchorEnd).search(/[\r\n]/);
  const eolAt = newline < 0 ? anchorLine - 1 : anchorEnd + newline;
  if (eolAt < 0) {
    return undefined;
  }
  const eol = lineBreakAt(raw, eolAt);
  const text = JSON.stringify(value, null, FORMATTING.tabSize).replaceAll("\n", eol + indent);
  const entry = typeof segment === "string" ? `${JSON.stringify(segment)}: ${text}` : text;
  if (!appending) {
    const previous = typeof segment === "number" ? entries[segment - 1] : undefined;
    const from = previous ? previous.offset + previous.length : container.offset + 1;
    const separator = previous ? findSeparator(raw, from) : null;
    if (previous && !separator) {
      return undefined;
    }
    if (
      previous &&
      separator?.nextGroup !== undefined &&
      !separatorGroupEnd(raw, separator.index + 1)?.detached
    ) {
      const groupLine = lineStartBefore(raw, separator.nextGroup);
      if (!/^[ \t]*$/.test(raw.slice(groupLine, separator.nextGroup))) {
        return undefined;
      }
      return `${raw.slice(0, from)},${raw.slice(from, groupLine)}${indent}${entry}${eol}${raw.slice(groupLine)}`;
    }
    if (separator && !/^[ \t]*(?:[\r\n]|$)/.test(raw.slice(separator.index + 1))) {
      let nextComment = separator.index + 1;
      while (raw[nextComment] === " " || raw[nextComment] === "\t") {
        nextComment += 1;
      }
      const leadsIntoAnchor = indentBeforeComments(raw, nextComment, anchor.offset) !== undefined;
      if (separator.lineBreak || commentRunSpansLines(raw, nextComment, anchor.offset)) {
        const group = separatorGroupEnd(raw, nextComment);
        if (group === undefined && !leadsIntoAnchor) {
          return undefined;
        }
        if (leadsIntoAnchor || !group?.detached) {
          return `${raw.slice(0, separator.index + 1)}${eol}${indent}${entry},${eol}${indent}${raw.slice(nextComment)}`;
        }
      }
    }
    if (!previous) {
      const openerComment = commentAfterOpener(raw, from, pastOpener ? anchor.offset : lineStart);
      if (openerComment !== undefined) {
        return `${raw.slice(0, from)}${eol}${indent}${entry},${eol}${indent}${raw.slice(openerComment)}`;
      }
    }
    if (indentBeforeComments(raw, lineStart, anchor.offset) === undefined) {
      return undefined;
    }
    const insertAt = leadingCommentStart(raw, from, lineStart);
    return `${raw.slice(0, insertAt)}${indent}${entry},${eol}${raw.slice(insertAt)}`;
  }
  if (!anchorOnOwnLine) {
    return undefined;
  }
  const comments = new Map(commentRanges(raw, anchorEnd));
  let tailEnd = anchorEnd;
  let trailingComma = false;
  for (;;) {
    while (raw[tailEnd] === " " || raw[tailEnd] === "\t") {
      tailEnd += 1;
    }
    if (raw[tailEnd] === "," && !trailingComma) {
      trailingComma = true;
      tailEnd += 1;
      continue;
    }
    const commentEnd = comments.get(tailEnd);
    if (commentEnd === undefined) {
      break;
    }
    tailEnd = commentEnd;
  }
  const closerOnLine = tailEnd === container.offset + container.length - 1;
  if (!closerOnLine && !isLineBreak(raw[tailEnd])) {
    return undefined;
  }
  const containerLine = lineStartBefore(raw, container.offset);
  const closerIndent = /^[ \t]*/.exec(raw.slice(containerLine, container.offset))?.[0] ?? "";
  return [
    raw.slice(0, anchorEnd),
    trailingComma ? "" : ",",
    closerOnLine ? raw.slice(anchorEnd, tailEnd).trimEnd() : raw.slice(anchorEnd, tailEnd),
    `${eol}${indent}${entry}${trailingComma ? "," : ""}`,
    closerOnLine ? `${eol}${closerIndent}` : "",
    raw.slice(tailEnd),
  ].join("");
}

function reparse(nextRaw: string): JsoncAst {
  const reparsed = parseJsonc(nextRaw);
  if (reparsed.root === null) {
    throw new OcPathEditError("unresolved");
  }
  return reparsed;
}

function resolveEditTarget(root: JsoncValue, segments: readonly string[]): JsoncEditTarget | null {
  const match = resolveJsoncValueOcPath(root, segments);
  return (
    match && {
      path: match.path,
      value: match.kind === "object-entry" ? match.node.value : match.node,
    }
  );
}

function jsoncValueToJson(value: JsoncValue, guardPath: string): unknown {
  if (value.kind === "null") {
    return null;
  }
  if (value.kind === "string" || value.kind === "number" || value.kind === "boolean") {
    guardSentinel(value.value, guardPath);
    return value.value;
  }
  if (value.kind === "array") {
    return value.items.map((item, index) => jsoncValueToJson(item, `${guardPath}/${index}`));
  }
  return Object.fromEntries(
    emitJsoncObjectEntries(value.entries, guardPath, (entry, path) => [
      entry.key,
      jsoncValueToJson(entry.value, path),
    ]),
  );
}
