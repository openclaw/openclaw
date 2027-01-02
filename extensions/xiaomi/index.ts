import { clampThinkingLevel, resolveOpenAIModelReasoningEfforts } from "openclaw/plugin-sdk/llm";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import type {
  OpenClawConfig,
  ProviderAuthMethod,
  ProviderDefaultThinkingPolicyContext,
  ProviderRuntimeModel,
  ProviderThinkingProfile,
  ProviderWrapStreamFnContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { createProviderApiKeyAuthMethod } from "openclaw/plugin-sdk/provider-auth-api-key";
import { buildOpenAICompatibleLiveProviderCatalog } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import {
  applyModelCompatPatch,
  buildProviderReplayFamilyHooks,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  streamWithOpenAICompatibleReasoningPatch,
  isOpenAICompatibleThinkingEnabled,
  normalizeOpenAICompatibleReasoningReplay,
  resolveOpenAICompatibleBodyOverrides,
  resolveOpenAICompatibleEffortTiers,
  retainOpenAICompatibleReasoningOptions,
  wrapProviderPayloadHook,
} from "openclaw/plugin-sdk/provider-stream-shared";
import { PROVIDER_LABELS } from "openclaw/plugin-sdk/provider-usage";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { XIAOMI_MIMO_2_5_PRO_DEFAULT_THINKING_LEVELS } from "./model-profiles/mimo-2-5-pro.generated.js";
import { XIAOMI_MIMO_2_5_DEFAULT_THINKING_LEVELS } from "./model-profiles/mimo-2-5.generated.js";
import { XIAOMI_MIMO_2_6_FLASH_DEFAULT_THINKING_LEVELS } from "./model-profiles/mimo-2-6-flash.generated.js";
import { XIAOMI_MIMO_2_6_PRO_ULTRASPEED_DEFAULT_THINKING_LEVELS } from "./model-profiles/mimo-2-6-pro-ultraspeed.generated.js";
import { XIAOMI_MIMO_2_6_PRO_DEFAULT_THINKING_LEVELS } from "./model-profiles/mimo-2-6-pro.generated.js";
import {
  applyXiaomiConnectionConfig,
  applyXiaomiTokenPlanConfig,
  XIAOMI_DEFAULT_MODEL_REF,
  XIAOMI_TOKEN_PLAN_DEFAULT_MODEL_REF,
} from "./onboard.js";
import {
  buildXiaomiProvider,
  buildXiaomiTokenPlanProvider,
  XIAOMI_PROVIDER_ID,
  XIAOMI_TOKEN_PLAN_PROVIDER_ID,
  type XiaomiTokenPlanRegion,
} from "./provider-catalog.js";
import { buildXiaomiSpeechProvider } from "./speech-provider.js";

const PAYG_FLAG_NAME = "--xiaomi-api-key";
const PAYG_OPTION_KEY = "xiaomiApiKey";
const PAYG_ENV_VAR = "XIAOMI_API_KEY";
const TOKEN_PLAN_FLAG_NAME = "--xiaomi-token-plan-api-key";
const TOKEN_PLAN_OPTION_KEY = "xiaomiTokenPlanApiKey";
const TOKEN_PLAN_ENV_VAR = "XIAOMI_TOKEN_PLAN_API_KEY";
const XIAOMI_WIZARD_GROUP = {
  groupId: "xiaomi",
  groupLabel: "Xiaomi",
  groupHint: "Pay-as-you-go / Token Plan",
};
const MIMO_ULTRASPEED_MODEL_ID = "mimo-v2.6-pro-ultraspeed";
const MIMO_DEFAULTS = new Map([
  ...XIAOMI_MIMO_2_5_DEFAULT_THINKING_LEVELS,
  ...XIAOMI_MIMO_2_5_PRO_DEFAULT_THINKING_LEVELS,
  ...XIAOMI_MIMO_2_6_FLASH_DEFAULT_THINKING_LEVELS,
  ...XIAOMI_MIMO_2_6_PRO_DEFAULT_THINKING_LEVELS,
  ...XIAOMI_MIMO_2_6_PRO_ULTRASPEED_DEFAULT_THINKING_LEVELS,
]);

const MIMO_THINKING_PROFILE = {
  levels: (["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const).map((id) => ({
    id,
  })),
} satisfies ProviderThinkingProfile;

function isXiaomiProvider(provider: string) {
  return provider === XIAOMI_PROVIDER_ID || provider === XIAOMI_TOKEN_PLAN_PROVIDER_ID;
}

function isMiMoRoute(provider: string, modelId: string) {
  return (
    isXiaomiProvider(provider) &&
    MIMO_DEFAULTS.has(modelId) &&
    (modelId !== MIMO_ULTRASPEED_MODEL_ID || provider === XIAOMI_PROVIDER_ID)
  );
}

function normalizeMiMoModel({ model }: { model: ProviderRuntimeModel }) {
  const normalized = applyModelCompatPatch(model, { omitEmptyArrayItems: true });
  const { compat, thinkingLevelMap } = model;
  const levels = compat?.thinkingLevels;
  if (
    !model.reasoning ||
    model.api !== "openai-completions" ||
    !isMiMoRoute(model.provider, model.id) ||
    resolveOpenAIModelReasoningEfforts({ compat })?.includes("max") === false ||
    compat?.thinkingFormat ||
    (!levels && compat?.defaultThinkingLevel) ||
    (thinkingLevelMap?.max !== undefined && thinkingLevelMap.xhigh !== undefined)
  ) {
    return normalized;
  }
  const xhigh = thinkingLevelMap?.max === null ? "high" : "max";
  if (thinkingLevelMap?.[xhigh] === null) {
    return normalized;
  }
  const needsXhigh =
    (!levels || levels.includes("xhigh")) &&
    thinkingLevelMap?.xhigh === undefined &&
    clampThinkingLevel(model, "xhigh") !== "xhigh";
  const needsMax =
    (!levels || levels.includes("max")) &&
    thinkingLevelMap?.max === undefined &&
    clampThinkingLevel(model, "max") !== "max";
  if (!needsXhigh && !needsMax) {
    return normalized;
  }
  return {
    ...normalized,
    thinkingLevelMap: {
      ...thinkingLevelMap,
      ...(needsXhigh ? { xhigh } : {}),
      ...(needsMax ? { max: "max" } : {}),
    },
  };
}

function wrapMiMoStream({
  streamFn,
  thinkingLevel,
  extraParams,
}: ProviderWrapStreamFnContext): ProviderWrapStreamFnContext["streamFn"] {
  if (!streamFn) {
    return undefined;
  }
  return (model, context, options) => {
    if (!isXiaomiProvider(model.provider) || !MIMO_DEFAULTS.has(model.id.toLowerCase())) {
      return streamFn(model, context, options);
    }
    const level = options?.reasoning ?? thinkingLevel;
    const {
      allowed,
      mapped,
      disabled,
      override,
      clearsEffort,
      configuredThinking,
      configuredSwitch,
      acceptsEdit,
      applySwitch,
    } = resolveOpenAICompatibleEffortTiers(
      model,
      level,
      ["high", "max"],
      thinkingLevel,
      extraParams,
      options,
    );
    const overrideOff = override === "none" || override === "off";
    const configuredType = isRecord(configuredThinking) ? configuredThinking.type : undefined;
    const enabled =
      !disabled &&
      !overrideOff &&
      configuredType !== "disabled" &&
      configuredSwitch !== false &&
      isOpenAICompatibleThinkingEnabled({ thinkingLevel, options });
    // An explicit switch can enable replay on an off turn. It does not
    // authorize generating an effort the user never selected.
    const replayEnabled = configuredSwitch ?? (configuredType === "enabled" || enabled);
    const normalizeReplay = (payload: Record<string, unknown>) =>
      normalizeOpenAICompatibleReasoningReplay(payload, { thinkingEnabled: replayEnabled });
    const hint = mapped ?? (level === "max" || level === "xhigh" ? "max" : "high");
    const accepts = (effort: unknown) => enabled && allowed.some((tier) => tier === effort);
    const generated =
      hint === "max" && accepts("max") ? "max" : accepts("high") ? "high" : undefined;
    const reconcileEffort = (payload: Record<string, unknown>, restore: () => void) => {
      if (
        !enabled ||
        (payload.reasoning_effort !== undefined && !acceptsEdit(payload.reasoning_effort))
      ) {
        restore();
      } else if (configuredSwitch) {
        applySwitch(payload, true);
      }
    };
    const reconcileReplay = (payload: Record<string, unknown>, restore: () => void) => {
      normalizeReplay(payload);
      reconcileEffort(payload, restore);
    };
    return streamWithOpenAICompatibleReasoningPatch(
      streamFn,
      model,
      context,
      options,
      (payload) => {
        if (configuredThinking === undefined || payload.thinking !== configuredThinking) {
          payload.thinking = { type: replayEnabled ? "enabled" : "disabled" };
        }
        normalizeReplay(payload);
        const selected = override && payload.reasoning_effort === override ? override : generated;
        if (selected) {
          payload.reasoning_effort = selected;
        } else if (!clearsEffort(payload.reasoning_effort)) {
          delete payload.reasoning_effort;
        }
        if (!enabled && configuredSwitch === undefined) {
          retainOpenAICompatibleReasoningOptions(payload);
        }
        if (!enabled || configuredSwitch !== undefined) {
          applySwitch(payload, replayEnabled);
        }
      },
      (payload, restore, source) =>
        (source === "copy" ? reconcileReplay : reconcileEffort)(payload, restore),
      reconcileReplay,
    );
  };
}

function wrapMiMoSimpleCompletion({
  streamFn,
  extraParams,
}: ProviderWrapStreamFnContext): ProviderWrapStreamFnContext["streamFn"] {
  const { body } = resolveOpenAICompatibleBodyOverrides(extraParams);
  if (!streamFn || body?.reasoning_effort !== "max") {
    return undefined;
  }
  return (model, context, options) => {
    const efforts = resolveOpenAIModelReasoningEfforts({ compat: model.compat });
    if (
      model.api !== "openai-completions" ||
      !isMiMoRoute(model.provider, model.id) ||
      efforts?.includes("max") !== false
    ) {
      return streamFn(model, context, options);
    }
    let encodedHigh = false;
    return streamFn(model, context, {
      ...options,
      onPayload: wrapProviderPayloadHook(
        options?.onPayload,
        (original, result) => {
          const payload = result === undefined ? original : result;
          if (isRecord(payload) && payload.reasoning_effort === "max") {
            if (encodedHigh) {
              payload.reasoning_effort = "high";
            } else {
              delete payload.reasoning_effort;
            }
          }
          return result;
        },
        (payload) => {
          encodedHigh =
            efforts.includes("high") && isRecord(payload) && payload.reasoning_effort === "high";
        },
        true,
      ),
    });
  };
}

const XIAOMI_PROVIDER_HOOKS = {
  ...buildProviderReplayFamilyHooks({
    family: "openai-compatible",
    dropReasoningFromHistory: false,
  }),
  normalizeResolvedModel: normalizeMiMoModel,
  wrapStreamFn: wrapMiMoStream,
  wrapSimpleCompletionStreamFn: wrapMiMoSimpleCompletion,
  resolveThinkingProfile: (ctx: ProviderDefaultThinkingPolicyContext) => {
    const defaultLevel = MIMO_DEFAULTS.get(ctx.modelId.toLowerCase());
    if (!defaultLevel) {
      return undefined;
    }
    const profile = { ...MIMO_THINKING_PROFILE, defaultLevel };
    if (
      ctx.agentRuntime !== "openclaw" ||
      ctx.api !== "openai-completions" ||
      !isMiMoRoute(ctx.provider, ctx.modelId)
    ) {
      return profile;
    }
    const requestedDefaultLevel = ctx.modelProfileDefaultThinkingLevel;
    return requestedDefaultLevel !== undefined &&
      (requestedDefaultLevel === "adaptive" ||
        ctx.thinkingLevelMap?.[requestedDefaultLevel] !== null)
      ? { ...profile, requestedDefaultLevel }
      : profile;
  },
  isModernModelRef: ({ modelId }: { modelId: string }) => MIMO_DEFAULTS.has(modelId.toLowerCase()),
};

function assertCompatibleXiaomiKey(actualKey: string, expectedKind: "payg" | "token-plan"): void {
  const normalized = actualKey.trim().toLowerCase();
  const expectedPrefix = expectedKind === "payg" ? "sk-" : "tp-";
  const kindLabel = expectedKind === "payg" ? "pay-as-you-go" : "Token Plan";

  if (normalized.startsWith(expectedPrefix)) {
    return;
  }
  if (expectedKind === "payg" && normalized.startsWith("tp-")) {
    throw new Error(
      "This looks like a Xiaomi MiMo Token Plan key (tp-...). " +
        "Re-run onboarding with one of: --auth-choice xiaomi-token-plan-cn, " +
        "--auth-choice xiaomi-token-plan-sgp, or --auth-choice xiaomi-token-plan-ams.",
    );
  }
  if (expectedKind === "token-plan" && normalized.startsWith("sk-")) {
    throw new Error(
      "This looks like a Xiaomi MiMo pay-as-you-go key (sk-...). " +
        `Re-run onboarding with --auth-choice xiaomi-api-key or pass ${PAYG_FLAG_NAME}.`,
    );
  }
  throw new Error(
    `Xiaomi MiMo ${kindLabel} keys must start with "${expectedPrefix}". ` +
      "The entered key does not match the expected format.",
  );
}

function createXiaomiApiKeyAuthMethod(region?: XiaomiTokenPlanRegion): ProviderAuthMethod {
  const regionLabel = region === "ams" ? "Europe" : region === "cn" ? "China" : "Singapore";
  const choiceLabel = region
    ? `Xiaomi Token Plan (${regionLabel})`
    : "Xiaomi API key (Pay-as-you-go)";
  const choiceHint = region
    ? `Endpoint preset: token-plan-${region}.xiaomimimo.com/v1`
    : "Endpoint: api.xiaomimimo.com/v1";
  const auth = region
    ? ({
        providerId: XIAOMI_TOKEN_PLAN_PROVIDER_ID,
        optionKey: TOKEN_PLAN_OPTION_KEY,
        flagName: TOKEN_PLAN_FLAG_NAME,
        envVar: TOKEN_PLAN_ENV_VAR,
        promptMessage: `Enter Xiaomi MiMo Token Plan API key (tp-...) for ${regionLabel}`,
        expectedKind: "token-plan",
        defaultModel: XIAOMI_TOKEN_PLAN_DEFAULT_MODEL_REF,
        applyConfig: (cfg: OpenClawConfig) => applyXiaomiTokenPlanConfig(cfg, region),
      } as const)
    : ({
        providerId: XIAOMI_PROVIDER_ID,
        optionKey: PAYG_OPTION_KEY,
        flagName: PAYG_FLAG_NAME,
        envVar: PAYG_ENV_VAR,
        promptMessage: "Enter Xiaomi MiMo API key (pay-as-you-go, sk-...)",
        expectedKind: "payg",
        defaultModel: XIAOMI_DEFAULT_MODEL_REF,
        applyConfig: applyXiaomiConnectionConfig,
      } as const);
  return createProviderApiKeyAuthMethod({
    providerId: auth.providerId,
    methodId: region ? `token-plan-${region}` : "api-key",
    label: choiceLabel,
    hint: choiceHint,
    optionKey: auth.optionKey,
    flagName: auth.flagName,
    envVar: auth.envVar,
    promptMessage: auth.promptMessage,
    defaultModel: auth.defaultModel,
    applyConfig: auth.applyConfig,
    validateApiKey: (key) => {
      assertCompatibleXiaomiKey(key, auth.expectedKind);
      return undefined;
    },
    wizard: {
      choiceId: region ? `xiaomi-token-plan-${region}` : "xiaomi-api-key",
      choiceLabel,
      choiceHint,
      ...XIAOMI_WIZARD_GROUP,
    },
  });
}

export default definePluginEntry({
  id: XIAOMI_PROVIDER_ID,
  name: "Xiaomi Provider",
  description: "Xiaomi provider plugin",
  register(api) {
    for (const provider of [
      {
        id: XIAOMI_PROVIDER_ID,
        label: "Xiaomi",
        envVar: PAYG_ENV_VAR,
        auth: () => [createXiaomiApiKeyAuthMethod()],
        buildProvider: buildXiaomiProvider,
        displayName: PROVIDER_LABELS.xiaomi,
        requiresRegion: false,
      },
      {
        id: XIAOMI_TOKEN_PLAN_PROVIDER_ID,
        label: "Xiaomi Token Plan",
        envVar: TOKEN_PLAN_ENV_VAR,
        auth: () => (["ams", "cn", "sgp"] as const).map(createXiaomiApiKeyAuthMethod),
        buildProvider: buildXiaomiTokenPlanProvider,
        displayName: "Xiaomi MiMo Token Plan",
        requiresRegion: true,
      },
    ]) {
      api.registerProvider({
        id: provider.id,
        label: provider.label,
        docsPath: "/providers/xiaomi",
        envVars: [provider.envVar],
        auth: provider.auth(),
        catalog: {
          order: "simple",
          run: async (ctx) => {
            const auth = ctx.resolveProviderApiKey(provider.id);
            if (!auth.apiKey) {
              return null;
            }
            const explicitBaseUrl = normalizeOptionalString(
              ctx.config.models?.providers?.[provider.id]?.baseUrl,
            );
            if (provider.requiresRegion && !explicitBaseUrl) {
              return null;
            }
            return await buildOpenAICompatibleLiveProviderCatalog({
              discoveryMode: "strict",
              providerId: provider.id,
              providerConfig: {
                ...provider.buildProvider(),
                ...(explicitBaseUrl ? { baseUrl: explicitBaseUrl } : {}),
              },
              apiKey: auth.apiKey,
              discoveryApiKey: auth.discoveryApiKey,
              profileId: auth.profileId,
            });
          },
        },
        staticCatalog: {
          order: "simple",
          run: async () => ({ provider: provider.buildProvider() }),
        },
        ...XIAOMI_PROVIDER_HOOKS,
        resolveUsageAuth: async (ctx) => {
          const apiKey = (
            await ctx.resolveApiKeyCandidatesFromConfigAndStore?.({
              providerIds: [provider.id],
              envDirect: [ctx.env[provider.envVar]],
            })
          )?.[0];
          return apiKey ? { token: apiKey } : null;
        },
        fetchUsageSnapshot: async () => ({
          provider: provider.id,
          displayName: provider.displayName,
          windows: [],
        }),
      });
    }

    api.registerSpeechProvider(buildXiaomiSpeechProvider());
  },
});
