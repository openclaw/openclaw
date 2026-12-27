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
import { filterToolSchemaKeywords } from "./schema-keyword-strip.js";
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
  hasMixedEvaluationScopes,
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

function allowsType(type: unknown, kind: "array" | "object"): boolean {
  return type === undefined || (Array.isArray(type) ? type.includes(kind) : type === kind);
}

function acceptsEveryToolObject(branch: unknown): boolean {
  return (
    branch === true ||
    (isSchemaRecord(branch) &&
      allowsType(branch.type, "object") &&
      hasOnlyFieldDeclarations(branch) &&
      (!isSchemaRecord(branch.properties) || !Object.keys(branch.properties).length) &&
      !filterStringEntries(branch.required).length)
  );
}

function canMatchToolObject(branch: unknown): boolean {
  if (!isSchemaRecord(branch)) {
    return branch === true;
  }
  return (
    allowsType(branch.type, "object") &&
    (!("const" in branch) || isSchemaRecord(branch.const)) &&
    (!Array.isArray(branch.enum) || branch.enum.some(isSchemaRecord)) &&
    !acceptsEveryToolObject(branch.not) &&
    (!Array.isArray(branch.allOf) || branch.allOf.every(canMatchToolObject)) &&
    (!Array.isArray(branch.anyOf) || branch.anyOf.some(canMatchToolObject)) &&
    (!Array.isArray(branch.oneOf) || branch.oneOf.some(canMatchToolObject))
  );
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

function retainEvaluationScope(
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

function retainConditionalAssertion(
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

const ARRAY_SUBSCHEMAS = [
  "prefixItems",
  "contains",
  "items",
  "additionalItems",
  "unevaluatedItems",
];
const OBJECT_SUBSCHEMAS = [
  "properties",
  "patternProperties",
  "propertyNames",
  "additionalProperties",
  "dependentSchemas",
  "dependencies",
  "unevaluatedProperties",
];

function specializeArrayBranch(value: unknown, isArray: boolean): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => specializeArrayBranch(entry, isArray));
  }
  if (!isSchemaRecord(value)) {
    return value;
  }
  if (isArray ? !allowsType(value.type, "array") : value.type === "array") {
    return false;
  }
  const branch = { ...value };
  if (isArray) {
    delete branch.type;
  }
  for (const key of isArray ? OBJECT_SUBSCHEMAS : ARRAY_SUBSCHEMAS) {
    delete branch[key];
  }
  for (const key of EVALUATING_BRANCH_KEYS) {
    if (key in branch) {
      setOwnSchemaProperty(branch, key, specializeArrayBranch(branch[key], isArray));
    }
  }
  return branch;
}

type ArrayItemsMode = "add" | "omit" | "normalize";

function projectArrayRule(schema: Record<string, unknown>, excluded: ReadonlySet<string>): boolean {
  const rule = schema.unevaluatedItems;
  if (rule === undefined || schema.items !== undefined) {
    return false;
  }
  let declaresArray = false;
  function evaluatedPrefix(branch: unknown): number | undefined {
    if (!isSchemaRecord(branch)) {
      return 0;
    }
    declaresArray ||= branch.type === "array";
    if (
      "contains" in branch ||
      (branch !== schema && ("items" in branch || "unevaluatedItems" in branch))
    ) {
      return undefined;
    }
    let count = Array.isArray(branch.prefixItems) ? branch.prefixItems.length : 0;
    for (const key of EVALUATING_BRANCH_KEYS) {
      const value = branch[key];
      if (!value) {
        continue;
      }
      let common = Array.isArray(value) ? undefined : 0;
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child === false || (isSchemaRecord(child) && !allowsType(child.type, "array"))) {
          continue;
        }
        const prefix = evaluatedPrefix(child);
        if (
          prefix === undefined ||
          (key !== "allOf" && common !== undefined && common !== prefix)
        ) {
          return undefined;
        }
        common = prefix;
        count = Math.max(count, prefix);
      }
    }
    return count;
  }
  const count = evaluatedPrefix(schema);
  if (!declaresArray) {
    return false;
  }
  if (count === undefined) {
    const assertion: Record<string, unknown> = {};
    const scope: Record<string, unknown> = {};
    if (!retainEvaluationScope(scope, assertion, excluded)) {
      return false;
    }
    let nonArray: Record<string, unknown> | undefined;
    if (schema.type !== "array") {
      if (!excluded.has("not") || ["if", "then", "else"].some((key) => excluded.has(key))) {
        return false;
      }
      nonArray = {};
    }
    for (const key of [
      "unevaluatedItems",
      "prefixItems",
      "contains",
      "minContains",
      "maxContains",
      ...EVALUATING_BRANCH_KEYS,
    ]) {
      if (key in schema) {
        const value = schema[key];
        if (EVALUATING_BRANCH_KEYS.includes(key)) {
          setOwnSchemaProperty(
            assertion,
            key,
            excluded.has("not") ? specializeArrayBranch(value, true) : value,
          );
          if (nonArray) {
            setOwnSchemaProperty(nonArray, key, specializeArrayBranch(value, false));
          }
        } else {
          assertion[key] = value;
        }
        delete schema[key];
      }
    }
    if (nonArray) {
      schema.if = { type: "array", items: {} };
      setOwnSchemaProperty(schema, "then", scope);
      schema.else = nonArray;
    } else {
      Object.assign(schema, scope);
    }
    return true;
  }
  if (rule === false && !excluded.has("maxItems")) {
    schema.maxItems =
      typeof schema.maxItems === "number" ? Math.min(count, schema.maxItems) : count;
  } else if (rule !== true) {
    const prefix = Array.isArray(schema.prefixItems) ? schema.prefixItems : [];
    if (prefix.length < count) {
      schema.prefixItems = [
        ...prefix,
        ...Array.from({ length: count - prefix.length }, () => ({})),
      ];
    }
    schema.items = rule;
    delete schema.unevaluatedItems;
  }
  return true;
}

function normalizeArraySchemaItems(
  schema: unknown,
  mode: ArrayItemsMode,
  wireExclusions?: ReadonlySet<string>,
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

  const normalized: Record<string, unknown> = { ...schema };
  const projected = wireExclusions !== undefined && projectArrayRule(normalized, wireExclusions);
  const checksItems = parentChecksItems || (!projected && "unevaluatedItems" in schema);
  let changed = projected;
  if (schema.type === "array" && normalized.items === undefined) {
    if (mode === "add" && !checksItems) {
      normalized.items = {};
      changed = true;
    } else if (
      checksItems &&
      wireExclusions &&
      !wireExclusions.has("not") &&
      (normalized.not === undefined || !wireExclusions.has("anyOf"))
    ) {
      delete normalized.type;
      Object.assign(
        normalized,
        assertInSeparateScope({ type: "array", items: {} }, normalized.not),
      );
      changed = true;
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
      return normalizeArraySchemaItems(value, valueMode, wireExclusions, inheritItems);
    }
    const entries = value.map((entry) =>
      normalizeArraySchemaItems(entry, valueMode, wireExclusions, inheritItems),
    );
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
        entry[1] = normalizeArraySchemaItems(entry[1], mode, wireExclusions);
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

export function prepareToolParameterSchemaNormalizer(
  options?: ToolParameterSchemaOptions,
  destination: "local" | "openai" = "local",
) {
  const normalizedProvider = normalizeLowercaseStringOrEmpty(options?.modelProvider);
  const normalizedModelId = normalizeLowercaseStringOrEmpty(options?.modelId);
  const normalizedToolSchemaProfile = normalizeLowercaseStringOrEmpty(
    options?.modelCompat?.toolSchemaProfile,
  );
  const unsupportedToolSchemaKeywords = resolveUnsupportedToolSchemaKeywords(options?.modelCompat);
  const omitEmptyArrayItems = shouldOmitEmptyArrayItems(options?.modelCompat);
  const geminiToolSchema = options?.modelCompat?.geminiToolSchema;
  const cacheKey = JSON.stringify([
    destination,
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
    destination,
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
    destination: "local" | "openai";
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

  function applyProviderCleaning(input: unknown): TSchema {
    let cleaned = input;
    if (policy.cleanForLlamacpp) {
      cleaned = cleanSchemaForLlamacppGbnf(cleaned);
    }
    if (policy.cleanForGemini) {
      cleaned = cleanSchemaForGemini(cleaned, toolName, policy.geminiToolSchema);
    }
    if (unsupportedToolSchemaKeywords.size > 0) {
      cleaned = filterToolSchemaKeywords(
        cleaned,
        unsupportedToolSchemaKeywords,
        (parent, part, visit) => {
          if (isSchemaRecord(part) && hasMixedEvaluationScopes(part, parent)) {
            retainEvaluationScope(parent, visit(part), unsupportedToolSchemaKeywords);
          }
        },
      );
    }
    if (!unsupportedToolSchemaKeywords.has("items")) {
      cleaned = normalizeArraySchemaItems(
        cleaned,
        omitEmptyArrayItems ? "normalize" : "add",
        policy.destination === "openai" && !omitEmptyArrayItems
          ? unsupportedToolSchemaKeywords
          : undefined,
      );
    }
    return rememberResult(cleaned as TSchema);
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
  const variants = (schemaRecord[flattenableVariantKey] as unknown[]).filter(canMatchToolObject);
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
  const evaluatesNames =
    base.additionalProperties === undefined &&
    (base.unevaluatedProperties === false || isSchemaRecord(base.unevaluatedProperties));

  const acceptsAnyObject = variants.some(acceptsEveryToolObject);
  for (const entry of variants) {
    if (!isSchemaRecord(entry)) {
      continue;
    }
    const fields = isSchemaRecord(entry.properties) ? Object.entries(entry.properties) : [];
    const requiredFields = filterStringEntries(entry.required);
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

  const varyingRequirements = [...requiredCounts.values()].some(
    (count) => count !== variants.length,
  );
  const names = (map: Record<string, unknown>) =>
    Object.fromEntries(Object.keys(map).map((key) => [key, true]));
  const dynamic =
    evaluatesNames &&
    (isSchemaRecord(base.patternProperties) ||
      variants.some((entry) => isSchemaRecord(entry) && !hasOnlyFieldDeclarations(entry)));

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
      if ((acceptsAnyObject || varyingRequirements) && !evaluatesNames) {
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
        setOwnSchemaProperty(mergedProperties, key, {});
        continue;
      }
    }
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

  const openChoice =
    varyingRequirements &&
    !acceptsAnyObject &&
    base.unevaluatedProperties === undefined &&
    (base.additionalProperties === undefined || base.additionalProperties === true);
  if (openChoice) {
    for (const name of requiredCounts.keys()) {
      if (!Object.hasOwn(rootProperties, name) && !Object.hasOwn(mergedProperties, name)) {
        setOwnSchemaProperty(mergedProperties, name, {});
      }
    }
  }
  const required = Array.from(requiredCounts)
    .filter(([, count]) => count === variants.length)
    .map(([key]) => key);
  const { unevaluatedProperties, ...declared } = root;
  const projected = intersectToolSchemas(declared, {
    properties: mergedProperties,
    ...(required.length > 0 ? { required } : {}),
  });
  if (
    (varyingRequirements && !acceptsAnyObject) ||
    (acceptsAnyObject && flattenableVariantKey === "oneOf") ||
    (evaluatesNames &&
      (dynamic ||
        propertyAlternatives.size > 1 ||
        [...requiredCounts.keys()].some((key) => !propertyAlternatives.has(key)) ||
        flattenableVariantKey === "oneOf"))
  ) {
    if (
      !openChoice ||
      !retainConditionalAssertion(
        projected,
        { [flattenableVariantKey]: variants },
        unsupportedToolSchemaKeywords,
      )
    ) {
      const scope = { ...schemaRecord, properties: names(rootProperties) };
      Object.assign(projected, assertInSeparateScope(scope));
    }
  }
  if (unevaluatedProperties !== undefined && !dynamic) {
    projected.unevaluatedProperties = unevaluatedProperties;
  }
  return applyProviderCleaning(projected);
}
