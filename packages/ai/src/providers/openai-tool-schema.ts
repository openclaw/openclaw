import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import {
  normalizeToolParameterSchema,
  shouldOmitEmptyArrayItems,
  type ToolSchemaModelCompat,
} from "./agent-tools-parameter-schema.js";
import type { OpenAIToolProjection } from "./openai-tool-projection.js";
import { findOpenAIStrictSchemaViolations } from "./openai-tool-schema-compat.js";
import { getPublishedRuntimeToolInputSchema } from "./tool-schema-json-projection.js";
import { createToolSchemaNormalizationCache } from "./tool-schema-normalization-cache.js";
import { normalizeToolSchema } from "./tool-schema-normalization.js";

export { findOpenAIStrictSchemaViolations } from "./openai-tool-schema-compat.js";

type ToolSchemaCompatInput = {
  toolSchemaProfile?: unknown;
  unsupportedToolSchemaKeywords?: unknown;
  omitEmptyArrayItems?: unknown;
};

const strictOpenAISchemaCache = createToolSchemaNormalizationCache<unknown>();
const publishedStrictCompatibility = new WeakMap<object, boolean>();

function resolveToolSchemaModelCompat(
  compat: ToolSchemaCompatInput | null | undefined,
): ToolSchemaModelCompat | undefined {
  if (!compat) {
    return undefined;
  }
  const profile = normalizeOptionalLowercaseString(compat.toolSchemaProfile);
  const toolSchemaProfile = profile === "llamacpp" || profile === "gemini" ? profile : undefined;
  const unsupportedToolSchemaKeywords = filterStringEntries(compat.unsupportedToolSchemaKeywords);
  if (
    !toolSchemaProfile &&
    unsupportedToolSchemaKeywords.length === 0 &&
    compat.omitEmptyArrayItems !== true
  ) {
    return undefined;
  }
  return {
    toolSchemaProfile,
    ...(unsupportedToolSchemaKeywords.length > 0 ? { unsupportedToolSchemaKeywords } : {}),
    ...(compat.omitEmptyArrayItems === true ? { omitEmptyArrayItems: true } : {}),
  };
}

/** Normalizes a tool parameter schema into the OpenAI strict JSON-schema subset. */
export function normalizeStrictOpenAIJsonSchema(
  schema: unknown,
  modelCompat?: ToolSchemaCompatInput | null,
): unknown {
  const schemaInput = schema ?? {};
  const cacheable = typeof schemaInput === "object";
  const cacheCompat = cacheable ? resolveToolSchemaModelCompat(modelCompat) : undefined;
  const cacheKey = cacheable
    ? JSON.stringify([
        [...(cacheCompat?.unsupportedToolSchemaKeywords ?? [])].toSorted(),
        cacheCompat?.toolSchemaProfile,
        shouldOmitEmptyArrayItems(cacheCompat),
      ])
    : "";
  if (cacheable) {
    const cached = strictOpenAISchemaCache.get(schemaInput, cacheKey);
    if (cached !== undefined) {
      return cached;
    }
  }
  const normalized = normalizeToolSchema(
    normalizeToolParameterSchema(schemaInput, {
      modelCompat: resolveToolSchemaModelCompat(modelCompat),
    }),
    "strict",
  );
  // Preserve object identity per input and compatibility key.
  return cacheable
    ? strictOpenAISchemaCache.remember(schemaInput, cacheKey, normalized)
    : normalized;
}

/** Normalizes tool parameters using strict OpenAI rules only when strict mode is active. */
export function normalizeOpenAIStrictToolParameters<T>(
  schema: T,
  strict: boolean,
  modelCompat?: ToolSchemaCompatInput | null,
  mode: "direct" | "managed" = "managed",
): T {
  const toolSchemaCompat = resolveToolSchemaModelCompat(modelCompat);
  if (mode === "direct" && !toolSchemaCompat?.toolSchemaProfile) {
    return schema;
  }
  if (!strict) {
    return normalizeToolParameterSchema(schema ?? {}, { modelCompat: toolSchemaCompat }) as T;
  }
  return normalizeStrictOpenAIJsonSchema(schema, toolSchemaCompat) as T;
}

/** Returns whether a schema already satisfies OpenAI strict tool-schema constraints. */
export function isStrictOpenAIJsonSchemaCompatible(schema: unknown): boolean {
  const published = getPublishedRuntimeToolInputSchema(schema);
  const publishedSchema = published?.projection.schema;
  const source =
    publishedSchema && typeof publishedSchema === "object" ? publishedSchema : undefined;
  const cached = source ? publishedStrictCompatibility.get(source) : undefined;
  if (cached !== undefined) {
    return cached;
  }
  const compatible =
    findOpenAIStrictSchemaViolations(normalizeStrictOpenAIJsonSchema(schema), "parameters")
      .length === 0;
  if (source) {
    publishedStrictCompatibility.set(source, compatible);
  }
  return compatible;
}

/** Returns strict-schema diagnostics for an already materialized OpenAI tool projection. */
export function findOpenAIStrictToolProjectionDiagnostics(projection: OpenAIToolProjection): {
  toolIndex: number;
  toolName?: string;
  violations: string[];
}[] {
  return [
    ...projection.diagnostics.map((diagnostic) => ({
      toolIndex: diagnostic.toolIndex,
      ...(diagnostic.toolName ? { toolName: diagnostic.toolName } : {}),
      violations: [...diagnostic.violations],
    })),
    ...projection.tools.flatMap((tool) => {
      const violations = findOpenAIStrictSchemaViolations(
        normalizeStrictOpenAIJsonSchema(tool.parameters),
        `${tool.name}.parameters`,
      );
      return violations.length > 0
        ? [{ toolIndex: tool.toolIndex, toolName: tool.name, violations }]
        : [];
    }),
  ];
}

/** Resolves strict mode for the projected tools that will be emitted in the request payload. */
export function resolveOpenAIProjectedToolsStrictToolFlag(
  projection: OpenAIToolProjection,
  strict: boolean | null | undefined,
): boolean | undefined {
  if (strict !== true) {
    return strict === false ? false : undefined;
  }
  return projection.tools.every((tool) => isStrictOpenAIJsonSchemaCompatible(tool.parameters));
}
