import {
  resolveRecommendedStarterModel,
  runLiveProviderCatalog,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { resolveClaudeModelIdentity } from "openclaw/plugin-sdk/provider-model-shared";
import { getPreparedPluginSecretInput } from "openclaw/plugin-sdk/secret-input-runtime";
import { createVercelAiGatewayDecisionProvider } from "./decisions.js";
import { VERCEL_AI_GATEWAY_BASE_URL, vercelAiGatewayFetchGuard } from "./models.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import {
  buildStaticVercelAiGatewayProvider,
  buildVercelAiGatewayProvider,
  resolveVercelAiGatewayModel,
} from "./provider-catalog.js";
import { resolveVercelAiGatewayThinkingProfile } from "./thinking.js";

const PROVIDER_ID = "vercel-ai-gateway";

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "Vercel AI Gateway Provider",
  description: "Bundled Vercel AI Gateway provider plugin",
  manifest,
  provider: {
    label: "Vercel AI Gateway",
    docsPath: "/providers/vercel-ai-gateway",
    manifestAuth: {
      resolveDefaultModel: async ({ apiKey, config, signal }) =>
        await resolveRecommendedStarterModel({
          providerId: PROVIDER_ID,
          config,
          endpoint: `${VERCEL_AI_GATEWAY_BASE_URL}/v1/models`,
          apiKey,
          auditContext: "vercel-ai-gateway-onboarding-model-discovery",
          fetchGuard: vercelAiGatewayFetchGuard,
          ...(signal ? { signal } : {}),
        }),
    },
    catalog: {
      run: async (ctx) => {
        const { apiKey, discoveryApiKey, profileId } = ctx.resolveProviderApiKey(PROVIDER_ID);
        if (!apiKey) {
          return null;
        }
        const run = async () => ({
          provider: {
            ...(await buildVercelAiGatewayProvider({ discoveryMode: "strict", discoveryApiKey })),
            apiKey,
          },
        });
        return await runLiveProviderCatalog({ providerId: PROVIDER_ID, profileId, run });
      },
      staticRun: async () => ({ provider: buildStaticVercelAiGatewayProvider() }),
    },
    resolveDynamicModel: ({ modelId }) => resolveVercelAiGatewayModel(modelId),
    resolveThinkingProfile(ctx) {
      const profile = resolveVercelAiGatewayThinkingProfile(ctx.modelId, ctx.params);
      const requestedDefaultLevel = ctx.modelProfileDefaultThinkingLevel;
      const baseUrl = ctx.baseUrl?.trim().replace(/\/+$/u, "");
      return profile &&
        requestedDefaultLevel !== undefined &&
        ctx.provider === PROVIDER_ID &&
        ctx.modelId === "anthropic/claude-opus-4.6" &&
        // A deployment can keep its route ID while serving a different Claude
        // model. Only the selected Opus contract owns this profile default.
        resolveClaudeModelIdentity({ id: ctx.modelId, params: ctx.params }) ===
          resolveClaudeModelIdentity({ id: ctx.modelId }) &&
        ctx.agentRuntime === "openclaw" &&
        ctx.api === "anthropic-messages" &&
        (baseUrl === VERCEL_AI_GATEWAY_BASE_URL ||
          baseUrl === `${VERCEL_AI_GATEWAY_BASE_URL}/v1`) &&
        ctx.reasoning !== false
        ? { ...profile, requestedDefaultLevel }
        : profile;
    },
    classifyFailoverReason: ({ status, errorMessage }) => {
      if (status !== 403) {
        return undefined;
      }
      if (/\bVercel Token Pass credits are used up\b/i.test(errorMessage)) {
        return "billing";
      }
      if (
        /\bscoped to Vercel Token Pass and can only be used with Token Pass models\b/i.test(
          errorMessage,
        )
      ) {
        return "model_not_found";
      }
      return undefined;
    },
  },
  register(api) {
    api.registerDecisionProvider(
      createVercelAiGatewayDecisionProvider(() => {
        const prepared = getPreparedPluginSecretInput(PROVIDER_ID, "apiKey");
        return {
          apiKey: prepared.value,
          revision: prepared.revision,
        };
      }),
    );
  },
});
