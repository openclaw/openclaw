import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { containsAsciiControlCharacter } from "openclaw/plugin-sdk/string-normalization-runtime";
import { isMap, isScalar, isSeq, type Document, type Node, type Pair } from "yaml";
import type { AstBlock, AstItem, MdAst } from "./ast.js";
import { walkMdFrontmatter } from "./find-md-frontmatter.js";
import type { OnMatch, Slot, SlotSub, WalkContext } from "./find-types.js";
import type { JsoncValue } from "./jsonc/ast.js";
import { resolveJsoncPositionalSegment } from "./jsonc/resolve-value.js";
import type { JsonlAst, JsonlLine } from "./jsonl/ast.js";
import { keepOnlyLineAddressInSection, pickJsonlLine } from "./jsonl/line.js";
import type { OcPath, PredicateSpec } from "./oc-path.js";
import {
  MAX_SUB_SEGMENTS_PER_SLOT,
  MAX_TRAVERSAL_DEPTH,
  OcPathError,
  WILDCARD_RECURSIVE,
  WILDCARD_SINGLE,
  evaluatePredicate,
  formatOcPath,
  isOrdinalSeg,
  isPositionalSeg,
  isPredicateSeg,
  isUnionSeg,
  parseArrayIndexSegment,
  parsePredicateSeg,
  parseUnionSeg,
  quoteSeg,
  splitOcPathSlots,
  splitRespectingBrackets,
  unquoteSeg,
} from "./oc-path.js";
import { mdItemIndex } from "./resolve.js";
import { addressOf, asciiSlug, findBySlug } from "./slug.js";
import type { OcAst, OcMatch } from "./universal.js";
import { resolveOcPath } from "./universal.js";
import { derefYamlNode, resolveYamlPositionalSegment } from "./yaml/resolve.js";

interface OcPathMatch {
  readonly path: OcPath;
  readonly match: OcMatch;
}

export function findOcPaths(ast: OcAst, pattern: OcPath): readonly OcPathMatch[] {
  const subs = patternSubs(pattern);
  const needsExpansion = subs.some(
    (s) =>
      s.value === WILDCARD_SINGLE ||
      s.value === WILDCARD_RECURSIVE ||
      isPositionalSeg(s.value) ||
      isUnionSeg(s.value) ||
      isPredicateSeg(s.value),
  );
  if (!needsExpansion) {
    const m = resolveOcPath(ast, pattern);
    return m === null ? [] : [{ path: pattern, match: m }];
  }

  const out: OcPathMatch[] = [];
  const seen = new Set<string>();
  const flatPaths = ast.kind === "jsonc" || ast.kind === "yaml";
  const onMatch: OnMatch = (slotSubs) => {
    const path = repackSlotSubs(pattern, slotSubs, ast.kind);
    const block =
      ast.kind === "md" && path.section !== undefined && path.section !== "[frontmatter]"
        ? findBySlug(ast.blocks, unquoteSeg(path.section))
        : undefined;
    const index =
      block && path.item !== undefined ? mdItemIndex(block.items, path.item) : undefined;
    const key = JSON.stringify(
      flatPaths
        ? slotSubs.map(({ value }) => unquoteSeg(value))
        : ast.kind === "jsonl"
          ? [path.section, splitOcPathSlots(path.item, path.field).map(unquoteSeg)]
          : [path.section, index ?? path.item, path.field],
    );
    if (seen.has(key)) {
      return;
    }
    const match = resolveOcPath(ast, path);
    if (!match) {
      seen.add(key);
      return;
    }
    const address = reusablePath(ast, block, path, index);
    if (address) {
      seen.add(key);
      out.push({ path: address, match });
    }
  };
  const context: WalkContext = { onMatch, visited: new WeakMap(), kind: ast.kind };
  switch (ast.kind) {
    case "jsonc":
      if (ast.root !== null) {
        jsoncOps.walk(ast.root, subs, 0, [], context);
      }
      break;
    case "jsonl":
      walkJsonl(ast, subs, 0, [], context);
      break;
    case "md":
      walkMd({ kind: "root", ast }, subs, 0, [], context);
      break;
    case "yaml":
      if (ast.doc.contents !== null) {
        yamlDoc = ast.doc;
        try {
          yamlOps.walk(ast.doc.contents, subs, 0, [], context);
        } finally {
          yamlDoc = undefined;
        }
      }
      break;
  }

  return out;
}

function patternSubs(pattern: OcPath): readonly SlotSub[] {
  const out: SlotSub[] = [];
  for (const slot of ["section", "item", "field"] as const) {
    const value = pattern[slot];
    if (value !== undefined) {
      for (const sub of splitRespectingBrackets(value, ".")) {
        out.push({ slot, value: sub });
      }
    }
  }
  return out;
}

function repackSlotSubs(
  pattern: OcPath,
  slotSubs: readonly SlotSub[],
  kind: OcAst["kind"],
): OcPath {
  let runs: string[][] = [];
  let runSlot: Slot | undefined;
  for (const { slot, value } of slotSubs) {
    if (slot !== runSlot) {
      runs.push([]);
      runSlot = slot;
    }
    runs[runs.length - 1]?.push(value);
  }
  runs = kind === "jsonl" ? keepOnlyLineAddressInSection(runs) : runs;
  if (kind !== "md") {
    const firstValueRun = kind === "jsonl" ? 1 : 0;
    const valueRuns = runs.slice(firstValueRun);
    if (valueRuns.some((run) => run.length > MAX_SUB_SEGMENTS_PER_SLOT)) {
      const values = valueRuns.flat();
      runs = runs.slice(0, firstValueRun);
      for (let start = 0; start < values.length; start += MAX_SUB_SEGMENTS_PER_SLOT) {
        const lastSlot = runs.length === 2;
        runs.push(values.slice(start, lastSlot ? undefined : start + MAX_SUB_SEGMENTS_PER_SLOT));
        if (lastSlot) {
          break;
        }
      }
    }
  }
  const [section, item, field] = runs;
  return {
    file: pattern.file,
    ...(section !== undefined ? { section: section.join(".") } : {}),
    ...(item !== undefined ? { item: item.join(".") } : {}),
    ...(field !== undefined ? { field: field.join(".") } : {}),
    ...(pattern.session !== undefined ? { session: pattern.session } : {}),
  };
}

interface WalkOps<T extends object, Child extends object = T> {
  enumerate(
    node: T,
    matches?: (child: Child) => boolean,
  ): Iterable<{ keySub: string; child: Child }>;
  lookup(node: T, key: string): { keySub: string; child: Child } | null;
  positional(node: T, seg: string): { keySub: string; child: Child } | null;
  predicate(node: T, pred: PredicateSpec): Iterable<{ keySub: string; child: Child }>;
  walk(
    node: T | Child,
    subs: readonly SlotSub[],
    i: number,
    walked: readonly SlotSub[],
    context: WalkContext,
  ): void;
}

function checkDepth(walked: readonly SlotSub[]): void {
  if (walked.length > MAX_TRAVERSAL_DEPTH) {
    throw new OcPathError(
      `findOcPaths exceeded MAX_TRAVERSAL_DEPTH (${MAX_TRAVERSAL_DEPTH}) — likely a pathological pattern`,
      "OC_PATH_DEPTH_EXCEEDED",
    );
  }
}

function dispatchSeg<T extends object, Child extends object>(
  node: T,
  ops: WalkOps<T, Child>,
  subs: readonly SlotSub[],
  i: number,
  walked: readonly SlotSub[],
  context: WalkContext,
  memoIdentity: object = node,
): void {
  if (i >= subs.length) {
    context.onMatch(walked);
    return;
  }
  const remaining = subs.slice(i);
  let key: string;
  if (context.kind === "jsonc" || context.kind === "yaml") {
    key = JSON.stringify([
      remaining.map(({ value }) => value),
      walked.map(({ value }) => unquoteSeg(value)),
    ]);
  } else if (context.kind === "jsonl") {
    const firstSlot = walked[0]?.slot;
    const firstChange = walked.findIndex(({ slot }) => slot !== firstSlot);
    const boundary = firstChange < 0 ? walked.length : firstChange;
    key = JSON.stringify([
      remaining,
      walked.slice(0, boundary),
      walked.slice(boundary).map(({ value }) => unquoteSeg(value)),
    ]);
  } else {
    key = JSON.stringify([remaining, walked]);
  }
  const cycleKey = JSON.stringify(["active", remaining.map(({ value }) => value)]);
  const visited = context.visited.get(memoIdentity) ?? new Set<string>();
  if (visited.has(key) || visited.has(cycleKey)) {
    return;
  }
  context.visited.set(memoIdentity, visited.add(key));
  const cur = expectDefined(subs[i], "dispatch index checked by walker");

  if (isUnionSeg(cur.value)) {
    const alts = parseUnionSeg(cur.value);
    if (alts === null) {
      return;
    }
    for (const alt of alts) {
      const altSubs = subs.slice();
      altSubs[i] = { slot: cur.slot, value: alt };
      ops.walk(node, altSubs, i, walked, context);
    }
    return;
  }

  if (isPredicateSeg(cur.value)) {
    const pred = parsePredicateSeg(cur.value);
    if (pred === null) {
      return;
    }
    for (const m of ops.predicate(node, pred)) {
      ops.walk(m.child, subs, i + 1, [...walked, { slot: cur.slot, value: m.keySub }], context);
    }
    return;
  }

  if (cur.value === WILDCARD_RECURSIVE) {
    ops.walk(node, subs, i + 1, walked, context);
    visited.add(cycleKey);
    for (const m of ops.enumerate(node)) {
      const nextWalked: readonly SlotSub[] = [...walked, { slot: cur.slot, value: m.keySub }];
      ops.walk(m.child, subs, i + 1, nextWalked, context);
      ops.walk(m.child, subs, i, nextWalked, context);
    }
    visited.delete(cycleKey);
    return;
  }

  if (cur.value === WILDCARD_SINGLE) {
    for (const m of ops.enumerate(node)) {
      ops.walk(m.child, subs, i + 1, [...walked, { slot: cur.slot, value: m.keySub }], context);
    }
    return;
  }

  const m = isPositionalSeg(cur.value)
    ? ops.positional(node, cur.value)
    : ops.lookup(node, cur.value);
  if (m === null) {
    return;
  }
  ops.walk(m.child, subs, i + 1, [...walked, { slot: cur.slot, value: m.keySub }], context);
}

const jsoncOps: WalkOps<JsoncValue> = {
  *enumerate(node, matches) {
    if (node.kind === "object") {
      const entries = node.entries;
      const lastIndex = new Map(entries.map((e, idx) => [e.key, idx]));
      for (const [idx, e] of entries.entries()) {
        if (
          lastIndex.get(e.key) === idx &&
          !containsAsciiControlCharacter(e.key) &&
          (!matches || matches(e.value))
        ) {
          yield { keySub: quoteSeg(e.key), child: e.value };
        }
      }
    } else if (node.kind === "array") {
      for (const [idx, child] of node.items.entries()) {
        if (!matches || matches(child)) {
          yield { keySub: String(idx), child };
        }
      }
    }
  },
  lookup(node, key) {
    if (node.kind === "object") {
      const lookupKey = unquoteSeg(key);
      const e = node.entries.findLast((entry) => entry.key === lookupKey);
      return e === undefined
        ? null
        : { keySub: key === lookupKey ? quoteSeg(e.key) : key, child: e.value };
    }
    if (node.kind === "array") {
      const idx = parseArrayIndexSegment(unquoteSeg(key), node.items.length);
      if (idx === null) {
        return null;
      }
      return {
        keySub: key,
        child: expectDefined(node.items[idx], "parsed JSONC array index is in bounds"),
      };
    }
    return null;
  },
  positional(node, seg) {
    const concrete = resolveJsoncPositionalSegment(node, seg);
    if (concrete === null || containsAsciiControlCharacter(concrete)) {
      return null;
    }
    return jsoncOps.lookup(node, node.kind === "object" ? quoteSeg(concrete) : concrete);
  },
  *predicate(node, pred) {
    yield* jsoncOps.enumerate(node, (child) =>
      evaluatePredicate(jsoncChildFieldText(child, pred.key, "null"), pred),
    );
  },
  walk(node, subs, i, walked, context) {
    checkDepth(walked);
    dispatchSeg(node, jsoncOps, subs, i, walked, context);
  },
};

function walkJsonl(
  ast: JsonlAst,
  subs: readonly SlotSub[],
  i: number,
  walked: readonly SlotSub[],
  context: WalkContext,
): void {
  checkDepth(walked);
  if (i >= subs.length) {
    context.onMatch(walked);
    return;
  }
  if (walked.length === 0) {
    dispatchSeg(ast, jsonlOps, subs, i, walked, context);
  }
}

const jsonlOps: WalkOps<JsonlAst, JsonlLine> = {
  *enumerate(ast, matches) {
    for (const l of ast.lines) {
      if (l.kind === "value" && (!matches || matches(l))) {
        yield { keySub: `L${l.line}`, child: l };
      }
    }
  },
  lookup(ast, key) {
    const line = pickJsonlLine(ast, key);
    if (line === null) {
      return null;
    }
    const concreteAddr = line.kind === "value" ? `L${line.line}` : key;
    return { keySub: concreteAddr, child: line };
  },
  positional(ast, seg) {
    return jsonlOps.lookup(ast, seg);
  },
  *predicate(ast, pred) {
    yield* jsonlOps.enumerate(
      ast,
      (line) =>
        line.kind === "value" &&
        evaluatePredicate(jsoncChildFieldText(line.value, pred.key, null), pred),
    );
  },
  walk(child, subs, i, walked, context) {
    if (child.kind === "jsonl") {
      walkJsonl(child, subs, i, walked, context);
      return;
    }
    if (i >= subs.length) {
      context.onMatch(walked);
      return;
    }
    if (child.kind !== "value") {
      return;
    }
    jsoncOps.walk(child.value, subs, i, walked, context);
  },
};

let yamlDoc: Document | undefined;

const yamlOps: WalkOps<Node> = {
  *enumerate(node, matches) {
    if (isMap(node)) {
      const seen = new Set<string>();
      for (const p of (node as { items: readonly Pair[] }).items) {
        const key = String(isScalar(p.key) ? p.key.value : p.key);
        if (seen.has(key) || containsAsciiControlCharacter(key)) {
          continue;
        }
        seen.add(key);
        const child = derefYamlNode(yamlDoc, p.value);
        if (child !== null && (!matches || matches(child))) {
          yield { keySub: quoteSeg(key), child };
        }
      }
    } else if (isSeq(node)) {
      for (let idx = 0; idx < node.items.length; idx++) {
        const child = derefYamlNode(yamlDoc, node.items[idx]);
        if (child !== null && (!matches || matches(child))) {
          yield { keySub: String(idx), child };
        }
      }
    }
  },
  lookup(node, key) {
    if (isMap(node)) {
      const lookupKey = unquoteSeg(key);
      const pair = (node as { items: readonly Pair[] }).items.find((p) => {
        const k = isScalar(p.key) ? p.key.value : p.key;
        return String(k) === lookupKey;
      });
      const child = derefYamlNode(yamlDoc, pair?.value);
      return child === null
        ? null
        : { keySub: key === lookupKey ? quoteSeg(lookupKey) : key, child };
    }
    if (isSeq(node)) {
      const idx = parseArrayIndexSegment(unquoteSeg(key), node.items.length);
      if (idx === null) {
        return null;
      }
      const child = derefYamlNode(yamlDoc, node.items[idx]);
      return child === null ? null : { keySub: key, child };
    }
    return null;
  },
  positional(node, seg) {
    const concrete = resolveYamlPositionalSegment(node, seg);
    if (concrete === null || containsAsciiControlCharacter(concrete)) {
      return null;
    }
    return yamlOps.lookup(node, isMap(node) ? quoteSeg(concrete) : concrete);
  },
  *predicate(node, pred) {
    yield* yamlOps.enumerate(node, (child) =>
      evaluatePredicate(yamlChildFieldText(child, pred.key), pred),
    );
  },
  walk(node, subs, i, walked, context) {
    checkDepth(walked);
    dispatchSeg(node, yamlOps, subs, i, walked, context);
  },
};

function yamlChildFieldText(node: Node, key: string): string | null {
  if (!isMap(node)) {
    return null;
  }
  const pair = (node as { items: readonly Pair[] }).items.find((p) => {
    const k = isScalar(p.key) ? p.key.value : p.key;
    return String(k) === key;
  });
  return pair === undefined ? null : yamlScalarToText(derefYamlNode(yamlDoc, pair.value));
}

function yamlScalarToText(value: unknown): string | null {
  if (!isScalar(value)) {
    return null;
  }
  const scalar = value.value;
  if (typeof scalar === "string") {
    return scalar;
  }
  if (typeof scalar === "number" || typeof scalar === "boolean") {
    return String(scalar);
  }
  if (scalar === null) {
    return "null";
  }
  if (typeof scalar === "bigint" || typeof scalar === "symbol") {
    return scalar.toString();
  }
  if (scalar instanceof Date) {
    return scalar.toISOString();
  }
  return JSON.stringify(scalar) ?? null;
}

type MdLevel =
  | { readonly kind: "root"; readonly ast: MdAst }
  | { readonly kind: "block"; readonly block: AstBlock }
  | { readonly kind: "item"; readonly item: AstItem };

function walkMd(
  level: MdLevel,
  subs: readonly SlotSub[],
  i: number,
  walked: readonly SlotSub[],
  context: WalkContext,
): void {
  if (i >= subs.length) {
    context.onMatch(walked);
    return;
  }
  const cur = expectDefined(subs[i], "Markdown walk index checked above");

  if (level.kind === "root" && walked.length === 0 && cur.value === "[frontmatter]") {
    walkMdFrontmatter(level.ast, subs, i, context);
    return;
  }

  if (level.kind === "item") {
    walkMdItemField(level.item, subs, i, walked, context);
    return;
  }

  dispatchSeg(
    level,
    mdOps,
    subs,
    i,
    walked,
    context,
    level.kind === "root" ? level.ast : level.block,
  );
}

function walkMdItemField(
  item: AstItem,
  subs: readonly SlotSub[],
  i: number,
  walked: readonly SlotSub[],
  context: WalkContext,
): void {
  if (item.kv === undefined) {
    return;
  }
  const key = item.kv.key;
  let field: SlotSub | undefined;
  let recursive: SlotSub | undefined;
  const alternatives: string[] = [];
  for (let j = i; j < subs.length; j++) {
    const sub = expectDefined(subs[j], "Markdown field index checked above");
    alternatives.length = 0;
    alternatives.push(sub.value);
    let canSkip = false;
    let matches = false;
    for (const alternative of alternatives) {
      if (isUnionSeg(alternative)) {
        alternatives.push(...(parseUnionSeg(alternative) ?? []));
      } else if (alternative === WILDCARD_RECURSIVE) {
        canSkip = true;
      } else if (alternative === WILDCARD_SINGLE) {
        matches = true;
      } else if (isPredicateSeg(alternative)) {
        const pred = parsePredicateSeg(alternative);
        matches ||= pred !== null && mdItemMatchesPredicate(item, pred);
      } else {
        matches ||= key.toLowerCase() === unquoteSeg(alternative).toLowerCase();
      }
    }
    if (canSkip) {
      recursive ??= sub;
    } else {
      if (field || !matches) {
        return;
      }
      field = sub;
    }
  }
  const selected = field ?? recursive;
  if (selected) {
    context.onMatch([...walked, { slot: selected.slot, value: quoteSeg(key) }]);
  }
}

function fitsPath(path: OcPath): boolean {
  try {
    formatOcPath(path);
    return true;
  } catch (error) {
    if (error instanceof OcPathError && error.code === "OC_PATH_TOO_LONG") {
      return false;
    }
    throw error;
  }
}

function shorterMdSegment<T extends AstBlock | AstItem>(
  nodes: readonly T[],
  node: T,
  original: string,
): string | undefined {
  let shortest = original;
  for (const slug of [asciiSlug(node.slug), node.slug, node.slug.normalize("NFC")]) {
    const segment = quoteSeg(slug);
    if (
      Buffer.byteLength(segment) < Buffer.byteLength(shortest) &&
      findBySlug(nodes, slug) === node
    ) {
      shortest = segment;
    }
  }
  return shortest === original ? undefined : shortest;
}

function reusablePath(
  ast: OcAst,
  block: AstBlock | undefined,
  path: OcPath,
  index: number | undefined,
): OcPath | undefined {
  if (fitsPath(path)) {
    return path;
  }
  if (ast.kind !== "md" || !block) {
    return undefined;
  }
  const shorter = shorterMdSegment(ast.blocks, block, path.section ?? "");
  const compact = shorter === undefined ? path : { ...path, section: shorter };
  if (compact !== path && fitsPath(compact)) {
    return compact;
  }
  if (index !== undefined) {
    const ordinal = { ...compact, item: `#${index}` };
    if (fitsPath(ordinal)) {
      return ordinal;
    }
    const item = block.items[index];
    if (item) {
      const segment = shorterMdSegment(block.items, item, ordinal.item);
      if (segment !== undefined) {
        const fallback = { ...compact, item: segment };
        if (fitsPath(fallback)) {
          return fallback;
        }
      }
    }
  }
  return undefined;
}

function blockSlugCounts(items: readonly AstItem[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item.slug, (counts.get(item.slug) ?? 0) + 1);
  }
  return counts;
}

const mdOps: WalkOps<MdLevel> = {
  *enumerate(level, matches) {
    if (level.kind === "root") {
      const blocks = level.ast.blocks;
      for (const block of blocks) {
        const child = { kind: "block" as const, block };
        const address = addressOf(blocks, block);
        if (address === undefined) {
          continue;
        }
        if (!matches || matches(child)) {
          yield { keySub: quoteSeg(address), child };
        }
      }
      return;
    }
    if (level.kind === "block") {
      const items = level.block.items;
      const counts = blockSlugCounts(items);
      for (const [idx, item] of items.entries()) {
        const child = { kind: "item" as const, item };
        if (!matches || matches(child)) {
          const address = (counts.get(item.slug) ?? 0) > 1 ? undefined : addressOf(items, item);
          const seg = address === undefined ? `#${idx}` : quoteSeg(address);
          yield { keySub: seg, child };
        }
      }
    }
  },
  lookup(level, key) {
    if (level.kind === "root") {
      const target = unquoteSeg(key).toLowerCase();
      const block = findBySlug(level.ast.blocks, target);
      return block === undefined
        ? null
        : {
            keySub: quoteSeg(addressOf(level.ast.blocks, block) ?? target),
            child: { kind: "block", block },
          };
    }
    if (level.kind === "block") {
      const items = level.block.items;
      const index = mdItemIndex(items, key);
      const item = index === undefined ? undefined : items[index];
      if (item) {
        const keySub =
          isOrdinalSeg(key) || isPositionalSeg(key)
            ? key
            : quoteSeg(addressOf(items, item) ?? unquoteSeg(key));
        return { keySub, child: { kind: "item", item } };
      }
    }
    return null;
  },
  positional(level, seg) {
    return level.kind === "block" ? mdOps.lookup(level, seg) : null;
  },
  *predicate(level, pred) {
    yield* mdOps.enumerate(level, (child) =>
      child.kind === "block"
        ? child.block.items.some((item) => mdItemMatchesPredicate(item, pred))
        : child.kind === "item" && mdItemMatchesPredicate(child.item, pred),
    );
  },
  walk: walkMd,
};

function mdItemMatchesPredicate(item: AstItem, pred: PredicateSpec): boolean {
  if (item.kv === undefined) {
    return false;
  }
  if (item.kv.key.toLowerCase() !== pred.key.toLowerCase()) {
    return false;
  }
  return evaluatePredicate(item.kv.value, pred);
}

function jsoncChildFieldText(
  node: JsoncValue,
  key: string,
  nullText: "null" | null,
): string | null {
  if (node.kind !== "object") {
    return null;
  }
  const e = node.entries.findLast((entry) => entry.key === key);
  if (e === undefined) {
    return null;
  }
  const v = e.value;
  if (v.kind === "string") {
    return v.value;
  }
  if (v.kind === "number") {
    // Unsafe plain integers keep their source text; everything else compares by
    // its normalized String(value) reading, so `1e3` still matches `[id=1000]`.
    return v.raw ?? String(v.value);
  }
  if (v.kind === "boolean") {
    return String(v.value);
  }
  return v.kind === "null" ? nullText : null;
}
