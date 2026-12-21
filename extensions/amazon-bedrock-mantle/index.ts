import { resolvePluginConfigObject } from "openclaw/plugin-sdk/plugin-config-runtime";
/**
 * Amazon Bedrock Mantle plugin entry. Registers the OpenAI-compatible Mantle
 * provider plus Anthropic stream compatibility hooks.
 */
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import type { OpenClawPluginApi, ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import { runLiveProviderCatalog } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import {
  modelCostsEqual,
  resolveClaudeModelIdentity,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
  resolveClaudeSonnet55ModelIdentity,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  resolveImplicitMantleProvider,
  resolveMantleBearerToken,
  resolveMantleRuntimeBearerToken,
  resolveMantleSonnet5Cost,
} from "./discovery.js";
import { createMantleAnthropicStreamFn } from "./mantle-anthropic.runtime.js";

const MANTLE_OPUS_5_COST = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };

function normalizeMantleResolvedModel(params: {
  modelId: string;
  model: ProviderRuntimeModel;
}): ProviderRuntimeModel | undefined {
  const ref = { id: params.modelId, params: params.model.params };
  if (/^claude-(?:opus|sonnet)-5-6(?=$|[^a-z0-9])/.test(resolveClaudeModelIdentity(ref))) {
    return undefined;
  }
  const opus = resolveClaudeOpus5ModelIdentity(ref);
  // The family resolver also returns canonical 5.5 IDs for aliases and deployments.
  const cost =
    opus && !/^claude-opus-5-5(?=$|[^a-z0-9])/.test(opus)
      ? MANTLE_OPUS_5_COST
      : resolveClaudeSonnet5ModelIdentity(ref) && !resolveClaudeSonnet55ModelIdentity(ref)
        ? resolveMantleSonnet5Cost()
        : undefined;
  if (!cost) {
    return undefined;
  }
  if (modelCostsEqual(params.model.cost, cost)) {
    return undefined;
  }
  return { ...params.model, cost };
}

export default definePluginEntry({
  id: "amazon-bedrock-mantle",
  name: "Amazon Bedrock Mantle Provider",
  description: "Bundled Amazon Bedrock Mantle (OpenAI-compatible) provider plugin",
  register(api: OpenClawPluginApi): void {
    const providerId = "amazon-bedrock-mantle";

    api.registerProvider({
      id: providerId,
      label: "Amazon Bedrock Mantle (OpenAI-compatible)",
      docsPath: "/providers/bedrock-mantle",
      auth: [],
      catalog: {
        order: "simple",
        run: (ctx) =>
          runLiveProviderCatalog({
            providerId,
            run: async () => {
              const implicit = await resolveImplicitMantleProvider({
                discoveryMode: "strict",
                env: ctx.env,
                pluginConfig: resolvePluginConfigObject(ctx.config, providerId),
              });
              return implicit ? { provider: implicit } : null;
            },
          }),
      },
      resolveConfigApiKey: ({ env }) =>
        resolveMantleBearerToken(env) ? "env:AWS_BEARER_TOKEN_BEDROCK" : undefined,
      prepareRuntimeAuthV2: resolveMantleRuntimeBearerToken,
      normalizeResolvedModel: normalizeMantleResolvedModel,
      supportsSystemPromptCacheBoundary: true,
      createStreamFn: ({ model }) =>
        model.api === "anthropic-messages" ? createMantleAnthropicStreamFn() : undefined,
      matchesContextOverflowError: ({ errorMessage }) =>
        /context_length_exceeded|max.*tokens.*exceeded/i.test(errorMessage),
      classifyFailoverReason: ({ errorMessage }) => {
        if (/rate_limit|too many requests|429/i.test(errorMessage)) {
          return "rate_limit";
        }
        if (/overloaded|503|service.*unavailable/i.test(errorMessage)) {
          return "overloaded";
        }
        return undefined;
      },
    });
  },
});
