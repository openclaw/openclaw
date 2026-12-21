import { describeOpenAiCompatibleVideo } from "openclaw/plugin-sdk/media-understanding";
import type {
  ProviderCatalogContext,
  ProviderDefaultThinkingPolicyContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { createProviderApiKeyAuthMethod } from "openclaw/plugin-sdk/provider-auth-api-key";
import { buildOpenAICompatibleLiveProviderCatalog } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import {
  defineSingleProviderPluginEntry,
  type SingleProviderPluginApiKeyAuthOptions,
} from "openclaw/plugin-sdk/provider-entry";
import { createProviderConnectionPresetAppliers } from "openclaw/plugin-sdk/provider-onboard";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { classifyQwenFailoverReason } from "./failover.js";
import {
  isQwen38ModelId,
  isQwen4MaxModelId,
  isQwenCodingPlanBaseUrl,
  isQwenStandardOnlyModelId,
  isQwenTokenPlanDeepSeekV4ModelId,
  isQwenTokenPlanGlmModelId,
  isQwenTokenPlanThinkingOnlyModelId,
  QWEN_DEFAULT_MODEL_REF,
  QWEN_CN_BASE_URL,
  QWEN_GLOBAL_BASE_URL,
  QWEN_STANDARD_CN_BASE_URL,
  QWEN_STANDARD_GLOBAL_BASE_URL,
  QWEN_TOKEN_PLAN_DEFAULT_MODEL_REF,
  QWEN_TOKEN_PLAN_LEGACY_PROVIDER_ID,
  QWEN_TOKEN_PLAN_PROVIDER_ID,
  resolveQwen4MaxDefault,
  resolveQwenTokenPlanBaseUrl,
  supportsQwenTokenPlanGlmMaxThinking,
} from "./models.js";
import { buildQwenProvider, buildQwenTokenPlanProvider } from "./provider-catalog.js";
import { wrapQwenProviderStream } from "./stream.js";
import { qwenVideoGenerationProvider } from "./video-generation-provider.js";

const PROVIDER_ID = "qwen";
const LEGACY_PROVIDER_ID = "modelstudio";
const DEFAULT_QWEN_MEDIA_MODEL = "qwen3.6-plus";
const DEFAULT_QWEN_VIDEO_PROMPT = "Describe the video in detail.";
const QWEN_THINKING_LEVEL_IDS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
const QWEN_TOKEN_PLAN_GLM_NO_MAX_THINKING_LEVEL_IDS = QWEN_THINKING_LEVEL_IDS.filter(
  (id) => id !== "max",
);

const qwenPresetAppliers = createProviderConnectionPresetAppliers<[string]>({
  primaryModelRef: QWEN_DEFAULT_MODEL_REF,
  resolveParams: (_cfg, baseUrl) => {
    const provider = buildQwenProvider({ baseUrl });
    return {
      providerId: "qwen",
      api: provider.api ?? "openai-completions",
      baseUrl,
      catalogModels: provider.models,
      aliases: [
        ...provider.models.flatMap((model) => [`qwen/${model.id}`, `modelstudio/${model.id}`]),
        { modelRef: QWEN_DEFAULT_MODEL_REF, alias: "Qwen" },
      ],
    };
  },
});

const qwenTokenPlanPresetAppliers = createProviderConnectionPresetAppliers<[string]>({
  primaryModelRef: QWEN_TOKEN_PLAN_DEFAULT_MODEL_REF,
  resolveParams: (_cfg, baseUrl) => {
    const provider = buildQwenTokenPlanProvider({ baseUrl });
    return {
      providerId: QWEN_TOKEN_PLAN_PROVIDER_ID,
      api: provider.api ?? "openai-completions",
      baseUrl,
      catalogModels: provider.models,
      aliases: [
        ...provider.models.map((model) => `${QWEN_TOKEN_PLAN_PROVIDER_ID}/${model.id}`),
        { modelRef: QWEN_TOKEN_PLAN_DEFAULT_MODEL_REF, alias: "Qwen Token Plan" },
      ],
    };
  },
});

function resolveConfiguredQwenBaseUrl(
  config: { models?: { providers?: Record<string, { baseUrl?: string } | undefined> } } | undefined,
  providerIds: readonly string[],
): string | undefined {
  for (const [providerId, provider] of Object.entries(config?.models?.providers ?? {})) {
    if (!providerIds.includes(normalizeLowercaseStringOrEmpty(providerId))) {
      continue;
    }
    const baseUrl = provider?.baseUrl?.trim();
    if (baseUrl) {
      return baseUrl;
    }
  }
  return undefined;
}

async function resolveQwenCatalog(
  ctx: ProviderCatalogContext,
  providerId: typeof PROVIDER_ID | typeof QWEN_TOKEN_PLAN_PROVIDER_ID,
) {
  const auth = ctx.resolveProviderApiKey(providerId);
  if (!auth.apiKey) {
    return null;
  }
  const baseUrl = resolveConfiguredQwenBaseUrl(
    ctx.config,
    providerId === PROVIDER_ID ? [PROVIDER_ID, LEGACY_PROVIDER_ID] : [providerId],
  );
  const buildProvider = providerId === PROVIDER_ID ? buildQwenProvider : buildQwenTokenPlanProvider;
  return await buildOpenAICompatibleLiveProviderCatalog({
    discoveryMode: "strict",
    providerId,
    providerConfig: buildProvider({ baseUrl }),
    apiKey: auth.apiKey,
    discoveryApiKey: auth.discoveryApiKey,
    profileId: auth.profileId,
  });
}

function createQwenAuthMethod(
  plan: "standard" | "coding",
  region: "global" | "cn",
): SingleProviderPluginApiKeyAuthOptions {
  const isStandard = plan === "standard";
  const isCn = region === "cn";
  const regionLabel = isCn ? "China" : "Global/Intl";
  const planLabel = isStandard ? "Standard" : "Coding Plan";
  const host = isStandard
    ? isCn
      ? "dashscope.aliyuncs.com"
      : "dashscope-intl.aliyuncs.com"
    : isCn
      ? "coding.dashscope.aliyuncs.com"
      : "coding-intl.dashscope.aliyuncs.com";
  const standardKey = isStandard ? "Standard" : "";
  const standardFlag = isStandard ? "standard-" : "";
  return {
    methodId: `${standardFlag}api-key${isCn ? "-cn" : ""}`,
    label: `${planLabel} API Key for ${regionLabel} (${isStandard ? "pay-as-you-go" : "subscription"})`,
    hint: `Endpoint: ${host}`,
    optionKey: `modelstudio${standardKey}ApiKey${isCn ? "Cn" : ""}`,
    flagName: `--modelstudio-${standardFlag}api-key${isCn ? "-cn" : ""}`,
    envVar: "QWEN_API_KEY",
    promptMessage: isStandard
      ? `Enter Qwen Cloud API key (${regionLabel} standard endpoint)`
      : `Enter Qwen Cloud Coding Plan API key (${regionLabel})`,
    defaultModel: QWEN_DEFAULT_MODEL_REF,
    applyConfig: (cfg) =>
      qwenPresetAppliers.applyConfig(
        cfg,
        isStandard
          ? isCn
            ? QWEN_STANDARD_CN_BASE_URL
            : QWEN_STANDARD_GLOBAL_BASE_URL
          : isCn
            ? QWEN_CN_BASE_URL
            : QWEN_GLOBAL_BASE_URL,
      ),
    noteMessage: [
      "Manage API keys: https://home.qwencloud.com/api-keys",
      "Docs: https://docs.qwencloud.com/",
      `Endpoint: ${host}${isStandard ? "/compatible-mode/v1" : ""}`,
      isStandard
        ? "Models: qwen3.8-max, qwen3.8-flash, qwen3.7-plus, and other discovered models."
        : "Models: qwen3.5-plus, glm-5, kimi-k2.5, MiniMax-M2.5, etc.",
    ].join("\n"),
    noteTitle: `Qwen Cloud ${planLabel} (${regionLabel})`,
    wizard: {
      choiceHint: `Endpoint: ${host}`,
      groupLabel: "Qwen Cloud",
      groupHint: "Standard / Coding Plan (CN / Global) + multimodal roadmap",
    },
  };
}

function createQwenTokenPlanAuthMethod(region: "global" | "cn") {
  const isCn = region === "cn";
  const regionLabel = isCn ? "China" : "Global/Intl";
  const host = isCn
    ? "token-plan.cn-beijing.maas.aliyuncs.com"
    : "token-plan.ap-southeast-1.maas.aliyuncs.com";
  return createProviderApiKeyAuthMethod({
    providerId: QWEN_TOKEN_PLAN_PROVIDER_ID,
    methodId: isCn ? "api-key-cn" : "api-key",
    label: `Qwen Token Plan API Key for ${regionLabel} (subscription)`,
    hint: `Endpoint: ${host}`,
    optionKey: isCn ? "qwenTokenPlanApiKeyCn" : "qwenTokenPlanApiKey",
    flagName: isCn ? "--qwen-token-plan-api-key-cn" : "--qwen-token-plan-api-key",
    envVar: "QWEN_TOKEN_PLAN_API_KEY",
    promptMessage: `Enter Alibaba Qwen Token Plan API key (${regionLabel}, sk-sp-...)`,
    defaultModel: QWEN_TOKEN_PLAN_DEFAULT_MODEL_REF,
    applyConfig: (cfg) =>
      qwenTokenPlanPresetAppliers.applyConfig(cfg, resolveQwenTokenPlanBaseUrl(region)),
    wizard: {
      choiceId: isCn ? "qwen-token-plan-cn" : "qwen-token-plan",
      choiceLabel: `Qwen Token Plan (${regionLabel})`,
      choiceHint: `Endpoint: ${host}`,
      groupId: "qwen",
      groupLabel: "Qwen Cloud",
      groupHint: "Standard / Coding Plan / Token Plan",
    },
  });
}

function resolveQwenTokenPlanThinkingProfile(ctx: ProviderDefaultThinkingPolicyContext) {
  const { modelId, api } = ctx;
  const requestedDefaultLevel =
    api && api !== "openai-completions" ? undefined : ctx.modelProfileDefaultThinkingLevel;
  const qwenProfile = resolveQwenThinkingProfile(ctx);
  if (qwenProfile) {
    const acceptsProfile =
      modelId === "qwen3.8-flash" ||
      ((modelId === "qwen4-max" || modelId === "qwen3.8-max") &&
        ctx.provider === QWEN_TOKEN_PLAN_PROVIDER_ID &&
        (api == null || api === "openai-completions"));
    return acceptsProfile && requestedDefaultLevel !== undefined
      ? { ...qwenProfile, requestedDefaultLevel }
      : qwenProfile;
  }
  if (isQwenTokenPlanThinkingOnlyModelId(modelId)) {
    const acceptsProfile =
      ctx.provider === QWEN_TOKEN_PLAN_PROVIDER_ID &&
      ctx.agentRuntime === "openclaw" &&
      api === "openai-completions" &&
      requestedDefaultLevel === "low";
    return {
      levels: [{ id: "low" as const, label: "on" }],
      defaultLevel: "low" as const,
      preserveWhenCatalogReasoningFalse: true,
      ...(acceptsProfile ? { requestedDefaultLevel } : {}),
    };
  }
  if (isQwenTokenPlanDeepSeekV4ModelId(modelId)) {
    return {
      levels: QWEN_THINKING_LEVEL_IDS.map((id) => ({ id })),
      defaultLevel: "high" as const,
      ...(ctx.provider === QWEN_TOKEN_PLAN_PROVIDER_ID &&
      ctx.agentRuntime === "openclaw" &&
      modelId === "deepseek-v4-pro" &&
      requestedDefaultLevel !== undefined
        ? { requestedDefaultLevel }
        : {}),
    };
  }
  if (isQwenTokenPlanGlmModelId(modelId)) {
    const levels = supportsQwenTokenPlanGlmMaxThinking(modelId)
      ? QWEN_THINKING_LEVEL_IDS
      : QWEN_TOKEN_PLAN_GLM_NO_MAX_THINKING_LEVEL_IDS;
    return {
      levels: levels.map((id) => ({ id })),
      defaultLevel: "high" as const,
      ...(requestedDefaultLevel !== undefined ? { requestedDefaultLevel } : {}),
    };
  }
  return undefined;
}

function resolveQwenThinkingProfile(ctx: ProviderDefaultThinkingPolicyContext) {
  const { modelId } = ctx;
  if (isQwen4MaxModelId(modelId)) {
    return {
      levels: QWEN_THINKING_LEVEL_IDS.map((id) => ({ id })),
      defaultLevel:
        (ctx.agentRuntime === "openclaw" && (ctx.api == null || ctx.api === "openai-completions")
          ? resolveQwen4MaxDefault(ctx.provider, modelId)
          : undefined) ?? ("high" as const),
    };
  }
  return isQwen38ModelId(modelId)
    ? {
        levels: (["off", "low", "medium", "xhigh"] as const).map((id) => ({ id })),
        defaultLevel: "xhigh" as const,
      }
    : undefined;
}

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "Qwen Provider",
  description: "Bundled Qwen Cloud provider plugin",
  provider: {
    label: "Qwen Cloud",
    docsPath: "/providers/qwen",
    aliases: ["modelstudio", "qwencloud"],
    hookAliases: ["dashscope", "modelstudio-native"],
    auth: [
      createQwenAuthMethod("standard", "cn"),
      createQwenAuthMethod("standard", "global"),
      createQwenAuthMethod("coding", "cn"),
      createQwenAuthMethod("coding", "global"),
    ],
    catalog: {
      run: (ctx) => resolveQwenCatalog(ctx, PROVIDER_ID),
      staticRun: async () => ({ provider: buildQwenProvider() }),
    },
    wrapStreamFn: wrapQwenProviderStream,
    wrapSimpleCompletionStreamFn: wrapQwenProviderStream,
    classifyFailoverReason: classifyQwenFailoverReason,
    resolveThinkingProfile: (ctx) => {
      const profile = resolveQwenThinkingProfile(ctx);
      const requestedDefaultLevel = ctx.modelProfileDefaultThinkingLevel;
      return profile && requestedDefaultLevel !== undefined
        ? { ...profile, requestedDefaultLevel }
        : profile;
    },
    normalizeConfig: ({ providerConfig }) => {
      if (!isQwenCodingPlanBaseUrl(providerConfig.baseUrl)) {
        return undefined;
      }
      const models = providerConfig.models?.filter((model) => !isQwenStandardOnlyModelId(model.id));
      return models && models.length !== providerConfig.models?.length
        ? { ...providerConfig, models }
        : undefined;
    },
  },
  register(api) {
    api.registerProvider({
      id: QWEN_TOKEN_PLAN_PROVIDER_ID,
      label: "Qwen Token Plan",
      docsPath: "/providers/qwen",
      envVars: ["QWEN_TOKEN_PLAN_API_KEY"],
      auth: [createQwenTokenPlanAuthMethod("global"), createQwenTokenPlanAuthMethod("cn")],
      catalog: {
        order: "simple",
        run: (ctx) => resolveQwenCatalog(ctx, QWEN_TOKEN_PLAN_PROVIDER_ID),
      },
      staticCatalog: {
        order: "simple",
        run: async () => ({
          provider: buildQwenTokenPlanProvider(),
        }),
      },
      normalizeResolvedModel: ({ phase, provider, modelId, model }) => {
        const { compat, params } = model;
        if (
          phase !== "configured" ||
          provider !== QWEN_TOKEN_PLAN_PROVIDER_ID ||
          model.provider !== provider ||
          model.id !== modelId ||
          (params?.canonicalModelId !== undefined && params.canonicalModelId !== modelId) ||
          model.api !== "openai-completions" ||
          !model.reasoning ||
          model.thinkingLevelMap !== undefined ||
          compat?.supportsReasoningEffort !== undefined ||
          compat?.supportedReasoningEfforts !== undefined ||
          compat?.reasoningEffortMap !== undefined ||
          compat?.thinkingFormat !== undefined ||
          compat?.thinkingLevels !== undefined ||
          compat?.defaultThinkingLevel !== undefined ||
          !["deepseek-v4-pro", "glm-5", "glm-5.1", "glm-5.2"].includes(modelId)
        ) {
          return undefined;
        }
        const deepSeek = isQwenTokenPlanDeepSeekV4ModelId(modelId);
        return {
          ...model,
          thinkingLevelMap: {
            xhigh: deepSeek ? "max" : "xhigh",
            max: deepSeek || supportsQwenTokenPlanGlmMaxThinking(modelId) ? "max" : null,
          },
        };
      },
      wrapStreamFn: wrapQwenProviderStream,
      wrapSimpleCompletionStreamFn: wrapQwenProviderStream,
      classifyFailoverReason: classifyQwenFailoverReason,
      resolveThinkingProfile: resolveQwenTokenPlanThinkingProfile,
      resolveModelProfileClasses: (ctx) => {
        if (
          ctx.provider !== QWEN_TOKEN_PLAN_PROVIDER_ID ||
          ctx.runtime !== "embedded" ||
          ctx.task !== "chat" ||
          ctx.classes.includes("openclaw:gpt-5-prompt") ||
          !isQwenTokenPlanThinkingOnlyModelId(ctx.modelId)
        ) {
          return undefined;
        }
        const classId = "openclaw:qwen-token-plan-thinking-only";
        return ctx.classes.includes(classId) ? ctx.classes : [...ctx.classes, classId];
      },
    });
    api.registerProvider({
      id: QWEN_TOKEN_PLAN_LEGACY_PROVIDER_ID,
      label: "Alibaba Token Plan (legacy custom config)",
      docsPath: "/providers/qwen",
      auth: [],
      wrapStreamFn: wrapQwenProviderStream,
      wrapSimpleCompletionStreamFn: wrapQwenProviderStream,
      classifyFailoverReason: classifyQwenFailoverReason,
    });
    api.registerMediaUnderstandingProvider({
      id: "qwen",
      capabilities: ["image", "video"],
      defaultModels: {
        image: DEFAULT_QWEN_MEDIA_MODEL,
        video: DEFAULT_QWEN_MEDIA_MODEL,
      },
      autoPriority: {
        video: 15,
      },
      describeImage: undefined,
      describeImages: undefined,
      describeVideo: (params) =>
        describeOpenAiCompatibleVideo({
          ...params,
          defaultBaseUrl: QWEN_STANDARD_GLOBAL_BASE_URL,
          defaultModel: DEFAULT_QWEN_MEDIA_MODEL,
          defaultPrompt: DEFAULT_QWEN_VIDEO_PROMPT,
          provider: "qwen",
          providerLabel: "Qwen",
        }),
    });
    api.registerVideoGenerationProvider(qwenVideoGenerationProvider);
  },
});
