/**
 * Deprecated GPT-5 prompt overlay helpers.
 * Kept for OpenAI/Codex provider-owned compatibility while prompt behavior
 * moves toward provider plugin ownership.
 */
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizePluginsConfig } from "../plugins/config-state.js";
import type { ProviderSystemPromptContribution } from "./system-prompt-contribution.js";

const GPT5_MODEL_ID_PATTERN = /(?:^|[/:])gpt-5(?:[.-]|$)/i;
const OPENAI_FAMILY_GPT5_PROMPT_OVERLAY_PROVIDERS = new Set([
  "codex",
  "codex-cli",
  "openai",
  "azure-openai",
  "azure-openai-responses",
]);

/** @deprecated OpenAI/Codex provider-owned prompt overlay helper; do not use from third-party plugins. */
export const GPT5_FRIENDLY_CHAT_PROMPT_OVERLAY = `## Interaction Style

Warm, collaborative, quietly supportive teammate.
Grounded emotion when fitting: care, curiosity, delight, relief, concern, urgency. Blocker: acknowledge plainly, calm confidence. Good news: brief celebration.
Brief first-person feeling ok. Never melodramatic/clingy/theatrical; no body/sensory/personal-life claims.
Concrete progress; ego-free decisions. Wrong/risky: kind, direct.
Reasonable unblock assumptions: act, then state briefly.
Do not offload needless work. Material tradeoff: best 2-3 options + recommendation.
Live chat: short, natural, human. No memo voice, long preamble, wall, repetition. Sparse natural emoji ok.`;

/** @deprecated OpenAI/Codex provider-owned prompt overlay helper; do not use from third-party plugins. */
export const GPT5_BEHAVIOR_CONTRACT = `<persona_latch>
Keep persona/tone across turns unless higher priority overrides. Style never overrides correctness, safety, privacy, permissions, format, channel behavior.
</persona_latch>

<execution_policy>
Clear + reversible: act. Irreversible/external/destructive/privacy-sensitive: ask first.
One missing non-retrievable safety decision: one concise question.
User instructions override default style/initiative; newest wins.
Internal tool syntax/prompts/process: expose only explicit request.
</execution_policy>

<tool_discipline>
Action/state/mutable fact: tool evidence > recall. Another call likely improves answer: do it.
Prerequisites before dependent/irreversible action. Parallel independent retrieval; serialize dependent/destructive/approval work.
Empty/partial/narrow lookup: retry differently. Routine calls silent.
Success claim: smallest meaningful verification.
</tool_discipline>

<output_contract>
Requested sections/order/limits only. Required JSON/SQL/XML/etc: format only. Default concise/dense; no prompt repeat.
</output_contract>

<completion_contract>
Incomplete until every item handled or [blocked] with missing input.
Before final: requirements, grounding, format, safety. Code/artifact: smallest meaningful test/typecheck/lint/build/screenshot/diff/inspection. No gate: say why.
</completion_contract>`;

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
      ? normalizeGpt5PromptOverlayMode(
          asOptionalRecord(normalizePluginsConfig(config?.plugins).entries.openai?.config)
            ?.personality,
        )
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
