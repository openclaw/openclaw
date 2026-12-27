import { parseLocalSchemaRefPointer } from "@openclaw/normalization-core/json-schema";
import {
  isRecord as isSchemaRecord,
  isStringArray,
} from "@openclaw/normalization-core/record-coerce";
import { uniqueValues } from "@openclaw/normalization-core/string-normalization";
import {
  SCHEMA_ARRAY_KEYS,
  SCHEMA_MAP_KEYS,
  SCHEMA_NESTED_KEYS,
  SCHEMA_OBJECT_KEYS,
} from "./schema-walk.js";
import {
  MAX_TOOL_SCHEMA_DEPTH,
  MAX_TOOL_SCHEMA_REF_NODES,
  inheritToolSchemaTruncation,
  reportToolSchemaTruncation,
  truncateToolSchemaDepth,
} from "./tool-schema-depth.js";

export { SCHEMA_ARRAY_KEYS, SCHEMA_MAP_KEYS, SCHEMA_OBJECT_KEYS } from "./schema-walk.js";

export function setOwnSchemaProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

export type SchemaDefs = {
  $defs: Map<string, unknown>;
  definitions: Map<string, unknown>;
};

const SCHEMA_META_KEYS = new Set(["title", "description", "default"]);
const SCHEMA_ANNOTATIONS = new Set([
  ...SCHEMA_META_KEYS,
  "examples",
  "$comment",
  "deprecated",
  "readOnly",
  "writeOnly",
]);

function copySchemaMeta(from: Record<string, unknown>, to: Record<string, unknown>): void {
  for (const key of SCHEMA_META_KEYS) {
    if (key in from && from[key] !== undefined) {
      to[key] = from[key];
    }
  }
}

function isNullSchemaLike(schema: unknown): boolean {
  if (!isSchemaRecord(schema)) {
    return false;
  }
  if (schema.type === "null") {
    return true;
  }
  if (Array.isArray(schema.type) && schema.type.includes("null")) {
    return true;
  }
  if ("const" in schema && schema.const === null) {
    return true;
  }
  return Array.isArray(schema.enum) && schema.enum.includes(null);
}

export function applyOpenApiNullable(schema: Record<string, unknown>): Record<string, unknown> {
  const { nullable: _, ...normalized } = schema;
  if ([normalized.allOf, normalized.anyOf, normalized.oneOf].some(Array.isArray)) {
    if (
      (Array.isArray(normalized.anyOf) && normalized.anyOf.some(isNullSchemaLike)) ||
      (Array.isArray(normalized.oneOf) && normalized.oneOf.some(isNullSchemaLike))
    ) {
      return normalized;
    }
    const wrapped = { anyOf: [normalized, { type: "null" }] };
    copySchemaMeta(normalized, wrapped);
    return wrapped;
  }
  const type = normalized.type;
  if (typeof type === "string" && type !== "null") {
    normalized.type = [type, "null"];
  } else if (Array.isArray(type) && !type.includes("null")) {
    normalized.type = [...type, "null"];
  }
  if (Array.isArray(normalized.enum) && !normalized.enum.includes(null)) {
    normalized.enum = [...normalized.enum, null];
  }

  return normalized;
}

export function extendSchemaDefs(
  defs: SchemaDefs | undefined,
  schema: Record<string, unknown>,
): SchemaDefs | undefined {
  const defsEntry = isSchemaRecord(schema.$defs) ? schema.$defs : undefined;
  const legacyDefsEntry = isSchemaRecord(schema.definitions) ? schema.definitions : undefined;

  if (!defsEntry && !legacyDefsEntry) {
    return defs;
  }

  const next: SchemaDefs = {
    $defs: new Map(defs?.$defs),
    definitions: new Map(defs?.definitions),
  };
  if (defsEntry) {
    for (const [key, value] of Object.entries(defsEntry)) {
      next.$defs.set(key, value);
    }
  }
  if (legacyDefsEntry) {
    for (const [key, value] of Object.entries(legacyDefsEntry)) {
      next.definitions.set(key, value);
    }
  }
  return next;
}

function resolveJsonPointerPath(value: unknown, tokens: readonly string[]): unknown {
  let current = value;
  for (const key of tokens) {
    if (!current || typeof current !== "object") {
      return undefined;
    }
    if (Array.isArray(current)) {
      const index = /^(?:0|[1-9]\d*)$/.test(key) ? Number(key) : -1;
      if (index < 0 || index >= current.length) {
        return undefined;
      }
      current = current[index];
      continue;
    }
    if (!isSchemaRecord(current) || !Object.hasOwn(current, key)) {
      return undefined;
    }
    current = current[key];
  }
  return current;
}

export const SCHEMA_LITERAL_KEYS = new Set(["const", "default", "enum", "examples"]);

function tryResolveLocalRef(
  ref: string,
  defs: SchemaDefs | undefined,
  rootDocument: unknown,
): unknown {
  const tokens = parseLocalSchemaRefPointer(ref);
  if (!tokens) {
    return undefined;
  }
  const [table, name, ...remainingPath] = tokens;
  if (defs && name && (table === "$defs" || table === "definitions")) {
    const resolved = (table === "$defs" ? defs.$defs : defs.definitions).get(name);
    if (resolved !== undefined) {
      return resolveJsonPointerPath(resolved, remainingPath);
    }
  }
  return resolveJsonPointerPath(rootDocument, tokens);
}

function ignoresRefSiblings(schema: unknown): boolean {
  return (
    isSchemaRecord(schema) &&
    typeof schema.$schema === "string" &&
    /^https?:\/\/json-schema\.org\/(?:draft-0[467]\/)?schema#?$/u.test(schema.$schema)
  );
}

function addsPropertyNames(declared: unknown, incoming: unknown): boolean {
  return (
    isSchemaRecord(incoming) &&
    Object.keys(incoming).some((key) => !isSchemaRecord(declared) || !Object.hasOwn(declared, key))
  );
}

function needsSeparateScope(
  schema: Record<string, unknown>,
  other: Record<string, unknown>,
): boolean {
  // additionalProperties only sees names declared in its own schema.
  if (
    "additionalProperties" in schema &&
    schema.additionalProperties !== true &&
    ("patternProperties" in other || addsPropertyNames(schema.properties, other.properties))
  ) {
    return true;
  }
  return (
    ("if" in schema && ("then" in other || "else" in other)) ||
    ("items" in schema && ("additionalItems" in other || "prefixItems" in other)) ||
    ("contains" in schema && ("minContains" in other || "maxContains" in other))
  );
}

// These branches contribute annotations for the current instance, unlike
// properties or items, which evaluate a child value.
export const EVALUATING_BRANCH_KEYS: readonly string[] = [
  "allOf",
  "anyOf",
  "oneOf",
  "if",
  "then",
  "else",
];

// Object keys and array indices are evaluated independently. A constraint on
// one must not hide the other kind of annotation from the reference site.
function changesEvaluatedLocations(
  target: Record<string, unknown>,
  other: Record<string, unknown>,
): boolean {
  const keys = "unevaluatedProperties" in target;
  const items = "unevaluatedItems" in target;
  if (!keys && !items) {
    return false;
  }
  return (
    (keys &&
      (addsPropertyNames(target.properties, other.properties) ||
        "patternProperties" in other ||
        "additionalProperties" in other ||
        "dependentSchemas" in other ||
        "dependencies" in other)) ||
    (items &&
      ("prefixItems" in other ||
        "items" in other ||
        "contains" in other ||
        "additionalItems" in other)) ||
    EVALUATING_BRANCH_KEYS.some((key) => key in other)
  );
}

// Only like-for-like bounds can be tightened without changing the keyword's scope.
const tighterBound = new Map([
  ["minimum", Math.max],
  ["maximum", Math.min],
  ["exclusiveMinimum", Math.max],
  ["exclusiveMaximum", Math.min],
  ["minLength", Math.max],
  ["maxLength", Math.min],
  ["minItems", Math.max],
  ["maxItems", Math.min],
  ["minProperties", Math.max],
  ["maxProperties", Math.min],
]);

function intersectProperty(base: unknown, other: unknown): unknown {
  if (base === true || other === false) {
    return other;
  }
  if (other === true || base === false) {
    return base;
  }
  return isSchemaRecord(base) && isSchemaRecord(other)
    ? intersectToolSchemas(base, other)
    : undefined;
}

function isScalarEnum(value: unknown): value is (string | number | boolean | null)[] {
  // Structured enum values require structural equality rather than Set membership.
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        item === null ||
        typeof item === "string" ||
        typeof item === "number" ||
        typeof item === "boolean",
    )
  );
}

function flattenRefSiblings(target: Record<string, unknown>, siblings: Record<string, unknown>) {
  if (
    needsSeparateScope(target, siblings) ||
    needsSeparateScope(siblings, target) ||
    changesEvaluatedLocations(target, siblings)
  ) {
    return undefined;
  }
  const merged = { ...target, ...siblings };
  for (const [key, value] of Object.entries(siblings)) {
    const original = target[key];
    if (!Object.hasOwn(target, key) || original === value || SCHEMA_META_KEYS.has(key)) {
      continue;
    }
    if (
      key === "type" &&
      typeof value === "string" &&
      isStringArray(original) &&
      original.includes(value)
    ) {
      continue;
    }
    if (key === "required" && isStringArray(original) && isStringArray(value)) {
      merged.required = uniqueValues([...original, ...value]);
    } else if (key === "allOf" && Array.isArray(original) && Array.isArray(value)) {
      merged.allOf = [...original, ...value];
    } else if (key === "enum" && isScalarEnum(original) && isScalarEnum(value)) {
      const allowed = new Set(value);
      const common = original.filter((item) => allowed.has(item));
      if (common.length === 0) {
        return undefined;
      }
      merged.enum = common;
    } else if (typeof original === "number" && typeof value === "number") {
      const tighten = tighterBound.get(key);
      if (!tighten) {
        return undefined;
      }
      merged[key] = tighten(original, value);
    } else if (key === "properties" && isSchemaRecord(original) && isSchemaRecord(value)) {
      const properties = { ...original, ...value };
      for (const [name, property] of Object.entries(value)) {
        if (!Object.hasOwn(original, name)) {
          continue;
        }
        const combined = intersectProperty(original[name], property);
        if (combined === undefined) {
          return undefined;
        }
        setOwnSchemaProperty(properties, name, combined);
      }
      merged.properties = properties;
    } else {
      return undefined;
    }
  }
  return merged;
}

function isFieldDeclaration(key: string): boolean {
  return (
    key === "type" || key === "properties" || key === "required" || SCHEMA_ANNOTATIONS.has(key)
  );
}

export function hasOnlyFieldDeclarations(schema: Record<string, unknown>): boolean {
  return Object.keys(schema).every(isFieldDeclaration);
}

function* allOfMembers(parts: unknown[]): Generator {
  for (const part of parts) {
    if (isSchemaRecord(part) && Array.isArray(part.allOf) && Object.keys(part).length === 1) {
      yield* allOfMembers(part.allOf);
    } else {
      yield part;
    }
  }
}

// Make plain field and tuple declarations visible before provider filtering.
// Reapply the outer limits only after all the declarations are combined.
function exposeEvaluatedFields(schema: Record<string, unknown>): Record<string, unknown> {
  if (
    !Array.isArray(schema.allOf) ||
    !("unevaluatedProperties" in schema || "unevaluatedItems" in schema)
  ) {
    return schema;
  }
  const { allOf, unevaluatedProperties, unevaluatedItems, ...base } = schema;
  let visible = base;
  const remaining: unknown[] = [];
  for (const part of allOfMembers(allOf)) {
    if (
      !isSchemaRecord(part) ||
      !Object.keys(part).every(
        (key) => isFieldDeclaration(key) || key === "patternProperties" || key === "prefixItems",
      )
    ) {
      remaining.push(part);
      continue;
    }
    // Keep member documentation in place without overriding the object title.
    const fields = { ...part };
    const annotations = Object.entries(part).filter(([key]) => SCHEMA_ANNOTATIONS.has(key));
    for (const [key] of annotations) {
      delete fields[key];
    }
    const next = flattenRefSiblings(visible, fields);
    if (!next) {
      remaining.push(part);
      continue;
    }
    visible = next;
    if (annotations.length) {
      remaining.push(Object.fromEntries(annotations));
    }
  }
  if (visible === base) {
    return schema;
  }
  return {
    ...visible,
    ...(remaining.length ? { allOf: remaining } : {}),
    ...(unevaluatedProperties !== undefined ? { unevaluatedProperties } : {}),
    ...(unevaluatedItems !== undefined ? { unevaluatedItems } : {}),
  };
}

function isScopeKeyword(key: string): boolean {
  return (
    SCHEMA_MAP_KEYS.has(key) ||
    SCHEMA_NESTED_KEYS.has(key) ||
    key === "minContains" ||
    key === "maxContains"
  );
}

// A failed subschema contributes no evaluated names or items. Negating the
// failure tests the original constraint without sharing its evaluation scope.
// Preserve any rule already forbidden at this level.
export function assertInSeparateScope(schema: Record<string, unknown>, forbidden?: unknown) {
  const failure = { not: schema };
  return { not: forbidden === undefined ? failure : { anyOf: [forbidden, failure] } };
}

// New fields may need an independent object scope. A bound on an already
// declared field can still be combined with that field in the visible target.
function intersectKnownProperties(
  target: Record<string, unknown>,
  sibling: Record<string, unknown>,
) {
  if (!isSchemaRecord(target.properties) || !isSchemaRecord(sibling.properties)) {
    return;
  }
  const declared = { ...target.properties };
  const separate = { ...sibling.properties };
  for (const [name, property] of Object.entries(separate)) {
    if (!Object.hasOwn(declared, name)) {
      continue;
    }
    const combined = intersectProperty(declared[name], property);
    if (combined === undefined) {
      continue;
    }
    setOwnSchemaProperty(declared, name, combined);
    // additionalProperties only exempts names declared in its own scope.
    if ("additionalProperties" in sibling) {
      setOwnSchemaProperty(separate, name, true);
    } else {
      delete separate[name];
    }
  }
  target.properties = declared;
  if (Object.keys(separate).length > 0) {
    sibling.properties = separate;
  } else {
    delete sibling.properties;
  }
}

export function hasMixedEvaluationScopes(
  target: Record<string, unknown>,
  siblings: Record<string, unknown>,
): boolean {
  return (
    ("unevaluatedItems" in target && "unevaluatedProperties" in siblings) ||
    ("unevaluatedProperties" in target && "unevaluatedItems" in siblings)
  );
}

// Keep declarations visible to providers that remove a composition keyword.
// A closed definition must still recognize the names declared inside it.
function scopeReferencedAssertions(
  target: Record<string, unknown>,
  siblings: Record<string, unknown>,
): Record<string, unknown> {
  const assertion = { ...target };
  const result = { ...siblings };
  for (const key of ["type", "required", "properties"]) {
    if (!Object.hasOwn(target, key)) {
      continue;
    }
    const merged = flattenRefSiblings({ [key]: target[key] }, siblings);
    if (!merged) {
      continue;
    }
    result[key] = merged[key];
    if (
      key === "properties" &&
      isSchemaRecord(target.properties) &&
      ("unevaluatedProperties" in target || "additionalProperties" in target)
    ) {
      assertion.properties = Object.fromEntries(
        Object.keys(target.properties).map((name) => [name, true]),
      );
    } else {
      delete assertion[key];
    }
  }
  copySchemaMeta(target, result);
  copySchemaMeta(siblings, result);
  result.allOf = [assertion, ...(Array.isArray(siblings.allOf) ? siblings.allOf : [])];
  return result;
}

export function intersectToolSchemas(
  reference: Record<string, unknown>,
  constraints: Record<string, unknown>,
): Record<string, unknown> {
  // Apply nullable before adding a union or allOf that could let null bypass a const.
  const normalized =
    reference.nullable === true || constraints.nullable === true
      ? applyOpenApiNullable(reference)
      : reference;
  const target = exposeEvaluatedFields(normalized);
  const siblings = exposeEvaluatedFields(
    constraints.nullable === true ? applyOpenApiNullable(constraints) : constraints,
  );
  const flat = flattenRefSiblings(target, siblings);
  if (flat) {
    return flat;
  }
  if (hasMixedEvaluationScopes(target, siblings)) {
    return scopeReferencedAssertions(target, siblings);
  }

  const result = { ...target };
  const inner = { ...siblings };
  intersectKnownProperties(result, inner);
  // Counts and scalar assertions do not depend on which branch evaluates a
  // property. Keep compatible constraints from either side outside allOf.
  for (const [key, value] of Object.entries(inner)) {
    if (key === "unevaluatedProperties" || key === "unevaluatedItems") {
      // If the target already evaluates every name or item, the corresponding
      // rule beside the reference never sees any left over.
      if (!Object.hasOwn(target, key)) {
        result[key] = value;
      }
    } else {
      if (isScopeKeyword(key)) {
        continue;
      }
      const single = Object.hasOwn(result, key) ? { [key]: result[key] } : {};
      const merged = flattenRefSiblings(single, { [key]: value });
      if (!merged) {
        continue;
      }
      setOwnSchemaProperty(result, key, merged[key]);
    }
    delete inner[key];
  }
  if (Object.keys(inner).length > 0) {
    // Keep the target visible if a provider drops allOf. A sibling must
    // not open a closed target simply by evaluating an extra name or item.
    const assertion = changesEvaluatedLocations(target, inner)
      ? assertInSeparateScope(inner)
      : inner;
    result.allOf = [...(Array.isArray(result.allOf) ? result.allOf : []), assertion];
  }
  copySchemaMeta(target, result);
  copySchemaMeta(siblings, result);
  return result;
}

function inlineLocalSchemaRefsWithDefs(
  schema: unknown,
  defs: SchemaDefs | undefined,
  refStack: Set<unknown> | undefined,
  state: {
    unresolvedLocalRefs: boolean;
    depthExceeded: boolean;
    remainingRefNodes: number;
  },
  resource: { root: unknown; legacyRefs: boolean },
  depth: number,
  budgeted: boolean,
): unknown {
  if (depth > MAX_TOOL_SCHEMA_DEPTH) {
    state.depthExceeded = true;
    return {};
  }
  if (budgeted && refStack && state.remainingRefNodes-- <= 0) {
    return {};
  }
  if (Array.isArray(schema)) {
    return schema.map((entry) =>
      inlineLocalSchemaRefsWithDefs(entry, defs, refStack, state, resource, depth + 1, budgeted),
    );
  }

  if (!isSchemaRecord(schema)) {
    return schema;
  }
  const obj = schema;
  const refValue = typeof obj.$ref === "string" ? obj.$ref : undefined;
  // In Draft-07 a reference ignores its sibling identifier and definitions.
  const legacyRef = refValue && resource.legacyRefs;
  // A nested resource has its own fragment base, and inherits the dialect
  // unless it declares its own. Sibling branches keep the enclosing resource.
  const active =
    !legacyRef && obj !== resource.root && typeof obj.$id === "string" && obj.$id !== ""
      ? {
          root: obj,
          legacyRefs:
            typeof obj.$schema === "string" ? ignoresRefSiblings(obj) : resource.legacyRefs,
        }
      : resource;
  const nextDefs = legacyRef ? defs : extendSchemaDefs(active === resource ? defs : undefined, obj);
  const resolved = refValue ? tryResolveLocalRef(refValue, nextDefs, active.root) : undefined;
  let target: Record<string, unknown> | undefined;
  // Identical fragments in two resources can point at different schemas.
  if (refValue && !refStack?.has(resolved)) {
    if (resolved === undefined) {
      if (refValue.startsWith("#/") || parseLocalSchemaRefPointer(refValue)) {
        state.unresolvedLocalRefs = true;
      }
      return { ...obj };
    }
    const nextRefStack = new Set(refStack);
    nextRefStack.add(resolved);
    const inlined = inlineLocalSchemaRefsWithDefs(
      resolved,
      nextDefs,
      nextRefStack,
      state,
      active,
      depth + 1,
      budgeted,
    );
    if (Object.keys(obj).length === 1) {
      return inlined;
    }
    if (active.legacyRefs) {
      // Legacy references ignore assertions but still supply tool help.
      if (isSchemaRecord(inlined)) {
        copySchemaMeta(obj, inlined);
      }
      return inlined;
    }
    if (isSchemaRecord(inlined)) {
      target = inlined;
    } else if (inlined !== true) {
      return inlined;
    }
  }

  // On inline-only routes, charge the extra walk beside a reference. Its
  // target must remain available even when the sibling budget is spent.
  const visit = (child: unknown) =>
    inlineLocalSchemaRefsWithDefs(
      child,
      nextDefs,
      refStack,
      state,
      active,
      depth + 1,
      budgeted || refValue !== undefined,
    );
  const result: Record<string, unknown> = {};
  if (refValue && active.legacyRefs) {
    // A cycle cuts off the target but does not turn legacy siblings into assertions.
    copySchemaMeta(obj, result);
    return result;
  }
  for (const [key, value] of Object.entries(obj)) {
    if (
      (refValue && key === "$ref") ||
      key === "$defs" ||
      key === "definitions" ||
      key === "components"
    ) {
      continue;
    }
    let next = value;
    if (SCHEMA_MAP_KEYS.has(key) && isSchemaRecord(value)) {
      const entries = Object.entries(value);
      for (const entry of entries) {
        if (key === "dependencies" && Array.isArray(entry[1])) {
          continue;
        }
        entry[1] = visit(entry[1]);
      }
      next = Object.fromEntries(entries);
    } else if (SCHEMA_OBJECT_KEYS.has(key) && isSchemaRecord(value)) {
      next = visit(value);
    } else if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      next = value.map(visit);
    }
    setOwnSchemaProperty(result, key, next);
  }
  if (state.unresolvedLocalRefs) {
    for (const key of ["$defs", "definitions", "components"]) {
      if (key in obj) {
        result[key] = obj[key];
      }
    }
  }
  return target ? intersectToolSchemas(target, result) : result;
}

export type CompactSchemaRefs = { preferred: boolean; filterAllOf: boolean };

export function inlineLocalToolSchemaRefs(
  schema: unknown,
  toolName?: string,
  compact?: CompactSchemaRefs,
): unknown {
  if (compact?.preferred && canPreserveRootSchemaRefs(schema, compact.filterAllOf)) {
    return schema;
  }
  const state = {
    unresolvedLocalRefs: false,
    depthExceeded: false,
    remainingRefNodes: MAX_TOOL_SCHEMA_REF_NODES,
  };
  // SAFETY: Objects, including legacy array roots, can carry definition-table keys.
  const schemaRecord = schema as Record<string, unknown>;
  const normalized = inlineLocalSchemaRefsWithDefs(
    schema,
    Array.isArray(schema) ? extendSchemaDefs(undefined, schemaRecord) : undefined,
    undefined,
    state,
    { root: schema, legacyRefs: ignoresRefSiblings(schema) },
    0,
    compact !== undefined,
  );
  const overBudget = state.remainingRefNodes < 0;
  // Prefer the complete, compact input to dropping later arguments on routes
  // that accept self-contained root definitions. Never bypass the depth limit.
  if (overBudget && compact) {
    return !state.depthExceeded && canPreserveRootSchemaRefs(schema, compact.filterAllOf)
      ? schema
      : inlineLocalToolSchemaRefs(schema, toolName);
  }
  const truncated = state.depthExceeded || overBudget;
  const bounded = truncateToolSchemaDepth(normalized);
  if (truncated || bounded !== normalized) {
    reportToolSchemaTruncation(schema, toolName);
  }
  return inheritToolSchemaTruncation(schema, bounded, truncated);
}

export function canPreserveRootSchemaRefs(schema: unknown, filterAllOf = false): boolean {
  if (
    !isSchemaRecord(schema) ||
    schema.type !== "object" ||
    !isSchemaRecord(schema.properties) ||
    ["$defs", "definitions"].some((key) => key in schema && !isSchemaRecord(schema[key])) ||
    ["anyOf", "oneOf", "allOf"].some((key) => Array.isArray(schema[key])) ||
    "$ref" in schema
  ) {
    return false;
  }
  const legacyRefs = ignoresRefSiblings(schema);
  let hasRefs = false;
  function visit(node: unknown, inDefinitions = false, parentChecksItems = false): boolean {
    if (!isSchemaRecord(node)) {
      return true;
    }
    // Resolve fields evaluated by allOf before a compatibility filter removes it.
    if (
      (filterAllOf && Array.isArray(node.allOf)) ||
      "$id" in node ||
      "id" in node ||
      "components" in node ||
      (node !== schema && ("$defs" in node || "definitions" in node))
    ) {
      return false;
    }
    const checksItems = parentChecksItems || "unevaluatedItems" in node;
    if ("$ref" in node) {
      if (
        // Inline before adding default array items so the reference site's
        // unevaluatedItems also governs the referenced array.
        checksItems ||
        typeof node.$ref !== "string" ||
        !/^#\/(\$defs|definitions)\/[^/]+$/.test(node.$ref) ||
        node.nullable === true ||
        (legacyRefs && Object.keys(node).length > 1) ||
        tryResolveLocalRef(node.$ref, undefined, schema) === undefined
      ) {
        return false;
      }
      hasRefs ||= !inDefinitions;
    }
    for (const [key, value] of Object.entries(node)) {
      const inheritItems = checksItems && EVALUATING_BRANCH_KEYS.includes(key);
      if (SCHEMA_MAP_KEYS.has(key) && isSchemaRecord(value)) {
        const childInDefinitions = inDefinitions || key === "$defs" || key === "definitions";
        if (!Object.values(value).every((entry) => visit(entry, childInDefinitions))) {
          return false;
        }
      } else if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
        if (!value.every((entry) => visit(entry, inDefinitions, inheritItems))) {
          return false;
        }
      } else if (SCHEMA_OBJECT_KEYS.has(key) && !visit(value, inDefinitions, inheritItems)) {
        return false;
      }
    }
    return true;
  }
  return visit(schema) && hasRefs;
}
