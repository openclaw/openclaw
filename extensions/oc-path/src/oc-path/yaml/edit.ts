import { isDeepStrictEqual } from "node:util";
import {
  isMap,
  isScalar,
  isSeq,
  LineCounter,
  parseDocument,
  visit,
  type Document,
  type Node,
  Scalar,
  type ScalarTag,
} from "yaml";
import { OcPathEditError } from "../edit-error.js";
import type { OcPath } from "../oc-path.js";
import { formatOcPath } from "../oc-path.js";
import { guardSentinel } from "../sentinel.js";
import { sourceLineEnding } from "../source.js";
import type { YamlAst } from "./ast.js";
import { parseYaml } from "./parse.js";
import { resolveYamlOcPath } from "./resolve.js";

export function setYamlOcPath(ast: YamlAst, path: OcPath, newValue: unknown): YamlAst {
  if (ast.doc.errors.length > 0) {
    throw new OcPathEditError("parse-error");
  }
  if (ast.doc.contents === null) {
    throw new OcPathEditError("no-root");
  }
  guardYamlSentinel(newValue, formatOcPath(path));

  const match = resolveYamlOcPath(ast, path);
  if (match === null || match.kind === "root") {
    throw new OcPathEditError("unresolved");
  }
  const segments = match.path;
  if (segments.some((segment) => segment !== null && typeof segment === "object")) {
    throw new OcPathEditError("unresolved");
  }
  if (!ast.doc.hasIn(segments)) {
    throw new OcPathEditError("unresolved");
  }

  const { doc: cloned, lineCounter, numericSources } = cloneDoc(ast);
  const previous = cloned.getIn(segments, true);
  if (isScalar(previous)) {
    if (previous.tag === "tag:yaml.org,2002:int" && !Number.isSafeInteger(newValue)) {
      throw new OcPathEditError("parse-error", "an explicit YAML integer requires a safe integer");
    }
    numericSources.delete(previous);
    if (
      newValue === "" &&
      previous.comment &&
      (previous.type === Scalar.BLOCK_LITERAL || previous.type === Scalar.BLOCK_FOLDED)
    ) {
      previous.type = Scalar.QUOTE_DOUBLE;
    }
  }
  cloned.setIn(segments, newValue);
  const rendered = stringifyDoc(cloned, ast.raw);
  return (
    spliceEditedScalar(ast, segments, rendered) ?? {
      kind: "yaml",
      raw: rendered,
      doc: cloned,
      lineCounter,
    }
  );
}

function spliceEditedScalar(
  ast: YamlAst,
  segments: readonly unknown[],
  rendered: string,
): YamlAst | undefined {
  const before = ast.doc.getIn(segments, true);
  const after = parseYaml(rendered);
  const edited = after.doc.getIn(segments, true);
  if (!isSingleLineScalar(before, ast.raw) || !isSingleLineScalar(edited, rendered)) {
    return undefined;
  }
  const spliced =
    ast.raw.slice(0, before.range[0]) +
    rendered.slice(edited.range[0], edited.range[1]) +
    ast.raw.slice(before.range[1]);
  if (!hasSameDocumentValue(spliced, rendered)) {
    return undefined;
  }
  const result = parseYaml(spliced);
  const written = result.doc.getIn(segments, true);
  return isScalar(written) && isDeepStrictEqual(written.toJSON(), edited.toJSON())
    ? result
    : undefined;
}

function isSingleLineScalar(
  node: unknown,
  source: string,
): node is Scalar & { range: [number, number, number] } {
  return (
    isScalar(node) &&
    node.range !== undefined &&
    node.range !== null &&
    node.type !== Scalar.BLOCK_LITERAL &&
    node.type !== Scalar.BLOCK_FOLDED &&
    !/[\r\n]/.test(source.slice(node.range[0], node.range[1]))
  );
}

export function insertYamlOcPath(
  ast: YamlAst,
  parentPath: OcPath,
  marker: "+" | { kind: "keyed"; key: string } | { kind: "indexed"; index: number },
  newValue: unknown,
): YamlAst {
  if (ast.doc.errors.length > 0) {
    throw new OcPathEditError("parse-error");
  }
  if (ast.doc.contents === null) {
    throw new OcPathEditError("no-root");
  }
  guardYamlSentinel(newValue, `${formatOcPath(parentPath)}/${formatInsertionMarker(marker)}`);

  const match = resolveYamlOcPath(ast, parentPath);
  if (match === null) {
    throw new OcPathEditError("unresolved");
  }
  const segments = match.kind === "root" ? [] : match.path;
  const { doc: cloned, lineCounter } = cloneDoc(ast);

  const parent = segments.length === 0 ? cloned.contents : cloned.getIn(segments, false);
  if (parent === undefined || parent === null) {
    throw new OcPathEditError("unresolved");
  }

  if (isMap(parent)) {
    if (typeof marker !== "object" || marker.kind !== "keyed") {
      throw new OcPathEditError("unresolved");
    }
    guardSentinel(marker.key, `${formatOcPath(parentPath)}/${formatInsertionMarker(marker)}`);
    if (
      parent.items.some(
        (pair) => String(isScalar(pair.key) ? pair.key.value : pair.key) === marker.key,
      )
    ) {
      throw new OcPathEditError("unresolved");
    }
    cloned.setIn([...segments, marker.key], newValue);
    return { kind: "yaml", raw: stringifyDoc(cloned, ast.raw), doc: cloned, lineCounter };
  }

  if (isSeq(parent)) {
    if (typeof marker === "object" && marker.kind === "keyed") {
      throw new OcPathEditError("unresolved");
    }
    if (marker === "+") {
      cloned.addIn(segments, newValue);
    } else if (typeof marker === "object" && marker.kind === "indexed") {
      const idx = Math.min(marker.index, parent.items.length);
      parent.items.splice(idx, 0, cloned.createNode(newValue) as Node);
    }
    return { kind: "yaml", raw: stringifyDoc(cloned, ast.raw), doc: cloned, lineCounter };
  }

  throw new OcPathEditError("unresolved");
}

function hasSameDocumentValue(a: string, b: string): boolean {
  try {
    const left = parseDocument(a, { prettyErrors: false });
    const right = parseDocument(b, { prettyErrors: false });
    if (left.errors.length > 0 || right.errors.length > 0) {
      return false;
    }
    return isDeepStrictEqual(left.toJS({ mapAsMap: true }), right.toJS({ mapAsMap: true }));
  } catch {
    return false;
  }
}

function stringifyDoc(doc: Document.Parsed, raw: string): string {
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const lineEnding = sourceLineEnding(raw);
  const text = doc.toString().replace(/\n/g, lineEnding);
  if (raw.endsWith("\n")) {
    return bom + text;
  }
  const withoutTerminator = text.slice(0, -lineEnding.length);
  return bom + (hasSameDocumentValue(text, withoutTerminator) ? withoutTerminator : text);
}

function formatInsertionMarker(
  marker: "+" | { kind: "keyed"; key: string } | { kind: "indexed"; index: number },
): string {
  if (marker === "+") {
    return "+";
  }
  return marker.kind === "keyed" ? `+${marker.key}` : `+${marker.index}`;
}

function guardYamlSentinel(value: unknown, ocPath: string): void {
  guardSentinel(value, ocPath);
  if (Array.isArray(value)) {
    value.forEach((item, index) => guardYamlSentinel(item, `${ocPath}/${index}`));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      guardSentinel(key, `${ocPath}/${key}`);
      guardYamlSentinel(child, `${ocPath}/${key}`);
    }
  }
}

function cloneDoc(ast: YamlAst): {
  doc: Document.Parsed;
  lineCounter: LineCounter;
  numericSources: WeakMap<Scalar, { value: number; source: string }>;
} {
  const lineCounter = new LineCounter();
  const numericSources = new WeakMap<Scalar, { value: number; source: string }>();
  const cloned = parseDocument(ast.raw, {
    keepSourceTokens: true,
    prettyErrors: false,
    lineCounter,
    customTags: (tags) =>
      tags.map((tag) => {
        if (
          typeof tag === "string" ||
          tag.collection !== undefined ||
          !["tag:yaml.org,2002:int", "tag:yaml.org,2002:float"].includes(tag.tag)
        ) {
          return tag;
        }
        const stringify = tag.stringify;
        if (typeof stringify !== "function") {
          return tag;
        }
        const preserveSource: NonNullable<ScalarTag["stringify"]> = (item, ...args) => {
          const original = numericSources.get(item);
          return original && Object.is(item.value, original.value)
            ? original.source
            : stringify(item, ...args);
        };
        return { ...tag, stringify: preserveSource };
      }),
  });
  visit(cloned, {
    Scalar(_key, node) {
      if (typeof node.value === "number" && node.source !== undefined) {
        numericSources.set(node, { value: node.value, source: node.source });
      }
    },
  });
  return { doc: cloned, lineCounter, numericSources };
}
