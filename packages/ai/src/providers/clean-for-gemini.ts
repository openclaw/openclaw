import { parseLocalSchemaRefPointer } from "@openclaw/normalization-core/json-schema";
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import type { TSchema } from "typebox";
import { walkSchemaValue } from "./schema-walk.js";
import {
  MAX_TOOL_SCHEMA_DEPTH,
  inheritToolSchemaTruncation,
  reportToolSchemaTruncation,
  truncateToolSchemaDepth,
} from "./tool-schema-depth.js";
import { extendSchemaDefs, type SchemaDefs } from "./tool-schema-refs.js";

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

/**
 * Unsupported schema keywords for native Gemini JSON Schema transports
 * (`parametersJsonSchema` on `google-generative-ai` / `google-vertex`, and
 * `parameters` on `google-interactions`), which accept `additionalProperties`.
 */
export const GEMINI_NATIVE_UNSUPPORTED_SCHEMA_KEYWORDS = new Set(
  [...GEMINI_UNSUPPORTED_SCHEMA_KEYWORDS].filter((keyword) => keyword !== "additionalProperties"),
);

export type CleanSchemaForGeminiOptions = {
  /**
   * Preserve JSON Schema `additionalProperties` and lower open-record catch-all
   * `patternProperties` (`"^.*$"` / `".*"`) to `additionalProperties`.
   */
  preserveAdditionalProperties?: boolean;
};

const GEMINI_NATIVE_JSON_SCHEMA_APIS = new Set([
  "google-generative-ai",
  "google-vertex",
  "google-interactions",
]);

const GEMINI_NATIVE_DEFAULT_PROVIDERS = new Set(["google", "google-vertex", "google-interactions"]);

/**
 * Returns whether the target Gemini transport accepts JSON Schema `additionalProperties`
 * rather than Cloud Code Assist's stricter OpenAPI 3.0 subset.
 */
export function shouldPreserveGeminiAdditionalProperties(params?: {
  provider?: string | null;
  modelApi?: string | null;
}): boolean {
  const api = params?.modelApi?.trim().toLowerCase() ?? "";
  if (api) {
    return GEMINI_NATIVE_JSON_SCHEMA_APIS.has(api);
  }
  const provider = params?.provider?.trim().toLowerCase() ?? "";
  return GEMINI_NATIVE_DEFAULT_PROVIDERS.has(provider);
}

/** Resolves the unsupported keyword set matching the selected Gemini schema cleaning mode. */
export function resolveGeminiUnsupportedSchemaKeywords(
  options?: CleanSchemaForGeminiOptions,
): ReadonlySet<string> {
  return options?.preserveAdditionalProperties === true
    ? GEMINI_NATIVE_UNSUPPORTED_SCHEMA_KEYWORDS
    : GEMINI_UNSUPPORTED_SCHEMA_KEYWORDS;
}

function resolveOpenRecordPatternSchema(patternProperties: unknown): unknown {
  if (!isRecord(patternProperties)) {
    return undefined;
  }
  const entries = Object.entries(patternProperties);
  if (entries.length !== 1) {
    return undefined;
  }
  const [entry] = entries;
  if (!entry) {
    return undefined;
  }
  const [pattern, value] = entry;
  return pattern === "^.*$" || pattern === ".*" ? value : undefined;
}

function cleanAdditionalPropertiesValue(
  value: unknown,
  visit: (value: unknown) => unknown,
): unknown {
  if (typeof value === "boolean") {
    return value;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const cleaned = visit(value);
  if (typeof cleaned === "boolean") {
    return cleaned;
  }
  if (!isRecord(cleaned)) {
    return undefined;
  }
  return Object.keys(cleaned).length === 0 ? true : cleaned;
}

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
  options: CleanSchemaForGeminiOptions | undefined,
  depth = 0,
): unknown {
  if (depth > MAX_TOOL_SCHEMA_DEPTH) {
    budget.truncated = true;
    return {};
  }
  const unsupportedKeywords = resolveGeminiUnsupportedSchemaKeywords(options);
  const preserveAdditionalProperties = options?.preserveAdditionalProperties === true;
  return walkSchemaValue(schema, (obj) => {
    const nextDefs = extendSchemaDefs(defs, obj);
    const visit = (value: unknown) =>
      cleanSchemaForGeminiWithDefs(value, nextDefs, refStack, budget, options, depth + 1);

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
          options,
          depth + 1,
        );
        if (!cleaned || typeof cleaned !== "object" || Array.isArray(cleaned)) {
          return cleaned;
        }

        return copySchemaMeta(obj, { ...(cleaned as Record<string, unknown>) });
      }

      return copySchemaMeta(obj, {});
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
      if (unsupportedKeywords.has(key)) {
        continue;
      }

      if (key === "additionalProperties") {
        const cleanedAdditionalProperties = cleanAdditionalPropertiesValue(value, visit);
        if (cleanedAdditionalProperties !== undefined) {
          cleaned.additionalProperties = cleanedAdditionalProperties;
        }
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
      } else if ((key === "items" || key === "allOf") && Array.isArray(value)) {
        cleaned[key] = value.map(visit);
      } else if (key === "items" && value && typeof value === "object") {
        cleaned[key] = visit(value);
      } else if ((key === "anyOf" || key === "oneOf") && Array.isArray(value)) {
        cleaned[key] = unions[key];
      } else {
        cleaned[key] = value;
      }
    }

    if (
      preserveAdditionalProperties &&
      !Object.hasOwn(obj, "additionalProperties") &&
      Object.hasOwn(obj, "patternProperties")
    ) {
      const openRecordSchema = resolveOpenRecordPatternSchema(obj.patternProperties);
      if (openRecordSchema !== undefined) {
        const cleanedAdditionalProperties = cleanAdditionalPropertiesValue(openRecordSchema, visit);
        if (cleanedAdditionalProperties !== undefined) {
          cleaned.additionalProperties = cleanedAdditionalProperties;
        }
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

export function cleanSchemaForGemini(
  schema: unknown,
  toolName?: string,
  options?: CleanSchemaForGeminiOptions,
): TSchema {
  const budget = { truncated: false };
  const boundedSchema = truncateToolSchemaDepth(schema, toolName);
  const normalized = cleanSchemaForGeminiWithDefs(
    boundedSchema,
    undefined,
    undefined,
    budget,
    options,
  ) as TSchema;
  if (budget.truncated) {
    reportToolSchemaTruncation(schema, toolName);
  }
  return inheritToolSchemaTruncation(boundedSchema, normalized, budget.truncated);
}
