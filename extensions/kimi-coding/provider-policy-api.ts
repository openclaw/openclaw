import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderThinkingProfile,
} from "openclaw/plugin-sdk/plugin-entry";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const MODELS = manifest.modelCatalog.providers.kimi.models;
const MODEL_ALIASES = Object.entries(manifest.modelIdNormalization.providers.kimi.aliases);
const KIMI_CODING_MODEL_ID = manifest.modelCatalog.providers.kimi.defaultModel;
const KIMI_CODING_HIGHSPEED_MODEL_ID = "kimi-for-coding-highspeed";
export const KIMI_CODING_ON = "low";

function withAliases(modelIds: Iterable<string>): Set<string> {
  const ids = new Set(modelIds);
  for (const [alias, modelId] of MODEL_ALIASES) {
    if (ids.has(modelId)) {
      ids.add(alias);
    }
  }
  return ids;
}

const KIMI_ENABLED_ONLY_MODEL_IDS = withAliases([
  ...MODELS.flatMap((row) =>
    row.thinkingLevelMap && "off" in row.thinkingLevelMap && row.thinkingLevelMap.off === null
      ? [row.id]
      : [],
  ),
  KIMI_CODING_HIGHSPEED_MODEL_ID,
]);
const KIMI_DISABLED_OVERRIDE_MODEL_IDS = withAliases([
  KIMI_CODING_MODEL_ID,
  KIMI_CODING_HIGHSPEED_MODEL_ID,
]);

export const KIMI_THINKING_EFFORTS = {
  minimal: "low",
  low: "low",
  medium: "high",
  high: "high",
  xhigh: "max",
  max: "max",
} as const;

const KIMI_THINKING_LEVELS = [
  { id: "off" },
  { id: "minimal" },
  { id: "low" },
  { id: "medium" },
  { id: "high" },
  { id: "adaptive" },
  { id: "xhigh" },
  { id: "max" },
] as const satisfies ProviderThinkingProfile["levels"];

const KIMI_EFFORT_DEFAULTS = new Map(
  MODELS.flatMap(({ id, compat }) => {
    if (!compat?.supportedReasoningEfforts) {
      return [];
    }
    const level = KIMI_THINKING_LEVELS.find((entry) => entry.id === compat.defaultThinkingLevel);
    return [[id, level?.id] as const];
  }),
);
for (const [alias, modelId] of MODEL_ALIASES) {
  if (KIMI_EFFORT_DEFAULTS.has(modelId)) {
    KIMI_EFFORT_DEFAULTS.set(alias, KIMI_EFFORT_DEFAULTS.get(modelId));
  }
}
KIMI_EFFORT_DEFAULTS.set("kimi-k3", "high");

export function isKimiEffortModelId(modelId: string): boolean {
  return KIMI_EFFORT_DEFAULTS.has(modelId.trim().toLowerCase());
}

export function resolveKimiEffortDefault(modelId: string) {
  return KIMI_EFFORT_DEFAULTS.get(modelId.trim().toLowerCase());
}

export function isKimiCodeEnabledOnlyModelId(modelId: string): boolean {
  return KIMI_ENABLED_ONLY_MODEL_IDS.has(modelId.trim().toLowerCase());
}

export function rejectsKimiDisabledThinking(modelId: string): boolean {
  return (
    isKimiCodeEnabledOnlyModelId(modelId) &&
    !KIMI_DISABLED_OVERRIDE_MODEL_IDS.has(modelId.trim().toLowerCase())
  );
}

export function resolveThinkingProfile(
  ctx: ProviderDefaultThinkingPolicyContext,
): ProviderThinkingProfile {
  const { modelId } = ctx;
  const normalized = modelId.trim().toLowerCase();
  if (KIMI_EFFORT_DEFAULTS.has(normalized)) {
    return {
      levels: isKimiCodeEnabledOnlyModelId(modelId)
        ? KIMI_THINKING_LEVELS.filter(({ id }) => id !== "off")
        : KIMI_THINKING_LEVELS,
      defaultLevel: normalized === "kimi-k3" ? "off" : KIMI_EFFORT_DEFAULTS.get(normalized),
      preserveWhenCatalogReasoningFalse: true,
    };
  }
  if (isKimiCodeEnabledOnlyModelId(modelId)) {
    const requested =
      modelId === KIMI_CODING_HIGHSPEED_MODEL_ID &&
      manifest.providers.includes(ctx.provider) &&
      ctx.agentRuntime === "openclaw" &&
      (ctx.api === "anthropic-messages" || ctx.api === "openai-completions") &&
      ctx.modelProfileId === "openclaw/kimi-coding" &&
      ctx.modelProfileDefaultThinkingLevel === KIMI_CODING_ON &&
      ctx.thinkingLevelMap?.[KIMI_CODING_ON] !== null;
    return {
      levels: [{ id: KIMI_CODING_ON, label: "on" }],
      defaultLevel: KIMI_CODING_ON,
      ...(requested ? { requestedDefaultLevel: ctx.modelProfileDefaultThinkingLevel } : {}),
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
