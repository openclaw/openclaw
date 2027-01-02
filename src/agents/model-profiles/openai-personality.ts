import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import type { AgentProfileV2PromptSource } from "agentprofiles";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolvePluginConfigObject } from "../../plugins/config-state.js";
import { isGpt5ModelId } from "../model-selection-profile-classes.js";
import type { ProviderSystemPromptContribution } from "../system-prompt-contribution.js";
import { GPT5_MODEL_PROFILE } from "./gpt-5.generated.js";

const OPENAI_FAMILY_GPT5_PROMPT_OVERLAY_PROVIDERS = new Set([
  "codex",
  "codex-cli",
  "openai",
  "azure-openai",
  "azure-openai-responses",
]);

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
      ? normalizeGpt5PromptOverlayMode(resolvePluginConfigObject(config, "openai")?.personality)
      : undefined) ??
    normalizeGpt5PromptOverlayMode(legacyPluginConfig?.personality) ??
    "friendly"
  );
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

const { namespace, name } = GPT5_MODEL_PROFILE.metadata;
const personalityProfileId = `${namespace}/${name}`;

export function profileInteractionStyleEnabled(
  origin: string | undefined,
  config: OpenClawConfig | undefined,
  providerId: string | undefined,
): boolean {
  return (
    origin !== personalityProfileId ||
    resolveGpt5PromptOverlayMode(config, undefined, { providerId }) === "friendly"
  );
}
