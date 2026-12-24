import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderThinkingProfile,
  ProviderWrapStreamFnContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { ZAI_GLM_52_DEFAULT_THINKING_LEVELS } from "./model-profiles/glm-5-2.generated.js";
import { ZAI_GLM_53_DEFAULT_THINKING_LEVELS } from "./model-profiles/glm-5-3.generated.js";
import { ZAI_GLM_BINARY_DEFAULT_THINKING_LEVELS } from "./model-profiles/glm-binary.generated.js";

type ZaiReasoningEffort = "low" | "high" | "max";
type ZaiThinkingLevel = NonNullable<ProviderWrapStreamFnContext["thinkingLevel"]>;

const ZAI_REASONING_EFFORT_MAPS: Record<
  "5.2" | "5.3",
  Partial<Record<ZaiThinkingLevel, ZaiReasoningEffort>>
> = {
  "5.2": { low: "high", medium: "high", high: "high", adaptive: "high", xhigh: "max", max: "max" },
  "5.3": {
    off: "low",
    minimal: "low",
    low: "low",
    medium: "high",
    high: "high",
    xhigh: "max",
    adaptive: "max",
    max: "max",
  },
};

function resolveGlmReasoningEffortVersion(modelId: string): "5.2" | "5.3" | undefined {
  const normalized = modelId.trim().toLowerCase();
  if (normalized.startsWith("glm-5.3")) {
    return "5.3";
  }
  return normalized.startsWith("glm-5.2") ? "5.2" : undefined;
}

export function resolveZaiReasoningEffort(
  modelId: string,
  thinkingLevel: ProviderWrapStreamFnContext["thinkingLevel"],
): ZaiReasoningEffort | undefined {
  const version = resolveGlmReasoningEffortVersion(modelId);
  return version && thinkingLevel ? ZAI_REASONING_EFFORT_MAPS[version][thinkingLevel] : undefined;
}

export function zaiReasoningEffortTiers(modelId: string): ZaiReasoningEffort[] {
  return resolveGlmReasoningEffortVersion(modelId) === "5.3"
    ? ["low", "high", "max"]
    : ["high", "max"];
}

export function resolveThinkingProfile(
  ctx: ProviderDefaultThinkingPolicyContext,
): ProviderThinkingProfile & { defaultLevel: ZaiThinkingLevel } {
  const version = resolveGlmReasoningEffortVersion(ctx.modelId);
  if (version === "5.3") {
    const profileLevel = ZAI_GLM_53_DEFAULT_THINKING_LEVELS.get(ctx.modelId);
    const requestedDefaultLevel =
      ctx.modelId.trim().toLowerCase() === "glm-5.3" ||
      // Flash variants have always used the first supported level when max
      // is excluded. A rejected max request would instead resolve to high.
      (profileLevel !== undefined &&
        !(ctx.modelProfileDefaultThinkingLevel === "max" && ctx.thinkingLevelMap?.max === null))
        ? ctx.modelProfileDefaultThinkingLevel
        : undefined;
    return {
      levels: [
        { id: "low", label: "low" },
        { id: "high", label: "high" },
        { id: "max", label: "max" },
      ],
      // The transport also serves unregistered previews in this family.
      defaultLevel: profileLevel ?? "max",
      ...(requestedDefaultLevel !== undefined ? { requestedDefaultLevel } : {}),
    };
  }
  if (version === "5.2") {
    const requestedDefaultLevel =
      ctx.modelId.trim().toLowerCase() === "glm-5.2"
        ? ctx.modelProfileDefaultThinkingLevel
        : undefined;
    return {
      levels: [
        { id: "off", label: "off" },
        { id: "low", label: "low" },
        { id: "high", label: "high" },
        { id: "max", label: "max" },
      ],
      defaultLevel: ZAI_GLM_52_DEFAULT_THINKING_LEVELS.get(ctx.modelId) ?? "off",
      ...(requestedDefaultLevel !== undefined ? { requestedDefaultLevel } : {}),
    };
  }
  const profileLevel =
    ctx.provider === "zai" ? ZAI_GLM_BINARY_DEFAULT_THINKING_LEVELS.get(ctx.modelId) : undefined;
  const requested = ctx.modelProfileDefaultThinkingLevel;
  // Unsupported requests change fallback selection. Keep the binary offer when the row excludes a level.
  const canRequest =
    profileLevel !== undefined &&
    (requested === "off" || requested === "low") &&
    ctx.thinkingLevelMap?.[requested] !== null;
  return {
    levels: [
      { id: "off", label: "off" },
      { id: "low", label: "on" },
    ],
    defaultLevel: profileLevel ?? "off",
    ...(canRequest ? { requestedDefaultLevel: requested } : {}),
  };
}
