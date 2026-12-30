import { supportsClaudeAdaptiveThinking } from "openclaw/plugin-sdk/claude-model-runtime";
import { buildManifestModelProviderConfig } from "openclaw/plugin-sdk/provider-model-metadata";
import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { normalizeOptionalLowercaseString } from "openclaw/plugin-sdk/string-coerce-runtime";
import manifest from "./openclaw.plugin.json" with { type: "json" };

type CopilotRuntimeApi = "anthropic-messages" | "openai-completions" | "openai-responses";
export const DEFAULT_COPILOT_MODEL = "github-copilot/claude-sonnet-5";

const COPILOT_CHAT_COMPLETIONS_COMPAT: ModelDefinitionConfig["compat"] = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsUsageInStreaming: false,
  maxTokensField: "max_tokens",
};
const manifestCatalog = manifest.modelCatalog.providers["github-copilot"];
const manifestModels = buildManifestModelProviderConfig({
  providerId: "github-copilot",
  catalog: manifestCatalog,
}).models;

const STATIC_MODEL_OVERRIDES = new Map<string, Partial<ModelDefinitionConfig>>([
  ...manifestModels.map((model) => [model.id, model] as const),
  [
    "claude-opus-4.6-1m",
    {
      name: "Claude Opus 4.6 (1M context)",
      family: "anthropic",
      api: "anthropic-messages",
      reasoning: true,
      contextWindow: 1_000_000,
      maxTokens: 64_000,
      thinkingLevelMap: { xhigh: null, max: null },
      compat: { supportedReasoningEfforts: ["low", "medium", "high"] },
    },
  ],
  [
    "claude-opus-4.7-1m-internal",
    {
      name: "Claude Opus 4.7 (1M context)",
      family: "anthropic",
      api: "anthropic-messages",
      reasoning: true,
      contextWindow: 1_000_000,
      maxTokens: 64_000,
      thinkingLevelMap: { xhigh: "xhigh", max: null },
      compat: { supportedReasoningEfforts: ["low", "medium", "high", "xhigh"] },
    },
  ],
]);

function isCopilotGeminiModelId(modelId: string): boolean {
  return /(?:^|[-_.])gemini(?:$|[-_.])/.test(modelId);
}

function isCopilotClaude45ModelId(modelId: string): boolean {
  return /^claude-(?:haiku|opus|sonnet)-4[.-]5(?:$|[-.])/.test(modelId);
}

export function resolveCopilotTransportApi(modelId: string): CopilotRuntimeApi {
  const normalized = normalizeOptionalLowercaseString(modelId) ?? "";
  if (normalized.includes("claude")) {
    return "anthropic-messages";
  }
  if (isCopilotGeminiModelId(normalized)) {
    return "openai-completions";
  }
  return "openai-responses";
}

export function resolveCopilotModelCompat(
  modelId: string,
  api?: CopilotRuntimeApi,
): ModelDefinitionConfig["compat"] | undefined {
  const normalized = normalizeOptionalLowercaseString(modelId) ?? "";
  const runtimeApi = api ?? resolveCopilotTransportApi(normalized);
  if (runtimeApi === "openai-completions") {
    return { ...COPILOT_CHAT_COMPLETIONS_COMPAT };
  }
  if (runtimeApi === "anthropic-messages" && isCopilotClaude45ModelId(normalized)) {
    return { supportsEagerToolInputStreaming: false };
  }
  return undefined;
}

export function resolveCopilotThinkingLevelMap(
  modelId: string,
  compat?: {
    supportsReasoningEffort?: boolean;
    supportedReasoningEfforts?: readonly string[] | null;
  } | null,
  api?: string | null,
  params?: Record<string, unknown>,
): ModelDefinitionConfig["thinkingLevelMap"] | undefined {
  const normalizedModelId = normalizeOptionalLowercaseString(modelId) ?? "";
  const runtimeApi = api ?? resolveCopilotTransportApi(normalizedModelId);
  const staticCompat = resolveStaticCopilotModelOverride(normalizedModelId)?.compat;
  const efforts =
    compat?.supportsReasoningEffort === false
      ? []
      : (compat?.supportedReasoningEfforts ?? staticCompat?.supportedReasoningEfforts);
  if (!Array.isArray(efforts)) {
    return undefined;
  }
  const supported = new Set(efforts.map(normalizeOptionalLowercaseString));
  const supportsEffort =
    runtimeApi !== "anthropic-messages" ||
    supportsClaudeAdaptiveThinking({ id: normalizedModelId, params });
  return {
    ...(runtimeApi === "openai-responses" && !supported.has("minimal") && supported.has("low")
      ? { minimal: "low" }
      : {}),
    xhigh: supportsEffort && supported.has("xhigh") ? "xhigh" : null,
    max:
      supportsEffort && runtimeApi !== "openai-completions" && supported.has("max") ? "max" : null,
  };
}

export function resolveStaticCopilotModelOverride(
  modelId: string,
): Partial<ModelDefinitionConfig> | undefined {
  return STATIC_MODEL_OVERRIDES.get(normalizeOptionalLowercaseString(modelId) ?? "");
}
