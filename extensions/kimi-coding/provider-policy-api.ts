import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderThinkingProfile,
} from "openclaw/plugin-sdk/plugin-entry";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const MODELS = manifest.modelCatalog.providers.kimi.models;
const KIMI_CODING_MODELS = new Set(["kimi-for-coding", "kimi-for-coding-highspeed"]);
export const KIMI_CODING_ON = "low";
const KIMI_CODE_ENABLED_ONLY_MODEL_IDS = new Set([
  ...MODELS.flatMap((row) =>
    row.thinkingLevelMap && "off" in row.thinkingLevelMap && row.thinkingLevelMap.off === null
      ? [row.id]
      : [],
  ),
  ...KIMI_CODING_MODELS,
  "kimi-code",
  "k2p5",
]);

export const KIMI_K3_THINKING_EFFORTS = {
  minimal: "low",
  low: "low",
  medium: "high",
  high: "high",
  xhigh: "max",
  max: "max",
} as const;

const KIMI_K3_THINKING_LEVELS = [
  { id: "off" },
  { id: "minimal" },
  { id: "low" },
  { id: "medium" },
  { id: "high" },
  { id: "adaptive" },
  { id: "xhigh" },
  { id: "max" },
] as const satisfies ProviderThinkingProfile["levels"];

const KIMI_K3_ANTHROPIC_DEFAULTS = new Map(
  MODELS.flatMap(({ id, compat }) => {
    if (!compat?.supportedReasoningEfforts) {
      return [];
    }
    const level = KIMI_K3_THINKING_LEVELS.find((entry) => entry.id === compat.defaultThinkingLevel);
    return [[id, level?.id] as const];
  }),
);
const K3_MODEL_ID = manifest.modelIdNormalization.providers.kimi.aliases["k3[1m]"];
KIMI_K3_ANTHROPIC_DEFAULTS.set("k3[1m]", KIMI_K3_ANTHROPIC_DEFAULTS.get(K3_MODEL_ID));
KIMI_K3_ANTHROPIC_DEFAULTS.set("kimi-k3", "high");

export function isKimiK3ModelId(modelId: string): boolean {
  return KIMI_K3_ANTHROPIC_DEFAULTS.has(modelId.trim().toLowerCase());
}

export function resolveKimiK3AnthropicDefault(modelId: string) {
  return KIMI_K3_ANTHROPIC_DEFAULTS.get(modelId.trim().toLowerCase());
}

export function isKimiCodeEnabledOnlyModelId(modelId: string): boolean {
  return KIMI_CODE_ENABLED_ONLY_MODEL_IDS.has(modelId.trim().toLowerCase());
}

export function resolveThinkingProfile(
  ctx: ProviderDefaultThinkingPolicyContext,
): ProviderThinkingProfile {
  const { modelId } = ctx;
  const normalized = modelId.trim().toLowerCase();
  if (KIMI_K3_ANTHROPIC_DEFAULTS.has(normalized)) {
    return {
      levels: isKimiCodeEnabledOnlyModelId(modelId)
        ? KIMI_K3_THINKING_LEVELS.filter(({ id }) => id !== "off")
        : KIMI_K3_THINKING_LEVELS,
      defaultLevel: normalized === "kimi-k3" ? "off" : KIMI_K3_ANTHROPIC_DEFAULTS.get(normalized),
      preserveWhenCatalogReasoningFalse: true,
    };
  }
  if (isKimiCodeEnabledOnlyModelId(modelId)) {
    // K2 only supports on. Attribute an accepted preference to the exact
    // coding rows without turning a legacy ID or unsupported level into a request.
    const requested =
      KIMI_CODING_MODELS.has(modelId) &&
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
