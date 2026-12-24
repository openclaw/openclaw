import { escapeRegExp } from "openclaw/plugin-sdk/text-utility-runtime";
import { isAlias, isMap, isScalar, parseDocument } from "yaml";
import type { MdAst } from "./ast.js";
import { OcPathEditError } from "./edit-error.js";
import { replaceMdSource } from "./emit.js";
import { formatFrontmatterValue } from "./frontmatter-format.js";
import { formatOcPath, unquoteSeg, type OcPath } from "./oc-path.js";
import { resolveMdOcPath } from "./resolve.js";
import { guardSentinel } from "./sentinel.js";
import { sourceLineEnding, sourceLineOffset } from "./source.js";

export function setMdOcPath(ast: MdAst, path: OcPath, newValue: string): MdAst {
  guardSentinel(newValue, formatOcPath(path));
  if (path.section === "[frontmatter]") {
    const match = resolveMdOcPath(ast, path);
    if (match?.kind !== "frontmatter" || ast.frontmatterEndLine === undefined) {
      throw new OcPathEditError("unresolved");
    }
    const existing = match.node;
    const offset = sourceLineOffset(ast.raw, existing.line);
    const source = ast.raw.slice(offset, sourceLineOffset(ast.raw, ast.frontmatterEndLine));
    const prefix = /^[^:\r\n]*:[ \t]*/.exec(source)?.[0];
    const { contents, errors } = parseDocument(source.replace(/\r(?!\n)/g, "\n"), {
      keepSourceTokens: true,
      prettyErrors: false,
      logLevel: "silent",
    });
    const pair = isMap(contents) ? contents.items[0] : undefined;
    if (prefix === undefined || !isScalar(pair?.key) || pair.key.source !== existing.key) {
      throw new OcPathEditError("unresolved");
    }
    const value = pair.value;
    if (!value?.range) {
      throw new OcPathEditError("unresolved");
    }
    const [start, end, nodeEnd] = value.range;
    const invalidValue = errors.some(({ pos }) => pos[0] <= end || pos[0] < nodeEnd);
    const wouldDropComment =
      typeof pair.key.value !== "string" &&
      (source.slice(prefix.length, start).includes("#") ||
        (value.comment != null && end === nodeEnd));
    if (invalidValue || wouldDropComment) {
      throw new OcPathEditError("unresolved");
    }
    // A block header comment falls inside the value range being replaced.
    const props = value.srcToken?.type === "block-scalar" ? value.srcToken.props : undefined;
    const header = props?.[0];
    const comment = props?.find((token) => token.type === "comment");
    const headerComment =
      header?.type === "block-scalar-header" && comment && "source" in comment
        ? source.slice(header.offset + header.source.length, comment.offset + comment.source.length)
        : "";
    const separator =
      source.slice(0, end).match(/(?:\r\n|\r|\n)$/)?.[0] ?? (source[end] === "#" ? " " : "");
    let leading = prefix.endsWith(":") ? " " : "";
    const sep = pair.srcToken?.sep;
    if (sep?.some((token) => token.type === "comment" && token.offset < start)) {
      leading = source.slice(prefix.length, start);
      const tag = sep.find((token) => token.type === "tag");
      if (tag && "source" in tag) {
        leading =
          source.slice(prefix.length, tag.offset) +
          source.slice(tag.offset + tag.source.length, start).replace(/^[ \t]*/, "");
      }
      if (/[\r\n]$/.test(leading)) {
        leading += "  ";
      } else if (start === end && !/[ \t]$/.test(leading)) {
        leading += " ";
      }
    } else if (!isAlias(value) && value.anchor) {
      leading += `&${value.anchor} `;
    }
    const idx = ast.frontmatter.indexOf(existing);
    return replaceMdSource(
      ast,
      offset + prefix.length,
      offset + end,
      leading + formatFrontmatterValue(newValue) + headerComment + separator,
      (shifted) => ({
        ...shifted,
        frontmatter: shifted.frontmatter.map((entry, index) =>
          index === idx ? { ...entry, value: newValue } : entry,
        ),
      }),
    );
  }

  if (path.section === undefined || path.item === undefined || path.field === undefined) {
    throw new OcPathEditError("not-writable");
  }
  const match = resolveMdOcPath(ast, { ...path, field: undefined });
  if (match?.kind !== "item") {
    throw new OcPathEditError("unresolved");
  }
  const { node: item, block } = match;
  if (item.kv === undefined) {
    throw new OcPathEditError("no-item-kv");
  }
  if (item.kv.key.toLowerCase() !== unquoteSeg(path.field).toLowerCase()) {
    throw new OcPathEditError("unresolved");
  }
  if (newValue.trim() === "") {
    throw new OcPathEditError("parse-error", "Markdown item fields require a nonblank value");
  }
  if (item.textLine === null) {
    throw new OcPathEditError("not-writable");
  }
  const key = item.kv.key;
  const offset = sourceLineOffset(ast.raw, item.textLine);
  const prefix = new RegExp(`^([\\s\\S]*?${escapeRegExp(item.kv.key)}[ \\t]*:\\s*)`).exec(
    ast.raw.slice(offset),
  )?.[1];
  if (prefix === undefined) {
    throw new OcPathEditError("unresolved");
  }
  const start = offset + prefix.length;
  const lastLine =
    item.textLine + prefix.split(/\r\n?|\n/).length + item.kv.value.split(/\r\n?|\n/).length - 2;
  const lineEnd = sourceLineOffset(ast.raw, lastLine + 1);
  const ending = ast.raw.slice(start, lineEnd).match(/(?:\r\n|\r|\n)$/)?.[0] ?? "";
  const blockIdx = ast.blocks.indexOf(block);
  const itemIdx = block.items.indexOf(item);
  return replaceMdSource(
    ast,
    start,
    lineEnd - ending.length,
    newValue.replace(/\r\n?|\n/g, sourceLineEnding(ast.raw, true)),
    (shifted) => ({
      ...shifted,
      blocks: shifted.blocks.map((entry, index) =>
        index !== blockIdx
          ? entry
          : {
              ...entry,
              items: entry.items.map((child, childIndex) =>
                childIndex !== itemIdx ? child : { ...child, kv: { key, value: newValue } },
              ),
            },
      ),
    }),
  );
}
