import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  collectManifestModelIdNormalizationPolicies,
  normalizeConfiguredProviderCatalogModelId,
  stripSelfProviderModelPrefix,
} from "@openclaw/model-catalog-core/provider-model-id-normalization";
import {
  asFiniteNumber,
  asPositiveFiniteNumber,
} from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { DEFAULT_CONTEXT_TOKENS, resolveDefaultModelMaxTokens } from "../agents/defaults.js";
import {
  mergeConfiguredRequestThinking,
  mergeConfiguredThinkingLevelMap,
} from "../agents/model-catalog-metadata.js";
import { modelTransportRoutesMatch } from "../agents/model-compat-catalog.js";
import { SELF_HOSTED_DEFAULT_CONTEXT_WINDOW } from "../agents/self-hosted-provider-defaults.js";
import {
  projectOpenAICompatibleDefaults,
  resolveVendorAlias,
} from "../agents/vendor-model-alias.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { copyProfileDefaultOrigin } from "../plugins/provider-manifest-defaults.js";
import {
  DEFAULT_SUBAGENT_ARCHIVE_AFTER_MINUTES,
  DEFAULT_SUBAGENT_MAX_CONCURRENT,
  resolveAgentMaxConcurrent,
} from "./agent-limits.js";
import { mergeModelCost } from "./model-cost.js";
import {
  normalizeAgentModelMapForConfig,
  normalizeAgentModelSelectionForConfig,
} from "./model-input.js";
import {
  modelOutputLimitSource,
  materializeConfiguredProviderModelRows,
  recordModelOutputLimit,
  recordDefaultedInput,
  recordDefaultedReasoning,
  recordModelThinkingDefaults,
} from "./model-provider-rows.js";
import { recordSelectedOmlxDefaults } from "./omlx-model-defaults.js";
import {
  applyProviderConfigDefaultsForConfig,
  normalizeProviderConfigForConfigDefaults,
} from "./provider-policy.js";
import type { ModelDefinitionConfig } from "./types.models.js";
import type { OpenClawConfig } from "./types.openclaw.js";

type ProviderPolicyDefaultsOptions = {
  env?: NodeJS.ProcessEnv;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  loadManifestRegistry?: () => Pick<PluginManifestRegistry, "plugins"> | undefined;
};

let warnedAboutMainKey = false;

export const DEFAULT_MODEL_ALIASES: Readonly<Record<string, string>> = {
  opus: "anthropic/claude-opus-5-6",
  sonnet: "anthropic/claude-sonnet-5-6",

  gpt: "openai/gpt-5.4",
  "gpt-mini": "openai/gpt-5.4-mini",
  "gpt-nano": "openai/gpt-5.4-nano",

  gemini: "google/gemini-4-carbon",
  "gemini-flash": "google/gemini-3.8-flash",
  "gemini-flash-lite": "google/gemini-3.5-flash-lite",
};

const DEFAULT_MODEL_COST: ModelDefinitionConfig["cost"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};
const DEFAULT_MODEL_INPUT: ModelDefinitionConfig["input"] = ["text"];
const MISTRAL_UNKNOWN_MODEL_SAFE_MAX_TOKENS = 8_192;
const MISTRAL_SAFE_MAX_TOKENS_BY_MODEL = {
  "devstral-medium-latest": 32_768,
  "magistral-small": 40_000,
  "mistral-large-latest": 16_384,
  "mistral-medium-2508": 8_192,
  "mistral-small-latest": 16_384,
  "pixtral-large-latest": 32_768,
} as const;

type ModelDefinitionLike = Partial<ModelDefinitionConfig> &
  Pick<ModelDefinitionConfig, "id" | "name">;

function resolveModelCost(
  raw?: Partial<ModelDefinitionConfig["cost"]>,
): ModelDefinitionConfig["cost"] {
  return {
    input: typeof raw?.input === "number" ? raw.input : DEFAULT_MODEL_COST.input,
    output: typeof raw?.output === "number" ? raw.output : DEFAULT_MODEL_COST.output,
    cacheRead: typeof raw?.cacheRead === "number" ? raw.cacheRead : DEFAULT_MODEL_COST.cacheRead,
    cacheWrite:
      typeof raw?.cacheWrite === "number" ? raw.cacheWrite : DEFAULT_MODEL_COST.cacheWrite,
    ...(raw?.unpriced?.length ? { unpriced: raw.unpriced } : {}),
    ...(raw?.tieredPricing ? { tieredPricing: raw.tieredPricing } : {}),
  };
}

export function resolveNormalizedProviderModelMaxTokens(params: {
  providerId: string;
  modelId: string;
  contextWindow: number;
  rawMaxTokens: number;
}): number {
  const clamped = Math.min(params.rawMaxTokens, params.contextWindow);
  if (normalizeProviderId(params.providerId) !== "mistral") {
    return clamped;
  }

  const safeMaxTokens = Object.hasOwn(MISTRAL_SAFE_MAX_TOKENS_BY_MODEL, params.modelId)
    ? MISTRAL_SAFE_MAX_TOKENS_BY_MODEL[
        params.modelId as keyof typeof MISTRAL_SAFE_MAX_TOKENS_BY_MODEL
      ]
    : undefined;
  if (safeMaxTokens !== undefined) {
    return Math.min(clamped, safeMaxTokens);
  }
  return clamped < params.contextWindow
    ? clamped
    : Math.min(MISTRAL_UNKNOWN_MODEL_SAFE_MAX_TOKENS, params.contextWindow);
}

export function applyMessageDefaults(cfg: OpenClawConfig): OpenClawConfig {
  const messages = cfg.messages;
  if (
    messages?.ackReactionScope !== undefined &&
    messages.queue?.allowCollaborativeSteering !== undefined
  ) {
    return cfg;
  }

  return {
    ...cfg,
    messages: {
      ...messages,
      ackReactionScope: messages?.ackReactionScope ?? "group-mentions",
      queue: {
        ...messages?.queue,
        allowCollaborativeSteering: messages?.queue?.allowCollaborativeSteering ?? true,
      },
    },
  };
}

export function applySessionDefaults(cfg: OpenClawConfig): OpenClawConfig {
  const session = cfg.session;
  if (!session || session.mainKey === undefined) {
    return cfg;
  }

  const trimmed = session.mainKey.trim();

  const next: OpenClawConfig = {
    ...cfg,
    session: { ...session, mainKey: "main" },
  };

  if (trimmed && trimmed !== "main" && !warnedAboutMainKey) {
    warnedAboutMainKey = true;
    console.warn('session.mainKey is ignored; main session is always "main".');
  }

  return next;
}

type CatalogSeedModel = Pick<
  ModelDefinitionConfig,
  | "api"
  | "baseUrl"
  | "input"
  | "reasoning"
  | "cost"
  | "contextWindow"
  | "contextTokens"
  | "maxTokens"
  | "thinkingLevelMap"
  | "compat"
>;

function buildManifestCatalogModelLookup(
  manifestRegistry: Pick<PluginManifestRegistry, "plugins"> | undefined,
  policies: ReturnType<typeof collectManifestModelIdNormalizationPolicies> | undefined,
  configuredProviderIds: ReadonlySet<string>,
): (providerId: string, modelId: string) => Partial<CatalogSeedModel> | undefined {
  const plugins = manifestRegistry?.plugins;
  if (!plugins || plugins.length === 0) {
    return () => undefined;
  }
  let index: Map<string, Partial<CatalogSeedModel>> | undefined;
  const keyFor = (providerId: string, modelId: string) =>
    normalizeProviderId(providerId) +
    " " +
    normalizeConfiguredProviderCatalogModelId(providerId, modelId, policies).toLowerCase();
  return (providerId, modelId) => {
    if (!index) {
      index = new Map();
      for (const plugin of plugins) {
        for (const [catalogProviderId, provider] of Object.entries(
          plugin.modelCatalog?.providers ?? {},
        )) {
          if (!configuredProviderIds.has(normalizeProviderId(catalogProviderId))) {
            continue;
          }
          for (const model of provider.models) {
            const key = keyFor(catalogProviderId, model.id);
            if (!index.has(key)) {
              index.set(key, {
                ...model,
                input: model.input?.filter((item) => item !== "document"),
                cost: model.cost && resolveModelCost(model.cost),
                api: model.api ?? provider.api,
                baseUrl: model.baseUrl ?? provider.baseUrl,
              });
            }
          }
        }
      }
    }
    const source = index.get(keyFor(providerId, modelId));
    const seed = structuredClone(source);
    if (seed?.compat) {
      seed.compat = copyProfileDefaultOrigin(seed.compat, source?.compat);
    }
    return seed;
  };
}

export function applyModelDefaults(
  cfg: OpenClawConfig,
  options: ProviderPolicyDefaultsOptions = {},
): OpenClawConfig {
  const providerConfig = cfg.models?.providers;
  const nextProviders = { ...providerConfig };
  if (providerConfig) {
    const manifestRegistry = options.manifestRegistry ?? options.loadManifestRegistry?.();
    const modelIdNormalizationPolicies = manifestRegistry
      ? collectManifestModelIdNormalizationPolicies(manifestRegistry.plugins)
      : undefined;
    const catalogProviders = new Set(Object.keys(providerConfig).map(normalizeProviderId));
    for (const provider of Object.values(providerConfig)) {
      for (const model of provider.models ?? []) {
        const vendor = resolveVendorAlias(model.id);
        if (vendor) {
          catalogProviders.add(vendor.provider);
        }
      }
    }
    const resolveCatalogModel = buildManifestCatalogModelLookup(
      manifestRegistry,
      modelIdNormalizationPolicies,
      catalogProviders,
    );
    for (const [providerId, provider] of Object.entries(providerConfig)) {
      const normalizedProvider = materializeConfiguredProviderModelRows(
        normalizeProviderConfigForConfigDefaults({
          provider: providerId,
          providerConfig: provider,
          manifestRegistry,
          resolveCatalogModel: (id) => resolveCatalogModel(providerId, id),
        }),
        (modelId) =>
          normalizeConfiguredProviderCatalogModelId(
            providerId,
            modelId,
            modelIdNormalizationPolicies,
          ),
        providerId,
      );
      const models = normalizedProvider.models;
      if (!Array.isArray(models) || models.length === 0) {
        nextProviders[providerId] = normalizedProvider;
        continue;
      }
      const providerApi = normalizedProvider.api;
      const providerMaxTokens = asPositiveFiniteNumber(normalizedProvider.maxTokens);
      const recordOmissions =
        cfg.models?.mode !== "replace" && normalizeProviderId(providerId) === "omlx";
      const nextModels = models.map((model) => {
        const raw = model as ModelDefinitionLike;
        const id = raw.id;

        const api = raw.api ?? providerApi;
        const exact = resolveCatalogModel(providerId, id);
        const vendor = exact ? undefined : resolveVendorAlias(id, { api });
        const defaults =
          vendor &&
          projectOpenAICompatibleDefaults(resolveCatalogModel(vendor.provider, vendor.id));
        const catalogModel: Partial<CatalogSeedModel> | undefined =
          exact ??
          (defaults && {
            ...defaults,
            api,
            baseUrl: raw.baseUrl ?? normalizedProvider.baseUrl,
            ...(raw.reasoning === false && { compat: undefined, thinkingLevelMap: undefined }),
          });
        const reasoning =
          typeof raw.reasoning === "boolean" ? raw.reasoning : (catalogModel?.reasoning ?? false);

        const input = raw.input ?? catalogModel?.input ?? [...DEFAULT_MODEL_INPUT];

        const cost = resolveModelCost(mergeModelCost(catalogModel?.cost, raw.cost));
        const costMutated =
          !raw.cost ||
          raw.cost.input !== cost.input ||
          raw.cost.output !== cost.output ||
          raw.cost.cacheRead !== cost.cacheRead ||
          raw.cost.cacheWrite !== cost.cacheWrite ||
          raw.cost.tieredPricing !== cost.tieredPricing;
        // A gateway may require the provider prefix on the wire. Borrow only token limits.
        const bareId = stripSelfProviderModelPrefix(providerId, id);
        const limits =
          catalogModel ?? (bareId !== id ? resolveCatalogModel(providerId, bareId) : undefined);
        const contextWindow =
          asPositiveFiniteNumber(raw.contextWindow) ??
          asPositiveFiniteNumber(limits?.contextWindow) ??
          (vendor && ["sglang", "vllm"].includes(normalizeProviderId(providerId))
            ? SELF_HOSTED_DEFAULT_CONTEXT_WINDOW
            : undefined);
        const contextTokens =
          asPositiveFiniteNumber(raw.contextTokens) ??
          asPositiveFiniteNumber(limits?.contextTokens);

        const maxTokenContextWindow = contextWindow ?? DEFAULT_CONTEXT_TOKENS;
        const rawMaxTokens =
          asPositiveFiniteNumber(raw.maxTokens) ??
          providerMaxTokens ??
          asPositiveFiniteNumber(limits?.maxTokens) ??
          resolveDefaultModelMaxTokens(
            Math.min(contextTokens ?? maxTokenContextWindow, maxTokenContextWindow),
          );
        const maxTokens = resolveNormalizedProviderModelMaxTokens({
          providerId,
          modelId: id,
          contextWindow: maxTokenContextWindow,
          rawMaxTokens,
        });
        const catalogRouteMatches =
          limits &&
          modelTransportRoutesMatch(limits, {
            api,
            baseUrl: raw.baseUrl ?? normalizedProvider.baseUrl,
          });
        const matchingCatalog =
          catalogModel &&
          (raw.compat === undefined || raw.thinkingLevelMap === undefined) &&
          catalogRouteMatches
            ? catalogModel
            : undefined;
        const authoredMap = raw.thinkingLevelMap;
        const configured = raw.metadataSource !== "models-add";
        let thinkingLevelMap =
          matchingCatalog && authoredMap === undefined
            ? configured
              ? mergeConfiguredThinkingLevelMap(matchingCatalog, raw)
              : matchingCatalog.thinkingLevelMap
            : undefined;
        let compat = raw.compat === undefined ? matchingCatalog?.compat : undefined;
        if (configured && compat && authoredMap) {
          const merged = mergeConfiguredRequestThinking(
            {
              ...matchingCatalog,
              id,
              provider: providerId,
              api: api ?? matchingCatalog?.api,
              baseUrl: raw.baseUrl ?? normalizedProvider.baseUrl ?? matchingCatalog?.baseUrl,
            },
            raw,
            compat,
          );
          compat = merged.compat;
          thinkingLevelMap = Object.fromEntries(
            Object.entries(merged.thinkingLevelMap ?? {}).filter(([level]) =>
              Object.hasOwn(authoredMap, level),
            ),
          );
        }
        const modelMutated =
          raw.reasoning !== reasoning ||
          raw.input === undefined ||
          costMutated ||
          raw.contextWindow !== contextWindow ||
          raw.contextTokens !== contextTokens ||
          raw.maxTokens !== maxTokens ||
          raw.api !== api ||
          thinkingLevelMap !== undefined ||
          compat !== undefined;
        if (!modelMutated) {
          return model;
        }
        const result = Object.assign(
          {},
          raw,
          {
            reasoning,
            input,
            cost,
            contextWindow,
            maxTokens,
            api,
          },
          contextTokens !== undefined || raw.contextTokens !== undefined ? { contextTokens } : {},
          thinkingLevelMap !== undefined ? { thinkingLevelMap } : {},
          compat !== undefined ? { compat } : {},
        ) as ModelDefinitionConfig;
        if (configured && matchingCatalog) {
          recordModelThinkingDefaults(model, result, providerId, matchingCatalog);
        }
        if (recordOmissions) {
          recordSelectedOmlxDefaults(model, result, providerMaxTokens);
        }
        if (typeof raw.reasoning !== "boolean" && catalogModel?.reasoning === undefined) {
          recordDefaultedReasoning(result);
        }
        if (raw.input === undefined) {
          recordDefaultedInput(result);
        }
        return recordModelOutputLimit(
          result,
          asPositiveFiniteNumber(raw.maxTokens) !== undefined
            ? modelOutputLimitSource(model)
            : providerMaxTokens !== undefined
              ? { maxTokens: providerMaxTokens, source: "configured" }
              : limits?.maxTokens !== undefined && (exact || !catalogModel) && catalogRouteMatches
                ? {
                    maxTokens: limits.maxTokens,
                    source: "discovered",
                    route: {
                      api: limits.api ?? api,
                      baseUrl: limits.baseUrl ?? raw.baseUrl ?? normalizedProvider.baseUrl,
                    },
                  }
                : {},
        );
      });

      nextProviders[providerId] = { ...normalizedProvider, models: nextModels };
    }
  }

  const agents = cfg.agents ? { ...cfg.agents } : undefined;
  if (agents?.entries) {
    agents.entries = Object.fromEntries(
      Object.entries(agents.entries).map(([id, agent]) => {
        if (!isRecord(agent)) {
          return [id, agent];
        }
        const nextAgent = { ...agent };
        if (Object.hasOwn(agent, "model")) {
          nextAgent.model = normalizeAgentModelSelectionForConfig(
            agent.model,
          ) as typeof agent.model;
        }
        if (isRecord(agent.models)) {
          nextAgent.models = normalizeAgentModelMapForConfig(agent.models);
        }
        return [id, nextAgent];
      }),
    );
  }

  const existingAgent = agents?.defaults;
  if (agents && existingAgent) {
    const nextAgent = { ...existingAgent };
    const normalizedModel = normalizeAgentModelSelectionForConfig(existingAgent.model);
    if (normalizedModel !== existingAgent.model) {
      nextAgent.model = normalizedModel as typeof existingAgent.model;
    }
    const existingModels = normalizeAgentModelMapForConfig(existingAgent.models ?? {});
    const nextModels: Record<string, { alias?: string }> = { ...existingModels };
    for (const [alias, target] of Object.entries(DEFAULT_MODEL_ALIASES)) {
      const entry = nextModels[target];
      if (!entry) {
        continue;
      }
      if (entry.alias !== undefined) {
        continue;
      }
      const normalizedAlias = normalizeLowercaseStringOrEmpty(alias);
      const aliasAlreadyOwned = Object.entries(nextModels).some(
        ([modelRef, candidate]) =>
          modelRef !== target &&
          normalizeLowercaseStringOrEmpty(candidate.alias) === normalizedAlias,
      );
      if (aliasAlreadyOwned) {
        continue;
      }
      nextModels[target] = { ...entry, alias };
    }
    if (Object.keys(existingModels).length > 0) {
      nextAgent.models = nextModels;
    }
    agents.defaults = nextAgent;
  }

  return {
    ...cfg,
    ...(providerConfig ? { models: { ...cfg.models, providers: nextProviders } } : {}),
    ...(agents ? { agents } : {}),
  };
}

export function applyAgentDefaults(cfg: OpenClawConfig): OpenClawConfig {
  const defaults = cfg.agents?.defaults;
  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...defaults,
        maxConcurrent: asFiniteNumber(defaults?.maxConcurrent) ?? resolveAgentMaxConcurrent(),
        subagents: {
          ...defaults?.subagents,
          maxConcurrent:
            asFiniteNumber(defaults?.subagents?.maxConcurrent) ?? DEFAULT_SUBAGENT_MAX_CONCURRENT,
          archiveAfterMinutes:
            asFiniteNumber(defaults?.subagents?.archiveAfterMinutes) ??
            DEFAULT_SUBAGENT_ARCHIVE_AFTER_MINUTES,
        },
      },
    },
  };
}

export function hasAnthropicDefaultSignal(cfg: OpenClawConfig, env: NodeJS.ProcessEnv): boolean {
  if (env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_OAUTH_TOKEN?.trim()) {
    return true;
  }
  const isAnthropicProvider = (provider: string) => {
    const normalized = normalizeProviderId(provider);
    return normalized === "anthropic" || normalized === "claude-cli";
  };
  const profiles = cfg.auth?.profiles;
  if (
    profiles &&
    Object.values(profiles).some((profile) => isAnthropicProvider(profile?.provider))
  ) {
    return true;
  }
  const order = cfg.auth?.order;
  return Object.keys(order ?? {}).some(
    (provider) => isAnthropicProvider(provider) && order?.[provider] !== undefined,
  );
}

export function applyContextPruningDefaults(
  cfg: OpenClawConfig,
  options: ProviderPolicyDefaultsOptions = {},
): OpenClawConfig {
  if (!cfg.agents?.defaults) {
    return cfg;
  }
  const env = options.env ?? process.env;
  if (!hasAnthropicDefaultSignal(cfg, env)) {
    return cfg;
  }
  return applyProviderConfigDefaultsForConfig({
    provider: "anthropic",
    config: cfg,
    env,
    manifestRegistry: options.manifestRegistry,
    loadManifestRegistry: options.loadManifestRegistry,
  });
}
