import {
  SCHEMA_ARRAY_KEYS,
  SCHEMA_MAP_KEYS,
  SCHEMA_OBJECT_KEYS,
  walkSchemaValue,
} from "./schema-walk.js";
import { inheritToolSchemaTruncation, truncateToolSchemaDepth } from "./tool-schema-depth.js";

type RetainConstraint = (
  parent: Record<string, unknown>,
  removed: unknown,
  visit: (value: unknown) => unknown,
) => void;

function stripSchemaKeywords(
  schema: unknown,
  unsupportedKeywords: ReadonlySet<string>,
  retain?: RetainConstraint,
): unknown {
  const visit = (value: unknown) => stripSchemaKeywords(value, unsupportedKeywords, retain);
  return walkSchemaValue(schema, (obj) => {
    const cleaned: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      if (unsupportedKeywords.has(key)) {
        continue;
      }
      if (SCHEMA_MAP_KEYS.has(key) && value && typeof value === "object" && !Array.isArray(value)) {
        const entries = Object.entries(value as Record<string, unknown>);
        for (const entry of entries) {
          if (key !== "dependencies" || !Array.isArray(entry[1])) {
            entry[1] = visit(entry[1]);
          }
        }
        cleaned[key] = Object.fromEntries(entries);
      } else if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
        cleaned[key] = value.map(visit);
      } else if (SCHEMA_OBJECT_KEYS.has(key) && value && typeof value === "object") {
        cleaned[key] = visit(value);
      } else {
        cleaned[key] = value;
      }
    }
    if (retain && unsupportedKeywords.has("allOf") && Array.isArray(obj.allOf)) {
      for (const part of obj.allOf) {
        retain(cleaned, part, visit);
      }
    }
    return cleaned;
  });
}

export function stripUnsupportedSchemaKeywords(
  schema: unknown,
  unsupportedKeywords: ReadonlySet<string>,
): unknown {
  return filterToolSchemaKeywords(schema, unsupportedKeywords);
}

export function filterToolSchemaKeywords(
  schema: unknown,
  unsupportedKeywords: ReadonlySet<string>,
  retain?: RetainConstraint,
): unknown {
  const bounded = truncateToolSchemaDepth(schema);
  return inheritToolSchemaTruncation(
    bounded,
    stripSchemaKeywords(bounded, unsupportedKeywords, retain),
  );
}
