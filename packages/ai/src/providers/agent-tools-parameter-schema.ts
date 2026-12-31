import {
  isRecord as isSchemaRecord,
  isStringArray,
} from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  filterStringEntries,
  normalizeStringEntries,
  uniqueValues,
} from "@openclaw/normalization-core/string-normalization";
import type { TSchema } from "typebox";
import { cleanSchemaForGemini, type GeminiToolSchemaPolicy } from "./clean-for-gemini.js";
import { cleanSchemaForLlamacppGbnf } from "./clean-for-llamacpp-gbnf.js";
import { stripUnsupportedSchemaKeywords } from "./schema-keyword-strip.js";
import {
  inheritToolSchemaTruncation,
  reportToolSchemaTruncation,
  truncateToolSchemaDepth,
  wasToolSchemaTruncated,
} from "./tool-schema-depth.js";
import { getPublishedRuntimeToolInputSchema } from "./tool-schema-json-projection.js";
import {
  createToolSchemaNormalizationCache,
  isPreparedToolSchemaNormalization,
} from "./tool-schema-normalization-cache.js";
import { normalizeToolSchema } from "./tool-schema-normalization.js";
import {
  setOwnSchemaProperty,
  inlineLocalToolSchemaRefs,
  canPreserveRootSchemaRefs,
  SCHEMA_MAP_KEYS,
  SCHEMA_OBJECT_KEYS,
  SCHEMA_ARRAY_KEYS,
} from "./tool-schema-refs.js";

export type ToolSchemaModelCompat = {
  toolSchemaProfile?: string;
  geminiToolSchema?: GeminiToolSchemaPolicy;
  unsupportedToolSchemaKeywords?: string[];
  omitEmptyArrayItems?: boolean;
};

export function extractToolSchemaModelCompat(
  modelOrCompat: { compat?: unknown } | ToolSchemaModelCompat | undefined,
): ToolSchemaModelCompat | undefined {
  if (!modelOrCompat || typeof modelOrCompat !== "object") {
    return undefined;
  }
  if ("compat" in modelOrCompat) {
    const compat = (modelOrCompat as { compat?: unknown }).compat;
    return compat && typeof compat === "object" ? (compat as ToolSchemaModelCompat) : undefined;
  }
  return modelOrCompat as ToolSchemaModelCompat;
}

export function resolveUnsupportedToolSchemaKeywords(
  modelOrCompat: { compat?: unknown } | ToolSchemaModelCompat | undefined,
): ReadonlySet<string> {
  const keywords = extractToolSchemaModelCompat(modelOrCompat)?.unsupportedToolSchemaKeywords ?? [];
  return new Set(
    normalizeStringEntries(
      keywords.filter((keyword): keyword is string => typeof keyword === "string"),
    ),
  );
}

export function shouldOmitEmptyArrayItems(
  modelOrCompat: { compat?: unknown } | ToolSchemaModelCompat | undefined,
): boolean {
  return extractToolSchemaModelCompat(modelOrCompat)?.omitEmptyArrayItems === true;
}

export type ToolParameterSchemaOptions = {
  toolName?: string;
  modelProvider?: string;
  modelId?: string;
  modelCompat?: ToolSchemaModelCompat;
};

const toolParameterSchemaCache = createToolSchemaNormalizationCache<TSchema>();

function extractEnumValues(schema: unknown, requireAllVariants = false): unknown[] | undefined {
  if (!schema || typeof schema !== "object") {
    return undefined;
  }
  const record = schema as Record<string, unknown>;
  if (Array.isArray(record.enum)) {
    return record.enum;
  }
  if ("const" in record) {
    return [record.const];
  }
  const variants = Array.isArray(record.anyOf)
    ? record.anyOf
    : Array.isArray(record.oneOf)
      ? record.oneOf
      : null;
  if (variants) {
    let complete = true;
    const values = variants.flatMap((variant) => {
      const extracted = extractEnumValues(variant, requireAllVariants);
      complete &&= extracted !== undefined;
      return extracted ?? [];
    });
    return (!requireAllVariants || complete) && values.length > 0 ? values : undefined;
  }
  return undefined;
}

function isUnconstrainedStringSchema(schema: unknown): schema is Record<string, unknown> {
  return (
    isSchemaRecord(schema) &&
    schema.type === "string" &&
    Object.keys(schema).every((key) =>
      ["type", "title", "description", "default", "examples"].includes(key),
    )
  );
}

function mergePropertySchemas(
  existing: unknown,
  incoming: unknown,
  allowUnconstrainedString: boolean,
): unknown {
  if (!existing) {
    return incoming;
  }
  if (!incoming) {
    return existing;
  }

  const existingEnum = extractEnumValues(existing);
  const incomingEnum = extractEnumValues(incoming);
  if (existingEnum || incomingEnum) {
    const values = uniqueValues([...(existingEnum ?? []), ...(incomingEnum ?? [])]);
    const merged: Record<string, unknown> = {};
    for (const source of [existing, incoming]) {
      if (!source || typeof source !== "object") {
        continue;
      }
      const record = source as Record<string, unknown>;
      for (const key of ["title", "description", "default"]) {
        if (!(key in merged) && key in record) {
          merged[key] = record[key];
        }
      }
    }
    if (allowUnconstrainedString) {
      if (isStringArray(existingEnum) && isUnconstrainedStringSchema(incoming)) {
        return { ...incoming, ...merged };
      }
      if (isStringArray(incomingEnum) && isUnconstrainedStringSchema(existing)) {
        return { ...existing, ...merged };
      }
    }
    const types = new Set(values.map((value) => typeof value));
    if (types.size === 1) {
      merged.type = Array.from(types)[0];
    }
    merged.enum = values;
    return merged;
  }

  return existing;
}

type ArrayItemsMode = "add" | "omit" | "normalize";

function normalizeArraySchemaItems(schema: unknown, mode: ArrayItemsMode): unknown {
  if (Array.isArray(schema)) {
    if (mode === "add") {
      return schema;
    }
    const entries = schema.map((entry) => normalizeArraySchemaItems(entry, "omit"));
    return entries.some((entry, index) => entry !== schema[index]) ? entries : schema;
  }
  if (!isSchemaRecord(schema)) {
    return schema;
  }

  const missingItems = mode !== "omit" && schema.type === "array" && schema.items === undefined;
  let changed = missingItems;
  const normalized: Record<string, unknown> = { ...schema };
  if (missingItems) {
    if (mode === "add") {
      normalized.items = {};
    } else {
      delete normalized.items;
    }
  }
  const allowsArray =
    schema.type === "array" || (Array.isArray(schema.type) && schema.type.includes("array"));
  const normalizeValue = (value: unknown, valueMode: ArrayItemsMode): unknown => {
    if (!Array.isArray(value)) {
      return normalizeArraySchemaItems(value, valueMode);
    }
    const entries = value.map((entry) => normalizeArraySchemaItems(entry, valueMode));
    return entries.some((entry, index) => entry !== value[index]) ? entries : value;
  };
  for (const [key, value] of Object.entries(normalized)) {
    if (
      mode !== "add" &&
      key === "items" &&
      allowsArray &&
      isSchemaRecord(value) &&
      Object.keys(value).length === 0
    ) {
      delete normalized.items;
      changed = true;
      continue;
    }
    let next = value;
    if (SCHEMA_MAP_KEYS.has(key) && isSchemaRecord(value)) {
      const entries = Object.entries(value);
      for (const entry of entries) {
        entry[1] = normalizeArraySchemaItems(entry[1], mode);
      }
      if (entries.some(([entryKey, entry]) => entry !== value[entryKey])) {
        next = Object.fromEntries(entries);
      }
    } else if (SCHEMA_OBJECT_KEYS.has(key) || SCHEMA_ARRAY_KEYS.has(key)) {
      const valueMode = SCHEMA_OBJECT_KEYS.has(key) || Array.isArray(value) ? mode : "add";
      if (valueMode === mode || mode !== "omit") {
        next = normalizeValue(value, valueMode);
      }
    }
    if (next !== value) {
      setOwnSchemaProperty(normalized, key, next);
      changed = true;
    }
  }
  return changed ? normalized : schema;
}

export function prepareToolParameterSchemaNormalizer(options?: ToolParameterSchemaOptions) {
  const normalizedProvider = normalizeLowercaseStringOrEmpty(options?.modelProvider);
  const normalizedModelId = normalizeLowercaseStringOrEmpty(options?.modelId);
  const normalizedToolSchemaProfile = normalizeLowercaseStringOrEmpty(
    options?.modelCompat?.toolSchemaProfile,
  );
  const unsupportedToolSchemaKeywords = resolveUnsupportedToolSchemaKeywords(options?.modelCompat);
  const omitEmptyArrayItems = shouldOmitEmptyArrayItems(options?.modelCompat);
  const geminiToolSchema = options?.modelCompat?.geminiToolSchema;
  const cacheKey = JSON.stringify([
    normalizedProvider,
    normalizedModelId,
    normalizedToolSchemaProfile,
    geminiToolSchema,
    [...unsupportedToolSchemaKeywords].toSorted(),
    omitEmptyArrayItems,
  ]);
  const cleanForGemini =
    geminiToolSchema !== undefined ||
    (!normalizedProvider.includes("anthropic") &&
      (normalizedProvider.includes("google") ||
        normalizedProvider.includes("gemini") ||
        /(?:^|[/:])gemini(?:$|[-/:.])/.test(normalizedModelId) ||
        normalizedToolSchemaProfile === "gemini"));
  const policy = {
    cacheKey,
    geminiToolSchema,
    cleanForGemini,
    cleanForLlamacpp: normalizedToolSchemaProfile === "llamacpp",
    preserveRefs:
      normalizedProvider === "openai" &&
      !cleanForGemini &&
      normalizedToolSchemaProfile !== "llamacpp" &&
      !["$ref", "$defs", "definitions"].some((key) => unsupportedToolSchemaKeywords.has(key)),
    unsupportedToolSchemaKeywords,
    omitEmptyArrayItems,
  };
  const defaultName = options?.toolName;
  return (schema: unknown, toolName = defaultName): TSchema =>
    normalizeToolParameterSchemaForPolicy(schema, toolName, policy);
}

const defaultToolParameterNormalizer = prepareToolParameterSchemaNormalizer();

export function normalizeToolParameterSchema(
  schema: unknown,
  options?: ToolParameterSchemaOptions,
): TSchema {
  return options?.modelProvider || options?.modelId || options?.modelCompat
    ? prepareToolParameterSchemaNormalizer(options)(schema)
    : defaultToolParameterNormalizer(schema, options?.toolName);
}

function commonObjectKeys(alternatives: (Set<string> | undefined)[]): string[] | undefined {
  const [first, ...others] = alternatives.filter((keys) => keys !== undefined);
  return first && [...first].filter((key) => others.every((keys) => keys.has(key)));
}

function literalObjectKeys(value: unknown): Set<string> | undefined {
  return isSchemaRecord(value) ? new Set(Object.keys(value)) : undefined;
}

function requiredObjectKeys(schema: unknown): Set<string> | undefined {
  if (schema === true) {
    return new Set();
  }
  if (!isSchemaRecord(schema)) {
    return undefined;
  }
  const { type } = schema;
  if (
    type !== undefined &&
    type !== "object" &&
    !(Array.isArray(type) && type.includes("object"))
  ) {
    return undefined;
  }

  const constraints: (Iterable<string> | undefined)[] = [];
  if ("const" in schema) {
    constraints.push(literalObjectKeys(schema.const));
  }
  if (Array.isArray(schema.enum)) {
    constraints.push(commonObjectKeys(schema.enum.map(literalObjectKeys)));
  }
  for (const alternatives of [schema.anyOf, schema.oneOf]) {
    if (Array.isArray(alternatives)) {
      constraints.push(commonObjectKeys(alternatives.map(requiredObjectKeys)));
    }
  }
  if (Array.isArray(schema.allOf)) {
    for (const part of schema.allOf) {
      constraints.push(requiredObjectKeys(part));
    }
  }

  const required = new Set(filterStringEntries(schema.required));
  for (const keys of constraints) {
    if (!keys) {
      return undefined;
    }
    for (const key of keys) {
      required.add(key);
    }
  }
  return required;
}

function normalizeToolParameterSchemaForPolicy(
  schema: unknown,
  toolName: string | undefined,
  policy: {
    cacheKey: string;
    geminiToolSchema?: GeminiToolSchemaPolicy;
    cleanForGemini: boolean;
    cleanForLlamacpp: boolean;
    preserveRefs: boolean;
    unsupportedToolSchemaKeywords: ReadonlySet<string>;
    omitEmptyArrayItems: boolean;
  },
): TSchema {
  const { cacheKey, unsupportedToolSchemaKeywords, omitEmptyArrayItems } = policy;
  const source = schema && typeof schema === "object" ? schema : undefined;
  if (source) {
    const cached = toolParameterSchemaCache.get(source, cacheKey);
    if (cached) {
      if (wasToolSchemaTruncated(cached)) {
        reportToolSchemaTruncation(source, toolName);
      }
      return cached;
    }
  }
  const prepared =
    getPublishedRuntimeToolInputSchema(schema) || isPreparedToolSchemaNormalization(schema);
  const boundedSchema = prepared ? schema : truncateToolSchemaDepth(schema, toolName);
  if (prepared && wasToolSchemaTruncated(schema)) {
    reportToolSchemaTruncation(schema, toolName);
  }
  const inlinedSchema = normalizeToolSchema(
    policy.preserveRefs && canPreserveRootSchemaRefs(boundedSchema)
      ? boundedSchema
      : inlineLocalToolSchemaRefs(boundedSchema, toolName),
    "openapi",
  );
  const rememberResult = (normalized: TSchema): TSchema => {
    const result = inheritToolSchemaTruncation(inlinedSchema, normalized);
    return source ? toolParameterSchemaCache.remember(source, cacheKey, result) : result;
  };
  const schemaRecord =
    inlinedSchema && typeof inlinedSchema === "object"
      ? (inlinedSchema as Record<string, unknown>)
      : undefined;
  if (!schemaRecord) {
    return rememberResult(inlinedSchema as TSchema);
  }

  function applyProviderCleaning(s: unknown): TSchema {
    let arrayItemsCompatibleSchema = normalizeArraySchemaItems(
      s,
      omitEmptyArrayItems ? "normalize" : "add",
    );
    if (policy.cleanForLlamacpp) {
      arrayItemsCompatibleSchema = cleanSchemaForLlamacppGbnf(arrayItemsCompatibleSchema);
    }
    if (policy.cleanForGemini) {
      arrayItemsCompatibleSchema = cleanSchemaForGemini(
        arrayItemsCompatibleSchema,
        toolName,
        policy.geminiToolSchema,
      );
    }
    if (unsupportedToolSchemaKeywords.size > 0) {
      arrayItemsCompatibleSchema = stripUnsupportedSchemaKeywords(
        arrayItemsCompatibleSchema,
        unsupportedToolSchemaKeywords,
      );
    }
    return rememberResult(arrayItemsCompatibleSchema as TSchema);
  }

  const flattenableVariantKey = Array.isArray(schemaRecord.anyOf)
    ? "anyOf"
    : Array.isArray(schemaRecord.oneOf)
      ? "oneOf"
      : undefined;
  if (!flattenableVariantKey && !Array.isArray(schemaRecord.allOf)) {
    const hasProperties = isSchemaRecord(schemaRecord.properties);
    if (schemaRecord.type === "object") {
      return applyProviderCleaning(
        hasProperties ? schemaRecord : { ...schemaRecord, properties: {} },
      );
    }
    if (!("type" in schemaRecord) && (hasProperties || Array.isArray(schemaRecord.required))) {
      return applyProviderCleaning({
        ...schemaRecord,
        type: "object",
        properties: hasProperties ? schemaRecord.properties : {},
      });
    }
  }

  if (!flattenableVariantKey) {
    return applyProviderCleaning(
      Object.keys(schemaRecord).length === 0 ? { type: "object", properties: {} } : inlinedSchema,
    );
  }
  const variants = schemaRecord[flattenableVariantKey] as unknown[];
  const rootProperties = isSchemaRecord(schemaRecord.properties) ? schemaRecord.properties : {};
  const mergedProperties: Record<string, unknown> = { ...rootProperties };
  const propertyAlternatives = new Map<string, unknown[]>();
  const requiredByVariant: Set<string>[] = [];

  for (const entry of variants) {
    const keys = requiredObjectKeys(entry);
    if (!keys) {
      continue;
    }
    requiredByVariant.push(keys);
    if (!isSchemaRecord(entry) || !isSchemaRecord(entry.properties)) {
      continue;
    }
    for (const [key, value] of Object.entries(entry.properties)) {
      const alternatives = propertyAlternatives.get(key);
      if (alternatives) {
        alternatives.push(value);
      } else {
        propertyAlternatives.set(key, [value]);
      }
    }
  }

  for (const [key, alternatives] of propertyAlternatives) {
    const allowUnconstrainedString =
      !Object.hasOwn(rootProperties, key) &&
      alternatives.every(
        (alternative) =>
          isUnconstrainedStringSchema(alternative) ||
          isStringArray(extractEnumValues(alternative, true)),
      );
    let merged = Object.hasOwn(mergedProperties, key) ? mergedProperties[key] : undefined;
    for (const alternative of alternatives) {
      merged = mergePropertySchemas(merged, alternative, allowUnconstrainedString);
    }
    setOwnSchemaProperty(mergedProperties, key, merged);
  }

  const mergedRequired = uniqueValues([
    ...filterStringEntries(schemaRecord.required),
    ...(commonObjectKeys(requiredByVariant) ?? []),
  ]);

  const flattenedSchema = {
    type: "object",
    ...(typeof schemaRecord.title === "string" ? { title: schemaRecord.title } : {}),
    ...(typeof schemaRecord.description === "string"
      ? { description: schemaRecord.description }
      : {}),
    properties:
      Object.keys(mergedProperties).length > 0 ? mergedProperties : (schemaRecord.properties ?? {}),
    ...(mergedRequired.length > 0 ? { required: mergedRequired } : {}),
    additionalProperties:
      "additionalProperties" in schemaRecord ? schemaRecord.additionalProperties : true,
  };

  return applyProviderCleaning(flattenedSchema);
}
