import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  SCHEMA_ARRAY_KEYS,
  SCHEMA_MAP_KEYS,
  SCHEMA_OBJECT_KEYS,
  walkSchemaValue,
} from "./schema-walk.js";
import { inheritToolSchemaTruncation, truncateToolSchemaDepth } from "./tool-schema-depth.js";
import { hasMixedEvaluationScopes, setOwnSchemaProperty } from "./tool-schema-refs.js";

export function retainEvaluationScope(
  parent: Record<string, unknown>,
  assertion: unknown,
  excluded: ReadonlySet<string>,
): boolean {
  for (const key of ["allOf", "anyOf", "oneOf"]) {
    if (!(key in parent) && !excluded.has(key)) {
      parent[key] = [assertion];
      return true;
    }
  }
  return retainConditionalAssertion(parent, assertion, excluded);
}

export function retainConditionalAssertion(
  parent: Record<string, unknown>,
  assertion: unknown,
  excluded: ReadonlySet<string>,
): boolean {
  if (
    !excluded.has("if") &&
    !excluded.has("then") &&
    !["if", "then", "else"].some((key) => key in parent)
  ) {
    parent.if = true;
    setOwnSchemaProperty(parent, "then", assertion);
    return true;
  }
  return false;
}

function stripSchemaKeywords(schema: unknown, unsupportedKeywords: ReadonlySet<string>): unknown {
  const visit = (value: unknown) => stripSchemaKeywords(value, unsupportedKeywords);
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
    if (unsupportedKeywords.has("allOf") && Array.isArray(obj.allOf)) {
      for (const part of obj.allOf) {
        if (isRecord(part) && hasMixedEvaluationScopes(part, obj)) {
          retainEvaluationScope(cleaned, visit(part), unsupportedKeywords);
        }
      }
    }
    return cleaned;
  });
}

export function stripUnsupportedSchemaKeywords(
  schema: unknown,
  unsupportedKeywords: ReadonlySet<string>,
): unknown {
  const bounded = truncateToolSchemaDepth(schema);
  return inheritToolSchemaTruncation(bounded, stripSchemaKeywords(bounded, unsupportedKeywords));
}
