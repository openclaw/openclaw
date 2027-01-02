import type { ConfigSchemaLookupResult as ProtocolConfigSchemaLookupResult } from "../../packages/gateway-protocol/src/schema/config.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { parseConfigPathArrayIndex } from "../shared/path-array-index.js";
import type { ConfigUiHints } from "./schema.hints.js";
import {
  createLookupVariantReader,
  createLookupRefReader,
  followLookupRef,
  keepLookupRefs,
  type LookupRefReader,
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
const LOOKUP_SCHEMA_COMPOSITION_KEYS = ["anyOf", "oneOf", "allOf"] as const;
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

function resolveDeclaredLookupChild(
  schema: JsonSchemaObject,
  segment: string,
): JsonSchemaObject | null | undefined {
  const properties = schema.properties;
  if (properties && Object.hasOwn(properties, segment)) {
    return asSchemaObject(properties[segment]);
  }
  for (const [pattern, child] of Object.entries(schema.patternProperties ?? {})) {
    try {
      if (new RegExp(pattern).test(segment)) {
        return asSchemaObject(child);
      }
    } catch {
      continue;
    }
  }

  const itemIndex = parseConfigPathArrayIndex(segment);
  const items = resolveItemsSchema(schema, itemIndex);
  return (segment === "*" || itemIndex !== undefined) && items ? items : undefined;
}

export function resolveLookupChildSchema(
  schema: JsonSchemaObject,
  segment: string,
): JsonSchemaObject | null {
  if (isBlockedObjectKey(segment)) {
    return null;
  }

  const declared = resolveDeclaredLookupChild(schema, segment);
  if (declared !== undefined) {
    return declared;
  }

  for (const key of LOOKUP_SCHEMA_COMPOSITION_KEYS) {
    const variants = schema[key];
    if (!Array.isArray(variants)) {
      continue;
    }
    for (const variant of variants) {
      const variantSchema = asSchemaObject(variant);
      const resolved = variantSchema ? resolveLookupChildSchema(variantSchema, segment) : null;
      if (resolved) {
        return resolved;
      }
    }
  }

  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    return schema.additionalProperties;
  }

  return null;
}

function resolveLookupSchema(
  response: ConfigSchemaResponse,
  parts: readonly string[],
): JsonSchemaObject | null {
  let current = asSchemaObject(response.schema);
  for (const segment of parts) {
    if (!current) {
      break;
    }
    current = resolveLookupChildSchema(current, segment);
  }
  return current;
}

function listReferencedLookupChildren(
  schema: JsonSchemaObject,
  segment: string,
  root: JsonSchemaObject,
): JsonSchemaObject[] {
  if (isBlockedObjectKey(segment)) {
    return [];
  }
  const readVariant = createLookupVariantReader(root);
  const declared = new Set<JsonSchemaObject>();
  const catchAlls = new Set<JsonSchemaObject>();
  let isReferenced = false;
  let isDeclaredByRef = false;
  const visit = (node: JsonSchemaObject, isBehindRef: boolean): void => {
    const child = resolveDeclaredLookupChild(node, segment);
    if (child === null) {
      return;
    }
    if (child) {
      declared.add(child);
      isDeclaredByRef ||= isBehindRef;
    }
    for (const key of LOOKUP_SCHEMA_COMPOSITION_KEYS) {
      const variants: unknown = node[key];
      for (const variant of Array.isArray(variants) ? variants : []) {
        const variantNode = asSchemaObject(variant);
        const variantSchema = variantNode && readVariant(variantNode);
        if (variantSchema) {
          visit(variantSchema, isBehindRef || variantSchema !== variantNode);
        }
      }
    }
    const catchAll = child ? null : asSchemaObject(node.additionalProperties);
    if (catchAll) {
      catchAlls.add(catchAll);
    }
    isReferenced ||= isBehindRef && Boolean(child || catchAll);
  };
  visit(schema, false);

  const direct = resolveLookupChildSchema(schema, segment);
  const first = direct ? [direct] : [];
  if (!isReferenced) {
    return first;
  }
  return isDeclaredByRef && direct && !declared.has(direct)
    ? [...new Set([...declared, ...first, ...catchAlls])]
    : [...new Set([...first, ...declared, ...catchAlls])];
}

function resolveReferencedLookupSchema(
  root: JsonSchemaObject,
  parts: readonly string[],
): JsonSchemaObject | null {
  const unresolved = parts.map(() => new Set<unknown>());
  const resolveFrom = (current: JsonSchemaObject, index: number): JsonSchemaObject | null => {
    const segment = parts[index];
    if (segment === undefined) {
      return current;
    }
    for (const child of listReferencedLookupChildren(current, segment, root)) {
      const target = followLookupRef(child, root);
      const identity = target === child ? child : child.$ref;
      if (unresolved[index]?.has(identity)) {
        continue;
      }
      const resolved = resolveFrom(target, index + 1);
      if (resolved) {
        return resolved;
      }
      unresolved[index]?.add(identity);
    }
    return null;
  };
  return resolveFrom(root, 0);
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
  const current = resolveLookupSchema(response, parentParts);
  return current ? classifyLookupChildSchema(current, segment) : null;
}

function stripSchemaForLookup(
  schema: JsonSchemaObject,
  nestedFormDepth = 0,
  readRef: LookupRefReader = keepLookupRefs,
): JsonSchemaNode {
  const next: JsonSchemaNode = {};
  const stripChild = (child: JsonSchemaObject): JsonSchemaNode => {
    const read = readRef(child, nestedFormDepth + 1);
    return stripSchemaForLookup(read.schema, nestedFormDepth + 1, read.readRef);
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
  root: JsonSchemaObject,
  path: string,
  uiHints: ConfigUiHints,
  splitPath: (path: string) => string[],
  resolveReloadMetadata?: ConfigSchemaReloadMetadataResolver,
): ConfigSchemaLookupChild[] {
  const children: ConfigSchemaLookupChild[] = [];
  const required = new Set(schema.required ?? []);

  const pushChild = (key: string, child: JsonSchemaObject, isRequired: boolean) => {
    const childSchema = followLookupRef(child, root);
    const childPath = path ? `${path}.${key}` : key;
    const resolvedHint = findWildcardHintMatch({ uiHints, path: childPath, splitPath });
    const reloadMetadata = resolveReloadMetadata?.(childPath);
    children.push({
      key,
      path: childPath,
      type: childSchema.type,
      required: isRequired,
      hasChildren: schemaHasChildren(childSchema, createLookupVariantReader(root)),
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

  const root = asSchemaObject(response.schema);
  const current = root && resolveReferencedLookupSchema(root, parts);
  if (!current) {
    return null;
  }

  const hintParts = new Map<string, string[]>();
  const splitHintPath = schemaHasChildren(current)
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
    schema: stripSchemaForLookup(current, 0, createLookupRefReader(root, stripSchemaForLookup)),
    reloadKind: reloadMetadata?.kind,
    hint: resolvedHint?.hint,
    hintPath: resolvedHint?.path,
    children: buildLookupChildren(
      current,
      root,
      wantsRoot ? "" : normalizedPath,
      response.uiHints,
      splitHintPath,
      resolveReloadMetadata,
    ),
  };
}
