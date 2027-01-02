import { createLazyRuntimeSurface } from "openclaw/plugin-sdk/lazy-runtime";
import { runLiveProviderCatalog } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { resolveMergedModelProviderConfig } from "openclaw/plugin-sdk/provider-catalog-shared";
import { createProviderApiKeyAuthMethod } from "openclaw/plugin-sdk/provider-entry";
import type { ProviderPlugin } from "openclaw/plugin-sdk/provider-model-shared";
import { normalizeGoogleModelId } from "./model-id.js";
import { formatGoogleOauthApiKey } from "./oauth-token-shared.js";
import { GOOGLE_GEMINI_DEFAULT_MODEL, applyGoogleGeminiModelDefault } from "./onboard.js";
import { classifyGooglePlanError, formatGooglePlanError } from "./plan-errors.js";
import { GOOGLE_PLAN_MODEL_IDS } from "./plan-models.js";
import { googlePlanAuthMethod, refreshGooglePlanCredential } from "./plan-oauth.js";
import { loadGoogleLiveCatalog } from "./provider-catalog-runtime.js";
import {
  buildGoogleStaticCatalogProvider,
  GOOGLE_GEMINI_TEXT_MODEL_BY_ID,
} from "./provider-catalog.js";
import googleProviderDiscovery from "./provider-discovery.js";
import { GOOGLE_GEMINI_PROVIDER_HOOKS } from "./provider-hooks.js";
import {
  isGoogleGeminiTextModelId,
  isModernGoogleModel,
  resolveGoogleGeminiForwardCompatModel,
  resolveGoogleModelApi,
  splitGoogleThinkingLevelModelId,
} from "./provider-models.js";
import {
  isOfficialGoogleAiStudioBaseUrl,
  isGoogleVertexBaseUrl,
  normalizeGoogleProviderConfig,
  resolveGoogleFastModeSupport,
  resolveGoogleGenerativeAiTransport,
} from "./provider-policy.js";

const loadGenerativeAiStream = createLazyRuntimeSurface(
  () => import("./transport-stream.js"),
  (runtime) => runtime.createGoogleGenerativeAiTransportStreamFn(),
);
const loadVertexStream = createLazyRuntimeSurface(
  () => import("./transport-stream.js"),
  (runtime) => runtime.createGoogleVertexTransportStreamFn(),
);
const loadInteractionsStream = createLazyRuntimeSurface(
  () => import("./transport-stream.js"),
  (runtime) => runtime.createGoogleInteractionsTransportStreamFn(),
);

const loadPlanUsage = createLazyRuntimeSurface(
  () => import("./plan-usage.js"),
  (runtime) => runtime.fetchGooglePlanUsage,
);

export function buildGoogleProvider(): ProviderPlugin {
  const apiKeyEnv = new Set(["GEMINI_API_KEY", "GOOGLE_API_KEY"]);
  return {
    ...googleProviderDiscovery,
    hookAliases: ["google-antigravity", "google-vertex", "google-interactions"],
    envVars: [...apiKeyEnv],
    auth: [
      googlePlanAuthMethod,
      createProviderApiKeyAuthMethod({
        providerId: "google",
        methodId: "api-key",
        label: "Gemini API key",
        hint: "Supported API-key access from aistudio.google.com/apikey",
        optionKey: "geminiApiKey",
        flagName: "--gemini-api-key",
        envVar: "GEMINI_API_KEY",
        promptMessage: "Enter Gemini API key",
        defaultModel: GOOGLE_GEMINI_DEFAULT_MODEL,
        expectedProviders: ["google"],
        applyConfig: (cfg) => applyGoogleGeminiModelDefault(cfg).next,
        wizard: {
          choiceId: "gemini-api-key",
          choiceLabel: "Gemini API key",
          groupId: "google",
          groupLabel: "Google",
          groupHint: "Sign in with Google to use Gemini models",
        },
      }),
    ],
    normalizeTransport: ({ provider, api, baseUrl }) =>
      resolveGoogleGenerativeAiTransport({ provider, api, baseUrl }),
    normalizeConfig: ({ provider, providerConfig }) =>
      normalizeGoogleProviderConfig(provider, providerConfig),
    catalog: {
      order: "simple",
      run: async (ctx) => {
        if (ctx.providerIds && !ctx.providerIds.includes("google")) {
          return null;
        }
        const auth = ctx.resolveProviderApiKey("google");
        if (!auth.apiKey) {
          return null;
        }
        if (auth.mode === "oauth") {
          const catalog = buildGoogleStaticCatalogProvider();
          return {
            providers: {
              google: {
                ...catalog,
                models: catalog.models.filter((model) => GOOGLE_PLAN_MODEL_IDS.has(model.id)),
              },
            },
            outcomes: [
              {
                provider: "google",
                ...(auth.profileId ? { profileId: auth.profileId } : {}),
                status: "ready" as const,
                listedModelIds: [...GOOGLE_PLAN_MODEL_IDS],
              },
            ],
          };
        }
        return await runLiveProviderCatalog({
          providerId: "google",
          profileId: auth.profileId,
          run: async () => {
            const { provider, listedModelIds } = await loadGoogleLiveCatalog({
              discoveryMode: "strict",
              apiKey: auth.apiKey,
              discoveryApiKey: auth.discoveryApiKey,
            });
            return {
              providers: { google: provider },
              ...(listedModelIds
                ? {
                    outcomes: [
                      {
                        provider: "google",
                        ...(auth.profileId ? { profileId: auth.profileId } : {}),
                        status: "ready" as const,
                        listedModelIds,
                      },
                    ],
                  }
                : {}),
            };
          },
        });
      },
    },
    normalizeModelId: ({ modelId }) => normalizeGoogleModelId(modelId),
    normalizeResolvedModel: (ctx) => {
      const api = resolveGoogleModelApi({
        provider: ctx.provider,
        modelId: ctx.modelId,
        api: ctx.model.api,
        baseUrl: ctx.model.baseUrl,
        providerConfig: resolveMergedModelProviderConfig(ctx.config, ctx.provider),
      });
      const codeMode =
        ctx.model.compat?.codeMode === undefined &&
        ctx.provider === "google" &&
        (api === "google-generative-ai" || api === "google-interactions") &&
        isOfficialGoogleAiStudioBaseUrl(ctx.model.baseUrl)
          ? GOOGLE_GEMINI_TEXT_MODEL_BY_ID.get(ctx.modelId)?.compat?.codeMode
          : undefined;
      const compat = { ...ctx.model.compat, ...(codeMode ? { codeMode } : {}) };
      if (ctx.provider === "google" && ctx.model.provider === "google") {
        compat.secretEgress = {
          apiKeyEnv,
          apiKeyHeader: api === "google-interactions" ? "x-goog-api-key" : undefined,
        };
      } else {
        delete compat.secretEgress;
      }
      const input = (ctx.model.input as string[]).filter((type) => type !== "video");
      const supportsVideo =
        ctx.provider === "google" &&
        (ctx.model.api === "google-generative-ai" || ctx.model.api === "google-interactions") &&
        isOfficialGoogleAiStudioBaseUrl(ctx.model.baseUrl) &&
        isGoogleGeminiTextModelId(ctx.modelId);
      return {
        ...ctx.model,
        api,
        compat: Object.keys(compat).length ? compat : undefined,
        input: supportsVideo ? [...input, "video"] : input,
      } as typeof ctx.model;
    },
    resolveDynamicModel: (ctx) =>
      resolveGoogleGeminiForwardCompatModel({
        providerId: ctx.provider,
        ctx,
      }),
    buildUnknownModelHint: ({ provider, modelId }) => {
      const suffixed = provider === "google" ? splitGoogleThinkingLevelModelId(modelId) : undefined;
      return suffixed
        ? `Thinking level is a separate setting, not part of the model id. Use google/${suffixed.baseModelId} and set thinking to ${suffixed.thinkingLevel} (for example \`/think ${suffixed.thinkingLevel}\`).`
        : undefined;
    },
    supportsSystemPromptCacheBoundary: true,
    async resolveRequestOutputTokens(model, options) {
      if (model.api === "google-interactions") {
        return options.maxTokens;
      }
      if (
        !options.maxTokens ||
        (model.api !== "google-generative-ai" && model.api !== "google-vertex")
      ) {
        return undefined;
      }
      const { buildGoogleGenerationConfig, buildGoogleSimpleThinking } =
        await import("openclaw/plugin-sdk/provider-transport-runtime");
      return buildGoogleGenerationConfig(
        model,
        buildGoogleSimpleThinking(model, options),
        options.maxTokens,
      ).maxOutputTokens;
    },
    createStreamFn: ({ model }) => {
      if (
        model.api === "google-vertex" ||
        (model.api === "google-generative-ai" &&
          (model.provider === "google-vertex" || isGoogleVertexBaseUrl(model.baseUrl)))
      ) {
        return async (...args) => (await loadVertexStream())(...args);
      }
      if (model.api === "google-generative-ai") {
        return async (...args) => (await loadGenerativeAiStream())(...args);
      }
      if (model.api === "google-interactions") {
        return async (...args) => (await loadInteractionsStream())(...args);
      }
      return undefined;
    },
    ...GOOGLE_GEMINI_PROVIDER_HOOKS,
    formatApiKey: formatGoogleOauthApiKey,
    refreshOAuth: refreshGooglePlanCredential,
    resolveUsageAuth: async (ctx) => {
      if (ctx.provider !== "google") {
        return undefined;
      }
      const auth = await ctx.resolveOAuthToken();
      return auth?.subscriptionType === "google-ai-ultra" ? auth : { handled: true };
    },
    fetchUsageSnapshot: async (ctx) =>
      ctx.provider === "google" ? await (await loadPlanUsage())(ctx) : undefined,
    classifyFailoverReason: (ctx) =>
      classifyGooglePlanError(ctx) ?? GOOGLE_GEMINI_PROVIDER_HOOKS.classifyFailoverReason(ctx),
    formatUserFacingError: formatGooglePlanError,
    resolveFastModeSupport: resolveGoogleFastModeSupport,
    resolveReasoningOutputMode: (ctx): "native" | "tagged" => {
      if (
        ctx.provider === "google" ||
        ctx.provider === "google-vertex" ||
        ctx.provider === "google-interactions"
      ) {
        const api = ctx.model?.api ?? ctx.modelApi;
        if (
          !api ||
          api === "google-generative-ai" ||
          api === "google-vertex" ||
          api === "google-interactions"
        ) {
          return "native";
        }
      }
      return "tagged";
    },
    isModernModelRef: ({ modelId }) => isModernGoogleModel(modelId),
  };
}
