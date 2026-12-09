import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import {
  normalizeToolParameterSchema,
  prepareToolParameterSchemaNormalizer,
  type ToolSchemaModelCompat,
} from "./agent-tools-parameter-schema.js";

export { findOpenAIStrictSchemaViolations } from "./openai-tool-schema-compat.js";

type ToolSchemaCompatInput = {
  unsupportedToolSchemaKeywords?: unknown;
  omitEmptyArrayItems?: unknown;
};

function resolveToolSchemaModelCompat(
  compat: ToolSchemaCompatInput | null | undefined,
): ToolSchemaModelCompat | undefined {
  if (!compat) {
    return undefined;
  }
  const unsupportedToolSchemaKeywords = filterStringEntries(compat.unsupportedToolSchemaKeywords);
  if (unsupportedToolSchemaKeywords.length === 0 && compat.omitEmptyArrayItems !== true) {
    return undefined;
  }
  return {
    ...(unsupportedToolSchemaKeywords.length > 0 ? { unsupportedToolSchemaKeywords } : {}),
    ...(compat.omitEmptyArrayItems === true ? { omitEmptyArrayItems: true } : {}),
  };
}

export function prepareOpenAIToolParameterNormalizer(modelCompat?: ToolSchemaCompatInput | null) {
  const compat = resolveToolSchemaModelCompat(modelCompat);
  const normalize = compat
    ? prepareToolParameterSchemaNormalizer({ modelCompat: compat })
    : normalizeToolParameterSchema;
  return <T>(schema: T): T => normalize(schema ?? {}) as T;
}

/**
 * Strict field for one OpenAI-protocol route, from the resolved model compat only. A route
 * that accepts the field gets explicit `strict: false` on every tool: OpenAI Responses treats
 * an omitted field as strict, and strict tools measured slower with no gain. Other routes omit
 * it. A provider plugin that wants strict tools sets them in its own payload hook.
 */
export function resolveOpenAIStrictToolSetting(compat: {
  supportsStrictMode?: boolean;
}): false | undefined {
  return compat.supportsStrictMode === true ? false : undefined;
}
