import { isDeepStrictEqual } from "node:util";
import type { ConfigSchemaLookupResult as ProtocolConfigSchemaLookupResult } from "../../packages/gateway-protocol/src/schema/config.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { parseConfigPathArrayIndex } from "../shared/path-array-index.js";
import type { ConfigUiHints } from "./schema.hints.js";
import {
  combineLookupSchemaNodes,
  createLookupExpansionBudget,
  LOOKUP_SCHEMA_COMPOSITION_KEYS,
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

function findLookupChild<T>(
  schema: JsonSchemaObject,
  segment: string,
  resolveChild: (child: unknown) => T | null,
  resolveVariants: (variants: JsonSchemaObject[]) => T | null,
  resolveMatches: (matches: unknown[]) => T | null = ([first]) => resolveChild(first),
  arrayItem?: boolean,
): T | null {
  const properties = arrayItem ? undefined : schema.properties;
  const matches = properties && Object.hasOwn(properties, segment) ? [properties[segment]] : [];
  for (const [pattern, child] of Object.entries((!arrayItem && schema.patternProperties) || {})) {
    try {
      if (new RegExp(pattern).test(segment)) {
        matches.push(child);
      }
    } catch {}
  }
  if (matches.length > 0) {
    return resolveMatches(matches);
  }

  const itemIndex = parseConfigPathArrayIndex(segment);
  const items = arrayItem === false ? null : resolveItemsSchema(schema, itemIndex);
  if ((segment === "*" || itemIndex !== undefined) && items) {
    return resolveChild(items);
  }

  const variants = LOOKUP_SCHEMA_COMPOSITION_KEYS.flatMap((key) => {
    const entries: unknown = schema[key];
    return Array.isArray(entries) ? entries : [];
  }).flatMap((entry): JsonSchemaObject[] => {
    const variant = asSchemaObject(entry);
    return variant ? [variant] : [];
  });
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

function declaresLookupProperty(node: LookupSchemaNode, segment: string): boolean {
  return node.parts.some(
    ({ schema }) => schema.properties !== undefined && Object.hasOwn(schema.properties, segment),
  );
}

// Object keywords constrain object keys, and `items` constrains array elements.
// An index or `*` is read as an array item when a conjunct declares `items` and
// no conjunct's type rules out arrays, and as an object key when a conjunct's
// type does. Otherwise, lookup checks both.
function readsLookupArrayItem(node: LookupSchemaNode, segment: string): boolean | undefined {
  if (segment !== "*" && parseConfigPathArrayIndex(segment) === undefined) {
    return undefined;
  }
  if (node.parts.some(({ schema }) => schema.type && ![schema.type].flat().includes("array"))) {
    return false;
  }
  return node.parts.some(({ schema }) => resolveItemsSchema(schema)) || undefined;
}

// An `additionalProperties: false` conjunct does not close an index or `*` segment
// that a conjunct can read as an array item, directly or through nested union
// branches, unless any conjunct's type rules out arrays.
function readsLookupItemsThroughUnions(
  node: LookupSchemaNode,
  segment: string,
  budget: LookupExpansionBudget,
  seen = new Set<JsonSchemaObject>(),
): boolean {
  const itemIndex = parseConfigPathArrayIndex(segment);
  if (
    (segment !== "*" && itemIndex === undefined) ||
    seen.has(node.identity) ||
    readsLookupArrayItem(node, segment) === false
  ) {
    return false;
  }
  const visited = new Set(seen).add(node.identity);
  return node.parts.some(
    ({ schema, referenceRoot }) =>
      resolveItemsSchema(schema, itemIndex) !== null ||
      LOOKUP_SCHEMA_COMPOSITION_KEYS.some((key) =>
        schema[key]?.some((branch) => {
          const branchNode = resolveLookupSchemaNode(branch, referenceRoot, budget);
          return (
            branchNode !== null &&
            readsLookupItemsThroughUnions(branchNode, segment, budget, visited)
          );
        }),
      ),
  );
}

function closesLookupProperty(
  node: LookupSchemaNode,
  segment: string,
  budget: LookupExpansionBudget,
  arrayItem = readsLookupArrayItem(node, segment),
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
      ) &&
      !readsLookupItemsThroughUnions(node, segment, budget))
  );
}

function resolveLookupChildNode(
  node: LookupSchemaNode,
  segment: string,
  seen = new Set<JsonSchemaObject>(),
  budget = createLookupExpansionBudget(),
  inArrayItem?: boolean,
): LookupSchemaNode | null {
  if (seen.has(node.identity) || lookupSchemaRejectsAll(node)) {
    return null;
  }
  const visited = new Set(seen).add(node.identity);
  const arrayItem = inArrayItem ?? readsLookupArrayItem(node, segment);
  let unresolved = false;
  const children = node.parts.map(({ schema, referenceRoot }) => {
    const resolveChild = (child: unknown) => {
      const resolved = resolveLookupSchemaNode(child, referenceRoot, budget);
      unresolved ||= !resolved;
      return resolved;
    };
    return findLookupChild(
      schema,
      segment,
      resolveChild,
      (variants) => {
        const branches = LOOKUP_SCHEMA_COMPOSITION_KEYS.flatMap((key) => schema[key] ?? []);
        const others: LookupSchemaNode[] = [];
        const forbidden: LookupSchemaNode[] = [];
        let closed = branches.filter((branch: unknown) => branch === false).length;
        const resolveVariant = (variantNode: LookupSchemaNode | null) => {
          const resolved =
            variantNode && resolveLookupChildNode(variantNode, segment, visited, budget, arrayItem);
          if (resolved && lookupSchemaRejectsAll(resolved)) {
            forbidden.push(resolved);
            return null;
          }
          if (
            !resolved &&
            variantNode &&
            closesLookupProperty(variantNode, segment, budget, arrayItem)
          ) {
            closed += 1;
          }
          return resolved;
        };
        for (const variant of variants) {
          const variantNode = resolveLookupSchemaNode(variant, referenceRoot, budget);
          if (variantNode && !declaresLookupProperty(variantNode, segment)) {
            others.push(variantNode);
            continue;
          }
          const resolved = resolveVariant(variantNode);
          if (resolved) {
            return resolved;
          }
        }
        for (const variantNode of others) {
          const resolved = resolveVariant(variantNode);
          if (resolved) {
            return resolved;
          }
        }
        return forbidden.length + closed === branches.length ? (forbidden[0] ?? null) : null;
      },
      (matches) => combineLookupSchemaNodes(matches.map(resolveChild)),
      arrayItem,
    );
  });
  const child = unresolved ? null : combineLookupSchemaNodes(children);
  return child && closesLookupProperty(node, segment, budget, arrayItem)
    ? { ...child, parts: [...child.parts, { schema: { not: {} }, referenceRoot: null }] }
    : child;
}

export function resolveLookupChildSchema(
  schema: JsonSchemaObject,
  segment: string,
): JsonSchemaObject | null {
  return isBlockedObjectKey(segment)
    ? null
    : findLookupChild(schema, segment, asSchemaObject, (variants) => {
        for (const variant of variants) {
          const resolved = resolveLookupChildSchema(variant, segment);
          if (resolved) {
            return resolved;
          }
        }
        return null;
      });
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
    current = resolveLookupChildNode(current, segment, undefined, budget);
  }
  return current;
}

type ConfigSchemaPathSegmentKind = "property" | "record-key" | "array-index" | "invalid-record-key";

function classifyLookupChildSchema(
  node: LookupSchemaNode,
  segment: string,
  seen = new Set<JsonSchemaObject>(),
  budget = createLookupExpansionBudget(),
): ConfigSchemaPathSegmentKind | null {
  if (seen.has(node.identity) || lookupSchemaRejectsAll(node)) {
    return null;
  }
  const visited = new Set(seen).add(node.identity);
  let recordKind: ConfigSchemaPathSegmentKind | null = null;
  for (const { schema, referenceRoot } of node.parts) {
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
        const variantNode = variantSchema
          ? resolveLookupSchemaNode(variantSchema, referenceRoot, budget)
          : null;
        const kind = variantNode
          ? classifyLookupChildSchema(variantNode, segment, visited, budget)
          : null;
        if (kind === "property" || kind === "array-index") {
          return kind;
        }
        recordKind ??= kind;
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
  return current ? classifyLookupChildSchema(current, segment, undefined, budget) : null;
}

// Boolean subschemas stay in projections: `true` becomes `{}` and `false` becomes `{ not: {} }`.
function isLookupSubschema(value: unknown): boolean {
  return typeof value === "boolean" || (value !== null && typeof value === "object");
}

function stripSchemaForLookup(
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
      return stripSchemaForLookup(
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
  const { schema, referenceRoot } = part;
  const visited = new Set(seen).add(node.identity);
  const next: JsonSchemaNode = {};
  const stripChild = (childSchema: unknown) => {
    const remaining = referencedNodes.remaining;
    const child = resolveLookupSchemaNode(childSchema, referenceRoot, referencedNodes);
    const viaReference = insideReference || referencedNodes.remaining < remaining;
    if (!child || (viaReference && referencedNodes.remaining <= 0)) {
      return {};
    }
    if (viaReference) {
      referencedNodes.remaining -= 1;
    }
    return stripSchemaForLookup(child, nestedFormDepth + 1, visited, referencedNodes, viaReference);
  };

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
    if (key === "not" && (value === true || isDeepStrictEqual(value, {}))) {
      next.not = {};
    }
  }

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

function buildLookupChildren(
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
    pushChild(key, resolveLookupChildNode(node, key), required.has(key));
  }

  const wildcardBudget = createLookupExpansionBudget();
  const arrayItems = readsLookupArrayItem(node, "*") === true;
  const wildcards = node.parts.map(({ schema, referenceRoot }) => {
    const wildcardSchema = arrayItems
      ? resolveItemsSchema(schema)
      : schema.additionalProperties &&
          typeof schema.additionalProperties === "object" &&
          !Array.isArray(schema.additionalProperties)
        ? schema.additionalProperties
        : null;
    return wildcardSchema
      ? resolveLookupSchemaNode(wildcardSchema, referenceRoot, wildcardBudget)
      : null;
  });
  const closed =
    !arrayItems && node.parts.some(({ schema }) => schema.additionalProperties === false);
  pushChild("*", closed ? null : combineLookupSchemaNodes(wildcards), false);

  return children;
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
  return {
    path: wantsRoot ? "." : normalizedPath,
    schema: stripSchemaForLookup(current),
    reloadKind: reloadMetadata?.kind,
    hint: resolvedHint?.hint,
    hintPath: resolvedHint?.path,
    children: buildLookupChildren(
      current,
      wantsRoot ? "" : normalizedPath,
      response.uiHints,
      splitHintPath,
      resolveReloadMetadata,
    ),
  };
}
