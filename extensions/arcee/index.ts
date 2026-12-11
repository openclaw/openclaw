import { buildOpenAICompatibleLiveProviderCatalog } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import {
  readConfiguredProviderCatalogEntries,
  resolveMergedModelProviderConfig,
  type ProviderCatalogContext,
} from "openclaw/plugin-sdk/provider-catalog-shared";
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { buildProviderReplayFamilyHooks } from "openclaw/plugin-sdk/provider-model-shared";
import { ssrfPolicyFromHttpBaseUrlAllowedOrigin } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  applyArceeOnboardConfig,
  applyArceeOpenRouterOnboardConfig,
  ARCEE_DEFAULT_MODEL_REF,
  ARCEE_OPENROUTER_DEFAULT_MODEL_REF,
} from "./onboard.js";
import {
  buildArceeProvider,
  buildArceeOpenRouterProvider,
  normalizeArceeOpenRouterBaseUrl,
  toArceeOpenRouterModelId,
} from "./provider-catalog.js";

const PROVIDER_ID = "arcee";
const ARCEE_WIZARD_GROUP = {
  groupId: "arcee",
  groupLabel: "Arcee AI",
  groupHint: "Direct API or OpenRouter",
} as const;

function normalizeArceeBaseUrl<T extends { baseUrl?: string }>(value: T) {
  const baseUrl = normalizeArceeOpenRouterBaseUrl(value.baseUrl);
  return baseUrl && baseUrl !== value.baseUrl ? { ...value, baseUrl } : undefined;
}

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "Arcee AI Provider",
  description: "Bundled Arcee AI provider plugin",
  provider: {
    label: "Arcee AI",
    docsPath: "/providers/arcee",
    envVars: ["ARCEEAI_API_KEY", "OPENROUTER_API_KEY"],
    auth: [
      {
        methodId: "arcee-platform",
        label: "Arcee AI API key",
        hint: "Direct access to Arcee platform",
        optionKey: "arceeaiApiKey",
        flagName: "--arceeai-api-key",
        envVar: "ARCEEAI_API_KEY",
        promptMessage: "Enter Arcee AI API key",
        defaultModel: ARCEE_DEFAULT_MODEL_REF,
        applyConfig: applyArceeOnboardConfig,
        wizard: {
          choiceId: "arceeai-api-key",
          choiceLabel: "Arcee AI API key",
          choiceHint: "Direct (chat.arcee.ai)",
          ...ARCEE_WIZARD_GROUP,
        },
      },
      {
        methodId: "openrouter",
        label: "OpenRouter API key",
        hint: "Access Arcee models via OpenRouter",
        optionKey: "openrouterApiKey",
        flagName: "--openrouter-api-key",
        envVar: "OPENROUTER_API_KEY",
        promptMessage: "Enter OpenRouter API key",
        profileId: "openrouter:default",
        defaultModel: ARCEE_OPENROUTER_DEFAULT_MODEL_REF,
        expectedProviders: [PROVIDER_ID, "openrouter"],
        applyConfig: applyArceeOpenRouterOnboardConfig,
        wizard: {
          choiceId: "arceeai-openrouter",
          choiceLabel: "OpenRouter API key",
          choiceHint: "Via OpenRouter (openrouter.ai)",
          ...ARCEE_WIZARD_GROUP,
        },
      },
    ],
    catalog: {
      async run(ctx: ProviderCatalogContext) {
        const configuredBaseUrl = resolveMergedModelProviderConfig(
          ctx.config,
          PROVIDER_ID,
        )?.baseUrl;
        if (!normalizeArceeOpenRouterBaseUrl(configuredBaseUrl)) {
          const directAuth = ctx.resolveProviderApiKey(PROVIDER_ID);
          if (directAuth.apiKey) {
            const baseUrl = configuredBaseUrl?.trim();
            return await buildOpenAICompatibleLiveProviderCatalog({
              discoveryMode: "strict",
              policy: baseUrl ? ssrfPolicyFromHttpBaseUrlAllowedOrigin(baseUrl) : undefined,
              providerId: PROVIDER_ID,
              providerConfig: {
                ...buildArceeProvider(),
                ...(baseUrl ? { baseUrl } : {}),
              },
              apiKey: directAuth.apiKey,
              discoveryApiKey: directAuth.discoveryApiKey,
              profileId: directAuth.profileId,
              signal: ctx.signal,
            });
          }
          if (configuredBaseUrl) {
            return null;
          }
        }
        const openRouterKey = ctx.resolveProviderApiKey("openrouter").apiKey;
        return openRouterKey
          ? { provider: { ...buildArceeOpenRouterProvider(), apiKey: openRouterKey } }
          : null;
      },
      staticRun: async () => ({ provider: buildArceeProvider() }),
    },
    augmentModelCatalog: ({ config }) =>
      readConfiguredProviderCatalogEntries({
        config,
        providerId: PROVIDER_ID,
      }),
    normalizeConfig: ({ providerConfig }) => normalizeArceeBaseUrl(providerConfig),
    normalizeResolvedModel: ({ model }) => {
      const normalizedBaseUrl = normalizeArceeOpenRouterBaseUrl(model.baseUrl);
      if (!normalizedBaseUrl) {
        return undefined;
      }
      const normalizedId = toArceeOpenRouterModelId(model.id);
      if (normalizedId === model.id && normalizedBaseUrl === model.baseUrl) {
        return undefined;
      }
      return {
        ...model,
        id: normalizedId,
        baseUrl: normalizedBaseUrl,
      };
    },
    normalizeTransport: ({ api, baseUrl }) => normalizeArceeBaseUrl({ api, baseUrl }),
    ...buildProviderReplayFamilyHooks({ family: "openai-compatible" }),
  },
});
