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
  assertInSeparateScope,
  hasOnlyFieldDeclarations,
  setOwnSchemaProperty,
  inlineLocalToolSchemaRefs,
  intersectToolSchemas,
  type CompactSchemaRefs,
  EVALUATING_BRANCH_KEYS,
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
  if (existing === true || incoming === true) {
    return true;
  }
  if (existing === undefined || existing === false) {
    return incoming;
  }
  if (incoming === false) {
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

function normalizeArraySchemaItems(
  schema: unknown,
  mode: ArrayItemsMode,
  parentChecksItems = false,
): unknown {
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

  // Synthetic items: {} evaluates every entry and defeats unevaluatedItems,
  // including when a branch provides just the array type.
  const checksItems = parentChecksItems || "unevaluatedItems" in schema;
  const missingItems =
    mode !== "omit" && !checksItems && schema.type === "array" && schema.items === undefined;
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
  const normalizeValue = (
    value: unknown,
    valueMode: ArrayItemsMode,
    inheritItems: boolean,
  ): unknown => {
    if (!Array.isArray(value)) {
      return normalizeArraySchemaItems(value, valueMode, inheritItems);
    }
    const entries = value.map((entry) => normalizeArraySchemaItems(entry, valueMode, inheritItems));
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
        next = normalizeValue(
          value,
          valueMode,
          checksItems && EVALUATING_BRANCH_KEYS.includes(key),
        );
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
  const acceptsRefs =
    !cleanForGemini &&
    normalizedToolSchemaProfile !== "llamacpp" &&
    !["$ref", "$defs", "definitions"].some((key) => unsupportedToolSchemaKeywords.has(key));
  const policy = {
    cacheKey,
    geminiToolSchema,
    cleanForGemini,
    cleanForLlamacpp: normalizedToolSchemaProfile === "llamacpp",
    compactRefs: acceptsRefs
      ? {
          preferred: normalizedProvider === "openai",
          filterAllOf: unsupportedToolSchemaKeywords.has("allOf"),
        }
      : undefined,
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

function normalizeToolParameterSchemaForPolicy(
  schema: unknown,
  toolName: string | undefined,
  policy: {
    cacheKey: string;
    geminiToolSchema?: GeminiToolSchemaPolicy;
    cleanForGemini: boolean;
    cleanForLlamacpp: boolean;
    compactRefs?: CompactSchemaRefs;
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
    inlineLocalToolSchemaRefs(boundedSchema, toolName, policy.compactRefs),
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
  const variants = (schemaRecord[flattenableVariantKey] as unknown[]).filter(
    (entry) => entry !== false,
  );
  if (variants.length === 0) {
    return applyProviderCleaning(schemaRecord);
  }
  const { [flattenableVariantKey]: _, ...base } = schemaRecord;
  const rootProperties = isSchemaRecord(base.properties) ? { ...base.properties } : {};
  const root: Record<string, unknown> = {
    ...("unevaluatedProperties" in base ? {} : { additionalProperties: true }),
    ...base,
    type: "object",
    properties: rootProperties,
  };
  const mergedProperties: Record<string, unknown> = {};
  const propertyAlternatives = new Map<string, unknown[]>();
  const requiredCounts = new Map<string, number>();
  // Even an always-valid alternative must not hide annotations from the
  // other successful branches when the root checks unevaluated names.
  const evaluatesNames =
    base.additionalProperties === undefined &&
    (base.unevaluatedProperties === false || isSchemaRecord(base.unevaluatedProperties));

  let acceptsAnyObject = false;
  for (const entry of variants) {
    if (!isSchemaRecord(entry)) {
      acceptsAnyObject ||= entry === true;
      continue;
    }
    const fields = isSchemaRecord(entry.properties) ? Object.entries(entry.properties) : [];
    const requiredFields = filterStringEntries(entry.required);
    if (
      fields.length === 0 &&
      requiredFields.length === 0 &&
      (entry.type === undefined || entry.type === "object") &&
      hasOnlyFieldDeclarations(entry)
    ) {
      acceptsAnyObject = true;
    }
    for (const [key, value] of fields) {
      const alternatives = propertyAlternatives.get(key);
      if (alternatives) {
        alternatives.push(value);
      } else {
        propertyAlternatives.set(key, [value]);
      }
    }
    for (const key of requiredFields) {
      requiredCounts.set(key, (requiredCounts.get(key) ?? 0) + 1);
    }
  }

  const names = (map: Record<string, unknown>) =>
    Object.fromEntries(Object.keys(map).map((key) => [key, true]));
  const dynamic =
    evaluatesNames &&
    (isSchemaRecord(base.patternProperties) ||
      variants.some((entry) => isSchemaRecord(entry) && !hasOnlyFieldDeclarations(entry)));

  // A new declaration exempts the field from additionalProperties. Let the
  // validator check the original names and patterns when such a field occurs.
  if (
    (base.additionalProperties === false || isSchemaRecord(base.additionalProperties)) &&
    isSchemaRecord(base.patternProperties) &&
    Object.keys(base.patternProperties).length > 0
  ) {
    const added = [...propertyAlternatives.keys()].filter(
      (key) => !Object.hasOwn(rootProperties, key),
    );
    if (added.length) {
      Object.assign(
        root,
        assertInSeparateScope(
          {
            properties: names(rootProperties),
            patternProperties: names(base.patternProperties),
            additionalProperties: base.additionalProperties,
          },
          base.not,
        ),
      );
      for (const key of added) {
        setOwnSchemaProperty(rootProperties, key, true);
      }
    }
  }
  for (const [key, alternatives] of propertyAlternatives) {
    // Naming a new field exempts it from additionalProperties. Carry its original
    // rule onto the field unless a pattern may already evaluate the name.
    if (
      !Object.hasOwn(rootProperties, key) &&
      isSchemaRecord(base.additionalProperties) &&
      !base.patternProperties
    ) {
      setOwnSchemaProperty(rootProperties, key, base.additionalProperties);
    }
    const declared = Object.hasOwn(rootProperties, key);
    if (alternatives.length !== variants.length) {
      if (declared) {
        continue;
      }
      if (acceptsAnyObject && flattenableVariantKey === "anyOf" && !evaluatesNames) {
        // An empty branch accepts any value. Advertise the field and its
        // suggested choices without making the other branch mandatory.
        const hint = alternatives.find(isSchemaRecord);
        const examples = uniqueValues(
          alternatives.flatMap((option) => extractEnumValues(option) ?? []),
        );
        setOwnSchemaProperty(mergedProperties, key, {
          ...(typeof hint?.title === "string" ? { title: hint.title } : {}),
          ...(typeof hint?.description === "string" ? { description: hint.description } : {}),
          ...(examples.length ? { examples } : {}),
        });
        continue;
      }
      if (dynamic) {
        // Another branch may also evaluate this name via a pattern.
        setOwnSchemaProperty(mergedProperties, key, {});
        continue;
      }
    }
    // If a successful branch omits the field, its value can instead pass
    // the root's schema for names left unevaluated.
    if (
      evaluatesNames &&
      !declared &&
      alternatives.length < variants.length &&
      isSchemaRecord(base.unevaluatedProperties)
    ) {
      alternatives.push(base.unevaluatedProperties);
    }
    const allowUnconstrainedString = alternatives.every(
      (alternative) =>
        isUnconstrainedStringSchema(alternative) ||
        isStringArray(extractEnumValues(alternative, true)),
    );
    // A first-branch approximation can narrow a declared field. Project the
    // disjunction on that field when it cannot be represented by one enum.
    if (
      (declared || evaluatesNames) &&
      alternatives.length > 1 &&
      !allowUnconstrainedString &&
      !alternatives.every((item) => extractEnumValues(item, true) !== undefined)
    ) {
      setOwnSchemaProperty(mergedProperties, key, { anyOf: alternatives });
      continue;
    }
    let merged: unknown;
    for (const alternative of alternatives) {
      merged = mergePropertySchemas(merged, alternative, allowUnconstrainedString);
    }
    setOwnSchemaProperty(mergedProperties, key, merged);
  }

  const required = Array.from(requiredCounts)
    .filter(([, count]) => count === variants.length)
    .map(([key]) => key);
  // A root union evaluates fields in the same scope as its parent. Apply the
  // parent's closure after folding those fields, not inside a separate target.
  const { unevaluatedProperties, ...declared } = root;
  const projected = intersectToolSchemas(declared, {
    properties: mergedProperties,
    ...(required.length > 0 ? { required } : {}),
  });
  // A flat field list cannot tell which branch succeeded. Keep the original
  // evaluation in a separate scope for correlated or dynamically named fields.
  if (
    evaluatesNames &&
    (dynamic ||
      propertyAlternatives.size > 1 ||
      [...requiredCounts.keys()].some((key) => !propertyAlternatives.has(key)) ||
      flattenableVariantKey === "oneOf")
  ) {
    // The outer object already validates root fields. Only their names
    // contribute to the inner scope, so avoid copying large field schemas.
    const scope = { ...schemaRecord, properties: names(rootProperties) };
    Object.assign(projected, assertInSeparateScope(scope));
  }
  if (unevaluatedProperties !== undefined && !dynamic) {
    projected.unevaluatedProperties = unevaluatedProperties;
  }
  return applyProviderCleaning(projected);
}
