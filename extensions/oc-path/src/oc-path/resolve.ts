import type { AstItem, MdAst } from "./ast.js";
import type { OcPath } from "./oc-path.js";
import {
  isOrdinalSeg,
  isPositionalSeg,
  parseOrdinalSeg,
  resolvePositionalSeg,
  unquoteSeg,
} from "./oc-path.js";
import { findBySlug } from "./slug.js";

export function resolveMdOcPath(ast: MdAst, path: OcPath) {
  if (path.section === "[frontmatter]") {
    if (path.item !== undefined && path.field !== undefined) {
      return null;
    }
    const key = path.item ?? path.field;
    if (key === undefined) {
      return null;
    }
    const entry = ast.frontmatter.find((e) => e.key === unquoteSeg(key));
    if (entry === undefined) {
      return null;
    }
    return { kind: "frontmatter", node: entry } as const;
  }

  if (path.section === undefined) {
    return { kind: "root", node: ast } as const;
  }

  const block = findBySlug(ast.blocks, unquoteSeg(path.section));
  if (block === undefined) {
    return null;
  }
  if (path.item === undefined) {
    return { kind: "block", node: block } as const;
  }

  let item: AstItem | undefined;
  if (isOrdinalSeg(path.item)) {
    const n = parseOrdinalSeg(path.item);
    if (n === null || n < 0 || n >= block.items.length) {
      return null;
    }
    item = block.items[n];
  } else if (isPositionalSeg(path.item)) {
    const concrete = resolvePositionalSeg(path.item, {
      indexable: true,
      size: block.items.length,
    });
    if (concrete === null) {
      return null;
    }
    item = block.items[Number(concrete)];
  } else {
    item = findBySlug(block.items, unquoteSeg(path.item));
  }
  if (item === undefined) {
    return null;
  }
  if (path.field === undefined) {
    return { kind: "item", node: item, block } as const;
  }

  if (item.kv === undefined) {
    return null;
  }
  if (item.kv.key.toLowerCase() !== unquoteSeg(path.field).toLowerCase()) {
    return null;
  }
  return { kind: "item-field", node: item, value: item.kv.value } as const;
}
