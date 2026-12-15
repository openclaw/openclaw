import { isDeepStrictEqual } from "node:util";
import type { ConfigSchemaLookupResult as ProtocolConfigSchemaLookupResult } from "../../packages/gateway-protocol/src/schema/config.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { parseConfigPathArrayIndex } from "../shared/path-array-index.js";
import type { ConfigUiHints } from "./schema.hints.js";
import {
  combineLookupSchemaNodes,
  createLookupExpansionBudget,
  expandLookupConjuncts,
  LOOKUP_SCHEMA_COMPOSITION_KEYS,
  MAX_LOOKUP_REFERENCED_NODES,
  lookupSchemaHasChildren,
  lookupSchemaRejectsAll,
  lookupSchemaType,
  mergeLookupProjections,
  resolveLookupSchemaNode,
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
const LOOKUP_SCHEMA_ALTERNATIVE_KEYS = ["anyOf", "oneOf"] as const;
type LookupCompositionKey = (typeof LOOKUP_SCHEMA_COMPOSITION_KEYS)[number];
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
  compositionKeys: readonly LookupCompositionKey[] = LOOKUP_SCHEMA_COMPOSITION_KEYS,
): T | null {
  const properties = schema.properties;
  if (properties && Object.hasOwn(properties, segment)) {
    return resolveChild(properties[segment]);
  }
  for (const [pattern, child] of Object.entries(schema.patternProperties ?? {})) {
    try {
      if (new RegExp(pattern).test(segment)) {
        return resolveChild(child);
      }
    } catch {}
  }

  const itemIndex = parseConfigPathArrayIndex(segment);
  const items = resolveItemsSchema(schema, itemIndex);
  if ((segment === "*" || itemIndex !== undefined) && items) {
    return resolveChild(items);
  }

  const variants = compositionKeys
    .flatMap((key) => {
      const entries: unknown = schema[key];
      return Array.isArray(entries) ? entries : [];
    })
    .flatMap((entry): JsonSchemaObject[] => {
      const variant = asSchemaObject(entry);
      return variant ? [variant] : [];
    });
  const resolved = variants.length > 0 ? resolveVariants(variants) : null;
  if (resolved) {
    return resolved;
  }

  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    return resolveChild(schema.additionalProperties);
  }

  return null;
}

function declaresLookupProperty(node: LookupSchemaNode, segment: string): boolean {
  return node.parts.some(
    ({ schema }) => schema.properties !== undefined && Object.hasOwn(schema.properties, segment),
  );
}

function resolveLookupChildNode(
  node: LookupSchemaNode,
  segment: string,
  seen = new Set<JsonSchemaObject>(),
  budget = createLookupExpansionBudget(),
): LookupSchemaNode | null {
  if (seen.has(node.identity)) {
    return null;
  }
  const conjuncts = expandLookupConjuncts(node, budget);
  if (lookupSchemaRejectsAll(conjuncts)) {
    return null;
  }
  const visited = new Set(seen).add(node.identity);
  const children = conjuncts.parts.map(({ schema, referenceRoot }) =>
    findLookupChild(
      schema,
      segment,
      (child) => resolveLookupSchemaNode(child, referenceRoot, budget),
      (variants) => {
        const others: LookupSchemaNode[] = [];
        for (const variant of variants) {
          const variantNode = resolveLookupSchemaNode(variant, referenceRoot, budget);
          if (variantNode && !declaresLookupProperty(variantNode, segment)) {
            others.push(variantNode);
            continue;
          }
          const resolved =
            variantNode && resolveLookupChildNode(variantNode, segment, visited, budget);
          if (resolved) {
            return resolved;
          }
        }
        for (const variantNode of others) {
          const resolved = resolveLookupChildNode(variantNode, segment, visited, budget);
          if (resolved) {
            return resolved;
          }
        }
        return null;
      },
      LOOKUP_SCHEMA_ALTERNATIVE_KEYS,
    ),
  );
  const child = combineLookupSchemaNodes(children);
  const rejected = conjuncts.parts.some(
    (part, index) => !children[index] && part.schema.additionalProperties === false,
  );
  return child && rejected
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
    return node.parts
      .map((conjunct) =>
        stripSchemaForLookup(
          { parts: [conjunct], identity: node.identity },
          nestedFormDepth,
          seen,
          referencedNodes,
          insideReference,
        ),
      )
      .reduce((merged, projection) => mergeLookupProjections(merged, projection));
  }
  const { schema, referenceRoot } = part;
  const visited = new Set(seen).add(node.identity);
  const next: JsonSchemaNode = {};
  const stripChild = (childSchema: JsonSchemaObject) => {
    const child = resolveLookupSchemaNode(childSchema, referenceRoot);
    if (!child) {
      return {};
    }
    const viaReference = insideReference || child.identity !== childSchema;
    if (viaReference) {
      if (referencedNodes.remaining <= 0) {
        return {};
      }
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
  } else if (schema.items && typeof schema.items === "object") {
    next.items = stripChild(schema.items);
  }
  if (nestedFormDepth <= LOOKUP_SCHEMA_NESTED_FORM_DEPTH) {
    for (const key of LOOKUP_SCHEMA_COMPOSITION_KEYS) {
      const variants = schema[key];
      if (!Array.isArray(variants)) {
        continue;
      }
      next[key] = variants
        .filter((variant) => variant && typeof variant === "object")
        .map(stripChild);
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
  const conjuncts = expandLookupConjuncts(node, createLookupExpansionBudget());
  if (lookupSchemaRejectsAll(conjuncts)) {
    return children;
  }
  const required = new Set(conjuncts.parts.flatMap(({ schema }) => schema.required ?? []));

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

  const keys = new Set(
    conjuncts.parts.flatMap(({ schema }) => Object.keys(schema.properties ?? {})),
  );
  for (const key of keys) {
    pushChild(key, resolveLookupChildNode(conjuncts, key), required.has(key));
  }

  const wildcards = conjuncts.parts.map(({ schema, referenceRoot }) => {
    const wildcardSchema =
      (schema.additionalProperties &&
      typeof schema.additionalProperties === "object" &&
      !Array.isArray(schema.additionalProperties)
        ? schema.additionalProperties
        : null) ?? resolveItemsSchema(schema);
    return wildcardSchema ? resolveLookupSchemaNode(wildcardSchema, referenceRoot) : null;
  });
  const closed = conjuncts.parts.some(
    (part, index) => !wildcards[index] && part.schema.additionalProperties === false,
  );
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
