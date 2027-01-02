import inheritedProfiles from "./model-profile-routes.json" with { type: "json" };
import manifest from "./openclaw.plugin.json" with { type: "json" };

export const OPENAI_DEFAULT_RUNTIME_CONTEXT_TOKENS = 272_000;
export const OPENAI_CODEX_GPT_61_SOL_CONTEXT_TOKENS = 500_000;

export const OPENAI_CHAT_LATEST_MODEL_ID = "chat-latest";
export const OPENAI_DAYBREAK_MODEL_IDS = [
  "gpt-daybreak-blue-latest",
  "gpt-daybreak-red-latest",
] as const;
export const OPENAI_GPT_6_ASTRA_MODEL_ID = "gpt-6-astra";
export const OPENAI_GPT_61_SOL_MODEL_ID = "gpt-6.1-sol";
export const OPENAI_GPT_62_CYBER_MODEL_ID = "gpt-6.2-cyber";
export const OPENAI_GPT_6_MODEL_IDS = manifest.modelCatalog.providers.openai.models
  .map(({ id }) => id)
  .filter((id) => /^gpt-6(?:\.\d+)?-/.test(id));
export const OPENAI_GPT_6_ASTRA_MODEL_IDS = OPENAI_GPT_6_MODEL_IDS.filter((id) =>
  id.endsWith("-astra"),
);
export const OPENAI_GPT_56_MODEL_ID = "gpt-5.6";
export const OPENAI_GPT_56_SOL_MODEL_ID = "gpt-5.6-sol";
export const OPENAI_GPT_56_TERRA_MODEL_ID = "gpt-5.6-terra";
export const OPENAI_GPT_56_LUNA_MODEL_ID = "gpt-5.6-luna";

type InheritedProfileRouteData = {
  nameSuffix: string;
  parentName: string;
  wireModelIds?: string;
};

function inheritedProfileRoute(
  { nameSuffix, parentName }: InheritedProfileRouteData,
  catalogModelIds: readonly string[],
) {
  const profileName = `openai-gpt-${nameSuffix}` as const;
  return {
    profileName,
    parentProfileId: `openclaw/${parentName}`,
    classId: `openclaw:${profileName}`,
    catalogModelIds,
  } as const;
}

const routeData: Record<keyof typeof inheritedProfiles, InheritedProfileRouteData> =
  inheritedProfiles;

const astraWireSource = routeData.astra.wireModelIds;
if (routeData.gpt6.wireModelIds !== undefined || routeData.gpt56.wireModelIds !== undefined) {
  throw new Error("Exact OpenAI route wire filters are only supported for Astra");
}
if (astraWireSource !== undefined && astraWireSource !== "catalog") {
  throw new Error("Astra wireModelIds must use the OpenAI catalog");
}
export const OPENAI_GPT_6_ASTRA_PROFILE_ROUTE = {
  ...inheritedProfileRoute(routeData.astra, OPENAI_GPT_6_ASTRA_MODEL_IDS),
  wireModelIds: astraWireSource === "catalog" ? OPENAI_GPT_6_ASTRA_MODEL_IDS : undefined,
};
export const OPENAI_GPT_6_ASTRA_PROFILE_CLASS = OPENAI_GPT_6_ASTRA_PROFILE_ROUTE.classId;

export const OPENAI_SOL_PROFILE_ROUTES = {
  gpt6: inheritedProfileRoute(
    inheritedProfiles.gpt6,
    OPENAI_GPT_6_MODEL_IDS.filter((id) => id.endsWith("-sol")),
  ),
  gpt56: inheritedProfileRoute(inheritedProfiles.gpt56, [OPENAI_GPT_56_SOL_MODEL_ID]),
} as const;

export const OPENAI_GPT_55_MODEL_ID = "gpt-5.5";
export const OPENAI_GPT_55_PRO_MODEL_ID = "gpt-5.5-pro";
export const OPENAI_GPT_54_MODEL_ID = "gpt-5.4";
export const OPENAI_GPT_54_LEGACY_MODEL_ID = "gpt-5.4-codex";
export const OPENAI_GPT_54_PRO_MODEL_ID = "gpt-5.4-pro";
export const OPENAI_GPT_54_MINI_MODEL_ID = "gpt-5.4-mini";
export const OPENAI_GPT_54_NANO_MODEL_ID = "gpt-5.4-nano";
export const OPENAI_GPT_53_CODEX_SPARK_MODEL_ID = "gpt-5.3-codex-spark";

export const OPENAI_GPT_56_VARIANT_MODEL_IDS = [
  OPENAI_GPT_56_SOL_MODEL_ID,
  OPENAI_GPT_56_TERRA_MODEL_ID,
  OPENAI_GPT_56_LUNA_MODEL_ID,
] as const;

const OPENAI_CODEX_REASONING_EFFORT_ORDER = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;
type OpenAICodexReasoningEffort = (typeof OPENAI_CODEX_REASONING_EFFORT_ORDER)[number];

const OPENAI_CODEX_REASONING_EFFORTS_BY_MODEL = new Map<
  string,
  readonly OpenAICodexReasoningEffort[]
>([
  [OPENAI_GPT_56_SOL_MODEL_ID, OPENAI_CODEX_REASONING_EFFORT_ORDER],
  [OPENAI_GPT_56_TERRA_MODEL_ID, OPENAI_CODEX_REASONING_EFFORT_ORDER],
  [OPENAI_GPT_56_LUNA_MODEL_ID, OPENAI_CODEX_REASONING_EFFORT_ORDER.slice(0, -1)],
]);

export const OPENAI_DUAL_ROUTE_MODEL_IDS = [
  ...OPENAI_GPT_6_MODEL_IDS.filter((id) => id !== OPENAI_GPT_62_CYBER_MODEL_ID),
  ...OPENAI_GPT_56_VARIANT_MODEL_IDS,
  OPENAI_GPT_55_MODEL_ID,
  OPENAI_GPT_55_PRO_MODEL_ID,
  OPENAI_GPT_54_MODEL_ID,
  OPENAI_GPT_54_PRO_MODEL_ID,
  OPENAI_GPT_54_MINI_MODEL_ID,
] as const;

const OPENAI_PLATFORM_ONLY_ROUTE_MODEL_IDS = [
  OPENAI_CHAT_LATEST_MODEL_ID,
  OPENAI_GPT_56_MODEL_ID,
  OPENAI_GPT_62_CYBER_MODEL_ID,
] as const;

const OPENAI_SUBSCRIPTION_ONLY_ROUTE_MODEL_IDS = [OPENAI_GPT_53_CODEX_SPARK_MODEL_ID] as const;

export const OPENAI_PROVIDER_MODERN_MODEL_IDS = [
  ...OPENAI_PLATFORM_ONLY_ROUTE_MODEL_IDS,
  ...OPENAI_DUAL_ROUTE_MODEL_IDS,
  OPENAI_GPT_54_NANO_MODEL_ID,
  ...OPENAI_SUBSCRIPTION_ONLY_ROUTE_MODEL_IDS,
] as const;

export const OPENAI_CHATGPT_MODERN_MODEL_IDS = [
  ...OPENAI_DUAL_ROUTE_MODEL_IDS,
  ...OPENAI_SUBSCRIPTION_ONLY_ROUTE_MODEL_IDS,
] as const;

const openAIProviderModernModelIds = new Set<string>(OPENAI_PROVIDER_MODERN_MODEL_IDS);
const openAIChatGPTModernModelIds = new Set<string>(OPENAI_CHATGPT_MODERN_MODEL_IDS);
const openAIDualRouteModelIds = new Set<string>(OPENAI_DUAL_ROUTE_MODEL_IDS);
const openAIPlatformOnlyRouteModelIds = new Set<string>(OPENAI_PLATFORM_ONLY_ROUTE_MODEL_IDS);
const openAISubscriptionOnlyRouteModelIds = new Set<string>(
  OPENAI_SUBSCRIPTION_ONLY_ROUTE_MODEL_IDS,
);

export function normalizeOpenAIModelRouteId(value: string | undefined): string {
  const modelId = value?.trim() ?? "";
  const normalized = modelId.toLowerCase();
  return normalized === OPENAI_GPT_54_LEGACY_MODEL_ID ||
    normalized === `openai/${OPENAI_GPT_54_LEGACY_MODEL_ID}`
    ? OPENAI_GPT_54_MODEL_ID
    : modelId;
}

function normalizeOpenAIRouteMembershipId(value: string | undefined): string {
  return normalizeOpenAIModelRouteId(value).toLowerCase();
}

export function resolveOpenAICodexReasoningEfforts(
  modelId: string | undefined,
  observed: readonly string[] | undefined,
): string[] | undefined {
  const known = OPENAI_CODEX_REASONING_EFFORTS_BY_MODEL.get(
    normalizeOpenAIRouteMembershipId(modelId),
  );
  if (!known) {
    return observed ? [...observed] : undefined;
  }
  if (observed === undefined || observed.length === 0) {
    return observed ? [] : [...known];
  }
  const extraEfforts = observed
    .map((effort) => effort.trim().toLowerCase())
    .filter(
      (effort) => effort && !OPENAI_CODEX_REASONING_EFFORT_ORDER.some((level) => level === effort),
    );
  return [...known, ...new Set(extraEfforts)];
}

/** First-party ids the unified provider recognizes, whether or not a static route contract exists. */
export function isOpenAIProviderModernModelId(value: string | undefined): boolean {
  return openAIProviderModernModelIds.has(normalizeOpenAIRouteMembershipId(value));
}

/** Ids the ChatGPT catalog may list offline: dual-route and subscription-only contracts. */
export function isOpenAIChatGPTModernModelId(value: string | undefined): boolean {
  return openAIChatGPTModernModelIds.has(normalizeOpenAIRouteMembershipId(value));
}

export function isOpenAIDualRouteModelId(value: string | undefined): boolean {
  return openAIDualRouteModelIds.has(normalizeOpenAIRouteMembershipId(value));
}

export function isOpenAIPlatformOnlyRouteModelId(value: string | undefined): boolean {
  return openAIPlatformOnlyRouteModelIds.has(normalizeOpenAIRouteMembershipId(value));
}

export function isOpenAISubscriptionOnlyRouteModelId(value: string | undefined): boolean {
  return openAISubscriptionOnlyRouteModelIds.has(normalizeOpenAIRouteMembershipId(value));
}

export function buildOpenAIUnknownModelHint(modelId: string): string | undefined {
  const normalized = modelId.trim().toLowerCase();
  if (normalized !== OPENAI_GPT_53_CODEX_SPARK_MODEL_ID) {
    return undefined;
  }
  return "gpt-5.3-codex-spark is available only through ChatGPT/Codex OAuth. Sign in to OpenAI with ChatGPT in OpenClaw and use openai/gpt-5.3-codex-spark with that sign-in; OpenAI API-key auth cannot use this model.";
}
