import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderThinkingProfile,
} from "openclaw/plugin-sdk/plugin-entry";
import { normalizeProviderId } from "openclaw/plugin-sdk/provider-model-metadata";
import { resolveEffortThinkingProfile } from "openclaw/plugin-sdk/provider-thinking-runtime";

export type VllmQwenThinkingFormat = "chat-template" | "top-level";

const VLLM_BINARY_THINKING_PROFILE = {
  levels: [{ id: "off" }, { id: "low", label: "on" }],
  defaultLevel: "off",
} satisfies ProviderThinkingProfile;

export function resolveVllmEffortProfile(
  model: Pick<ProviderDefaultThinkingPolicyContext, "compat" | "thinkingLevelMap">,
): ProviderThinkingProfile | undefined {
  const { compat } = model;
  const efforts = compat?.supportedReasoningEfforts?.map((effort) => effort.trim()).filter(Boolean);
  if (compat?.supportsReasoningEffort === false || !efforts?.length) {
    return undefined;
  }
  const mappedLevels = Object.entries({
    ...model.thinkingLevelMap,
    ...compat?.reasoningEffortMap,
  })
    .filter(([, effort]) => effort != null && efforts.includes(effort.trim()))
    .map(([level]) => level.trim().toLowerCase());
  const profile = resolveEffortThinkingProfile([...efforts, ...mappedLevels]);
  return profile?.levels.some(({ id }) => id !== "off")
    ? { ...profile, defaultLevel: "off" }
    : undefined;
}

export function resolveVllmQwenThinkingFormatFromCompat(
  compat?: ProviderDefaultThinkingPolicyContext["compat"],
): VllmQwenThinkingFormat | undefined {
  switch (compat?.thinkingFormat) {
    case "qwen-chat-template":
      return "chat-template";
    case "qwen":
      return "top-level";
    default:
      return undefined;
  }
}

export function isVllmNemotronThinkingModel(modelId: string): boolean {
  // Underscores are word characters. Accept the catalog's precision suffixes
  // without rewriting a served ID or extending the exact profile binding.
  return /nemotron-3(?:[-_](?:nano|super|ultra))?(?:_fp[48])?\b/i.test(modelId);
}

export function resolveThinkingProfile(
  ctx: ProviderDefaultThinkingPolicyContext,
): ProviderThinkingProfile | null {
  if (normalizeProviderId(ctx.provider) !== "vllm" || ctx.reasoning === false) {
    return null;
  }
  const qwenFormat = resolveVllmQwenThinkingFormatFromCompat(ctx.compat);
  if (qwenFormat) {
    return resolveVllmEffortProfile(ctx) ?? VLLM_BINARY_THINKING_PROFILE;
  }
  if (ctx.reasoning === true && isVllmNemotronThinkingModel(ctx.modelId)) {
    // Only this exact route admits the authored default. Keep ordinary default
    // normalization so disabled or unsupported levels retain the existing fallback.
    const defaultLevel = ctx.modelProfileDefaultThinkingLevel;
    if (
      ctx.modelId !== "nemotron-3-super" ||
      ctx.api !== "openai-completions" ||
      ctx.compat?.thinkingFormat !== undefined ||
      defaultLevel === undefined
    ) {
      return VLLM_BINARY_THINKING_PROFILE;
    }
    const admitted = VLLM_BINARY_THINKING_PROFILE.levels.some(
      ({ id }) => id === defaultLevel && ctx.thinkingLevelMap?.[id] !== null,
    );
    return {
      ...VLLM_BINARY_THINKING_PROFILE,
      defaultLevel,
      ...(admitted ? { requestedDefaultLevel: defaultLevel } : {}),
    };
  }
  return null;
}
