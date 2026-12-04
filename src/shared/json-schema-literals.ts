import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";

const SCHEMA_ANNOTATION_KEYS = new Set([
  "$comment",
  "default",
  "deprecated",
  "description",
  "example",
  "examples",
  "readOnly",
  "title",
  "writeOnly",
]);

/** Keeps only the keys that document a property, dropping every constraint. */
export function schemaAnnotationsOnly(schema: unknown): Record<string, unknown> {
  if (!isRecord(schema)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(schema).filter(([key]) => SCHEMA_ANNOTATION_KEYS.has(key)),
  );
}

/** Const and enum constrain the same value, so retain their intersection. */
export function readLiteralSchemaValues(schema: Record<string, unknown>): unknown[] | undefined {
  const enumValues = Array.isArray(schema.enum) ? schema.enum : undefined;
  if (Object.hasOwn(schema, "const")) {
    if (!enumValues) {
      return [schema.const];
    }
    return enumValues.some((value) => isDeepStrictEqual(value, schema.const)) ? [schema.const] : [];
  }
  return enumValues;
}

function readLiteralValidationConstraints(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(schema).filter(
      ([key]) => key !== "const" && key !== "enum" && !SCHEMA_ANNOTATION_KEYS.has(key),
    ),
  );
}

/**
 * Rewrites a union of literals (TypeBox `Type.Union([Type.Literal("a"), ...])` emits
 * `anyOf` of `const` variants) as one enum, so it pools like a plain literal list.
 * A `oneOf` collapses only when its branch values are pairwise disjoint (then it equals `anyOf`).
 * Returns the schema unchanged when it is not a pure literal union.
 */
function collapseLiteralUnion(schema: Record<string, unknown>): Record<string, unknown> {
  const variants = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined;
  const unionKey = Array.isArray(schema.anyOf) ? "anyOf" : "oneOf";
  if (!variants || variants.length === 0 || readLiteralSchemaValues(schema) !== undefined) {
    return schema;
  }
  const values: unknown[] = [];
  let constraints: Record<string, unknown> | undefined;
  for (const variant of variants) {
    if (!isRecord(variant)) {
      return schema;
    }
    const variantValues = readLiteralSchemaValues(variant);
    const variantConstraints = readLiteralValidationConstraints(variant);
    if (
      variantValues === undefined ||
      (constraints && !isDeepStrictEqual(constraints, variantConstraints))
    ) {
      return schema;
    }
    // oneOf rejects a value that matches two branches, so a shared literal cannot be pooled.
    if (
      unionKey === "oneOf" &&
      variantValues.some((value) => values.some((seen) => isDeepStrictEqual(seen, value)))
    ) {
      return schema;
    }
    constraints = variantConstraints;
    values.push(...variantValues);
  }
  const { [unionKey]: _union, ...rest } = schema;
  const outerConstraints = readLiteralValidationConstraints(rest);
  for (const [key, value] of Object.entries(constraints ?? {})) {
    if (Object.hasOwn(outerConstraints, key) && !isDeepStrictEqual(outerConstraints[key], value)) {
      return schema;
    }
  }
  return { ...constraints, ...rest, enum: values };
}

/** Pools property literals only when every non-annotation constraint agrees. */
export function mergeLiteralSchemas(
  existingSchema: Record<string, unknown>,
  incomingSchema: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const existing = collapseLiteralUnion(existingSchema);
  const incoming = collapseLiteralUnion(incomingSchema);
  const existingValues = readLiteralSchemaValues(existing);
  const incomingValues = readLiteralSchemaValues(incoming);
  if (existingValues === undefined || incomingValues === undefined) {
    return undefined;
  }
  const existingConstraints = readLiteralValidationConstraints(existing);
  const incomingConstraints = readLiteralValidationConstraints(incoming);
  if (!isDeepStrictEqual(existingConstraints, incomingConstraints)) {
    return undefined;
  }
  const combined = [...existingValues, ...incomingValues];
  const values = combined.filter(
    (value, index) =>
      combined.findIndex((candidate) => isDeepStrictEqual(candidate, value)) === index,
  );
  if (values.length === 0) {
    return undefined;
  }
  const merged: Record<string, unknown> = { ...existing, enum: values };
  delete merged.const;
  return merged;
}
