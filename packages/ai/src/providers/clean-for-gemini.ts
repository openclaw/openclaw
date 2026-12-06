import { isDeepStrictEqual } from "node:util";
import { parseLocalSchemaRefPointer } from "@openclaw/normalization-core/json-schema";
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import type { TSchema } from "typebox";
import { getAiTransportHost } from "../host.js";
import { walkSchemaValue } from "./schema-walk.js";
import {
  MAX_TOOL_SCHEMA_DEPTH,
  inheritToolSchemaTruncation,
  reportToolSchemaTruncation,
  truncateToolSchemaDepth,
} from "./tool-schema-depth.js";
import { extendSchemaDefs, setOwnSchemaProperty, type SchemaDefs } from "./tool-schema-refs.js";

// Keywords that Cloud Code Assist API rejects (not compliant with their JSON Schema subset)
export const GEMINI_UNSUPPORTED_SCHEMA_KEYWORDS = new Set([
  // Serialized optional-property metadata is not part of Google's Schema message.
  "~optional",
  "patternProperties",
  "additionalProperties",
  "$schema",
  "$id",
  "$ref",
  "$defs",
  "definitions",
  // Non-standard (OpenAPI) keyword; Claude validators reject it.
  "examples",

  // Cloud Code Assist appears to validate tool schemas more strictly/quirkily than
  // draft 2020-12 in practice; these constraints frequently trigger 400s.
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "multipleOf",
  "pattern",
  "format",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minProperties",
  "maxProperties",

  // JSON Schema composition keywords not supported by OpenAPI 3.0 subset.
  // `const` is handled separately (converted to enum) in the cleaning loop,
  // but `not` has no safe equivalent and must be stripped.
  "not",
]);

const SCHEMA_META_KEYS = ["description", "title", "default"] as const;

function copySchemaMeta(
  from: Record<string, unknown>,
  to: Record<string, unknown>,
): Record<string, unknown> {
  for (const key of SCHEMA_META_KEYS) {
    if (key in from && from[key] !== undefined) {
      to[key] = from[key];
    }
  }
  return to;
}

function tryFlattenLiteralAnyOf(variants: unknown[]): { type: string; enum: unknown[] } | null {
  if (variants.length === 0) {
    return null;
  }

  const allValues: unknown[] = [];
  let commonType: string | null = null;

  for (const variant of variants) {
    if (!variant || typeof variant !== "object") {
      return null;
    }
    const v = variant as Record<string, unknown>;

    let literalValue: unknown;
    if ("const" in v) {
      literalValue = v.const;
    } else if (Array.isArray(v.enum) && v.enum.length === 1) {
      literalValue = v.enum[0];
    } else {
      return null;
    }

    const variantType = typeof v.type === "string" ? v.type : null;
    if (!variantType || (commonType !== null && commonType !== variantType)) {
      return null;
    }
    commonType = variantType;
    allValues.push(literalValue);
  }

  if (commonType && allValues.length > 0) {
    return { type: commonType, enum: allValues };
  }
  return null;
}

function isNullSchema(variant: unknown): boolean {
  if (!isRecord(variant)) {
    return false;
  }
  if ("const" in variant && variant.const === null) {
    return true;
  }
  if (Array.isArray(variant.enum) && variant.enum.length === 1) {
    return variant.enum[0] === null;
  }
  const typeValue = variant.type;
  return (
    typeValue === "null" ||
    (Array.isArray(typeValue) && typeValue.length === 1 && typeValue[0] === "null")
  );
}

function tryResolveLocalRef(ref: string, defs: SchemaDefs | undefined): unknown {
  if (!defs) {
    return undefined;
  }
  const tokens = parseLocalSchemaRefPointer(ref);
  const [table, name] = tokens ?? [];
  if (tokens?.length !== 2 || (table !== "$defs" && table !== "definitions") || !name) {
    return undefined;
  }
  return defs[table].get(name);
}

// Differing annotations cannot change accepted values; intersections keep the first one.
const INTERSECTION_ANNOTATION_KEYS = new Set([
  "$comment",
  "default",
  "deprecated",
  "description",
  "examples",
  "propertyOrdering",
  "readOnly",
  "title",
  "writeOnly",
]);

function readSchemaTypes(value: unknown): string[] | undefined {
  return typeof value === "string" ? [value] : isStringArray(value) ? value : undefined;
}

function intersectSchemaTypes(left: unknown, right: unknown): string | string[] | undefined {
  const types = new Set<string>();
  for (const a of readSchemaTypes(left) ?? []) {
    for (const b of readSchemaTypes(right) ?? []) {
      if (a === b) {
        types.add(a);
      } else if ([a, b].includes("integer") && [a, b].includes("number")) {
        types.add("integer");
      }
    }
  }
  const result = [...types];
  return result.length > 1 ? result : result[0];
}

function readLiteralValues(schema: Record<string, unknown>): unknown[] | undefined {
  if ("const" in schema) {
    const allowed =
      !Array.isArray(schema.enum) ||
      schema.enum.some((value) => isDeepStrictEqual(value, schema.const));
    return allowed ? [schema.const] : [];
  }
  return Array.isArray(schema.enum) ? schema.enum : undefined;
}

function literalMatchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
    case "integer":
      return Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    default:
      return typeof value === type;
  }
}

function intersectSchemaMaps(
  left: unknown,
  right: unknown,
  intersectEntry: (a: unknown, b: unknown) => unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(left) || !isRecord(right)) {
    return undefined;
  }
  const merged = { ...left };
  for (const [name, schema] of Object.entries(right)) {
    // Schema names are literal data; indexed writes would invoke __proto__'s setter.
    const next = Object.hasOwn(merged, name) ? intersectEntry(merged[name], schema) : schema;
    if (next === undefined) {
      return undefined;
    }
    setOwnSchemaProperty(merged, name, next);
  }
  return merged;
}

// Returns the branch without top-level `$ref` or `allOf`, or undefined when it cannot be merged.
function resolveIntersectionBranch(
  schema: unknown,
  defs: SchemaDefs | undefined,
  refStack: Set<string> | undefined,
): Record<string, unknown> | undefined {
  if (schema === true) {
    return {};
  }
  if (!isRecord(schema)) {
    return undefined;
  }
  if (typeof schema.$ref === "string") {
    const ref = schema.$ref;
    const target = refStack?.has(ref) ? undefined : tryResolveLocalRef(ref, defs);
    if (target === undefined) {
      return undefined;
    }
    const siblings = { ...schema };
    delete siblings.$ref;
    return intersectSchemas(siblings, target, defs, new Set(refStack).add(ref));
  }
  return Array.isArray(schema.allOf) ? flattenAllOf(schema, defs, refStack) : schema;
}

/**
 * Intersects two schemas into one accepting exactly the values both accept. Returns undefined for
 * empty or inexpressible intersections, so callers never widen them.
 */
function intersectSchemas(
  left: unknown,
  right: unknown,
  defs: SchemaDefs | undefined,
  refStack: Set<string> | undefined,
): Record<string, unknown> | undefined {
  const a = resolveIntersectionBranch(left, defs, refStack);
  const b = resolveIntersectionBranch(right, defs, refStack);
  if (!a || !b) {
    return undefined;
  }
  // A closed branch forbids the other branch's extra properties; merging them would widen it.
  for (const [closed, other] of [
    [a, b],
    [b, a],
  ] as const) {
    if (
      closed.additionalProperties === false &&
      isRecord(other.properties) &&
      Object.keys(other.properties).some(
        (name) => !isRecord(closed.properties) || !Object.hasOwn(closed.properties, name),
      )
    ) {
      return undefined;
    }
  }
  const intersect = (x: unknown, y: unknown) => intersectSchemas(x, y, defs, refStack);
  const merged: Record<string, unknown> = { ...a };
  for (const [key, value] of Object.entries(b)) {
    if (key === "const" || key === "enum") {
      continue;
    }
    if (!Object.hasOwn(merged, key)) {
      setOwnSchemaProperty(merged, key, value);
      continue;
    }
    const existing = merged[key];
    if (isDeepStrictEqual(existing, value) || INTERSECTION_ANNOTATION_KEYS.has(key)) {
      continue;
    }
    let next: unknown;
    if (key === "type") {
      next = intersectSchemaTypes(existing, value);
    } else if (key === "required" && Array.isArray(existing) && Array.isArray(value)) {
      next = [...new Set([...existing, ...value])];
    } else if (key === "properties") {
      next = intersectSchemaMaps(existing, value, intersect);
    } else if (key === "$defs" || key === "definitions") {
      next = intersectSchemaMaps(existing, value, (x, y) =>
        isDeepStrictEqual(x, y) ? x : undefined,
      );
    } else if (key === "items" && isRecord(existing) && isRecord(value)) {
      next = intersect(existing, value);
    } else if (key === "nullable") {
      next = existing === true && value === true;
    } else if (GEMINI_UNSUPPORTED_SCHEMA_KEYWORDS.has(key)) {
      // The cleaner strips this keyword (Gemini never sees it); local validation keeps both.
      continue;
    }
    // Unions, tuples and unknown keywords have no merge without allOf.
    if (next === undefined) {
      return undefined;
    }
    merged[key] = next;
  }

  const leftLiterals = readLiteralValues(a);
  const rightLiterals = readLiteralValues(b);
  if (leftLiterals || rightLiterals) {
    delete merged.const;
    delete merged.enum;
    const types = readSchemaTypes(merged.type);
    const values = (leftLiterals ?? rightLiterals ?? []).filter(
      (value) =>
        (!leftLiterals ||
          !rightLiterals ||
          rightLiterals.some((other) => isDeepStrictEqual(other, value))) &&
        (!types || types.some((type) => literalMatchesType(value, type))),
    );
    if (values.length === 0) {
      return undefined;
    }
    if (values.length === 1 && ("const" in a || "const" in b)) {
      merged.const = values[0];
    } else {
      merged.enum = values;
    }
  }
  return merged;
}

/**
 * Gemini rejects `allOf` anywhere in a tool schema. Merges the parent keywords with every branch,
 * or returns undefined when the intersection is impossible or needs `allOf` to stay exact.
 */
function flattenAllOf(
  schema: Record<string, unknown>,
  defs: SchemaDefs | undefined,
  refStack: Set<string> | undefined,
): Record<string, unknown> | undefined {
  const { allOf, ...parent } = schema;
  let merged: Record<string, unknown> | undefined = parent;
  for (const branch of allOf as unknown[]) {
    merged = intersectSchemas(merged, branch, defs, refStack);
    if (!merged) {
      return undefined;
    }
  }
  if (!("type" in merged) && isRecord(merged.properties)) {
    merged.type = "object";
  }
  return merged;
}

const reportedWithheldSchemas = new WeakMap<object, Set<string>>();

/** Warns once per tool schema withheld because its `allOf` has no Gemini-safe merge. */
export function reportGeminiWithheldTool(
  schema: unknown,
  toolName: string,
  paths: readonly string[],
): void {
  if (!schema || typeof schema !== "object") {
    return;
  }
  const names = reportedWithheldSchemas.get(schema) ?? new Set<string>();
  reportedWithheldSchemas.set(schema, names);
  if (names.has(toolName)) {
    return;
  }
  names.add(toolName);
  getAiTransportHost().logWarn(
    "[tool-schema]",
    `Tool "${toolName}" was withheld from this Gemini request: its schema intersection (${paths.join(", ")}) is impossible or cannot be expressed without allOf, which Gemini rejects. Other tools remain available.`,
  );
}

// Gemini rejects object schemas whose `required` entries do not exist in `properties`.
function sanitizeRequiredFields(schema: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(schema.required)) {
    return schema;
  }

  if (!isRecord(schema.properties)) {
    if (schema.type === "object") {
      delete schema.required;
    }
    return schema;
  }

  const properties = schema.properties;
  const required = schema.required.filter(
    (key): key is string => typeof key === "string" && Object.hasOwn(properties, key),
  );

  if (required.length > 0) {
    schema.required = required;
  } else {
    delete schema.required;
  }

  return schema;
}

function cleanSchemaForGeminiWithDefs(
  schema: unknown,
  defs: SchemaDefs | undefined,
  refStack: Set<string> | undefined,
  budget: { truncated: boolean },
  depth = 0,
): unknown {
  if (depth > MAX_TOOL_SCHEMA_DEPTH) {
    budget.truncated = true;
    return {};
  }
  return walkSchemaValue(schema, (obj) => {
    const nextDefs = extendSchemaDefs(defs, obj);
    const visit = (value: unknown) =>
      cleanSchemaForGeminiWithDefs(value, nextDefs, refStack, budget, depth + 1);

    const refValue = typeof obj.$ref === "string" ? obj.$ref : undefined;
    if (refValue) {
      if (refStack?.has(refValue)) {
        return {};
      }

      const resolved = tryResolveLocalRef(refValue, nextDefs);
      if (resolved) {
        const nextRefStack = new Set(refStack);
        nextRefStack.add(refValue);

        const cleaned = cleanSchemaForGeminiWithDefs(
          resolved,
          nextDefs,
          nextRefStack,
          budget,
          depth + 1,
        );
        if (!cleaned || typeof cleaned !== "object" || Array.isArray(cleaned)) {
          return cleaned;
        }

        return copySchemaMeta(obj, { ...(cleaned as Record<string, unknown>) });
      }

      return copySchemaMeta(obj, {});
    }

    if (Array.isArray(obj.allOf)) {
      const flattened = flattenAllOf(obj, nextDefs, refStack);
      if (flattened) {
        // The merged node has no top-level allOf; clean it fully, including union cleanup.
        return cleanSchemaForGeminiWithDefs(flattened, defs, refStack, budget, depth);
      }
      // Unsafe intersections keep their cleaned allOf; the Gemini tool hook withholds the tool.
    }

    const unions: { anyOf?: unknown[]; oneOf?: unknown[] } = {};
    for (const key of ["anyOf", "oneOf"] as const) {
      const variants = obj[key];
      if (Array.isArray(variants)) {
        unions[key] = variants.map(visit);
      }
    }
    for (const key of ["anyOf", "oneOf"] as const) {
      const variants = unions[key];
      if (variants) {
        const nonNullVariants = variants.filter((variant) => !isNullSchema(variant));
        const stripped = nonNullVariants.length !== variants.length;
        const flattened = tryFlattenLiteralAnyOf(nonNullVariants);
        if (flattened) {
          return copySchemaMeta(obj, flattened);
        }
        if (stripped && nonNullVariants.length === 1) {
          const lone = nonNullVariants[0];
          return isRecord(lone) ? copySchemaMeta(obj, { ...lone }) : lone;
        }
        unions[key] = stripped ? nonNullVariants : variants;
      }
    }

    const cleaned: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(obj)) {
      if (GEMINI_UNSUPPORTED_SCHEMA_KEYWORDS.has(key)) {
        continue;
      }

      if (key === "const" || key === "enum") {
        // Google accepts string enum entries only on string schemas. Keep other declared types
        // and drop their enum so tool argument generation and runtime validation still agree.
        const type = isStringArray(obj.type)
          ? obj.type.find((entry) => entry !== "null")
          : obj.type;
        const enumInput = key === "const" ? [value] : value;
        if (Array.isArray(enumInput) && (type === undefined || type === "string")) {
          const values = enumInput
            .filter(
              (entry) =>
                typeof entry === "string" ||
                typeof entry === "boolean" ||
                (typeof entry === "number" && Number.isFinite(entry)),
            )
            .map(String);
          const unique = [...new Set(values)];
          if (unique.length > 0) {
            cleaned.enum = unique;
          }
        }
        continue;
      }

      // Google's schema validator rejects "required": [] — omit empty arrays.
      if (key === "required" && Array.isArray(value) && value.length === 0) {
        continue;
      }

      if (key === "type" && (unions.anyOf || unions.oneOf)) {
        continue;
      }
      if (key === "type" && isStringArray(value)) {
        // Gemini needs one type; use the same representative choice as union flattening.
        const type = value.find((entry) => entry !== "null");
        if (type) {
          cleaned.type = type;
        }
        continue;
      }

      if (key === "properties") {
        if (value && typeof value === "object" && !Array.isArray(value)) {
          const entries = Object.entries(value as Record<string, unknown>);
          for (const entry of entries) {
            entry[1] = visit(entry[1]);
          }
          cleaned[key] = Object.fromEntries(entries);
        } else {
          // Malformed property maps must not reach downstream Object.* operations.
          cleaned[key] = {};
        }
      } else if (
        (key === "items" || key === "prefixItems" || key === "allOf") &&
        Array.isArray(value)
      ) {
        cleaned[key] = value.map(visit);
      } else if (key === "items" && value && typeof value === "object") {
        cleaned[key] = visit(value);
      } else if ((key === "anyOf" || key === "oneOf") && Array.isArray(value)) {
        cleaned[key] = unions[key];
      } else {
        cleaned[key] = value;
      }
    }

    for (const variants of [cleaned.anyOf, cleaned.oneOf]) {
      if (Array.isArray(variants)) {
        const flattened = flattenUnionFallback(cleaned, variants);
        if (flattened) {
          return sanitizeRequiredFields(flattened);
        }
      }
    }

    return sanitizeRequiredFields(cleaned);
  });
}

/**
 * Last-resort flattening for anyOf/oneOf arrays that could not be simplified
 * by the initial union pass. Picks a representative type so the schema is
 * accepted by Google's restricted JSON Schema validation.
 */
function flattenUnionFallback(
  obj: Record<string, unknown>,
  variants: unknown[],
): Record<string, unknown> | undefined {
  const objects = variants.filter(
    (v): v is Record<string, unknown> => Boolean(v) && typeof v === "object",
  );
  if (objects.length === 0) {
    return undefined;
  }
  const types = new Set(objects.map((v) => v.type).filter(Boolean));
  const first = objects[0];
  const type = types.size === 1 ? Array.from(types)[0] : first?.type;
  const merged: Record<string, unknown> =
    objects.length === 1 ? { ...first } : type ? { type } : {};
  return copySchemaMeta(obj, merged);
}

export function cleanSchemaForGemini(schema: unknown, toolName?: string): TSchema {
  const budget = { truncated: false };
  const boundedSchema = truncateToolSchemaDepth(schema, toolName);
  const normalized = cleanSchemaForGeminiWithDefs(
    boundedSchema,
    undefined,
    undefined,
    budget,
  ) as TSchema;
  if (budget.truncated) {
    reportToolSchemaTruncation(schema, toolName);
  }
  return inheritToolSchemaTruncation(boundedSchema, normalized, budget.truncated);
}
