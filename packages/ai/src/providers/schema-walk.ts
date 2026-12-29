import { asRecord } from "@openclaw/normalization-core/record-coerce";

export const SCHEMA_MAP_KEYS = new Set([
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependencies",
  "patternProperties",
  "properties",
]);

export const SCHEMA_OBJECT_KEYS = new Set([
  "additionalItems",
  "additionalProperties",
  "contains",
  "contentSchema",
  "else",
  "if",
  "items",
  "not",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties",
]);

export const SCHEMA_ARRAY_KEYS = new Set(["allOf", "anyOf", "items", "oneOf", "prefixItems"]);
export const SCHEMA_NESTED_KEYS = new Set([...SCHEMA_OBJECT_KEYS, ...SCHEMA_ARRAY_KEYS].toSorted());

export function walkSchemaValue(
  schema: unknown,
  visitObject: (schema: Record<string, unknown>) => unknown,
): unknown {
  if (!schema || typeof schema !== "object") {
    return schema;
  }
  return Array.isArray(schema)
    ? schema.map((entry) => walkSchemaValue(entry, visitObject))
    : visitObject(asRecord(schema));
}
