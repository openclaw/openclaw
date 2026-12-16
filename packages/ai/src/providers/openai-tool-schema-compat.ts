import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { TSchema } from "typebox";
import { SCHEMA_MAP_KEYS, SCHEMA_NESTED_KEYS } from "./schema-walk.js";
import { truncateToolSchemaDepth, wasToolSchemaTruncated } from "./tool-schema-depth.js";
import { normalizeToolSchema } from "./tool-schema-normalization.js";

export function normalizeOpenAIStrictCompatSchema(schema: unknown, toolName?: string): TSchema {
  return normalizeToolSchema(schema, "compat", toolName) as TSchema;
}

export function findCompatClosedObjectPaths(schema: unknown, path: string): string[] {
  return collectCompatClosedObjectPaths(truncateToolSchemaDepth(schema), path);
}

function collectCompatClosedObjectPaths(schema: unknown, path: string, nested = false): string[] {
  if (Array.isArray(schema)) {
    return schema.flatMap((entry, index) =>
      collectCompatClosedObjectPaths(entry, `${path}[${index}]`, true),
    );
  }
  if (!isRecord(schema)) {
    return [];
  }
  const violations =
    nested &&
    schema.type === "object" &&
    !("additionalProperties" in schema) &&
    (!isRecord(schema.patternProperties) || Object.keys(schema.patternProperties).length === 0) &&
    (!("properties" in schema) ||
      (isRecord(schema.properties) && Object.keys(schema.properties).length === 0))
      ? [path]
      : [];
  for (const key of SCHEMA_MAP_KEYS) {
    const map = schema[key];
    if (isRecord(map)) {
      for (const [name, child] of Object.entries(map)) {
        violations.push(...collectCompatClosedObjectPaths(child, `${path}.${key}.${name}`, true));
      }
    }
  }
  for (const key of SCHEMA_NESTED_KEYS) {
    violations.push(...collectCompatClosedObjectPaths(schema[key], `${path}.${key}`, true));
  }
  return violations;
}

function hasRegexLookaround(pattern: string): boolean {
  let inCharacterClass = false;
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "\\") {
      index += 1;
    } else if (inCharacterClass) {
      inCharacterClass = char !== "]";
    } else if (char === "[") {
      inCharacterClass = true;
    } else if (char === "(" && /^\?<?[=!]/.test(pattern.slice(index + 1, index + 4))) {
      return true;
    }
  }
  return false;
}

export function findOpenAIStrictSchemaViolations(
  schema: unknown,
  path: string,
  options?: { requireObjectRoot?: boolean },
): string[] {
  const bounded = truncateToolSchemaDepth(schema);
  return wasToolSchemaTruncated(bounded)
    ? [`${path}.depth`]
    : collectStrictSchemaViolations(bounded, path, options);
}

function collectStrictSchemaViolations(
  schema: unknown,
  path: string,
  options?: { requireObjectRoot?: boolean },
): string[] {
  if (Array.isArray(schema)) {
    if (options?.requireObjectRoot) {
      return [`${path}.type`];
    }
    return schema.flatMap((item, index) =>
      collectStrictSchemaViolations(item, `${path}[${index}]`),
    );
  }
  if (!schema || typeof schema !== "object") {
    return options?.requireObjectRoot ? [`${path}.type`] : [];
  }

  const record = schema as Record<string, unknown>;
  const violations: string[] = [];
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    if (key in record) {
      violations.push(`${path}.${key}`);
    }
  }
  if (Array.isArray(record.type) && !record.type.every((type) => typeof type === "string")) {
    violations.push(`${path}.type`);
  }
  if (!("type" in record) && !("$ref" in record) && !("enum" in record) && !("const" in record)) {
    violations.push(`${path}.type`);
  }
  if (typeof record.pattern === "string" && hasRegexLookaround(record.pattern)) {
    violations.push(`${path}.pattern`);
  }

  const properties = isRecord(record.properties) ? record.properties : undefined;

  if (
    record.type === "object" ||
    (Array.isArray(record.type) && record.type.includes("object")) ||
    (record.type === undefined && properties !== undefined)
  ) {
    if (record.additionalProperties !== false) {
      violations.push(`${path}.additionalProperties`);
    }
    const required = Array.isArray(record.required)
      ? record.required.filter((entry): entry is string => typeof entry === "string")
      : undefined;
    if (!required) {
      violations.push(`${path}.required`);
    } else if (properties) {
      const requiredSet = new Set(required);
      for (const key of Object.keys(properties)) {
        if (!requiredSet.has(key)) {
          violations.push(`${path}.required.${key}`);
        }
      }
    }
  }

  for (const key of SCHEMA_MAP_KEYS) {
    const schemaMap = record[key];
    if (!isRecord(schemaMap)) {
      continue;
    }
    for (const [entryKey, value] of Object.entries(schemaMap)) {
      violations.push(...collectStrictSchemaViolations(value, `${path}.${key}.${entryKey}`));
    }
  }
  for (const key of SCHEMA_NESTED_KEYS) {
    const value = record[key];
    if (value && typeof value === "object") {
      violations.push(...collectStrictSchemaViolations(value, `${path}.${key}`));
    }
  }

  return violations;
}
