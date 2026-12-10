import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
/**
 * Deprecated GPT-5 prompt overlay helpers.
 * Kept for OpenAI/Codex provider-owned compatibility while prompt behavior
 * moves toward provider plugin ownership.
 */
import type { AgentProfileV2PromptSource } from "agentprofiles";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { GPT5_MODEL_PROFILE } from "./model-profiles/gpt-5.generated.js";
import type { ProviderSystemPromptContribution } from "./system-prompt-contribution.js";

const GPT5_MODEL_ID_PATTERN = /(?:^|[/:])gpt-5(?:[.-]|$)/i;
const OPENAI_FAMILY_GPT5_PROMPT_OVERLAY_PROVIDERS = new Set([
  "codex",
  "codex-cli",
  "openai",
  "azure-openai",
  "azure-openai-responses",
]);

// The generated built-in profile is validated by its generator. Keep the shipped SDK
// constants as views of that one source without loading the profile resolver at import time.
function readBuiltinPromptText(source: AgentProfileV2PromptSource | null | undefined): string {
  if (!source || typeof source.text !== "string") {
    throw new Error("The built-in GPT-5 profile requires inline prompt text.");
  }
  return source.text;
}

/** @deprecated OpenAI/Codex provider-owned prompt overlay helper; do not use from third-party plugins. */
export const GPT5_FRIENDLY_CHAT_PROMPT_OVERLAY = readBuiltinPromptText(
  GPT5_MODEL_PROFILE.spec.common?.behavior?.chat?.prompt?.sectionReplacements?.interaction_style,
);

/** @deprecated OpenAI/Codex provider-owned prompt overlay helper; do not use from third-party plugins. */
export const GPT5_BEHAVIOR_CONTRACT = readBuiltinPromptText(
  GPT5_MODEL_PROFILE.spec.common?.behavior?.chat?.prompt?.instructions,
);

/** @deprecated OpenAI/Codex provider-owned prompt overlay helper; do not use from third-party plugins. */
export type Gpt5PromptOverlayMode = "friendly" | "off";

/** @deprecated OpenAI/Codex provider-owned prompt overlay helper; do not use from third-party plugins. */
export function normalizeGpt5PromptOverlayMode(value: unknown): Gpt5PromptOverlayMode | undefined {
  const normalized = normalizeOptionalLowercaseString(value);
  if (normalized === "off") {
    return "off";
  }
  if (normalized === "friendly" || normalized === "on") {
    return "friendly";
  }
  return undefined;
}

/** @deprecated OpenAI/Codex provider-owned prompt overlay helper; do not use from third-party plugins. */
export function resolveGpt5PromptOverlayMode(
  config?: OpenClawConfig,
  legacyPluginConfig?: Record<string, unknown>,
  params?: { providerId?: string },
): Gpt5PromptOverlayMode {
  const providerId = normalizeOptionalLowercaseString(params?.providerId);
  const canUseOpenAiPluginFallback =
    !providerId || OPENAI_FAMILY_GPT5_PROMPT_OVERLAY_PROVIDERS.has(providerId);
  return (
    (canUseOpenAiPluginFallback
      ? normalizeGpt5PromptOverlayMode(config?.plugins?.entries?.openai?.config?.personality)
      : undefined) ??
    normalizeGpt5PromptOverlayMode(legacyPluginConfig?.personality) ??
    "friendly"
  );
}

/** @deprecated OpenAI/Codex provider-owned prompt overlay helper; do not use from third-party plugins. */
export function isGpt5ModelId(modelId?: string): boolean {
  const normalized = normalizeOptionalLowercaseString(modelId);
  return normalized ? GPT5_MODEL_ID_PATTERN.test(normalized) : false;
}

/** @deprecated OpenAI/Codex provider-owned prompt overlay helper; do not use from third-party plugins. */
export function resolveGpt5SystemPromptContribution(params: {
  config?: OpenClawConfig;
  providerId?: string;
  modelId?: string;
  legacyPluginConfig?: Record<string, unknown>;
  enabled?: boolean;
  trigger?: "cron" | "event" | "heartbeat" | "manual" | "memory" | "overflow" | "user";
}): ProviderSystemPromptContribution | undefined {
  if (params.enabled === false || !isGpt5ModelId(params.modelId)) {
    return undefined;
  }
  const mode = resolveGpt5PromptOverlayMode(params.config, params.legacyPluginConfig, {
    providerId: params.providerId,
  });
  return {
    stablePrefix: GPT5_BEHAVIOR_CONTRACT,
    sectionOverrides:
      mode === "friendly" ? { interaction_style: GPT5_FRIENDLY_CHAT_PROMPT_OVERLAY } : {},
  };
}
