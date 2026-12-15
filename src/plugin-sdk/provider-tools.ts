import { isDeepStrictEqual } from "node:util";
import {
  cleanSchemaForGemini,
  cleanSchemaForLlamacppGbnf,
  findLlamacppGbnfSchemaViolations,
  findOpenAIStrictSchemaViolations,
  GEMINI_UNSUPPORTED_SCHEMA_KEYWORDS,
  extractToolSchemaModelCompat,
  resolveGeminiUnsupportedSchemaKeywords,
  getPublishedRuntimeToolInputSchema,
  normalizeOpenAIStrictCompatSchema,
  inheritToolSchemaTruncation,
  SCHEMA_MAP_KEYS,
  SCHEMA_NESTED_KEYS,
  stripUnsupportedSchemaKeywords,
  truncateToolSchemaDepth,
  reportToolSchemaTruncation,
  wasToolSchemaTruncated,
} from "@openclaw/ai/internal/tool-schema";
import { isRecord as isSchemaRecord } from "@openclaw/normalization-core/record-coerce";
import type { TSchema } from "typebox";
import { memoizeFrozenPlainDataProjection } from "../shared/immutable-data.js";
import {
  mergeLiteralSchemas,
  readLiteralSchemaValues,
  schemaAnnotationsOnly,
} from "../shared/json-schema-literals.js";
import { mapArrayIfChanged } from "../shared/map-array-if-changed.js";
import type {
  AnyAgentTool,
  ProviderNormalizeToolSchemasContext,
  ProviderToolSchemaDiagnostic,
} from "./plugin-entry.js";

export {
  normalizeOpenAIStrictCompatSchema,
  cleanSchemaForGemini,
  cleanSchemaForLlamacppGbnf,
  findLlamacppGbnfSchemaViolations,
  findOpenAIStrictSchemaViolations,
  GEMINI_UNSUPPORTED_SCHEMA_KEYWORDS,
  SCHEMA_MAP_KEYS,
  SCHEMA_NESTED_KEYS,
  stripUnsupportedSchemaKeywords,
};

export function findUnsupportedSchemaKeywords(
  schema: unknown,
  path: string,
  unsupportedKeywords: ReadonlySet<string>,
): string[] {
  return inspectSchemaKeywords(truncateToolSchemaDepth(schema), path, unsupportedKeywords);
}

function inspectSchemaKeywords(
  schema: unknown,
  path: string,
  unsupportedKeywords: ReadonlySet<string>,
): string[] {
  if (!schema || typeof schema !== "object") {
    return [];
  }
  if (Array.isArray(schema)) {
    return schema.flatMap((item, index) =>
      inspectSchemaKeywords(item, `${path}[${index}]`, unsupportedKeywords),
    );
  }
  const record = schema as Record<string, unknown>;
  const violations: string[] = [];
  if (isSchemaRecord(record.properties)) {
    for (const [key, value] of Object.entries(record.properties)) {
      violations.push(
        ...inspectSchemaKeywords(value, `${path}.properties.${key}`, unsupportedKeywords),
      );
    }
  }
  for (const [key, value] of Object.entries(record)) {
    if (key === "properties") {
      continue;
    }
    if (unsupportedKeywords.has(key)) {
      violations.push(`${path}.${key}`);
    }
    if (SCHEMA_MAP_KEYS.has(key) && isSchemaRecord(value)) {
      for (const [name, child] of Object.entries(value)) {
        violations.push(
          ...inspectSchemaKeywords(child, `${path}.${key}.${name}`, unsupportedKeywords),
        );
      }
    } else if (SCHEMA_NESTED_KEYS.has(key)) {
      violations.push(...inspectSchemaKeywords(value, `${path}.${key}`, unsupportedKeywords));
    }
  }
  return violations;
}

function normalizeToolSchemasIfChanged(
  ctx: ProviderNormalizeToolSchemasContext,
  normalizeSchema: (schema: unknown, toolName?: string) => unknown,
): AnyAgentTool[] {
  return ctx.tools.map((tool) => {
    if (!tool.parameters || typeof tool.parameters !== "object") {
      return tool;
    }
    const bounded = truncateToolSchemaDepth(tool.parameters, tool.name);
    const parameters = inheritToolSchemaTruncation(bounded, normalizeSchema(bounded, tool.name));
    return parameters === tool.parameters
      ? tool
      : {
          ...tool,
          parameters: parameters as TSchema,
        };
  });
}

function inspectToolSchemas(
  ctx: ProviderNormalizeToolSchemasContext,
  inspect: (schema: unknown, path: string) => string[],
): ProviderToolSchemaDiagnostic[] {
  return ctx.tools.flatMap((tool, toolIndex) => {
    const violations = inspect(
      truncateToolSchemaDepth(tool.parameters, tool.name),
      `${tool.name}.parameters`,
    );
    return violations.length > 0 ? [{ toolName: tool.name, toolIndex, violations }] : [];
  });
}

export function normalizeGeminiToolSchemas(
  ctx: ProviderNormalizeToolSchemasContext,
): AnyAgentTool[] {
  const policy = extractToolSchemaModelCompat(ctx.model)?.geminiToolSchema;
  return normalizeToolSchemasIfChanged(ctx, (schema, name) =>
    cleanSchemaForGemini(schema, name, policy),
  );
}

export function inspectGeminiToolSchemas(
  ctx: ProviderNormalizeToolSchemasContext,
): ProviderToolSchemaDiagnostic[] {
  const unsupported = resolveGeminiUnsupportedSchemaKeywords(
    extractToolSchemaModelCompat(ctx.model)?.geminiToolSchema,
  );
  return inspectToolSchemas(ctx, (schema, path) =>
    inspectSchemaKeywords(schema, path, unsupported),
  );
}

export function normalizeLlamacppGbnfToolSchemas(
  ctx: ProviderNormalizeToolSchemasContext,
): AnyAgentTool[] {
  return normalizeToolSchemasIfChanged(ctx, cleanSchemaForLlamacppGbnf);
}

export function inspectLlamacppGbnfToolSchemas(
  ctx: ProviderNormalizeToolSchemasContext,
): ProviderToolSchemaDiagnostic[] {
  return inspectToolSchemas(ctx, findLlamacppGbnfSchemaViolations);
}

const normalizeOpenAIParameters = memoizeFrozenPlainDataProjection((schema: object) =>
  normalizeOpenAIStrictCompatSchema(schema),
);

export function normalizeOpenAIToolSchemas(
  ctx: ProviderNormalizeToolSchemasContext,
): AnyAgentTool[] {
  if (!shouldApplyOpenAIToolCompat(ctx)) {
    return ctx.tools;
  }
  return mapArrayIfChanged(ctx.tools, (tool) => {
    if (tool.parameters != null && typeof tool.parameters !== "object") {
      return tool;
    }
    const source = tool.parameters ?? {};
    const parameters = getPublishedRuntimeToolInputSchema(source)
      ? normalizeOpenAIStrictCompatSchema(source, tool.name)
      : normalizeOpenAIParameters(source);
    if (wasToolSchemaTruncated(parameters)) {
      reportToolSchemaTruncation(parameters, tool.name);
    }
    return parameters === tool.parameters ? tool : { ...tool, parameters };
  });
}

function shouldApplyOpenAIToolCompat(ctx: ProviderNormalizeToolSchemasContext): boolean {
  const provider = (ctx.model?.provider ?? ctx.provider ?? "").trim().toLowerCase();
  const api = (ctx.model?.api ?? ctx.modelApi ?? "").trim().toLowerCase();
  const baseUrl = (ctx.model?.baseUrl ?? "").trim().toLowerCase();

  if (provider === "openai") {
    if (api === "openai-responses") {
      return !baseUrl || isOpenAIResponsesBaseUrl(baseUrl);
    }
    return (
      api === "openai-chatgpt-responses" &&
      (!baseUrl || isOpenAIResponsesBaseUrl(baseUrl) || isOpenAICodexBaseUrl(baseUrl))
    );
  }
  return false;
}

function isOpenAIResponsesBaseUrl(baseUrl: string): boolean {
  return /^https:\/\/api\.openai\.com(?:\/v1)?(?:\/|$)/i.test(baseUrl);
}

function isOpenAICodexBaseUrl(baseUrl: string): boolean {
  return /^https:\/\/chatgpt\.com\/backend-api(?:\/|$)/i.test(baseUrl);
}

export function inspectOpenAIToolSchemas(
  ctx: ProviderNormalizeToolSchemasContext,
): ProviderToolSchemaDiagnostic[] {
  if (!shouldApplyOpenAIToolCompat(ctx)) {
    return [];
  }
  return [];
}

export const DEEPSEEK_UNSUPPORTED_SCHEMA_KEYWORDS = new Set(["anyOf", "oneOf"]);

function isNullSchemaVariant(schema: unknown): boolean {
  if (!isSchemaRecord(schema)) {
    return false;
  }
  return (
    schema.type === "null" ||
    (Array.isArray(schema.type) && schema.type.length === 1 && schema.type[0] === "null") ||
    schema.const === null ||
    (Array.isArray(schema.enum) && schema.enum.length === 1 && schema.enum[0] === null)
  );
}

function normalizeDeepSeekSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return mapArrayIfChanged(schema, normalizeDeepSeekSchema);
  }
  if (!schema || typeof schema !== "object") {
    return schema;
  }

  const record = schema as Record<string, unknown>;
  const unionKey = Array.isArray(record.anyOf)
    ? "anyOf"
    : Array.isArray(record.oneOf)
      ? "oneOf"
      : undefined;

  let changed = unionKey !== undefined;
  const normalized = Object.fromEntries(
    Object.entries(record)
      .filter(([key]) => key !== unionKey)
      .map(([key, value]) => {
        let next = value;
        if (SCHEMA_MAP_KEYS.has(key) && isSchemaRecord(value)) {
          const entries = Object.entries(value).map(
            ([name, child]) => [name, normalizeDeepSeekSchema(child)] as const,
          );
          if (entries.some(([name, child]) => child !== value[name])) {
            next = Object.fromEntries(entries);
          }
        } else if (SCHEMA_NESTED_KEYS.has(key)) {
          next = normalizeDeepSeekSchema(value);
        }
        changed ||= next !== value;
        return [key, next];
      }),
  );

  if (!unionKey) {
    return changed ? normalized : schema;
  }

  const variants = record[unionKey] as unknown[];
  const normalizedVariants = variants.map((entry) => normalizeDeepSeekSchema(entry));
  const nonNullVariants = normalizedVariants.filter((entry) => !isNullSchemaVariant(entry));
  const hasNullVariant =
    nonNullVariants.length < normalizedVariants.length ||
    nonNullVariants.some((entry) => {
      if (
        !isObjectSchemaVariant(entry) ||
        !Array.isArray(entry.type) ||
        !entry.type.includes("null")
      ) {
        return false;
      }
      const literals = readLiteralSchemaValues(entry);
      return literals === undefined || literals.includes(null);
    });

  if (nonNullVariants.length > 1 && nonNullVariants.every(isStringConstVariant)) {
    return {
      ...normalized,
      type: "string",
      enum: nonNullVariants.map((entry) => entry.const),
      ...(hasNullVariant ? { nullable: true } : {}),
    };
  }

  const mixed =
    nonNullVariants.length > 1
      ? mergeMixedStructuredSchemas(nonNullVariants, hasNullVariant)
      : undefined;
  if (mixed) {
    return { ...mixed, ...normalized };
  }

  const selected =
    nonNullVariants.length > 1 && nonNullVariants.every(isObjectSchemaVariant)
      ? (flattenObjectVariants(nonNullVariants) ?? nonNullVariants[0])
      : (nonNullVariants[0] ?? normalizedVariants[0]);
  if (!isSchemaRecord(selected)) {
    return normalized;
  }

  const nullableObject =
    hasNullVariant && nonNullVariants.length > 0 && nonNullVariants.every(isObjectSchemaVariant);
  let selectedSchema = selected;
  if (nullableObject) {
    selectedSchema = { ...selected, type: ["object", "null"] };
    const literals = readLiteralSchemaValues(selected);
    if (literals) {
      selectedSchema.enum = literals.includes(null) ? literals : [...literals, null];
      delete selectedSchema.const;
    }
  }
  const merged = {
    ...selectedSchema,
    ...normalized,
  };
  if (hasNullVariant && !nullableObject) {
    merged.nullable = true;
  }
  return merged;
}

const NUMBER_SCHEMA_KEYWORDS = new Set([
  "exclusiveMaximum",
  "exclusiveMinimum",
  "maximum",
  "minimum",
  "multipleOf",
]);

const TYPE_SCOPED_SCHEMA_KEYWORDS = new Map<string, ReadonlySet<string>>([
  ["array", new Set(["items", "maxItems", "minItems", "uniqueItems"])],
  ["boolean", new Set()],
  ["integer", NUMBER_SCHEMA_KEYWORDS],
  ["null", new Set()],
  ["number", NUMBER_SCHEMA_KEYWORDS],
  [
    "object",
    new Set([
      "additionalProperties",
      "maxProperties",
      "minProperties",
      "patternProperties",
      "properties",
      "required",
    ]),
  ],
  ["string", new Set(["format", "maxLength", "minLength", "pattern"])],
]);

function readTypeScopes(schema: Record<string, unknown>) {
  const declared = typeof schema.type === "string" ? [schema.type] : schema.type;
  if (!Array.isArray(declared)) {
    return undefined;
  }
  const types: string[] = [];
  const scopes = new Set<ReadonlySet<string>>();
  for (const type of schema.nullable === true ? [...declared, "null"] : declared) {
    const scope = typeof type === "string" ? TYPE_SCOPED_SCHEMA_KEYWORDS.get(type) : undefined;
    if (typeof type !== "string" || !scope) {
      return undefined;
    }
    types.push(type);
    scopes.add(scope);
  }
  return { types, scopes: [...scopes] };
}

function mergeMixedStructuredSchemas(
  schemas: unknown[],
  nullable = false,
): Record<string, unknown> | undefined {
  const types = new Set<string>();
  const keywordsByScope = new Map<ReadonlySet<string>, Record<string, unknown>>();
  for (const schema of schemas) {
    if (!isSchemaRecord(schema)) {
      return undefined;
    }
    const typed = readTypeScopes(schema);
    if (!typed) {
      return undefined;
    }
    const annotations = schemaAnnotationsOnly(schema);
    const unscoped = Object.keys(schema).some(
      (key) =>
        key !== "type" &&
        key !== "nullable" &&
        !Object.hasOwn(annotations, key) &&
        !typed.scopes.some((scope) => scope.has(key)),
    );
    if (unscoped) {
      return undefined;
    }
    for (const scope of typed.scopes) {
      const keywords = Object.fromEntries(Object.entries(schema).filter(([key]) => scope.has(key)));
      const previous = keywordsByScope.get(scope);
      const agrees = previous === undefined || isDeepStrictEqual(previous, keywords);
      keywordsByScope.set(scope, agrees ? keywords : {});
    }
    for (const type of typed.types) {
      types.add(type);
    }
  }
  const valueTypes = [...types].filter((type) => type !== "null");
  if (valueTypes.length < 2 || !valueTypes.some((type) => type === "object" || type === "array")) {
    return undefined;
  }
  if (nullable) {
    types.add("null");
  }
  const merged: Record<string, unknown> = {
    ...schemaAnnotationsOnly(schemas[0]),
    type: [...types],
  };
  for (const keywords of keywordsByScope.values()) {
    Object.assign(merged, keywords);
  }
  return merged;
}

function isStringConstVariant(entry: unknown): entry is { const: string } {
  return isSchemaRecord(entry) && typeof entry.const === "string";
}

function isObjectSchemaVariant(entry: unknown): entry is Record<string, unknown> {
  return (
    isSchemaRecord(entry) &&
    (entry.type === "object" ||
      (Array.isArray(entry.type) &&
        entry.type.includes("object") &&
        entry.type.every((type) => type === "object" || type === "null")))
  );
}

function flattenObjectVariants(
  variants: Record<string, unknown>[],
): Record<string, unknown> | undefined {
  // SAFETY: Object.create(null) is typed as any; every key written below is a schema keyword string.
  const properties: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let required: string[] | undefined;
  for (const variant of variants) {
    const variantProperties = variant.properties;
    if (!isSchemaRecord(variantProperties)) {
      return undefined;
    }
    for (const [key, value] of Object.entries(variantProperties)) {
      if (!Object.hasOwn(properties, key)) {
        properties[key] = value;
        continue;
      }
      const existing = properties[key];
      if (isDeepStrictEqual(existing, value)) {
        continue;
      }
      const pooled =
        isSchemaRecord(existing) && isSchemaRecord(value)
          ? mergeLiteralSchemas(existing, value)
          : undefined;
      const merged = pooled ?? mergeMixedStructuredSchemas([existing, value]);
      if (merged) {
        properties[key] = merged;
      }
    }
    const variantRequired = Array.isArray(variant.required)
      ? variant.required.filter((key): key is string => typeof key === "string")
      : [];
    required =
      required === undefined
        ? variantRequired
        : required.filter((key) => variantRequired.includes(key));
  }
  for (const key of Object.keys(properties)) {
    if (variants.some((variant) => acceptsUndeclaredKey(variant, key))) {
      properties[key] = schemaAnnotationsOnly(properties[key]);
    }
  }
  const flattened: Record<string, unknown> = { type: "object", properties };
  if (required && required.length > 0) {
    flattened.required = required;
  }
  return flattened;
}

function acceptsUndeclaredKey(variant: Record<string, unknown>, key: string): boolean {
  const declared = variant.properties;
  if (isSchemaRecord(declared) && Object.hasOwn(declared, key)) {
    return false;
  }
  if (variant.additionalProperties !== false) {
    return true;
  }
  const patternProperties = variant.patternProperties;
  if (!isSchemaRecord(patternProperties)) {
    return false;
  }
  return Object.keys(patternProperties).some((pattern) => {
    try {
      return new RegExp(pattern).test(key);
    } catch {
      return false;
    }
  });
}

export function normalizeDeepSeekToolSchemas(
  ctx: ProviderNormalizeToolSchemasContext,
): AnyAgentTool[] {
  return normalizeToolSchemasIfChanged(ctx, normalizeDeepSeekSchema);
}

export function inspectDeepSeekToolSchemas(
  ctx: ProviderNormalizeToolSchemasContext,
): ProviderToolSchemaDiagnostic[] {
  return inspectToolSchemas(ctx, (schema, path) =>
    inspectSchemaKeywords(schema, path, DEEPSEEK_UNSUPPORTED_SCHEMA_KEYWORDS),
  );
}

export type ProviderToolCompatFamily = "deepseek" | "gemini" | "llamacpp-gbnf" | "openai";

export function buildProviderToolCompatFamilyHooks(family: ProviderToolCompatFamily): {
  normalizeToolSchemas: (ctx: ProviderNormalizeToolSchemasContext) => AnyAgentTool[];
  inspectToolSchemas: (ctx: ProviderNormalizeToolSchemasContext) => ProviderToolSchemaDiagnostic[];
} {
  switch (family) {
    case "deepseek":
      return {
        normalizeToolSchemas: normalizeDeepSeekToolSchemas,
        inspectToolSchemas: inspectDeepSeekToolSchemas,
      };
    case "gemini":
      return {
        normalizeToolSchemas: normalizeGeminiToolSchemas,
        inspectToolSchemas: inspectGeminiToolSchemas,
      };
    case "llamacpp-gbnf":
      return {
        normalizeToolSchemas: normalizeLlamacppGbnfToolSchemas,
        inspectToolSchemas: inspectLlamacppGbnfToolSchemas,
      };
    case "openai":
      return {
        normalizeToolSchemas: normalizeOpenAIToolSchemas,
        inspectToolSchemas: inspectOpenAIToolSchemas,
      };
  }
  throw new Error("Unsupported provider tool compatibility family");
}
