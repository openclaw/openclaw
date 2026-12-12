import {
  applyEdits,
  findNodeAtLocation,
  format,
  type FormattingOptions,
  modify,
  type Node as JsoncParserNode,
  parseTree,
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
  // Replace the effective node, then format the new range as jsonc-parser's modify does.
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

// modify() inserts beside the neighboring entry and reformats that whole line, which moves the
// neighbor's trailing comment onto the new entry. When the neighbor owns its line, the new entry
// gets its own line instead and every existing byte stays in place. Other layouts use modify().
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
  const lineStart = raw.lastIndexOf("\n", anchor.offset - 1) + 1;
  const indent = raw.slice(lineStart, anchor.offset);
  const anchorEnd = anchor.offset + anchor.length;
  const newline = raw.indexOf("\n", anchorEnd);
  if (!/^[ \t]*$/.test(indent) || newline < 0) {
    return undefined;
  }
  const lineEnd = raw[newline - 1] === "\r" ? newline - 1 : newline;
  const eol = raw.slice(lineEnd, newline + 1);
  const text = JSON.stringify(value, null, FORMATTING.tabSize).replaceAll("\n", eol + indent);
  const entry = typeof segment === "string" ? `${JSON.stringify(segment)}: ${text}` : text;
  if (!appending) {
    // Comment lines directly above an entry describe it, so the new entry goes above them.
    let insertAt = lineStart;
    for (
      let above = raw.lastIndexOf("\n", insertAt - 2) + 1;
      insertAt > 0 && /^[ \t]*\/\/.*\r?\n$/.test(raw.slice(above, insertAt));
      above = raw.lastIndexOf("\n", above - 2) + 1
    ) {
      insertAt = above;
    }
    return `${raw.slice(0, insertAt)}${indent}${entry},${eol}${raw.slice(insertAt)}`;
  }
  // Only a comma, whitespace and one comment may follow the last entry on its line.
  const tail = /^[ \t]*(,?)[ \t]*(?:\/\/.*|\/\*(?:(?!\*\/).)*\*\/[ \t]*)?$/.exec(
    raw.slice(anchorEnd, lineEnd),
  );
  if (!tail) {
    return undefined;
  }
  const trailingComma = tail[1] === ",";
  return [
    raw.slice(0, anchorEnd),
    trailingComma ? "" : ",",
    raw.slice(anchorEnd, lineEnd),
    `${eol}${indent}${entry}${trailingComma ? "," : ""}`,
    raw.slice(lineEnd),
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
