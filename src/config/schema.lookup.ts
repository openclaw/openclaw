import { isDeepStrictEqual } from "node:util";
import type { ConfigSchemaLookupResult as ProtocolConfigSchemaLookupResult } from "../../packages/gateway-protocol/src/schema/config.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { parseConfigPathArrayIndex } from "../shared/path-array-index.js";
import type { ConfigUiHints } from "./schema.hints.js";
import {
  combineLookupSchemaNodes,
  createLookupExpansionBudget,
  isLookupReference,
  LOOKUP_SCHEMA_COMPOSITION_KEYS,
  lookupReferenceRoot,
  MAX_LOOKUP_REFERENCED_NODES,
  lookupSchemaHasChildren,
  lookupSchemaRejectsAll,
  lookupSchemaType,
  mergeLookupProjections,
  resolveLookupSchemaNode,
  type LookupExpansionBudget,
  type LookupSchemaNode,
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

function traceLookupSchema(schema: unknown, trace?: LookupTrace): void {
  if (trace && isLookupReference(schema)) {
    trace.references = true;
  }
}

function findLookupKeyMatches(schema: JsonSchemaObject, segment: string): unknown[] {
  const properties = schema.properties;
  const matches = properties && Object.hasOwn(properties, segment) ? [properties[segment]] : [];
  for (const [pattern, child] of Object.entries(schema.patternProperties ?? {})) {
    try {
      if (new RegExp(pattern).test(segment)) {
        matches.push(child);
      }
    } catch {}
  }
  return matches;
}

function lookupSchemaVariants(schema: JsonSchemaObject): JsonSchemaObject[] {
  return LOOKUP_SCHEMA_COMPOSITION_KEYS.flatMap((key) => {
    const entries: unknown = schema[key];
    return Array.isArray(entries) ? entries : [];
  }).flatMap((entry): JsonSchemaObject[] => {
    const variant = asSchemaObject(entry);
    return variant ? [variant] : [];
  });
}

function findLookupChild<T>(
  schema: JsonSchemaObject,
  segment: string,
  resolveChild: (child: unknown) => T | null,
  resolveVariants: (variants: JsonSchemaObject[]) => T | null,
  resolveMatches: (matches: unknown[]) => T | null = ([first]) => resolveChild(first),
  arrayItem?: boolean,
): T | null {
  const matches = arrayItem ? [] : findLookupKeyMatches(schema, segment);
  if (matches.length > 0) {
    return resolveMatches(matches);
  }

  const itemIndex = parseConfigPathArrayIndex(segment);
  const items = arrayItem === false ? null : resolveItemsSchema(schema, itemIndex);
  if ((segment === "*" || itemIndex !== undefined) && items) {
    return resolveChild(items);
  }

  const variants = lookupSchemaVariants(schema);
  const resolved = variants.length > 0 ? resolveVariants(variants) : null;
  if (resolved) {
    return resolved;
  }

  if (
    !arrayItem &&
    schema.additionalProperties &&
    typeof schema.additionalProperties === "object"
  ) {
    return resolveChild(schema.additionalProperties);
  }

  return null;
}

type LookupSearchResult = { schema: JsonSchemaObject; referenceRoot: JsonSchemaObject | null };

function searchLookupChild(
  schema: JsonSchemaObject,
  segment: string,
  referenceRoot: JsonSchemaObject | null,
  trace?: LookupTrace,
): LookupSearchResult | null {
  traceLookupSchema(schema, trace);
  const root = lookupReferenceRoot(schema, referenceRoot);
  return findLookupChild(
    schema,
    segment,
    (child): LookupSearchResult | null => {
      const childSchema = asSchemaObject(child);
      return childSchema && { schema: childSchema, referenceRoot: root };
    },
    (variants) => {
      for (const variant of variants) {
        const resolved = searchLookupChild(variant, segment, root, trace);
        if (resolved) {
          return resolved;
        }
      }
      return null;
    },
  );
}

export function resolveLookupChildSchema(
  schema: JsonSchemaObject,
  segment: string,
): JsonSchemaObject | null {
  return isBlockedObjectKey(segment)
    ? null
    : (searchLookupChild(schema, segment, null)?.schema ?? null);
}

function declaresLookupProperty(node: LookupSchemaNode, segment: string): boolean {
  return node.parts.some(
    ({ schema }) => schema.properties !== undefined && Object.hasOwn(schema.properties, segment),
  );
}

function lookupSchemaRulesOut(node: LookupSchemaNode, type: string): boolean {
  return node.parts.some(
    ({ schema }) => schema.type !== undefined && ![schema.type].flat().includes(type),
  );
}

function lookupSchemaExcludesReading(
  node: LookupSchemaNode,
  segment: string,
  arrayItem: boolean | undefined,
): boolean {
  const objectKey =
    arrayItem === false || (segment !== "*" && parseConfigPathArrayIndex(segment) === undefined);
  return arrayItem
    ? lookupSchemaRulesOut(node, "array")
    : objectKey && lookupSchemaRulesOut(node, "object");
}

type LookupSchemaPart = LookupSchemaNode["parts"][number];
type LookupChild = { node: LookupSchemaNode | null; arrayItem?: boolean };
type LookupVariantOutcome = LookupChild & { closes?: boolean };

function readsLookupArrayItem(
  node: LookupSchemaNode,
  segment: string,
  budget: LookupExpansionBudget,
  visited = new Set([node.identity]),
  variantOutcomes: LookupVariantOutcome[][] = [],
): boolean | undefined {
  const itemIndex = parseConfigPathArrayIndex(segment);
  if (segment !== "*" && itemIndex === undefined) {
    return undefined;
  }
  if (lookupSchemaRulesOut(node, "array")) {
    return false;
  }
  const keys = !lookupSchemaRulesOut(node, "object");
  const open: LookupSchemaNode["parts"] = [];
  const closeParts = (depth: number) => {
    let record = false;
    for (let part = open.at(-1); part && (part.depth ?? 0) >= depth; part = open.at(-1)) {
      open.pop();
      record ||= keys && asSchemaObject(part.schema.additionalProperties) !== null;
    }
    return record;
  };
  let forbidding: boolean | undefined;
  for (const [index, part] of node.parts.entries()) {
    const { schema } = part;
    if (closeParts(part.depth ?? 0) || (keys && findLookupKeyMatches(schema, segment).length > 0)) {
      return false;
    }
    if (resolveItemsSchema(schema, itemIndex)) {
      return true;
    }
    const outcomes = resolveLookupVariants(part, segment, undefined, budget, visited);
    const branch = selectLookupVariant(outcomes, schema, undefined, (variantOutcomes[index] = []));
    if (branch.node && !lookupSchemaRejectsAll(branch.node) && branch.arrayItem !== undefined) {
      return branch.arrayItem;
    }
    forbidding ??= branch.arrayItem;
    open.push(part);
  }
  return closeParts(0) ? false : forbidding;
}

function* orderLookupVariants(
  part: LookupSchemaPart,
  segment: string,
  budget: LookupExpansionBudget,
): Generator<LookupSchemaNode | null> {
  const fieldName = segment !== "*" && parseConfigPathArrayIndex(segment) === undefined;
  const deferred: LookupSchemaNode[] = [];
  for (const variant of lookupSchemaVariants(part.schema)) {
    const variantNode = resolveLookupSchemaNode(variant, part, budget);
    if (
      variantNode &&
      fieldName &&
      isLookupReference(variant) &&
      !declaresLookupProperty(variantNode, segment)
    ) {
      deferred.push(variantNode);
    } else {
      yield variantNode;
    }
  }
  yield* deferred;
}

function* resolveLookupVariants(
  part: LookupSchemaPart,
  segment: string,
  arrayItem: boolean | undefined,
  budget: LookupExpansionBudget,
  visited: Set<JsonSchemaObject>,
): Generator<LookupVariantOutcome> {
  for (const variantNode of orderLookupVariants(part, segment, budget)) {
    if (!variantNode) {
      yield { node: null };
      continue;
    }
    const resolved = resolveLookupChildAs(variantNode, segment, arrayItem, budget, visited);
    const closes = !resolved.node && closesLookupProperty(variantNode, segment, resolved.arrayItem);
    const objectKey = closes && !lookupSchemaRejectsAll(variantNode);
    yield { ...resolved, arrayItem: objectKey ? false : resolved.arrayItem, closes };
  }
}

function selectLookupVariant(
  outcomes: Iterable<LookupVariantOutcome>,
  schema: JsonSchemaObject,
  arrayItem: boolean | undefined,
  record?: LookupVariantOutcome[],
): LookupChild {
  const blocking: LookupVariantOutcome[] = [];
  for (const outcome of outcomes) {
    record?.push(outcome);
    if (arrayItem !== undefined && outcome.arrayItem === !arrayItem) {
      continue;
    }
    if (outcome.node && !lookupSchemaRejectsAll(outcome.node)) {
      return outcome;
    }
    if (outcome.node || outcome.closes) {
      blocking.push(outcome);
    }
  }
  const branches = LOOKUP_SCHEMA_COMPOSITION_KEYS.flatMap((key) => schema[key] ?? []);
  const closed = branches.filter((branch: unknown) => branch === false).length;
  const readings = new Set(blocking.flatMap(({ arrayItem: reading }) => reading ?? []));
  const [reading = arrayItem] = readings;
  const forbidden = blocking.find(({ node }) => node);
  const forbids = blocking.length + closed === branches.length && readings.size < 2;
  return { node: (forbids && forbidden?.node) || null, arrayItem: reading };
}

function closesLookupProperty(
  node: LookupSchemaNode,
  segment: string,
  arrayItem: boolean | undefined,
): boolean {
  return (
    lookupSchemaRejectsAll(node) ||
    (!arrayItem &&
      node.parts.some(
        ({ schema }) =>
          schema.additionalProperties === false &&
          !findLookupChild(
            schema,
            segment,
            () => true,
            () => null,
            undefined,
            arrayItem,
          ),
      ))
  );
}

function resolveLookupChildAs(
  node: LookupSchemaNode,
  segment: string,
  arrayItem: boolean | undefined,
  budget: LookupExpansionBudget,
  seen = new Set<JsonSchemaObject>(),
): LookupChild {
  if (seen.has(node.identity) || lookupSchemaRejectsAll(node)) {
    return { node: null, arrayItem };
  }
  const visited = new Set(seen).add(node.identity);
  const variantOutcomes: LookupVariantOutcome[][] = [];
  const reading =
    arrayItem ?? readsLookupArrayItem(node, segment, budget, visited, variantOutcomes);
  if (lookupSchemaExcludesReading(node, segment, reading)) {
    return { node: null, arrayItem: reading };
  }
  let unresolved = false;
  const children = node.parts.map((part, index) => {
    const resolveChild = (child: unknown) => {
      const resolved = resolveLookupSchemaNode(child, part, budget);
      unresolved ||= !resolved;
      return resolved;
    };
    return findLookupChild(
      part.schema,
      segment,
      resolveChild,
      () =>
        selectLookupVariant(
          variantOutcomes[index] ?? resolveLookupVariants(part, segment, reading, budget, visited),
          part.schema,
          reading,
        ).node,
      (matches) => combineLookupSchemaNodes(matches.map(resolveChild)),
      reading,
    );
  });
  const child = unresolved ? null : combineLookupSchemaNodes(children);
  return {
    node:
      child && closesLookupProperty(node, segment, reading)
        ? { ...child, parts: [...child.parts, { schema: { not: {} }, referenceRoot: null }] }
        : child,
    arrayItem: reading,
  };
}

function resolveLookupChild(
  node: LookupSchemaNode,
  segment: string,
  budget: LookupExpansionBudget,
): LookupChild {
  if (node.plain) {
    const trace = { references: false };
    const found = searchLookupChild(
      node.identity,
      segment,
      node.parts[0]?.referenceRoot ?? null,
      trace,
    );
    if (!trace.references) {
      return { node: found && resolveLookupSchemaNode(found.schema, found, budget) };
    }
  }
  return resolveLookupChildAs(node, segment, undefined, budget);
}

function resolveLookupSchema(
  response: ConfigSchemaResponse,
  parts: readonly string[],
  budget = createLookupExpansionBudget(),
): LookupSchemaNode | null {
  const root = asSchemaObject(response.schema);
  let current = root ? resolveLookupSchemaNode(root, null, budget) : null;
  for (const segment of parts) {
    if (!current || isBlockedObjectKey(segment)) {
      return null;
    }
    current = resolveLookupChild(current, segment, budget).node;
  }
  return current;
}

type ConfigSchemaPathSegmentKind = "property" | "record-key" | "array-index" | "invalid-record-key";

function classifyLookupChildSchema(
  schema: JsonSchemaObject,
  segment: string,
  trace?: LookupTrace,
): ConfigSchemaPathSegmentKind | null {
  traceLookupSchema(schema, trace);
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
      const kind = variantSchema ? classifyLookupChildSchema(variantSchema, segment, trace) : null;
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

function classifyLookupNode(
  node: LookupSchemaNode,
  segment: string,
  arrayItem: boolean | undefined,
  budget: LookupExpansionBudget,
  seen = new Set<JsonSchemaObject>(),
): ConfigSchemaPathSegmentKind | null {
  if (
    seen.has(node.identity) ||
    lookupSchemaRejectsAll(node) ||
    lookupSchemaExcludesReading(node, segment, arrayItem)
  ) {
    return null;
  }
  if (arrayItem) {
    return "array-index";
  }
  const visited = new Set(seen).add(node.identity);
  let recordKind: ConfigSchemaPathSegmentKind | null = null;
  for (const part of node.parts) {
    const { schema } = part;
    if (schema.properties && Object.hasOwn(schema.properties, segment)) {
      return "property";
    }
    for (const variantNode of orderLookupVariants(part, segment, budget)) {
      const kind = variantNode
        ? classifyLookupNode(variantNode, segment, arrayItem, budget, visited)
        : null;
      if (kind === "property") {
        return kind;
      }
      if (kind) {
        recordKind ??= kind;
        break;
      }
    }
    if (schema.additionalProperties === true || typeof schema.additionalProperties === "object") {
      recordKind ??= propertyNameSchemaAllows(schema.propertyNames, segment)
        ? "record-key"
        : "invalid-record-key";
    }
  }
  return recordKind;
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
  const budget = createLookupExpansionBudget();
  const current = resolveLookupSchema(response, parentParts, budget);
  if (!current) {
    return null;
  }
  if (current.plain) {
    const trace = { references: false };
    const kind = classifyLookupChildSchema(current.identity, segment, trace);
    if (!trace.references) {
      return kind;
    }
  }
  const arrayItem =
    parseConfigPathArrayIndex(segment) === undefined
      ? undefined
      : readsLookupArrayItem(current, segment, budget);
  return classifyLookupNode(current, segment, arrayItem, budget);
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
  traceLookupSchema(schema, trace);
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

function isLookupSubschema(value: unknown): boolean {
  return typeof value === "boolean" || (value !== null && typeof value === "object");
}

function stripLookupNode(
  node: LookupSchemaNode,
  nestedFormDepth = 0,
  seen = new Set<JsonSchemaObject>(),
  referencedNodes = createLookupExpansionBudget(MAX_LOOKUP_REFERENCED_NODES),
  insideReference = false,
): JsonSchemaNode {
  if (seen.has(node.identity)) {
    return {};
  }
  const [part, ...conjuncts] = node.parts;
  if (!part) {
    return {};
  }
  if (conjuncts.length > 0) {
    const stripConjunct = (conjunct: LookupSchemaNode["parts"][number], depth: number) => {
      const viaReference = insideReference || conjunct.member === "referenced";
      if (viaReference && conjunct.member) {
        if (referencedNodes.remaining <= 0) {
          return {};
        }
        referencedNodes.remaining -= 1;
      }
      return stripLookupNode(
        { parts: [conjunct], identity: node.identity },
        depth,
        seen,
        referencedNodes,
        viaReference,
      );
    };
    const merged = node.parts
      .filter(({ member }) => !member)
      .map((conjunct) => stripConjunct(conjunct, nestedFormDepth))
      .reduce<JsonSchemaNode>(
        (combined, projection) => mergeLookupProjections(combined, projection),
        {},
      );
    const members = node.parts.filter(({ member }) => member);
    if (members.length > 0 && nestedFormDepth <= LOOKUP_SCHEMA_NESTED_FORM_DEPTH) {
      merged.allOf = [
        ...(Array.isArray(merged.allOf) ? merged.allOf : []),
        ...members.map((member) => stripConjunct(member, nestedFormDepth + 1)),
      ];
    }
    return merged;
  }
  const { schema } = part;
  const visited = new Set(seen).add(node.identity);
  const next = copyLookupKeywords(schema, {});
  if (schema.not === true || isDeepStrictEqual(schema.not, {})) {
    next.not = {};
  }
  const stripChild = (childSchema: unknown) => {
    const plainChild = insideReference || part.referenced ? null : asSchemaObject(childSchema);
    if (plainChild) {
      const trace = { references: false };
      const projection = stripSchemaForLookup(plainChild, nestedFormDepth + 1, trace);
      if (!trace.references) {
        return projection;
      }
    }
    const remaining = referencedNodes.remaining;
    const child = resolveLookupSchemaNode(childSchema, part, referencedNodes);
    const viaReference = insideReference || referencedNodes.remaining < remaining;
    if (!child || (viaReference && referencedNodes.remaining <= 0)) {
      return {};
    }
    if (viaReference) {
      referencedNodes.remaining -= 1;
    }
    return stripLookupNode(child, nestedFormDepth + 1, visited, referencedNodes, viaReference);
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

function traceSchemaChildren(schema: JsonSchemaObject, trace?: LookupTrace): void {
  traceLookupSchema(schema, trace);
  if (
    !trace ||
    (schema.properties && Object.keys(schema.properties).length > 0) ||
    (schema.additionalProperties && typeof schema.additionalProperties === "object") ||
    Array.isArray(schema.items)
  ) {
    return;
  }
  for (const branch of [schema.oneOf, schema.anyOf, schema.allOf]) {
    for (const entry of branch ?? []) {
      if (entry && typeof entry === "object") {
        traceSchemaChildren(entry, trace);
        if (schemaHasChildren(entry)) {
          return;
        }
      }
    }
  }
}

function buildLookupChildren(
  schema: JsonSchemaObject,
  path: string,
  uiHints: ConfigUiHints,
  splitPath: (path: string) => string[],
  resolveReloadMetadata?: ConfigSchemaReloadMetadataResolver,
  trace?: LookupTrace,
): ConfigSchemaLookupChild[] {
  const children: ConfigSchemaLookupChild[] = [];
  const required = new Set(schema.required ?? []);

  const pushChild = (key: string, childSchema: JsonSchemaObject, isRequired: boolean) => {
    traceSchemaChildren(childSchema, trace);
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

function buildLookupNodeChildren(
  node: LookupSchemaNode,
  path: string,
  uiHints: ConfigUiHints,
  splitPath: (path: string) => string[],
  resolveReloadMetadata?: ConfigSchemaReloadMetadataResolver,
): ConfigSchemaLookupChild[] {
  const children: ConfigSchemaLookupChild[] = [];
  if (lookupSchemaRejectsAll(node)) {
    return children;
  }
  const required = new Set(node.parts.flatMap(({ schema }) => schema.required ?? []));

  const pushChild = (key: string, child: LookupSchemaNode | null, isRequired: boolean) => {
    if (!child) {
      return;
    }
    const childPath = path ? `${path}.${key}` : key;
    const resolvedHint = findWildcardHintMatch({ uiHints, path: childPath, splitPath });
    const reloadMetadata = resolveReloadMetadata?.(childPath);
    children.push({
      key,
      path: childPath,
      type: lookupSchemaType(child),
      required: isRequired,
      hasChildren: lookupSchemaHasChildren(child),
      reloadKind: reloadMetadata?.kind,
      hint: resolvedHint?.hint,
      hintPath: resolvedHint?.path,
    });
  };

  const keys = new Set(node.parts.flatMap(({ schema }) => Object.keys(schema.properties ?? {})));
  for (const key of keys) {
    const child = resolveLookupChild(node, key, createLookupExpansionBudget());
    if (!child.arrayItem) {
      pushChild(key, child.node, required.has(key));
    }
  }

  const wildcardBudget = createLookupExpansionBudget();
  const arrayItems = readsLookupArrayItem(node, "*", wildcardBudget) === true;
  const wildcards = node.parts.map((part) => {
    const { schema } = part;
    const wildcardSchema = arrayItems
      ? resolveItemsSchema(schema)
      : schema.additionalProperties &&
          typeof schema.additionalProperties === "object" &&
          !Array.isArray(schema.additionalProperties)
        ? schema.additionalProperties
        : null;
    return wildcardSchema ? resolveLookupSchemaNode(wildcardSchema, part, wildcardBudget) : null;
  });
  const closed =
    !arrayItems && node.parts.some(({ schema }) => schema.additionalProperties === false);
  pushChild("*", closed ? null : combineLookupSchemaNodes(wildcards), false);

  return children;
}

function describeLookupNode(
  node: LookupSchemaNode,
  path: string,
  uiHints: ConfigUiHints,
  splitPath: (path: string) => string[],
  resolveReloadMetadata?: ConfigSchemaReloadMetadataResolver,
): Pick<ConfigSchemaLookupResult, "schema" | "children"> {
  if (node.plain) {
    const trace = { references: false };
    const schema = stripSchemaForLookup(node.identity, 0, trace);
    const children = buildLookupChildren(
      node.identity,
      path,
      uiHints,
      splitPath,
      resolveReloadMetadata,
      trace,
    );
    if (!trace.references) {
      return { schema, children };
    }
  }
  return {
    schema: stripLookupNode(node),
    children: buildLookupNodeChildren(node, path, uiHints, splitPath, resolveReloadMetadata),
  };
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

  const current = resolveLookupSchema(response, parts);
  if (!current) {
    return null;
  }

  const hintParts = new Map<string, string[]>();
  const splitHintPath = lookupSchemaHasChildren(current)
    ? (hintPath: string): string[] => {
        let cachedParts = hintParts.get(hintPath);
        if (!cachedParts) {
          cachedParts = splitLookupPath(hintPath);
          hintParts.set(hintPath, cachedParts);
        }
        return cachedParts;
      }
    : splitLookupPath;
  const resolvedHint = findWildcardHintMatch({
    uiHints: response.uiHints,
    path: normalizedPath,
    splitPath: splitHintPath,
  });
  const reloadMetadata = resolveReloadMetadata?.(normalizedPath);
  const { schema, children } = describeLookupNode(
    current,
    wantsRoot ? "" : normalizedPath,
    response.uiHints,
    splitHintPath,
    resolveReloadMetadata,
  );
  return {
    path: wantsRoot ? "." : normalizedPath,
    schema,
    reloadKind: reloadMetadata?.kind,
    hint: resolvedHint?.hint,
    hintPath: resolvedHint?.path,
    children,
  };
}
