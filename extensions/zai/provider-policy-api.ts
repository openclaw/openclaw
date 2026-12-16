import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderThinkingProfile,
  ProviderWrapStreamFnContext,
} from "openclaw/plugin-sdk/plugin-entry";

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

const GLM_53_FLASH_MODEL_IDS = new Set(["glm-5.3-flash", "glm-5.3-flashx", "glm-5.3-flashx-legal"]);

export function resolveThinkingProfile(
  ctx: ProviderDefaultThinkingPolicyContext,
): ProviderThinkingProfile & { defaultLevel: ZaiThinkingLevel } {
  const version = resolveGlmReasoningEffortVersion(ctx.modelId);
  if (version === "5.3") {
    const requestedDefaultLevel =
      ctx.modelId.trim().toLowerCase() === "glm-5.3" ||
      // Flash variants have always used the first supported level when max
      // is excluded. A rejected max request would instead resolve to high.
      (GLM_53_FLASH_MODEL_IDS.has(ctx.modelId) &&
        !(ctx.modelProfileDefaultThinkingLevel === "max" && ctx.thinkingLevelMap?.max === null))
        ? ctx.modelProfileDefaultThinkingLevel
        : undefined;
    return {
      levels: [
        { id: "low", label: "low" },
        { id: "high", label: "high" },
        { id: "max", label: "max" },
      ],
      defaultLevel: "max",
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
      defaultLevel: "off",
      ...(requestedDefaultLevel !== undefined ? { requestedDefaultLevel } : {}),
    };
  }
  return {
    levels: [
      { id: "off", label: "off" },
      { id: "low", label: "on" },
    ],
    defaultLevel: "off",
  };
}
