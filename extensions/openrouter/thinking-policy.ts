import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderModelProfileClassesContext,
  ProviderThinkingProfile,
} from "openclaw/plugin-sdk/plugin-entry";
import { resolveEffortThinkingProfile } from "openclaw/plugin-sdk/provider-thinking-runtime";
import { OPENROUTER_DEEPSEEK_V4_DEFAULT_THINKING_LEVEL } from "./model-profiles/deepseek-v4.generated.js";
import { isOpenRouterDeepSeekV4ModelId } from "./models.js";
import { isOpenRouterCatalogRoute } from "./provider-defaults.js";

export function resolveModelProfileClasses(
  ctx: ProviderModelProfileClassesContext,
): readonly string[] | undefined {
  if (
    ctx.provider !== "openrouter" ||
    ctx.classes.includes("openclaw:gpt-5-prompt") ||
    !isOpenRouterDeepSeekV4ModelId(ctx.modelId)
  ) {
    return undefined;
  }
  const classId = "openclaw:openrouter-deepseek-v4";
  return ctx.classes.includes(classId) ? ctx.classes : [...ctx.classes, classId];
}

const OPENROUTER_DEEPSEEK_V4_THINKING_PROFILE = {
  levels: (["off", "minimal", "low", "medium", "high", "xhigh"] as const).map((id) => ({ id })),
  defaultLevel: OPENROUTER_DEEPSEEK_V4_DEFAULT_THINKING_LEVEL,
} satisfies ProviderThinkingProfile;

export function resolveOpenRouterThinkingProfile(
  modelId: string,
  context?: ProviderDefaultThinkingPolicyContext,
): ProviderThinkingProfile | undefined {
  if (
    context?.compat?.supportsReasoningEffort === false ||
    context?.compat?.supportedReasoningEfforts?.length === 0
  ) {
    return {
      levels:
        context?.thinkingLevelMap?.off === null
          ? [{ id: "low", label: "always on" }]
          : [{ id: "off" }, { id: "low", label: "on" }],
    };
  }
  const profile = resolveEffortThinkingProfile(context?.compat?.supportedReasoningEfforts);
  if (profile) {
    const levels = profile.levels.filter(
      (level) => level.id !== "off" || context?.thinkingLevelMap?.off !== null,
    );
    return {
      levels,
      ...(levels.some((level) => level.id === profile.defaultLevel)
        ? { defaultLevel: profile.defaultLevel }
        : {}),
    };
  }
  if (!isOpenRouterDeepSeekV4ModelId(modelId)) {
    return undefined;
  }
  const requestedDefaultLevel = context?.modelProfileDefaultThinkingLevel;
  if (
    context?.provider !== "openrouter" ||
    context.agentRuntime !== "openclaw" ||
    context.api == null ||
    !isOpenRouterCatalogRoute(context) ||
    context.reasoning === false ||
    requestedDefaultLevel === undefined ||
    (requestedDefaultLevel !== "adaptive" &&
      context.thinkingLevelMap?.[requestedDefaultLevel] === null)
  ) {
    return OPENROUTER_DEEPSEEK_V4_THINKING_PROFILE;
  }
  return { ...OPENROUTER_DEEPSEEK_V4_THINKING_PROFILE, requestedDefaultLevel };
}
