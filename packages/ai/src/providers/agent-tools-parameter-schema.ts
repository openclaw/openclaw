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

type ObjectBounds = {
  required: Set<string>;
  allowed?: Set<string>;
  forbidden: Set<string>;
  minimum: number;
  maximum: number;
};

function commonObjectKeys(sets: (Set<string> | undefined)[]): Set<string> | undefined {
  const [first, ...rest] = sets.filter((keys) => keys !== undefined);
  if (!first || !rest.length) {
    return first;
  }
  return new Set([...first].filter((key) => rest.every((keys) => keys.has(key))));
}

function admitsObjectType(schema: unknown): schema is true | Record<string, unknown> {
  if (!isSchemaRecord(schema)) {
    return schema === true;
  }
  const { type } = schema;
  return (
    type === undefined || type === "object" || (Array.isArray(type) && type.includes("object"))
  );
}

function isUnrestricted(schema: unknown): boolean {
  return schema === true || (isSchemaRecord(schema) && !Object.keys(schema).length);
}

function negatedObjectConstraint(schema: unknown): unknown {
  if (!isSchemaRecord(schema)) {
    return schema !== true;
  }
  if (!admitsObjectType(schema)) {
    return true;
  }
  const alternatives: unknown[] = [];
  for (const [key, value] of Object.entries(schema)) {
    if (["type", "title", "description", "default", "examples", "$comment"].includes(key)) {
      continue;
    }
    if (key === "not") {
      alternatives.push(value);
    } else if (key === "required" && Array.isArray(value)) {
      for (const name of filterStringEntries(value)) {
        alternatives.push({ properties: { [name]: false } });
      }
    } else if (key === "minProperties" && typeof value === "number") {
      alternatives.push({ maxProperties: value - 1 });
    } else if (key === "maxProperties" && typeof value === "number") {
      alternatives.push({ minProperties: value + 1 });
    } else if (key === "additionalProperties") {
      if (!isUnrestricted(value)) {
        alternatives.push({ minProperties: 1 });
      }
    } else if ((key === "properties" || key === "patternProperties") && isSchemaRecord(value)) {
      const names = Object.keys(value).filter((name) => !isUnrestricted(value[name]));
      if (names.length) {
        alternatives.push(
          key === "properties" && names.length === 1 ? { required: names } : { minProperties: 1 },
        );
      }
    } else if ((key === "allOf" || key === "anyOf") && Array.isArray(value)) {
      alternatives.push({ [key === "allOf" ? "anyOf" : "allOf"]: value.map((not) => ({ not })) });
    } else if (key === "oneOf" && Array.isArray(value)) {
      const objects = value.filter(admitsObjectType);
      if (objects.length !== 1) {
        return true;
      }
      alternatives.push({ not: objects[0] });
    } else {
      return true;
    }
  }
  if (!alternatives.length) {
    return false;
  }
  return alternatives.length === 1 ? alternatives[0] : { anyOf: alternatives };
}

function closedObjectKeys(schema: Record<string, unknown>): Set<string> | undefined {
  if (schema.additionalProperties !== false) {
    return undefined;
  }
  const keys = new Set(isSchemaRecord(schema.properties) ? Object.keys(schema.properties) : []);
  if (isSchemaRecord(schema.patternProperties)) {
    for (const [pattern, rule] of Object.entries(schema.patternProperties)) {
      if (rule === false) {
        continue;
      }
      const name = /^\^([\w-]+)\$$/u.exec(pattern)?.[1];
      if (!name) {
        return undefined;
      }
      keys.add(name);
    }
  }
  return keys;
}

function objectBounds(schema: unknown, parent?: ObjectBounds): ObjectBounds | undefined {
  const required = new Set(parent?.required);
  const forbidden = new Set(parent?.forbidden);
  const keyLimits = [parent?.allowed];
  let minimum = parent?.minimum ?? 0;
  let maximum = parent?.maximum ?? Infinity;
  const choices: unknown[][] = [];
  const parts = [schema];
  for (const part of parts) {
    if (!admitsObjectType(part)) {
      return undefined;
    }
    if (part === true) {
      continue;
    }
    if (Array.isArray(part.allOf)) {
      for (const entry of part.allOf) {
        parts.push(entry);
      }
    }
    if ("not" in part) {
      parts.push(negatedObjectConstraint(part.not));
    }
    for (const key of filterStringEntries(part.required)) {
      required.add(key);
    }
    if (isSchemaRecord(part.properties)) {
      for (const key of Object.keys(part.properties)) {
        if (part.properties[key] === false) {
          forbidden.add(key);
        }
      }
    }
    if (typeof part.minProperties === "number") {
      minimum = Math.max(minimum, part.minProperties);
    }
    if (typeof part.maxProperties === "number") {
      maximum = Math.min(maximum, part.maxProperties);
    }
    keyLimits.push(closedObjectKeys(part));
    if ("const" in part) {
      if (!isSchemaRecord(part.const)) {
        return undefined;
      }
      const keys = new Set(Object.keys(part.const));
      keyLimits.push(keys);
      minimum = Math.max(minimum, keys.size);
    }
    if (Array.isArray(part.enum)) {
      choices.push(part.enum.filter(isSchemaRecord).map((value) => ({ const: value })));
    }
    for (const variants of [part.anyOf, part.oneOf]) {
      if (Array.isArray(variants)) {
        choices.push(variants);
      }
    }
  }
  const names = commonObjectKeys(keyLimits);
  const allowed =
    names && forbidden.size ? new Set([...names].filter((k) => !forbidden.has(k))) : names;
  const bounds = { required, allowed, forbidden, minimum, maximum };
  for (const variants of choices) {
    const keys = commonObjectKeys(variants.map((entry) => objectBounds(entry, bounds)?.required));
    if (!keys) {
      return undefined;
    }
    for (const key of keys) {
      required.add(key);
    }
  }
  if (Math.max(minimum, required.size) > maximum || (allowed && minimum > allowed.size)) {
    return undefined;
  }
  if ([...required].some((key) => forbidden.has(key) || (allowed && !allowed.has(key)))) {
    return undefined;
  }
  return allowed && minimum === allowed.size ? { ...bounds, required: allowed } : bounds;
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
  const root = { ...schemaRecord };
  delete root[flattenableVariantKey];
  const bounds = objectBounds(root);

  for (const entry of variants) {
    const keys = objectBounds(entry, bounds)?.required;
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
    ...(bounds?.required ?? filterStringEntries(schemaRecord.required)),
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
