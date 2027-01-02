import { calculateCost, streamSimple } from "openclaw/plugin-sdk/llm";
import type { ProviderResolveDynamicModelContext } from "openclaw/plugin-sdk/plugin-entry";
import { findConfiguredProviderModel } from "openclaw/plugin-sdk/provider-catalog-shared";
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import {
  applyModelCompatPatch,
  buildProviderReplayFamilyHooks,
  type ModelDefinitionConfig,
  normalizeProviderId,
  resolveFamilyForwardCompatModel,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  createPayloadPatchStreamWrapper,
  transformProviderStreamMessages,
} from "openclaw/plugin-sdk/provider-stream-shared";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isFireworksKimiModelId } from "./model-id.js";
import { applyFireworksConfig } from "./onboard.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import {
  FIREWORKS_BASE_URL,
  FIREWORKS_DEFAULT_CONTEXT_WINDOW,
  FIREWORKS_DEFAULT_MAX_TOKENS,
  FIREWORKS_DEFAULT_MODEL_ID,
  buildFireworksProvider,
  isFireworksCatalogModelId,
  isFireworksNativeModel,
  withFireworksCatalogNames,
} from "./provider-catalog.js";
import { resolveFireworksThinkingProfile } from "./thinking-policy.js";

const PROVIDER_ID = "fireworks";
const PROVIDER_ALIASES = ["fireworks-ai"];

function isFireworksProviderId(providerId: string): boolean {
  const normalized = normalizeProviderId(providerId);
  return normalized === PROVIDER_ID || PROVIDER_ALIASES.includes(normalized);
}

function isFireworksGlmModelId(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  const lastSegment = normalized.split("/").pop() ?? normalized;
  return /^glm[-_.]/.test(lastSegment);
}

type FireworksModelContext = Pick<
  ProviderResolveDynamicModelContext,
  "provider" | "providerConfig" | "config" | "modelId"
>;

function resolveConfiguredFireworksRow(ctx: FireworksModelContext) {
  const { provider, modelId } = ctx;
  const providers = ctx.config?.models?.providers;
  const normalized = normalizeProviderId(provider);
  const groups = new Map<string, ModelDefinitionConfig[]>([[provider, []]]);
  let configured = ctx.providerConfig ?? providers?.[provider];
  for (const [key, entry] of Object.entries(providers ?? {})) {
    if (normalizeProviderId(key) !== normalized) {
      continue;
    }
    configured ??= entry;
    const id = key.trim();
    const rows = groups.get(id) ?? [];
    for (const model of entry.models ?? []) {
      rows.push({
        ...model,
        api: model.api ?? entry.api,
        baseUrl: normalizeOptionalString(model.baseUrl) ?? entry.baseUrl,
      });
    }
    groups.set(id, rows);
  }
  for (const [id, models] of groups) {
    const row = findConfiguredProviderModel({ models }, id, modelId);
    if (row) {
      if (row.api) {
        return { configured, row };
      }
      break;
    }
  }
  return { configured, row: findConfiguredProviderModel(configured, provider, modelId) };
}

function resolveNativePreferences(
  ctx: FireworksModelContext,
  fallback?: { api?: string; baseUrl?: string },
) {
  const { configured, row } = resolveConfiguredFireworksRow(ctx);
  const route = {
    api: row?.api ?? configured?.api ?? fallback?.api ?? "openai-completions",
    baseUrl:
      normalizeOptionalString(row?.baseUrl) ??
      normalizeOptionalString(configured?.baseUrl) ??
      normalizeOptionalString(fallback?.baseUrl) ??
      FIREWORKS_BASE_URL,
  };
  return isFireworksNativeModel(route) ? (row?.compat ?? {}) : undefined;
}

function resolveFireworksDynamicModel(ctx: ProviderResolveDynamicModelContext) {
  const modelId = ctx.modelId.trim();
  if (!modelId || isFireworksCatalogModelId(modelId)) {
    return undefined;
  }

  return resolveFamilyForwardCompatModel({
    providerId: PROVIDER_ID,
    modelId,
    ctx,
    cases: [
      {
        match: () => true,
        templateIds: [FIREWORKS_DEFAULT_MODEL_ID],
        patch: ({ template }) => {
          const defaults = template
            ? undefined
            : {
                api: "openai-completions" as const,
                baseUrl: FIREWORKS_BASE_URL,
                contextWindow: FIREWORKS_DEFAULT_CONTEXT_WINDOW,
                maxTokens: FIREWORKS_DEFAULT_MAX_TOKENS,
              };
          const preferences = resolveNativePreferences(ctx, template);
          return preferences
            ? {
                ...defaults,
                compat: {
                  ...template?.compat,
                  supportsUsageInStreaming: preferences.supportsUsageInStreaming ?? true,
                  supportsPromptCacheKey: preferences.supportsPromptCacheKey ?? true,
                  supportsLongCacheRetention: preferences.supportsLongCacheRetention ?? false,
                },
              }
            : defaults;
        },
      },
    ],
    patch: {
      provider: PROVIDER_ID,
      reasoning: !isFireworksKimiModelId(modelId),
      input: isFireworksGlmModelId(modelId) ? ["text"] : ["text", "image"],
    },
    synthesize: true,
  });
}

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "Fireworks Provider",
  description: "Bundled Fireworks AI provider plugin",
  manifest,
  provider: {
    label: "Fireworks",
    aliases: PROVIDER_ALIASES,
    docsPath: "/providers/fireworks",
    manifestAuth: { applyConfig: applyFireworksConfig },
    catalog: {
      run: async (ctx) => {
        const { buildOpenAICompatibleProviderCatalog } =
          await import("openclaw/plugin-sdk/provider-catalog-live-runtime");
        const result = await buildOpenAICompatibleProviderCatalog({
          ctx,
          providerId: PROVIDER_ID,
          providerAliases: PROVIDER_ALIASES,
          buildProvider: buildFireworksProvider,
          manifestModelDefaults: ctx.manifestModelDefaults,
          discoveryMode: "strict",
          allowExplicitBaseUrl: true,
        });
        return result && "provider" in result
          ? { ...result, provider: withFireworksCatalogNames(result.provider) }
          : result;
      },
      staticRun: async (ctx) => ({ provider: buildFireworksProvider(ctx.manifestModelDefaults) }),
    },
    ...buildProviderReplayFamilyHooks({ family: "openai-compatible" }),
    normalizeResolvedModel: ({ model, provider, config }) => {
      if (!isFireworksNativeModel(model)) {
        return model;
      }
      const preferences = resolveNativePreferences(
        { config, provider: provider ?? model.provider, modelId: model.id },
        model,
      );
      const normalized = applyModelCompatPatch(model, {
        supportsUsageInStreaming:
          preferences?.supportsUsageInStreaming ?? model.compat?.supportsUsageInStreaming ?? true,
        supportsPromptCacheKey:
          preferences?.supportsPromptCacheKey ?? model.compat?.supportsPromptCacheKey ?? true,
        supportsLongCacheRetention:
          preferences?.supportsLongCacheRetention ??
          model.compat?.supportsLongCacheRetention ??
          false,
      });
      return normalized.compat?.supportsPromptCacheKey && !normalized.promptCacheKeyScope
        ? { ...normalized, promptCacheKeyScope: "session" }
        : normalized;
    },
    wrapStreamFn(ctx) {
      if (
        !isFireworksProviderId(ctx.provider) ||
        (ctx.sourceApi ?? ctx.model?.api) !== "openai-completions"
      ) {
        return undefined;
      }
      const isKimi = isFireworksKimiModelId(ctx.modelId);
      const isNative = isFireworksNativeModel(ctx.model, ctx.sourceApi);
      if (!isKimi && !isNative) {
        return undefined;
      }
      const underlying = isKimi
        ? createPayloadPatchStreamWrapper(ctx.streamFn, ({ payload }) => {
            payload.thinking = { type: "disabled" };
            delete payload.reasoning;
            delete payload.reasoning_effort;
            delete payload.reasoningEffort;
          })
        : (ctx.streamFn ?? streamSimple);
      if (!isNative) {
        return underlying;
      }
      return async (model, context, options) => {
        let cache: { prompt: number; read: number } | undefined;
        const stream = await underlying(model, context, {
          ...options,
          onResponse(response, responseModel) {
            const prompt = Number(
              response.headers["fireworks-prompt-tokens"]?.trim() || Number.NaN,
            );
            const read = Number(
              response.headers["fireworks-cached-prompt-tokens"]?.trim() || Number.NaN,
            );
            cache =
              Number.isSafeInteger(prompt) &&
              Number.isSafeInteger(read) &&
              read >= 0 &&
              read <= prompt
                ? { prompt, read }
                : undefined;
            return options?.onResponse?.(response, responseModel);
          },
        });
        return transformProviderStreamMessages(stream, (message) => {
          const usage = message.usage;
          if (
            !cache ||
            usage.cacheTelemetry?.state !== "unavailable" ||
            usage.input + usage.cacheRead + usage.cacheWrite !== cache.prompt ||
            cache.read > usage.input
          ) {
            return;
          }
          usage.input -= cache.read;
          usage.cacheRead = cache.read;
          usage.cacheTelemetry = { state: "available" };
          calculateCost(model, usage);
        });
      };
    },
    resolveThinkingProfile: ({ modelId }) => resolveFireworksThinkingProfile(modelId),
    resolveDynamicModel: resolveFireworksDynamicModel,
    isModernModelRef: () => true,
  },
});
