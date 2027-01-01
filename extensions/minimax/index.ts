import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { streamSimple } from "openclaw/plugin-sdk/llm";
import {
  definePluginEntry,
  type OpenClawConfig,
  type ProviderAuthContext,
  type ProviderAuthResult,
  type ProviderCatalogContext,
  type ProviderCatalogResult,
  type ProviderFetchUsageSnapshotContext,
  type ProviderPlugin,
  type ProviderResolveDynamicModelContext,
  type ProviderRuntimeModel,
  type ProviderWrapStreamFnContext,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  MINIMAX_OAUTH_MARKER,
  buildOauthProviderAuthResult,
  isNonSecretApiKeyMarker,
} from "openclaw/plugin-sdk/provider-auth";
import { buildOpenAICompatibleLiveProviderCatalog } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { createProviderApiKeyAuthMethod } from "openclaw/plugin-sdk/provider-entry";
import {
  buildProviderReplayFamilyHooks,
  normalizeModelCompat,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  streamWithPayloadPatch,
  wrapProviderPayloadHook,
} from "openclaw/plugin-sdk/provider-stream-shared";
import { fetchMinimaxUsage } from "openclaw/plugin-sdk/provider-usage";
import {
  asOptionalRecord,
  normalizeOptionalString,
  isRecord,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  isMiniMaxModernModelId,
  MINIMAX_DEFAULT_MODEL_ID,
  MINIMAX_TEXT_MODEL_ORDER,
} from "./api.js";
import { buildMinimaxImageGenerationProvider } from "./image-generation-provider.js";
import { buildMinimaxModelDiscovery } from "./live-model-discovery.js";
import {
  applyMinimaxRequestPricing,
  buildMinimaxApiModelDefinition,
  MINIMAX_API_BASE_URL,
  MINIMAX_CN_API_BASE_URL,
  MINIMAX_RECOMMENDED_MAX_TOKENS,
} from "./model-definitions.js";
import { buildMinimaxMusicGenerationProvider } from "./music-generation-provider.js";
import {
  getOAuthEndpoints,
  resolveMiniMaxRefreshRegion,
  resolveMiniMaxRegionFromBaseUrl,
} from "./oauth-region.js";
import type { MiniMaxRegion } from "./oauth.js";
import { applyMinimaxApiConfig, applyMinimaxApiConfigCn } from "./onboard.js";
import {
  buildMinimaxDiscoveryProvider,
  buildMinimaxProvider,
  resolveMinimaxCatalogBaseUrl,
} from "./provider-catalog.js";
import {
  createMinimaxPortalProvider,
  createMinimaxProvider,
  minimaxAuthMethodMetadata,
} from "./provider-contract-api.js";
import { buildMinimaxSpeechProvider } from "./speech-provider-factory.js";
import { createMiniMaxWebSearchProvider } from "./src/minimax-web-search-provider.js";
import {
  isMinimaxEffortModel,
  isMinimaxLegacyThinkingModel,
  isMinimaxM4ModelId,
  resolveMinimaxEffort,
} from "./thinking.js";
import { buildMinimaxVideoGenerationProvider } from "./video-generation-provider.js";

function resolveMinimaxM31DefaultMaxTokens(model?: ProviderRuntimeModel): number | undefined {
  if (model?.api !== "anthropic-messages" || model.id.toLowerCase() !== "minimax-m3.1-flash") {
    return undefined;
  }
  // Published output maximum, not the 128K default (checked 2026-12-29):
  // https://platform.minimax.io/docs/guides/text-models-matrix.md
  return Math.min(model.maxTokens, 524_288);
}

function wrapMinimaxProviderStream(ctx: ProviderWrapStreamFnContext): StreamFn {
  const underlying = ctx.streamFn ?? streamSimple;
  return (model, context, rawOptions) => {
    const defaultMaxTokens = resolveMinimaxM31DefaultMaxTokens({
      ...model,
      api: ctx.sourceApi ?? model.api,
    });
    const options =
      defaultMaxTokens !== undefined && rawOptions?.maxTokens === undefined
        ? { ...rawOptions, maxTokens: defaultMaxTokens }
        : rawOptions;
    const isM4 = isMinimaxM4ModelId(model.id);
    const rowDefault = asOptionalRecord(model.compat)?.defaultThinkingLevel;
    if ((ctx.sourceApi ?? model.api) !== "anthropic-messages") {
      // The shared transport falls back to high; use the model row's default instead.
      const defaultEffort =
        isM4 && model.reasoning && options?.reasoning === undefined
          ? { reasoning: resolveMinimaxEffort(model.id, ctx.thinkingLevel, rowDefault) }
          : undefined;
      return underlying(model, context, defaultEffort ? { ...options, ...defaultEffort } : options);
    }
    const effortModel = isMinimaxEffortModel(model.id);
    if (isM4 && !model.reasoning) {
      // An account can list M4 without reasoning controls. Let the server choose;
      // sending either an effort or an explicit disabled field would be wrong.
      return underlying(model, context, {
        ...options,
        reasoning: undefined,
        maxTokens: Math.min(options?.maxTokens ?? MINIMAX_RECOMMENDED_MAX_TOKENS, model.maxTokens),
      });
    }
    if (
      !effortModel &&
      !isMinimaxLegacyThinkingModel(model.id) &&
      ((ctx.thinkingLevel === undefined && options?.reasoning === undefined) ||
        (ctx.thinkingLevel === "adaptive" &&
          rowDefault === "adaptive" &&
          (options?.reasoning === undefined || options.reasoning === "high")))
    ) {
      return underlying(model, context, {
        ...options,
        reasoning: undefined,
        onPayload: wrapProviderPayloadHook(
          options?.onPayload,
          (_body, result) => result,
          (body) => {
            if (isRecord(body) && isRecord(body.thinking) && body.thinking.type === "disabled") {
              delete body.thinking;
            }
          },
          true,
        ),
      });
    }
    if (!effortModel) {
      return underlying(model, context, options);
    }
    const requested = options?.reasoning ?? ctx.thinkingLevel;
    const thinkingLevel =
      requested === "high" && (ctx.thinkingLevel === "xhigh" || ctx.thinkingLevel === "max")
        ? ctx.thinkingLevel
        : requested;
    const effort = resolveMinimaxEffort(model.id, thinkingLevel, rowDefault);
    const resolvedModel =
      model.maxTokens < MINIMAX_RECOMMENDED_MAX_TOKENS
        ? { ...model, maxTokens: MINIMAX_RECOMMENDED_MAX_TOKENS }
        : model;
    return streamWithPayloadPatch(
      underlying,
      resolvedModel,
      context,
      { ...options, reasoning: effort, thinkingBudgets: undefined },
      (payload) => {
        payload.thinking = { type: "adaptive" };
        payload.output_config = {
          ...(isRecord(payload.output_config) ? payload.output_config : {}),
          effort,
        };
        const maxTokens =
          options?.maxTokens ?? (isM4 ? MINIMAX_RECOMMENDED_MAX_TOKENS : payload.max_tokens);
        if (typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0) {
          payload.max_tokens = Math.min(Math.floor(maxTokens), model.maxTokens);
        }
      },
    );
  };
}

const API_PROVIDER_ID = "minimax";
const API_KEY_PROFILE_IDS = { cn: "minimax:cn", global: "minimax:global" } as const;
const PORTAL_PROVIDER_ID = "minimax-portal";
const MINIMAX_USAGE_ENV_VAR_KEYS = [
  "MINIMAX_OAUTH_TOKEN",
  "MINIMAX_CODE_PLAN_KEY",
  "MINIMAX_CODING_API_KEY",
  "MINIMAX_API_KEY",
] as const;
const MINIMAX_PROVIDER_HOOKS = {
  ...buildProviderReplayFamilyHooks({ family: "hybrid-anthropic-openai" }),
  prepareExtraParams: ({ model, extraParams }) => {
    const maxTokens = resolveMinimaxM31DefaultMaxTokens(model);
    return maxTokens === undefined || extraParams?.maxTokens !== undefined
      ? extraParams
      : { ...extraParams, maxTokens };
  },
  resolveRequestOutputTokens: (model, options) => {
    const maxTokens = resolveMinimaxM31DefaultMaxTokens(model);
    return maxTokens === undefined
      ? undefined
      : Math.min(options.maxTokens ?? maxTokens, model.maxTokens);
  },
  wrapStreamFn: wrapMinimaxProviderStream,
  wrapSimpleCompletionStreamFn: wrapMinimaxProviderStream,
  resolveReasoningOutputMode: () => "native" as const,
  isModernModelRef: ({ modelId }: { modelId: string }) => isMiniMaxModernModelId(modelId),
} satisfies Partial<ProviderPlugin>;

function getProviderBaseUrl(cfg: OpenClawConfig, providerId: string): string | undefined {
  return normalizeOptionalString(cfg.models?.providers?.[providerId]?.baseUrl);
}

function resolveMinimaxUsageOptions(
  ctx: ProviderFetchUsageSnapshotContext,
): { baseUrl?: string } | undefined {
  const owner = ctx.authProfileProvider?.trim().toLowerCase();
  if (!owner && ctx.requiredAuthProfileId) {
    return undefined;
  }
  const cnOwner =
    owner === "minimax-cn"
      ? API_PROVIDER_ID
      : owner === "minimax-portal-cn"
        ? PORTAL_PROVIDER_ID
        : undefined;
  const shared =
    getProviderBaseUrl(ctx.config, PORTAL_PROVIDER_ID) ??
    getProviderBaseUrl(ctx.config, API_PROVIDER_ID);
  const accountRoute =
    (owner && getProviderBaseUrl(ctx.config, owner)) ??
    (cnOwner && getProviderBaseUrl(ctx.config, cnOwner));
  const proxy = owner
    ? [accountRoute, shared].find((url) => url && !resolveMiniMaxRegionFromBaseUrl(url))
    : undefined;
  const configured = proxy ?? accountRoute;
  if (configured && !["http:", "https:"].includes(URL.parse(configured)?.protocol ?? "")) {
    return undefined;
  }
  if (ctx.authProfileTokenEndpoint) {
    const region = resolveMiniMaxRefreshRegion(ctx.authProfileTokenEndpoint, configured);
    return "error" in region || (cnOwner && region.region !== "cn")
      ? undefined
      : { baseUrl: configured ?? getOAuthEndpoints(region.region).baseUrl };
  }
  if (cnOwner || owner === API_PROVIDER_ID) {
    const region = cnOwner
      ? "cn"
      : (["cn", "global"] as const).find((key) => API_KEY_PROFILE_IDS[key] === ctx.authProfileId);
    const configuredRegion = resolveMiniMaxRegionFromBaseUrl(configured);
    if (region && (!configured || (configuredRegion && configuredRegion !== region))) {
      return { baseUrl: getOAuthEndpoints(region).baseUrl };
    }
  }
  return { baseUrl: configured ?? shared };
}

function resolveMinimaxDynamicModel(params: {
  providerId: string;
  ctx: ProviderResolveDynamicModelContext;
}): ProviderRuntimeModel | undefined {
  const normalizedModelId = params.ctx.modelId.trim().toLowerCase();
  const catalogModelId = MINIMAX_TEXT_MODEL_ORDER.find(
    (id) => id.toLowerCase() === normalizedModelId,
  );
  if (!catalogModelId) {
    return undefined;
  }
  return normalizeModelCompat({
    ...buildMinimaxApiModelDefinition(catalogModelId),
    provider: params.providerId,
    api: "anthropic-messages",
    baseUrl:
      normalizeOptionalString(params.ctx.providerConfig?.baseUrl) ?? resolveMinimaxCatalogBaseUrl(),
  });
}

async function resolveApiCatalog(ctx: ProviderCatalogContext): Promise<ProviderCatalogResult> {
  const auth = ctx.resolveProviderApiKey(API_PROVIDER_ID);
  if (!auth.apiKey) {
    return null;
  }
  if (!normalizeOptionalString(auth.discoveryApiKey) && isNonSecretApiKeyMarker(auth.apiKey)) {
    return {
      providers: {},
      outcomes: [{ provider: API_PROVIDER_ID, profileId: auth.profileId, status: "unavailable" }],
    };
  }
  const defaults = buildMinimaxDiscoveryProvider(ctx.env);
  const providerConfig = {
    ...defaults,
    baseUrl: getProviderBaseUrl(ctx.config, API_PROVIDER_ID) ?? defaults.baseUrl,
    api: ctx.config.models?.providers?.[API_PROVIDER_ID]?.api ?? defaults.api,
  };
  return await buildOpenAICompatibleLiveProviderCatalog({
    discoveryMode: "strict",
    providerId: API_PROVIDER_ID,
    providerConfig,
    apiKey: auth.apiKey,
    discoveryApiKey: auth.discoveryApiKey,
    profileId: auth.profileId,
    modelDiscovery: buildMinimaxModelDiscovery(providerConfig),
  });
}

async function resolvePortalCatalog(ctx: ProviderCatalogContext): Promise<ProviderCatalogResult> {
  const explicitProvider = ctx.config.models?.providers?.[PORTAL_PROVIDER_ID];
  const apiKeyAuth = ctx.resolveProviderApiKey(PORTAL_PROVIDER_ID);
  const profileAuth = ctx.resolveProviderAuth(PORTAL_PROVIDER_ID, {
    oauthMarker: MINIMAX_OAUTH_MARKER,
  });
  const explicitApiKey = normalizeOptionalString(explicitProvider?.apiKey);
  let auth: ReturnType<ProviderCatalogContext["resolveProviderApiKey" | "resolveProviderAuth"]> =
    apiKeyAuth.apiKey !== undefined
      ? apiKeyAuth
      : explicitApiKey
        ? { apiKey: explicitApiKey }
        : profileAuth;
  const { apiKey } = auth;
  if (!apiKey) {
    return null;
  }
  if (!normalizeOptionalString(auth.discoveryApiKey) && isNonSecretApiKeyMarker(apiKey)) {
    if (
      auth.profileId &&
      profileAuth.source === "profile" &&
      auth.profileId === profileAuth.profileId &&
      apiKey === profileAuth.apiKey &&
      (auth.mode === undefined || auth.mode === profileAuth.mode)
    ) {
      auth = profileAuth;
    }
    if (!normalizeOptionalString(auth.discoveryApiKey)) {
      return {
        providers: {},
        outcomes: [
          { provider: PORTAL_PROVIDER_ID, profileId: auth.profileId, status: "unavailable" },
        ],
      };
    }
  }
  const usesPortalBearerAuth =
    apiKeyAuth.apiKey === "MINIMAX_OAUTH_TOKEN" ||
    (apiKeyAuth.apiKey && apiKeyAuth.mode
      ? apiKeyAuth.mode === "token" || apiKeyAuth.mode === "oauth"
      : (profileAuth.mode === "token" && profileAuth.apiKey === apiKey) ||
        (!apiKeyAuth.apiKey && !explicitApiKey && profileAuth.mode === "oauth"));

  const explicitBaseUrl = normalizeOptionalString(explicitProvider?.baseUrl);

  const providerConfig = {
    ...buildMinimaxDiscoveryProvider(ctx.env),
    ...(explicitBaseUrl ? { baseUrl: explicitBaseUrl } : {}),
    apiKey,
  };
  return await buildOpenAICompatibleLiveProviderCatalog({
    discoveryMode: "strict",
    providerId: PORTAL_PROVIDER_ID,
    providerConfig,
    apiKey,
    discoveryApiKey: auth.discoveryApiKey,
    profileId: auth.profileId,
    modelDiscovery: buildMinimaxModelDiscovery(
      providerConfig,
      usesPortalBearerAuth ? "oauth" : "api_key",
    ),
  });
}

function createOAuthHandler(region: MiniMaxRegion) {
  const defaultBaseUrl = region === "cn" ? MINIMAX_CN_API_BASE_URL : MINIMAX_API_BASE_URL;
  const regionLabel = region === "cn" ? "CN" : "Global";

  return async (ctx: ProviderAuthContext): Promise<ProviderAuthResult> => {
    const progress = ctx.prompter.progress(`Starting MiniMax OAuth (${regionLabel})…`);
    try {
      const { loginMiniMaxPortalOAuth } = await import("./oauth.js");
      const result = await loginMiniMaxPortalOAuth({
        config: ctx.config,
        openUrl: ctx.openUrl,
        note: (message, title) => ctx.prompter.note(message, title),
        deviceCode: ctx.prompter.deviceCode,
        progress,
        region,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(ctx.assertCurrent ? { assertCurrent: ctx.assertCurrent } : {}),
      });

      progress.stop("MiniMax OAuth complete");

      const baseUrl = result.resourceUrl || defaultBaseUrl;

      return buildOauthProviderAuthResult({
        providerId: PORTAL_PROVIDER_ID,
        defaultModel: `${PORTAL_PROVIDER_ID}/${MINIMAX_DEFAULT_MODEL_ID}`,
        access: result.access,
        refresh: result.refresh,
        expires: result.expires,
        credentialExtra: { authFlow: "device-code", tokenEndpoint: result.tokenEndpoint },
        configPatch: {
          models: {
            providers: {
              [PORTAL_PROVIDER_ID]: {
                baseUrl,
                api: "anthropic-messages",
                authHeader: true,
                models: [],
              },
            },
          },
          agents: {
            defaults: {
              models: {
                [`${PORTAL_PROVIDER_ID}/MiniMax-M3`]: { alias: "minimax-m3" },
              },
            },
          },
        },
        notes: [
          "MiniMax OAuth tokens auto-refresh.",
          `Base URL defaults to ${defaultBaseUrl}. Override models.providers.${PORTAL_PROVIDER_ID}.baseUrl if needed.`,
          ...(result.notification_message ? [result.notification_message] : []),
        ],
      });
    } catch (err) {
      progress.stop();
      throw err;
    }
  };
}

function createMinimaxApiKeyMethod(region: MiniMaxRegion) {
  const metadata = minimaxAuthMethodMetadata(region, "api_key");
  const isCn = region === "cn";
  return createProviderApiKeyAuthMethod({
    providerId: API_PROVIDER_ID,
    methodId: metadata.id,
    label: metadata.label,
    hint: metadata.hint,
    optionKey: "minimaxApiKey",
    flagName: "--minimax-api-key",
    envVar: "MINIMAX_API_KEY",
    promptMessage: isCn
      ? "Enter MiniMax CN API key (sk-api- or sk-cp-)\nhttps://platform.minimaxi.com/user-center/basic-information/interface-key"
      : "Enter MiniMax API key (sk-api- or sk-cp-)\nhttps://platform.minimax.io/user-center/basic-information/interface-key",
    profileId: API_KEY_PROFILE_IDS[region],
    allowProfile: false,
    defaultModel: `${API_PROVIDER_ID}/${MINIMAX_DEFAULT_MODEL_ID}`,
    expectedProviders: isCn ? ["minimax", "minimax-cn"] : ["minimax"],
    applyConfig: (cfg) => (isCn ? applyMinimaxApiConfigCn(cfg) : applyMinimaxApiConfig(cfg)),
    wizard: metadata.wizard,
  });
}

function createMinimaxOAuthMethod(region: MiniMaxRegion) {
  return {
    ...minimaxAuthMethodMetadata(region, "device_code"),
    run: createOAuthHandler(region),
  };
}

export default definePluginEntry({
  id: "minimax",
  name: "MiniMax",
  description: "Bundled MiniMax API-key and OAuth provider plugin",
  register(api) {
    const portalBaseUrl = (config?: OpenClawConfig) =>
      normalizeOptionalString(
        (config ?? api.runtime.config.current()).models?.providers?.[PORTAL_PROVIDER_ID]?.baseUrl,
      );
    api.registerProvider({
      ...createMinimaxProvider(),
      prepareRuntimeAuthV2: async (ctx) => applyMinimaxRequestPricing(ctx),
      auth: [createMinimaxApiKeyMethod("global"), createMinimaxApiKeyMethod("cn")],
      catalog: {
        order: "simple",
        run: resolveApiCatalog,
      },
      staticCatalog: {
        order: "simple",
        run: async (ctx) => ({ providers: { [API_PROVIDER_ID]: buildMinimaxProvider(ctx.env) } }),
      },
      resolveUsageAuth: async (ctx) => {
        const portalOauth = await ctx.resolveOAuthToken({ provider: PORTAL_PROVIDER_ID });
        if (portalOauth) {
          return portalOauth;
        }
        const apiKey = (
          await ctx.resolveApiKeyCandidatesFromConfigAndStore?.({
            providerIds: [API_PROVIDER_ID, PORTAL_PROVIDER_ID],
            envDirect: MINIMAX_USAGE_ENV_VAR_KEYS.map((name) => ctx.env[name]),
          })
        )?.[0];
        return apiKey ? { token: apiKey } : null;
      },
      ...MINIMAX_PROVIDER_HOOKS,
      resolveDynamicModel: (ctx) =>
        resolveMinimaxDynamicModel({ providerId: API_PROVIDER_ID, ctx }),
      fetchUsageSnapshot: async (ctx) => {
        const options = resolveMinimaxUsageOptions(ctx);
        if (!options) {
          return undefined;
        }
        const reading = await fetchMinimaxUsage(ctx.token, ctx.timeoutMs, ctx.fetchFn, options);
        return ctx.authProfileId ? reading : { ...reading, usageSource: "provider" as const };
      },
    });
    api.registerProvider({
      ...createMinimaxPortalProvider(),
      catalog: {
        run: resolvePortalCatalog,
      },
      staticCatalog: {
        run: async (ctx) => ({
          providers: { [PORTAL_PROVIDER_ID]: buildMinimaxProvider(ctx.env) },
        }),
      },
      auth: [createMinimaxOAuthMethod("global"), createMinimaxOAuthMethod("cn")],
      isOAuthRefreshConfigured: ({ tokenEndpoint }, config) =>
        "region" in resolveMiniMaxRefreshRegion(tokenEndpoint, portalBaseUrl(config)),
      refreshOAuth: async (credential, config) => {
        const { refreshMiniMaxPortalOAuthCredential } = await import("./oauth.js");
        const cfg = config ?? api.runtime.config.current();
        return await refreshMiniMaxPortalOAuthCredential(credential, portalBaseUrl(config), {
          timeouts: cfg.timeouts,
        });
      },
      ...MINIMAX_PROVIDER_HOOKS,
      resolveDynamicModel: (ctx) =>
        resolveMinimaxDynamicModel({ providerId: PORTAL_PROVIDER_ID, ctx }),
    });
    api.registerMediaUnderstandingProvider({
      id: "minimax",
      capabilities: ["image"],
      defaultModels: { image: "MiniMax-VL-01" },
      documentModels: { pdf: { textExtraction: "MiniMax-M3", image: false } },
      autoPriority: { image: 40 },
      describeImage: undefined,
      describeImages: undefined,
    });
    api.registerMediaUnderstandingProvider({
      id: "minimax-portal",
      capabilities: ["image"],
      defaultModels: { image: "MiniMax-VL-01" },
      documentModels: { pdf: { textExtraction: "MiniMax-M3", image: false } },
      autoPriority: { image: 50 },
      describeImage: undefined,
      describeImages: undefined,
    });
    api.registerImageGenerationProvider(buildMinimaxImageGenerationProvider());
    api.registerImageGenerationProvider(buildMinimaxImageGenerationProvider("minimax-portal"));
    api.registerMusicGenerationProvider(buildMinimaxMusicGenerationProvider());
    api.registerMusicGenerationProvider(buildMinimaxMusicGenerationProvider("minimax-portal"));
    api.registerVideoGenerationProvider(buildMinimaxVideoGenerationProvider());
    api.registerVideoGenerationProvider(buildMinimaxVideoGenerationProvider("minimax-portal"));
    api.registerSpeechProvider(buildMinimaxSpeechProvider);
    api.registerWebSearchProvider(createMiniMaxWebSearchProvider());
  },
});
