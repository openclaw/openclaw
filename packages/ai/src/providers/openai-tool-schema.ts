import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import {
  prepareToolParameterSchemaNormalizer,
  type ToolSchemaModelCompat,
} from "./agent-tools-parameter-schema.js";

export { findOpenAIStrictSchemaViolations } from "./openai-tool-schema-compat.js";

type ToolSchemaCompatInput = {
  toolSchemaProfile?: unknown;
  unsupportedToolSchemaKeywords?: unknown;
  omitEmptyArrayItems?: unknown;
};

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

const normalizeOpenAIParameters = prepareToolParameterSchemaNormalizer(undefined, "openai");

export function prepareOpenAIToolParameterNormalizer(
  modelCompat?: ToolSchemaCompatInput | null,
  mode: "direct" | "managed" = "managed",
) {
  const compat = resolveToolSchemaModelCompat(modelCompat);
  // Direct clients supply their own schemas. Only a declared projection opts them
  // into the managed normalizer, including for controls added after tool discovery.
  if (mode === "direct" && !compat?.toolSchemaProfile) {
    return <T>(schema: T) => schema;
  }
  const normalize = compat
    ? prepareToolParameterSchemaNormalizer({ modelCompat: compat }, "openai")
    : normalizeOpenAIParameters;
  return <T>(schema: T): T => normalize(schema ?? {}) as T;
}

export function resolveOpenAIStrictToolSetting(compat: {
  supportsStrictMode?: boolean;
}): false | undefined {
  return compat.supportsStrictMode === true ? false : undefined;
}
