import { isDeepStrictEqual } from "node:util";
import type { ConfigSchemaLookupResult as ProtocolConfigSchemaLookupResult } from "../../packages/gateway-protocol/src/schema/config.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { parseConfigPathArrayIndex } from "../shared/path-array-index.js";
import type { ConfigUiHints } from "./schema.hints.js";
import {
  appendLookupAllOf,
  createLookupContext,
  flattenLookupNode,
  flattenLookupPart,
  isLookupReference,
  LOOKUP_SCHEMA_COMPOSITION_KEYS,
  lookupReferenceRoot,
  lookupSchemaType,
  MAX_LOOKUP_REFERENCED_NODES,
  mergeLookupProjections,
  REJECTING_SCHEMA,
  type LookupAtom,
  type LookupContext,
  type LookupFlat,
  type LookupNode,
  type LookupPart,
} from "./schema.lookup-refs.js";
import {
  asSchemaObject,
  findWildcardHintMatch,
  schemaHasChildren,
  type ConfigJsonSchemaObject as JsonSchemaObject,
  type ConfigSchemaResponse,
} from "./schema.shared.js";

type JsonSchemaNode = Record<string, unknown>;

const LOOKUP_SCHEMA_STRING_KEYS = new Set([
  "$id",
  "$schema",
  "title",
  "description",
  "format",
  "pattern",
  "contentEncoding",
  "contentMediaType",
]);
const LOOKUP_SCHEMA_NUMBER_KEYS = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
]);
const LOOKUP_SCHEMA_BOOLEAN_KEYS = new Set([
  "additionalProperties",
  "uniqueItems",
  "deprecated",
  "readOnly",
  "writeOnly",
]);
const MAX_LOOKUP_PATH_SEGMENTS = 32;
const LOOKUP_SCHEMA_NESTED_FORM_DEPTH = 4;

type ConfigSchemaLookupChild = ProtocolConfigSchemaLookupResult["children"][number];
type ConfigSchemaReloadKind = NonNullable<ProtocolConfigSchemaLookupResult["reloadKind"]>;

type ConfigSchemaReloadMetadata = {
  kind: ConfigSchemaReloadKind;
};

type ConfigSchemaReloadMetadataResolver = (
  path: string,
) => ConfigSchemaReloadMetadata | null | undefined;

type ConfigSchemaLookupResult = Omit<ProtocolConfigSchemaLookupResult, "schema"> & {
  schema: JsonSchemaNode;
};

type LookupTrace = { references: boolean };

function normalizeLookupPath(path: string): string {
  return path
    .trim()
    .replace(/\[(\*|\d*)\]/g, (_match, segment: string) => `.${segment || "*"}`)
    .replace(/^\.+|\.+$/g, "")
    .replace(/\.+/g, ".");
}

function splitLookupPath(path: string): string[] {
  const normalized = normalizeLookupPath(path);
  return normalized ? normalized.split(".").filter(Boolean) : [];
}

function resolveItemsSchema(schema: JsonSchemaObject, index?: number): JsonSchemaObject | null {
  if (Array.isArray(schema.items)) {
    const entry =
      index === undefined
        ? schema.items.find((candidate) => typeof candidate === "object" && candidate !== null)
        : schema.items[index];
    return entry && typeof entry === "object" ? entry : null;
  }
  return schema.items && typeof schema.items === "object" ? schema.items : null;
}

function findLookupPatternMatches(schema: JsonSchemaObject, segment: string): unknown[] {
  return Object.entries(schema.patternProperties ?? {}).flatMap(([pattern, child]) => {
    try {
      return new RegExp(pattern).test(segment) ? [child] : [];
    } catch {
      return [];
    }
  });
}

function isLookupSubschema(value: unknown): boolean {
  return typeof value === "boolean" || (value !== null && typeof value === "object");
}

type LookupSearchResult = { schema: JsonSchemaObject; referenceRoot: JsonSchemaObject | null };

function searchLookupChild(
  schema: JsonSchemaObject,
  segment: string,
  referenceRoot: JsonSchemaObject | null,
): LookupSearchResult | null {
  const root = lookupReferenceRoot(schema, referenceRoot);
  const found = (child: unknown): LookupSearchResult | null => {
    const childSchema = asSchemaObject(child);
    return childSchema && { schema: childSchema, referenceRoot: root };
  };
  const properties = schema.properties;
  if (properties && Object.hasOwn(properties, segment)) {
    return found(properties[segment]);
  }
  for (const [pattern, child] of Object.entries(schema.patternProperties ?? {})) {
    try {
      if (new RegExp(pattern).test(segment)) {
        return found(child);
      }
    } catch {
      continue;
    }
  }
  const itemIndex = parseConfigPathArrayIndex(segment);
  const items = resolveItemsSchema(schema, itemIndex);
  if ((segment === "*" || itemIndex !== undefined) && items) {
    return found(items);
  }
  for (const key of LOOKUP_SCHEMA_COMPOSITION_KEYS) {
    const variants = schema[key];
    if (!Array.isArray(variants)) {
      continue;
    }
    for (const variant of variants) {
      const variantSchema = asSchemaObject(variant);
      const resolved = variantSchema ? searchLookupChild(variantSchema, segment, root) : null;
      if (resolved) {
        return resolved;
      }
    }
  }
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    return found(schema.additionalProperties);
  }
  return null;
}

export function resolveLookupChildSchema(
  schema: JsonSchemaObject,
  segment: string,
): JsonSchemaObject | null {
  return isBlockedObjectKey(segment)
    ? null
    : (searchLookupChild(schema, segment, null)?.schema ?? null);
}

function readsLookupReference(schema: JsonSchemaObject, segment?: string): boolean {
  const index =
    segment === undefined || segment === "*" || parseConfigPathArrayIndex(segment) !== undefined;
  const visited = new Map<JsonSchemaObject, number>();
  const visit = (value: unknown, depth: number): boolean => {
    const object = asSchemaObject(value);
    if (!object || (visited.get(object) ?? -1) >= depth) {
      return false;
    }
    visited.set(object, depth);
    const members = LOOKUP_SCHEMA_COMPOSITION_KEYS.flatMap((key) => {
      const entries: unknown = object[key];
      return Array.isArray(entries) ? entries : [];
    });
    if (isLookupReference(object) || members.some((member) => visit(member, depth))) {
      return true;
    }
    if (depth === 0) {
      return false;
    }
    const keyed =
      segment === undefined
        ? [
            ...Object.values(object.properties ?? {}),
            ...Object.values(object.patternProperties ?? {}),
          ]
        : [
            ...(object.properties && Object.hasOwn(object.properties, segment)
              ? [object.properties[segment]]
              : []),
            ...findLookupPatternMatches(object, segment),
          ];
    const additional =
      segment === undefined || keyed.length === 0 ? [object.additionalProperties] : [];
    const items = index ? [object.items].flat() : [];
    return [...keyed, ...additional, ...items].some((child) => visit(child, depth - 1));
  };
  return visit(schema, segment === undefined ? 2 : 1);
}

type LookupReading = "object" | "array";

type LookupReadingResult = {
  possible: boolean;
  closed: boolean;
  parts: LookupPart[];
  kind: "property" | "record-key" | null;
  invalidKey: boolean;
  required: boolean;
  rank?: readonly number[];
  forbids?: boolean;
};

type LookupSelection = {
  kind: ConfigSchemaPathSegmentKind | null;
  child: LookupNode | null;
  forbids: boolean;
  required: boolean;
};

type LookupFrame = { pending: boolean };

type LookupReadingEntry = {
  frame: LookupFrame;
  dependencies: Set<LookupFrame>;
  result?: LookupReadingResult | null;
};

type LookupSession = LookupContext & {
  readings: WeakMap<LookupFlat, Map<string, LookupReadingEntry>>;
  collectors: Set<LookupFrame>[];
  selections: WeakMap<LookupFlat, Map<string, LookupSelection>>;
};

const REJECTING_PART: LookupPart = { schema: REJECTING_SCHEMA, referenceRoot: null };

function createLookupSession(): LookupSession {
  return {
    ...createLookupContext(),
    readings: new WeakMap(),
    selections: new WeakMap(),
    collectors: [],
  };
}

function emptyLookupReading(possible: boolean): LookupReadingResult {
  return { possible, closed: false, parts: [], kind: null, invalidKey: false, required: false };
}

function compareLookupRanks(left: readonly number[] = [], right: readonly number[] = []): number {
  for (const [index, entry] of left.entries()) {
    const other = right[index];
    if (other === undefined || entry !== other) {
      return other === undefined ? 1 : entry - other;
    }
  }
  return left.length - right.length;
}

function lookupReadingForbids(
  session: LookupSession,
  result: LookupReadingResult,
): boolean | undefined {
  return (result.forbids ??=
    result.closed ||
    (result.parts.length > 0 && flattenLookupNode(session, { parts: result.parts })?.rejectsAll));
}

function readLookupUnion(
  session: LookupSession,
  branches: unknown[],
  atom: LookupAtom,
  segment: string,
  reading: LookupReading,
) {
  let possible = false;
  let open: LookupReadingResult | undefined;
  let forbidding: [LookupReadingResult, number] | undefined;
  for (const [branch, value] of branches.entries()) {
    if (!isLookupSubschema(value)) {
      continue;
    }
    const flat = flattenLookupPart(session, value, atom.referenceRoot, atom.referenced === true);
    const result = flat && readLookupSegment(session, flat, segment, reading);
    const forbids = result?.possible ? lookupReadingForbids(session, result) : false;
    if (!result || forbids === undefined) {
      return null;
    }
    possible ||= result.possible;
    if (result.possible && !forbids && result.parts.length > 0) {
      return { possible, open, selected: [result, branch] as const };
    }
    if (result.possible && !forbids) {
      open ??= result;
    } else if (result.possible && result.parts.length > 0) {
      forbidding ??= [result, branch];
    }
  }
  return { possible, open, selected: open ? undefined : forbidding };
}

function readLookupSegment(
  session: LookupSession,
  flat: LookupFlat,
  segment: string,
  reading: LookupReading,
): LookupReadingResult | null {
  let memo = session.readings.get(flat);
  if (!memo) {
    session.readings.set(flat, (memo = new Map()));
  }
  const key = `${reading}:${segment}`;
  const cached = memo.get(key);
  const collector = session.collectors.at(-1);
  if (cached?.frame.pending) {
    collector?.add(cached.frame);
    return emptyLookupReading(true);
  }
  if (cached?.result !== undefined && [...cached.dependencies].every(({ pending }) => pending)) {
    cached.dependencies.forEach((frame) => collector?.add(frame));
    return cached.result;
  }
  const entry: LookupReadingEntry = { frame: { pending: true }, dependencies: new Set() };
  memo.set(key, entry);
  session.collectors.push(entry.dependencies);
  try {
    entry.result = computeLookupReading(session, flat, segment, reading);
  } finally {
    session.collectors.pop();
    entry.frame.pending = false;
    entry.dependencies.delete(entry.frame);
  }
  entry.dependencies.forEach((frame) => collector?.add(frame));
  return entry.result;
}

function computeLookupReading(
  session: LookupSession,
  flat: LookupFlat,
  segment: string,
  reading: LookupReading,
): LookupReadingResult | null {
  const result = emptyLookupReading(!flat.rejectsAll);
  const add = (parts: LookupPart[], rank: readonly number[], kind: LookupReadingResult["kind"]) => {
    for (const part of parts) {
      if (
        !result.parts.some(
          ({ schema, referenceRoot, referenced }) =>
            schema === part.schema &&
            referenceRoot === part.referenceRoot &&
            referenced === part.referenced,
        )
      ) {
        result.parts.push(part);
      }
    }
    if (!result.rank || compareLookupRanks(rank, result.rank) < 0) {
      result.rank = rank;
    }
    if (kind === "property" || !result.kind) {
      result.kind = kind;
    }
  };
  const index = parseConfigPathArrayIndex(segment);
  for (const atom of flat.atoms) {
    const { schema, rank } = atom;
    const part = (value: unknown): LookupPart[] => [
      { schema: value, referenceRoot: atom.referenceRoot, referenced: atom.referenced },
    ];
    if (
      !result.possible ||
      (schema.type !== undefined && ![schema.type].flat().includes(reading))
    ) {
      return emptyLookupReading(false);
    }
    if (reading === "object") {
      const declared = schema.properties && Object.hasOwn(schema.properties, segment);
      const matches = findLookupPatternMatches(schema, segment);
      if (declared) {
        add(part(schema.properties?.[segment]), [...rank, 1], "property");
      }
      for (const match of matches) {
        add(part(match), [...rank, 1], "record-key");
      }
      const additional = declared || matches.length > 0 ? undefined : schema.additionalProperties;
      if (additional === false) {
        result.closed = true;
      } else if (additional === true) {
        result.kind ??= "record-key";
      } else if (asSchemaObject(additional)) {
        add(part(additional), [...rank, 4], "record-key");
      }
      result.required ||= schema.required?.includes(segment) === true;
      result.invalidKey ||= !propertyNameSchemaAllows(schema.propertyNames, segment);
    } else {
      const items: unknown = schema.items;
      const entry = Array.isArray(items) ? items[index ?? 0] : items;
      if (isLookupSubschema(entry) && (entry !== true || Array.isArray(items))) {
        add(part(entry), [...rank, 2], null);
      }
    }
    for (const [slot, key] of (["anyOf", "oneOf"] as const).entries()) {
      const branches: unknown = schema[key];
      if (!Array.isArray(branches)) {
        continue;
      }
      const union = readLookupUnion(session, branches, atom, segment, reading);
      if (!union) {
        return null;
      }
      const [selected, branch] = union.selected ?? [];
      result.possible &&= union.possible;
      if (selected) {
        const parts = selected.closed ? [...selected.parts, REJECTING_PART] : selected.parts;
        add(parts, [...rank, 3, slot, branch ?? 0, ...(selected.rank ?? [])], selected.kind);
        result.required ||= selected.required;
        result.invalidKey ||= selected.invalidKey;
      } else if (union.open) {
        result.kind ??= union.open.kind;
      } else {
        result.closed ||= union.possible;
      }
    }
  }
  return result.possible ? result : emptyLookupReading(false);
}

function selectLookupSegment(
  session: LookupSession,
  node: LookupNode,
  segment: string,
): LookupSelection | null {
  const flat = flattenLookupNode(session, node);
  if (!flat) {
    return null;
  }
  let memo = session.selections.get(flat);
  if (!memo) {
    session.selections.set(flat, (memo = new Map()));
  }
  const cached = memo.get(segment);
  if (cached) {
    return cached;
  }
  const readings: LookupReading[] =
    segment === "*" || parseConfigPathArrayIndex(segment) !== undefined
      ? ["object", "array"]
      : ["object"];
  const states: { reading: LookupReading; result: LookupReadingResult; forbids: boolean }[] = [];
  for (const reading of readings) {
    const result = readLookupSegment(session, flat, segment, reading);
    const forbids = result?.possible ? lookupReadingForbids(session, result) : true;
    if (!result || forbids === undefined) {
      return null;
    }
    if (result.possible) {
      states.push({ reading, result, forbids });
    }
  }
  const earliest = (candidates: typeof states) =>
    candidates.toSorted((left, right) =>
      compareLookupRanks(left.result.rank, right.result.rank),
    )[0];
  const chosen =
    earliest(states.filter(({ result, forbids }) => result.parts.length > 0 && !forbids)) ??
    states.find(({ forbids }) => !forbids) ??
    earliest(states.filter(({ result }) => result.parts.length > 0));
  const { reading = "object", result = emptyLookupReading(false), forbids = true } = chosen ?? {};
  const parts = result.closed ? [...result.parts, REJECTING_PART] : result.parts;
  const [first] = parts;
  const declared = result.parts.length > 0;
  const selection: LookupSelection = {
    kind:
      reading === "array"
        ? declared
          ? "array-index"
          : null
        : result.kind === "record-key" && result.invalidKey
          ? "invalid-record-key"
          : result.kind,
    child: declared
      ? {
          parts,
          plain:
            !forbids &&
            parts.length === 1 &&
            asSchemaObject(first?.schema) !== null &&
            !first?.referenced &&
            !isLookupReference(first?.schema),
        }
      : null,
    forbids,
    required: result.required,
  };
  memo.set(segment, selection);
  return selection;
}

function plainLookupSchema(node: LookupNode): JsonSchemaObject | null {
  return node.plain ? asSchemaObject(node.parts[0]?.schema) : null;
}

function plainLookupNode(
  schema: JsonSchemaObject,
  referenceRoot: JsonSchemaObject | null,
): LookupNode {
  return { parts: [{ schema, referenceRoot }], plain: !isLookupReference(schema) };
}

function stepLookupNode(
  session: LookupSession,
  node: LookupNode,
  segment: string,
): LookupNode | null {
  const schema = plainLookupSchema(node);
  if (schema && !readsLookupReference(schema, segment)) {
    const found = searchLookupChild(schema, segment, node.parts[0]?.referenceRoot ?? null);
    return found && plainLookupNode(found.schema, found.referenceRoot);
  }
  return selectLookupSegment(session, node, segment)?.child ?? null;
}

function resolveLookupPath(
  session: LookupSession,
  response: ConfigSchemaResponse,
  parts: readonly string[],
): LookupNode | null {
  const root = asSchemaObject(response.schema);
  let current = root ? plainLookupNode(root, null) : null;
  for (const segment of parts) {
    if (!current || isBlockedObjectKey(segment)) {
      return null;
    }
    current = stepLookupNode(session, current, segment);
  }
  return current;
}

type ConfigSchemaPathSegmentKind = "property" | "record-key" | "array-index" | "invalid-record-key";

function classifyLookupChildSchema(
  schema: JsonSchemaObject,
  segment: string,
): ConfigSchemaPathSegmentKind | null {
  if (schema.properties && Object.hasOwn(schema.properties, segment)) {
    return "property";
  }
  if (parseConfigPathArrayIndex(segment) !== undefined && resolveItemsSchema(schema)) {
    return "array-index";
  }
  for (const key of LOOKUP_SCHEMA_COMPOSITION_KEYS) {
    const variants = schema[key];
    if (!Array.isArray(variants)) {
      continue;
    }
    for (const variant of variants) {
      const variantSchema = asSchemaObject(variant);
      const kind = variantSchema ? classifyLookupChildSchema(variantSchema, segment) : null;
      if (kind) {
        return kind;
      }
    }
  }
  if (schema.additionalProperties === true || typeof schema.additionalProperties === "object") {
    return propertyNameSchemaAllows(schema.propertyNames, segment)
      ? "record-key"
      : "invalid-record-key";
  }
  return null;
}

const PROPERTY_NAME_SCHEMA_KEYS = new Set([
  "$id",
  "$schema",
  "title",
  "description",
  "type",
  "const",
  "enum",
  "pattern",
  "minLength",
  "maxLength",
  "anyOf",
  "oneOf",
  "allOf",
]);

function propertyNameSchemaAllows(schema: unknown, value: string): boolean {
  if (schema === undefined || schema === true) {
    return true;
  }
  if (schema === false) {
    return false;
  }
  const object = asSchemaObject(schema);
  if (!object || Object.keys(object).some((key) => !PROPERTY_NAME_SCHEMA_KEYS.has(key))) {
    return false;
  }
  const types = Array.isArray(object.type) ? object.type : [object.type];
  if (object.type !== undefined && !types.includes("string")) {
    return false;
  }
  if (object.const !== undefined && object.const !== value) {
    return false;
  }
  if (Array.isArray(object.enum) && !object.enum.includes(value)) {
    return false;
  }
  if (typeof object.minLength === "number" && value.length < object.minLength) {
    return false;
  }
  if (typeof object.maxLength === "number" && value.length > object.maxLength) {
    return false;
  }
  if (typeof object.pattern === "string") {
    try {
      if (!new RegExp(object.pattern).test(value)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  if (object.allOf?.some((candidate) => !propertyNameSchemaAllows(candidate, value))) {
    return false;
  }
  if (
    object.anyOf &&
    !object.anyOf.some((candidate) => propertyNameSchemaAllows(candidate, value))
  ) {
    return false;
  }
  if (
    object.oneOf &&
    object.oneOf.filter((candidate) => propertyNameSchemaAllows(candidate, value)).length !== 1
  ) {
    return false;
  }
  return true;
}

export function classifyConfigSchemaPathSegment(
  response: ConfigSchemaResponse,
  parentParts: readonly string[],
  segment: string,
): ConfigSchemaPathSegmentKind | null {
  const session = createLookupSession();
  const current = resolveLookupPath(session, response, parentParts);
  const schema = current && plainLookupSchema(current);
  if (schema && !readsLookupReference(schema, segment)) {
    return classifyLookupChildSchema(schema, segment);
  }
  return (current && selectLookupSegment(session, current, segment)?.kind) ?? null;
}

function copyLookupKeywords(schema: JsonSchemaObject, next: JsonSchemaNode): JsonSchemaNode {
  for (const [key, value] of Object.entries(schema)) {
    if (LOOKUP_SCHEMA_STRING_KEYS.has(key) && typeof value === "string") {
      next[key] = value;
      continue;
    }
    if (LOOKUP_SCHEMA_NUMBER_KEYS.has(key) && typeof value === "number") {
      next[key] = value;
      continue;
    }
    if (LOOKUP_SCHEMA_BOOLEAN_KEYS.has(key) && typeof value === "boolean") {
      next[key] = value;
      continue;
    }
    if (key === "type") {
      if (typeof value === "string") {
        next[key] = value;
      } else if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
        next[key] = [...value];
      }
      continue;
    }
    if (key === "enum" && Array.isArray(value)) {
      const entries = value.filter(
        (entry) =>
          entry === null ||
          typeof entry === "string" ||
          typeof entry === "number" ||
          typeof entry === "boolean",
      );
      if (entries.length === value.length) {
        next[key] = [...entries];
      }
      continue;
    }
    if (
      key === "const" &&
      (value === null ||
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean")
    ) {
      next[key] = value;
    }
  }
  return next;
}

function stripSchemaForLookup(
  schema: JsonSchemaObject,
  nestedFormDepth = 0,
  trace?: LookupTrace,
): JsonSchemaNode {
  if (trace && isLookupReference(schema)) {
    trace.references = true;
  }
  const next = copyLookupKeywords(schema, {});

  if (
    schema.properties &&
    ((nestedFormDepth > 0 && nestedFormDepth <= LOOKUP_SCHEMA_NESTED_FORM_DEPTH) ||
      (schema.additionalProperties && typeof schema.additionalProperties === "object"))
  ) {
    next.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([key, child]) => [
        key,
        stripSchemaForLookup(child, nestedFormDepth + 1, trace),
      ]),
    );
  }
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    next.additionalProperties = stripSchemaForLookup(
      schema.additionalProperties,
      nestedFormDepth + 1,
      trace,
    );
  }
  if (schema.patternProperties) {
    next.patternProperties = Object.fromEntries(
      Object.entries(schema.patternProperties).map(([pattern, child]) => [
        pattern,
        stripSchemaForLookup(child, nestedFormDepth + 1, trace),
      ]),
    );
  }
  if (Array.isArray(schema.items)) {
    next.items = schema.items.map((item) => stripSchemaForLookup(item, nestedFormDepth + 1, trace));
  } else if (schema.items && typeof schema.items === "object") {
    next.items = stripSchemaForLookup(schema.items, nestedFormDepth + 1, trace);
  }
  if (nestedFormDepth <= LOOKUP_SCHEMA_NESTED_FORM_DEPTH) {
    for (const key of LOOKUP_SCHEMA_COMPOSITION_KEYS) {
      const variants = schema[key];
      if (!Array.isArray(variants)) {
        continue;
      }
      next[key] = variants
        .filter((variant) => variant && typeof variant === "object")
        .map((variant) => stripSchemaForLookup(variant, nestedFormDepth + 1, trace));
    }
  }

  return next;
}

function stripLookupNode(
  session: LookupSession,
  flat: LookupFlat,
  nestedFormDepth = 0,
  seen = new Set<JsonSchemaObject>(),
  referencedNodes = { remaining: MAX_LOOKUP_REFERENCED_NODES },
  insideReference = false,
): JsonSchemaNode {
  if (seen.has(flat.identity)) {
    return {};
  }
  const [atom, ...conjuncts] = flat.atoms;
  if (!atom) {
    return {};
  }
  if (conjuncts.length > 0) {
    const stripConjunct = (conjunct: LookupAtom, depth: number) => {
      const viaReference = insideReference || conjunct.member === "referenced";
      const { not } = conjunct.schema;
      if (viaReference && conjunct.member && not !== true && !isDeepStrictEqual(not, {})) {
        if (referencedNodes.remaining <= 0) {
          return {};
        }
        referencedNodes.remaining -= 1;
      }
      return stripLookupNode(
        session,
        { atoms: [conjunct], identity: flat.identity, rejectsAll: false },
        depth,
        seen,
        referencedNodes,
        viaReference,
      );
    };
    const projections = new Map(
      flat.atoms
        .filter(({ member }) => !member)
        .map((conjunct) => stripConjunct(conjunct, nestedFormDepth))
        .map((projection) => [JSON.stringify(projection), projection]),
    );
    const merged = [...projections.values()].reduce<JsonSchemaNode>(
      (combined, projection) => mergeLookupProjections(combined, projection),
      {},
    );
    const members = flat.atoms.filter(({ member }) => member);
    if (members.length > 0 && nestedFormDepth <= LOOKUP_SCHEMA_NESTED_FORM_DEPTH) {
      appendLookupAllOf(
        merged,
        members.map((member) => stripConjunct(member, nestedFormDepth + 1)),
      );
    }
    return merged;
  }
  const { schema } = atom;
  const visited = new Set(seen).add(flat.identity);
  const next = copyLookupKeywords(schema, {});
  if (schema.not === true || isDeepStrictEqual(schema.not, {})) {
    next.not = {};
  }
  const stripChild = (childSchema: unknown) => {
    const plainChild = insideReference || atom.referenced ? null : asSchemaObject(childSchema);
    if (plainChild) {
      const trace = { references: false };
      const projection = stripSchemaForLookup(plainChild, nestedFormDepth + 1, trace);
      if (!trace.references) {
        return projection;
      }
    }
    const child = flattenLookupPart(
      session,
      childSchema,
      atom.referenceRoot,
      atom.referenced === true,
    );
    const viaReference =
      insideReference ||
      (child !== null && typeof childSchema === "object" && child.identity !== childSchema);
    if (!child || (viaReference && referencedNodes.remaining <= 0)) {
      return {};
    }
    if (viaReference) {
      referencedNodes.remaining -= 1;
    }
    return stripLookupNode(
      session,
      child,
      nestedFormDepth + 1,
      visited,
      referencedNodes,
      viaReference,
    );
  };

  if (
    schema.properties &&
    ((nestedFormDepth > 0 && nestedFormDepth <= LOOKUP_SCHEMA_NESTED_FORM_DEPTH) ||
      (schema.additionalProperties && typeof schema.additionalProperties === "object"))
  ) {
    next.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([key, child]) => [key, stripChild(child)]),
    );
  }
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    next.additionalProperties = stripChild(schema.additionalProperties);
  }
  if (schema.patternProperties) {
    next.patternProperties = Object.fromEntries(
      Object.entries(schema.patternProperties).map(([pattern, child]) => [
        pattern,
        stripChild(child),
      ]),
    );
  }
  if (Array.isArray(schema.items)) {
    next.items = schema.items.map(stripChild);
  } else if (isLookupSubschema(schema.items)) {
    next.items = stripChild(schema.items);
  }
  if (nestedFormDepth <= LOOKUP_SCHEMA_NESTED_FORM_DEPTH) {
    for (const key of LOOKUP_SCHEMA_COMPOSITION_KEYS) {
      const variants = schema[key];
      if (!Array.isArray(variants)) {
        continue;
      }
      next[key] = variants.filter(isLookupSubschema).map(stripChild);
    }
  }

  return next;
}

function schemaRequiresStructuredValue(schema: JsonSchemaObject): boolean {
  const types = Array.isArray(schema.type)
    ? schema.type
    : typeof schema.type === "string"
      ? [schema.type]
      : [];
  if (
    types.length > 0 &&
    types.every((type) => type === "object" || type === "array" || type === "null")
  ) {
    return true;
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const variants = schema[key];
    if (variants?.length && variants.every(schemaRequiresStructuredValue)) {
      return true;
    }
  }
  return schema.allOf?.some(schemaRequiresStructuredValue) ?? false;
}

function schemaExcludesValueType(schema: JsonSchemaObject, type: string): boolean {
  const types = Array.isArray(schema.type)
    ? schema.type
    : typeof schema.type === "string"
      ? [schema.type]
      : [];
  if (types.length > 0 && !types.includes(type)) {
    return true;
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const variants = schema[key];
    if (variants?.length && variants.every((variant) => schemaExcludesValueType(variant, type))) {
      return true;
    }
  }
  return schema.allOf?.some((variant) => schemaExcludesValueType(variant, type)) ?? false;
}

function resolveStructuredShapeSchema(
  schema: JsonSchemaObject,
  parts: readonly string[],
  depth = 0,
): JsonSchemaObject | null {
  if (depth > MAX_LOOKUP_PATH_SEGMENTS) {
    return null;
  }
  const [segment, ...rest] = parts;
  if (segment === undefined) {
    return schema;
  }
  if (isBlockedObjectKey(segment)) {
    return null;
  }
  const constraints: JsonSchemaObject[] = [];
  const objectConstraints: JsonSchemaObject[] = [];
  const resolveChild = (child: unknown) => {
    const node = asSchemaObject(child);
    return node && resolveStructuredShapeSchema(node, rest, depth + 1);
  };
  const addObjectChild = (child: unknown) => {
    const resolved = resolveChild(child);
    if (resolved) {
      objectConstraints.push(resolved);
    }
  };
  let matchedProperty = false;
  if (schema.properties && Object.hasOwn(schema.properties, segment)) {
    matchedProperty = true;
    addObjectChild(schema.properties[segment]);
  }
  for (const [pattern, child] of Object.entries(schema.patternProperties ?? {})) {
    try {
      if (new RegExp(pattern).test(segment)) {
        matchedProperty = true;
        addObjectChild(child);
      }
    } catch {
      continue;
    }
  }
  const index = parseConfigPathArrayIndex(segment);
  if (!matchedProperty) {
    addObjectChild(schema.additionalProperties);
  }
  const objectPossible = !schemaExcludesValueType(schema, "object");
  const arrayPossible =
    (segment === "*" || index !== undefined) && !schemaExcludesValueType(schema, "array");
  const objectChild =
    objectConstraints.length === 0
      ? null
      : objectConstraints.length === 1
        ? (objectConstraints[0] ?? null)
        : { allOf: objectConstraints };
  const arrayChild = arrayPossible ? resolveChild(resolveItemsSchema(schema, index)) : null;
  if (objectPossible && arrayPossible && (objectChild || arrayChild)) {
    constraints.push({ anyOf: [objectChild ?? {}, arrayChild ?? {}] });
  } else if (objectPossible && objectChild) {
    constraints.push(objectChild);
  } else if (arrayPossible && arrayChild) {
    constraints.push(arrayChild);
  }
  for (const key of LOOKUP_SCHEMA_COMPOSITION_KEYS) {
    const variants = schema[key];
    if (!variants?.length) {
      continue;
    }
    const projected = variants.map(
      (variant) => resolveStructuredShapeSchema(variant, parts, depth + 1) ?? {},
    );
    constraints.push({ [key]: projected });
  }
  return constraints.length === 0
    ? null
    : constraints.length === 1
      ? (constraints[0] ?? null)
      : { allOf: constraints };
}

export function isConfigSchemaStructuredValueMismatch(
  response: ConfigSchemaResponse,
  parts: readonly string[],
  value: unknown,
): boolean {
  if (parts.length > MAX_LOOKUP_PATH_SEGMENTS) {
    return false;
  }
  const root = asSchemaObject(response.schema);
  const current = root && resolveStructuredShapeSchema(root, parts);
  const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  return Boolean(
    current &&
    (type === "object" || type === "array" || schemaRequiresStructuredValue(current)) &&
    schemaExcludesValueType(current, type),
  );
}

export function isConfigSchemaPureRecordPath(
  response: ConfigSchemaResponse,
  parts: readonly string[],
): boolean {
  if (parts.length > MAX_LOOKUP_PATH_SEGMENTS) {
    return false;
  }
  const current = resolveLookupSchema(response, parts);
  const properties = asSchemaObject(current?.properties);
  const additional = asSchemaObject(current?.additionalProperties);
  return Boolean(
    current &&
    (!properties || Object.keys(properties).length === 0) &&
    additional &&
    Object.keys(stripSchemaForLookup(additional, 1)).length > 0,
  );
}

function buildLookupChildren(
  schema: JsonSchemaObject,
  path: string,
  uiHints: ConfigUiHints,
  splitPath: (path: string) => string[],
  resolveReloadMetadata?: ConfigSchemaReloadMetadataResolver,
): ConfigSchemaLookupChild[] {
  const children: ConfigSchemaLookupChild[] = [];
  const required = new Set(schema.required ?? []);

  const pushChild = (key: string, childSchema: JsonSchemaObject, isRequired: boolean) => {
    const childPath = path ? `${path}.${key}` : key;
    const resolvedHint = findWildcardHintMatch({ uiHints, path: childPath, splitPath });
    const reloadMetadata = resolveReloadMetadata?.(childPath);
    children.push({
      key,
      path: childPath,
      type: childSchema.type,
      required: isRequired,
      hasChildren: schemaHasChildren(childSchema),
      reloadKind: reloadMetadata?.kind,
      hint: resolvedHint?.hint,
      hintPath: resolvedHint?.path,
    });
  };

  for (const [key, childSchema] of Object.entries(schema.properties ?? {})) {
    pushChild(key, childSchema, required.has(key));
  }

  const wildcardSchema =
    (schema.additionalProperties &&
    typeof schema.additionalProperties === "object" &&
    !Array.isArray(schema.additionalProperties)
      ? schema.additionalProperties
      : null) ?? resolveItemsSchema(schema);
  if (wildcardSchema) {
    pushChild("*", wildcardSchema, false);
  }

  return children;
}

function collectLookupKeys(session: LookupSession, flat: LookupFlat): Set<string> {
  const keys = new Set<string>();
  const flats = [flat];
  for (const current of flats) {
    for (const { schema } of current.atoms) {
      for (const key of Object.keys(schema.properties ?? {})) {
        keys.add(key);
      }
    }
    for (const atom of current.atoms) {
      for (const key of ["anyOf", "oneOf"] as const) {
        const branches: unknown = atom.schema[key];
        for (const branch of Array.isArray(branches) ? branches : []) {
          const branchFlat = isLookupSubschema(branch)
            ? flattenLookupPart(session, branch, atom.referenceRoot, atom.referenced === true)
            : null;
          if (branchFlat && !flats.includes(branchFlat)) {
            flats.push(branchFlat);
          }
        }
      }
    }
  }
  return keys;
}

function* lookupNodeEntries(
  session: LookupSession,
  node: LookupNode,
  flat: LookupFlat,
): Generator<[string, LookupSelection, LookupNode, LookupFlat]> {
  if (flat.rejectsAll) {
    return;
  }
  for (const key of collectLookupKeys(session, flat)) {
    const selection = selectLookupSegment(session, node, key);
    const child = selection?.kind === "array-index" ? null : selection?.child;
    const childFlat = child && flattenLookupNode(session, child);
    if (selection && child && childFlat) {
      yield [key, selection, child, childFlat];
    }
  }
  const wildcard = selectLookupSegment(session, node, "*");
  const child = wildcard && !wildcard.forbids ? wildcard.child : null;
  const childFlat = child && flattenLookupNode(session, child);
  if (wildcard && child && childFlat) {
    yield ["*", wildcard, child, childFlat];
  }
}

function buildLookupNodeChildren(
  session: LookupSession,
  node: LookupNode,
  flat: LookupFlat,
  path: string,
  uiHints: ConfigUiHints,
  splitPath: (path: string) => string[],
  resolveReloadMetadata?: ConfigSchemaReloadMetadataResolver,
): ConfigSchemaLookupChild[] {
  return Array.from(
    lookupNodeEntries(session, node, flat),
    ([key, selection, child, childFlat]) => {
      const childPath = path ? `${path}.${key}` : key;
      const resolvedHint = findWildcardHintMatch({ uiHints, path: childPath, splitPath });
      const reloadMetadata = resolveReloadMetadata?.(childPath);
      const plainChild = projectPlainLookupNode(child) && plainLookupSchema(child);
      return {
        key,
        path: childPath,
        type: plainChild ? plainChild.type : lookupSchemaType(childFlat),
        required: key !== "*" && selection.required,
        hasChildren: plainChild
          ? schemaHasChildren(plainChild)
          : !lookupNodeEntries(session, child, childFlat).next().done,
        reloadKind: reloadMetadata?.kind,
        hint: resolvedHint?.hint,
        hintPath: resolvedHint?.path,
      };
    },
  );
}

function projectPlainLookupNode(node: LookupNode): JsonSchemaNode | null {
  const schema = plainLookupSchema(node);
  if (!schema || readsLookupReference(schema)) {
    return null;
  }
  const trace = { references: false };
  const projection = stripSchemaForLookup(schema, 0, trace);
  return trace.references ? null : projection;
}

function describeLookupNode(
  session: LookupSession,
  node: LookupNode,
  path: string,
  uiHints: ConfigUiHints,
  splitPath: (path: string) => string[],
  resolveReloadMetadata?: ConfigSchemaReloadMetadataResolver,
): Pick<ConfigSchemaLookupResult, "schema" | "children"> | null {
  const schema = plainLookupSchema(node);
  const projection = projectPlainLookupNode(node);
  if (schema && projection) {
    return {
      schema: projection,
      children: buildLookupChildren(schema, path, uiHints, splitPath, resolveReloadMetadata),
    };
  }
  const flat = flattenLookupNode(session, node);
  if (!flat) {
    return null;
  }
  const children = buildLookupNodeChildren(
    session,
    node,
    flat,
    path,
    uiHints,
    splitPath,
    resolveReloadMetadata,
  );
  return { schema: stripLookupNode(session, flat), children };
}

export function lookupConfigSchema(
  response: ConfigSchemaResponse,
  path: string,
  resolveReloadMetadata?: ConfigSchemaReloadMetadataResolver,
): ConfigSchemaLookupResult | null {
  const wantsRoot = path.trim() === ".";
  const normalizedPath = normalizeLookupPath(path);
  if (!normalizedPath && !wantsRoot) {
    return null;
  }
  const parts = splitLookupPath(normalizedPath);
  if ((!wantsRoot && parts.length === 0) || parts.length > MAX_LOOKUP_PATH_SEGMENTS) {
    return null;
  }

  const session = createLookupSession();
  const current = resolveLookupPath(session, response, parts);
  if (!current) {
    return null;
  }

  const hintParts = new Map<string, string[]>();
  const splitHintPath = (hintPath: string): string[] => {
    let cachedParts = hintParts.get(hintPath);
    if (!cachedParts) {
      cachedParts = splitLookupPath(hintPath);
      hintParts.set(hintPath, cachedParts);
    }
    return cachedParts;
  };
  const description = describeLookupNode(
    session,
    current,
    wantsRoot ? "" : normalizedPath,
    response.uiHints,
    splitHintPath,
    resolveReloadMetadata,
  );
  if (!description) {
    return null;
  }
  const resolvedHint = findWildcardHintMatch({
    uiHints: response.uiHints,
    path: normalizedPath,
    splitPath: splitHintPath,
  });
  const reloadMetadata = resolveReloadMetadata?.(normalizedPath);
  return {
    path: wantsRoot ? "." : normalizedPath,
    schema: description.schema,
    reloadKind: reloadMetadata?.kind,
    hint: resolvedHint?.hint,
    hintPath: resolvedHint?.path,
    children: description.children,
  };
}
