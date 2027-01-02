import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sortUniqueStrings } from "@openclaw/normalization-core/string-normalization";
import {
  resolveAgentConfig,
  resolveAgentEffectiveModelPrimary,
  resolveDefaultAgentDir,
} from "../agents/agent-scope.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { resolveAgentHarnessPolicy } from "../agents/harness/policy.js";
import { createPickerListingPolicy } from "../agents/model-catalog-account-outcomes.js";
import { loadPreparedModelCatalogView } from "../agents/model-catalog-view.js";
import {
  resolveLogicalModelCatalogEntryState,
  resolveLogicalVisibleModelCatalog,
} from "../agents/model-catalog-visibility.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import {
  createProviderAuthChecker,
  type ProviderModelAuthChecker,
} from "../agents/model-provider-auth.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { formatLiteralProviderPrefixedModelRef } from "../agents/model-ref-shared.js";
import { createModelPickerVisibleProviderPredicate } from "../agents/model-runtime-aliases.js";
import {
  buildModelAliasIndex,
  type ModelAliasIndex,
  modelKey,
  normalizeModelRef,
  normalizeProviderId,
  resolveConfiguredModelRef,
  resolveModelRefFromString,
} from "../agents/model-selection.js";
import { openAIModelCatalogRoutePolicy } from "../agents/openai-model-routes.js";
import { formatTokenK } from "../commands/models/shared.js";
import {
  normalizeAgentModelRefForConfig,
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryValue,
  toAgentModelListLike,
} from "../config/model-input.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadManifestMetadataSnapshot } from "../plugins/manifest-contract-eligibility.js";
import { resolveOwningPluginIdsForProviderRef } from "../plugins/providers.js";
import type { RuntimeEnv } from "../runtime.js";
import { t } from "../wizard/i18n/index.js";
import type { WizardPrompter, WizardSelectOption } from "../wizard/prompts.js";
import { createPickerSeeds, normalizeModelKeys } from "./model-picker-allowlist.js";
import {
  loadResolvedModelPickerRuntime,
  applyProviderModelSelection,
  resolveProviderPluginSetupOptions,
} from "./model-picker-provider-setup.js";

const KEEP_VALUE = "__keep__";
const MANUAL_VALUE = "__manual__";
const BROWSE_VALUE = "__browse__";
const PROVIDER_FILTER_THRESHOLD = 30;
const EMPTY_LITERAL_PREFIX_PROVIDERS = new Set<string>();
type ModelRouteRuntimeResolver = (params: {
  provider: string;
  modelId: string;
  api?: string | null;
  baseUrl?: unknown;
}) => "codex" | "openclaw" | undefined;

const HIDDEN_ROUTER_MODELS = new Set(["openrouter/auto"]);

function formatKeepCurrentModelLabel(params: {
  configuredRaw?: string;
  configuredLabel: string;
  resolvedKey: string;
}): string {
  return params.configuredRaw
    ? t("wizard.model.keepCurrent", { value: params.configuredLabel })
    : t("wizard.model.keepCurrentDefault", { value: params.resolvedKey });
}

function formatModelRefLabel(params: {
  provider: string;
  model: string;
  key: string;
  literalPrefixProviders: Set<string>;
}): string {
  const providerId = normalizeProviderId(params.provider);
  const modelId = params.model.trim().toLowerCase();
  return providerId &&
    params.literalPrefixProviders.has(providerId) &&
    modelId.startsWith(`${providerId}/`)
    ? formatLiteralProviderPrefixedModelRef(params.provider, params.key)
    : params.key;
}

type PromptDefaultModelParams = {
  config: OpenClawConfig;
  configBeforeSetup?: OpenClawConfig;
  prompter: WizardPrompter;
  allowKeep?: boolean;
  allowSkipUnconfigured?: boolean;
  includeProviderPluginSetups?: boolean;
  loadCatalog?: boolean;
  browseCatalogOnDemand?: boolean;
  preferredProvider?: string;
  agentId?: string;
  agentDir?: string;
  workspaceDir?: string;
  runtime?: RuntimeEnv;
};

type PromptDefaultModelResult = { model?: string; config?: OpenClawConfig };
type PromptModelAllowlistResult = { models?: string[]; scopeKeys?: string[] };

function resolveConfiguredModelKeys(cfg: OpenClawConfig): string[] {
  const models = cfg.agents?.defaults?.models ?? {};
  return Object.keys(models)
    .map((key) => key.trim())
    .filter((key) => key.length > 0);
}

function resolveModelPickerConfig(cfg: OpenClawConfig, agentId?: string): OpenClawConfig {
  if (!agentId) {
    return cfg;
  }
  const agent = resolveAgentConfig(cfg, agentId);
  if (agent?.model === undefined && agent?.models === undefined) {
    return cfg;
  }
  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...cfg.agents?.defaults,
        ...(agent.model !== undefined
          ? {
              model: {
                ...toAgentModelListLike(agent.model),
                primary: resolveAgentEffectiveModelPrimary(cfg, agentId),
              },
            }
          : {}),
        ...(agent.models !== undefined
          ? { models: { ...cfg.agents?.defaults?.models, ...agent.models } }
          : {}),
      },
    },
  };
}

async function resolvePickerLogicalCatalog(params: {
  cfg: OpenClawConfig;
  snapshot: ModelCatalogSnapshot;
  canOffer: ReturnType<typeof createPickerListingPolicy>;
  catalog: ModelCatalogEntry[];
  routeVariants: readonly ModelCatalogEntry[];
  defaultModel: ReturnType<typeof resolveConfiguredModelRef>;
  workspaceDir?: string;
  hasAuth: ProviderModelAuthChecker;
}): Promise<ModelCatalogEntry[]> {
  const sourceOrder = new Map<string, number>();
  for (const entry of params.catalog) {
    const key =
      openAIModelCatalogRoutePolicy.resolveIdentity(entry)?.key ?? modelCatalogEntryKey(entry);
    if (!sourceOrder.has(key)) {
      sourceOrder.set(key, sourceOrder.size);
    }
  }
  const excluded = new Set<string>();
  const catalog = await resolveLogicalVisibleModelCatalog({
    cfg: params.cfg,
    catalog: params.catalog.filter((entry) => entry.inference?.chatEvidence !== "unlikely"),
    defaultProvider: DEFAULT_PROVIDER,
    defaultModel: params.defaultModel,
    ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
    view: "all",
    routeVariants: params.routeVariants,
    evaluateEntry: async (entry, routeVariants) => {
      const identity = openAIModelCatalogRoutePolicy.resolveIdentity(entry);
      const evaluation = await params.hasAuth.evaluateModelAuth(entry.provider, {
        modelId: identity?.id ?? entry.id,
        observedRoutes: routeVariants.map((variant) => ({
          api: variant.api,
          baseUrl: variant.baseUrl,
        })),
      });
      if (!params.canOffer(entry, params.snapshot, evaluation)) {
        excluded.add(modelCatalogEntryKey(entry));
      }
      return resolveLogicalModelCatalogEntryState({
        evaluation,
      });
    },
  });
  return catalog
    .filter((entry) => !excluded.has(modelCatalogEntryKey(entry)))
    .toSorted((left, right) => {
      const leftKey =
        openAIModelCatalogRoutePolicy.resolveIdentity(left)?.key ?? modelCatalogEntryKey(left);
      const rightKey =
        openAIModelCatalogRoutePolicy.resolveIdentity(right)?.key ?? modelCatalogEntryKey(right);
      return (
        (sourceOrder.get(leftKey) ?? Number.MAX_SAFE_INTEGER) -
        (sourceOrder.get(rightKey) ?? Number.MAX_SAFE_INTEGER)
      );
    });
}

function resolveFallbackModelKeys(params: {
  cfg: OpenClawConfig;
  rawFallbacks: string[];
  defaultProvider: string;
  aliasIndex: ModelAliasIndex;
}): string[] {
  return normalizeModelKeys(
    params.rawFallbacks.flatMap((value) => {
      const raw = normalizeOptionalString(value);
      if (!raw) {
        return [];
      }
      const resolved = resolveModelRefFromString({
        cfg: params.cfg,
        raw,
        defaultProvider: params.defaultProvider,
        aliasIndex: params.aliasIndex,
      });
      return resolved ? [modelKey(resolved.ref.provider, resolved.ref.model)] : [];
    }),
  );
}

function createModelRouteRuntimeResolver(params: {
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): ModelRouteRuntimeResolver {
  return (route) => {
    const policy = resolveAgentHarnessPolicy({
      provider: route.provider,
      modelId: route.modelId,
      modelApi: route.api,
      modelBaseUrl: route.baseUrl,
      config: params.config,
      env: params.env,
    });
    return policy.runtime === "codex"
      ? "codex"
      : policy.runtime === "openclaw"
        ? "openclaw"
        : undefined;
  };
}

async function resolveLiteralPrefixProviderIds(params: {
  cfg: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  providerRefs?: readonly string[];
}): Promise<Set<string>> {
  const { resolvePluginProviders } = await loadResolvedModelPickerRuntime();
  const providers = resolvePluginProviders({
    config: params.cfg,
    workspaceDir: params.workspaceDir,
    env: params.env,
    activate: false,
    cache: false,
    includeUntrustedWorkspacePlugins: false,
    ...(params.providerRefs?.length ? { providerRefs: params.providerRefs } : {}),
  });
  const ids = new Set<string>();
  for (const provider of providers) {
    if (!provider.preserveLiteralProviderPrefix) {
      continue;
    }
    const id = normalizeProviderId(provider.id);
    if (id) {
      ids.add(id);
    }
    for (const alias of provider.aliases ?? []) {
      const aliasId = normalizeProviderId(alias);
      if (aliasId) {
        ids.add(aliasId);
      }
    }
  }
  return ids;
}

function modelCatalogEntryKey(entry: { provider: string; id: string }): string {
  const normalizedRef = normalizeModelRef(entry.provider, entry.id);
  return modelKey(normalizedRef.provider, normalizedRef.model);
}

async function addModelSelectOption(params: {
  entry: {
    provider: string;
    id: string;
    name?: string;
    contextWindow?: number;
    reasoning?: boolean;
    api?: string | null;
    baseUrl?: unknown;
  };
  options: WizardSelectOption[];
  seen: Set<string>;
  aliasIndex: ReturnType<typeof buildModelAliasIndex>;
  hasAuth: ProviderModelAuthChecker;
  literalPrefixProviders?: Set<string>;
  fallbackHint?: string;
  isVisibleProvider: (provider: string) => boolean;
  resolveModelRouteRuntime: ModelRouteRuntimeResolver;
}) {
  const normalizedRef = normalizeModelRef(params.entry.provider, params.entry.id);
  const key = modelKey(normalizedRef.provider, normalizedRef.model);
  if (
    params.seen.has(key) ||
    HIDDEN_ROUTER_MODELS.has(key) ||
    !params.isVisibleProvider(normalizedRef.provider)
  ) {
    return;
  }
  const hints: string[] = [];
  if (params.entry.name && params.entry.name !== params.entry.id) {
    hints.push(params.entry.name);
  }
  if (params.entry.contextWindow) {
    hints.push(`ctx ${formatTokenK(params.entry.contextWindow)}`);
  }
  if (params.entry.reasoning) {
    hints.push("reasoning");
  }
  const aliases = params.aliasIndex.byKey.get(key);
  if (aliases?.length) {
    hints.push(`alias: ${aliases.join(", ")}`);
  }
  if (normalizedRef.provider === "openai") {
    const route = params.resolveModelRouteRuntime({
      provider: normalizedRef.provider,
      modelId: normalizedRef.model,
      api: params.entry.api,
      baseUrl: params.entry.baseUrl,
    });
    if (route) {
      hints.push(route === "codex" ? "Codex runtime route" : "OpenClaw runtime route");
    }
  }
  if (
    !(await params.hasAuth(normalizedRef.provider, {
      modelId: normalizedRef.model,
      api: params.entry.api,
      baseUrl: params.entry.baseUrl,
    }))
  ) {
    return;
  }
  const label = formatModelRefLabel({
    provider: normalizedRef.provider,
    model: normalizedRef.model,
    key,
    literalPrefixProviders: params.literalPrefixProviders ?? EMPTY_LITERAL_PREFIX_PROVIDERS,
  });
  params.options.push({
    value: key,
    label,
    hint: hints.length > 0 ? hints.join(" · ") : params.fallbackHint,
  });
  params.seen.add(key);
}

function splitModelKey(key: string): { provider: string; id: string } | undefined {
  const slashIndex = key.indexOf("/");
  if (slashIndex <= 0 || slashIndex >= key.length - 1) {
    return undefined;
  }
  return {
    provider: key.slice(0, slashIndex),
    id: key.slice(slashIndex + 1),
  };
}

function createPreferredProviderMatcher(params: {
  preferredProvider: string;
  cfg: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): (entryProvider: string) => boolean {
  const normalizedPreferredProvider = normalizeProviderId(params.preferredProvider);
  const preferredOwnerPluginIds = resolveOwningPluginIdsForProviderRef({
    provider: normalizedPreferredProvider,
    config: params.cfg,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const preferredOwnerPluginIdSet = preferredOwnerPluginIds
    ? new Set(preferredOwnerPluginIds)
    : undefined;
  const entryProviderCache = new Map<string, boolean>();
  return (entryProvider: string) => {
    const normalizedEntryProvider = normalizeProviderId(entryProvider);
    if (normalizedEntryProvider === normalizedPreferredProvider) {
      return true;
    }
    const cached = entryProviderCache.get(normalizedEntryProvider);
    if (cached !== undefined) {
      return cached;
    }
    if (!preferredOwnerPluginIdSet) {
      entryProviderCache.set(normalizedEntryProvider, false);
      return false;
    }
    const value =
      resolveOwningPluginIdsForProviderRef({
        provider: normalizedEntryProvider,
        config: params.cfg,
        workspaceDir: params.workspaceDir,
        env: params.env,
      })?.some((pluginId) => preferredOwnerPluginIdSet.has(pluginId)) ?? false;
    entryProviderCache.set(normalizedEntryProvider, value);
    return value;
  };
}

export async function promptDefaultModel(
  params: PromptDefaultModelParams,
): Promise<PromptDefaultModelResult> {
  const cfg = params.config;
  const pickerConfig = resolveModelPickerConfig(cfg, params.agentId);
  const pickerAgentDir = params.agentDir ?? resolveDefaultAgentDir(cfg);
  const includeProviderPluginSetups = params.includeProviderPluginSetups ?? false;
  const loadCatalog = params.loadCatalog ?? true;
  const browseCatalogOnDemand = params.browseCatalogOnDemand ?? false;
  const preferredProvider = normalizeProviderId(params.preferredProvider ?? "") || undefined;
  const providerScopedCatalog = Boolean(browseCatalogOnDemand && preferredProvider);
  const configuredRaw = resolveAgentModelPrimaryValue(pickerConfig.agents?.defaults?.model) ?? "";
  const useStaticModelNormalization = !loadCatalog || browseCatalogOnDemand;
  const resolved = resolveConfiguredModelRef({
    cfg: pickerConfig,
    defaultProvider: DEFAULT_PROVIDER,
    allowPluginNormalization: useStaticModelNormalization ? false : undefined,
  });
  const canOffer = createPickerListingPolicy(
    loadManifestMetadataSnapshot({ config: cfg, workspaceDir: params.workspaceDir }),
  );
  const resolvedKey = resolved ? modelKey(resolved.provider, resolved.model) : "";
  const canSeed = resolved && canOffer({ provider: resolved.provider, id: resolved.model });
  const allowKeep = (params.allowKeep ?? true) && Boolean(resolved && (configuredRaw || canSeed));
  const configuredKey = configuredRaw && canSeed ? resolvedKey : "";
  const promptManual = async (allowBlank = allowKeep): Promise<PromptDefaultModelResult> => {
    const modelInput = await params.prompter.text({
      message: allowBlank
        ? t("wizard.model.defaultModelBlankToKeep")
        : t("wizard.model.defaultModel"),
      initialValue: canSeed ? configuredRaw || resolvedKey || undefined : undefined,
      placeholder: "provider/model",
      validate: allowBlank
        ? undefined
        : (value) => (normalizeOptionalString(value) ? undefined : t("common.required")),
    });
    const model = normalizeAgentModelRefForConfig(modelInput ?? "");
    return model ? { model } : {};
  };
  let literalPrefixProvidersCache: Set<string> | undefined;
  const resolveCachedLiteralPrefixProviders = async () => {
    if (!literalPrefixProvidersCache) {
      literalPrefixProvidersCache = await resolveLiteralPrefixProviderIds({
        cfg,
        workspaceDir: params.workspaceDir,
        ...(providerScopedCatalog && preferredProvider
          ? { providerRefs: [preferredProvider] }
          : {}),
      });
    }
    return literalPrefixProvidersCache;
  };
  const formatConfiguredDisplayLabel = (literalPrefixProviders: Set<string>) =>
    resolved
      ? formatModelRefLabel({
          provider: resolved.provider,
          model: resolved.model,
          key: configuredRaw || resolvedKey,
          literalPrefixProviders,
        })
      : configuredRaw;

  const offerCatalogBrowse =
    loadCatalog &&
    browseCatalogOnDemand &&
    allowKeep &&
    (!preferredProvider || normalizeProviderId(resolved?.provider ?? "") === preferredProvider);

  if (offerCatalogBrowse || !loadCatalog) {
    const configuredLabel =
      resolved && normalizeProviderId(resolved.provider)
        ? formatConfiguredDisplayLabel(await resolveCachedLiteralPrefixProviders())
        : configuredRaw || resolvedKey;
    const options: WizardSelectOption[] = [];
    const canSkipUnconfigured = !resolved && params.allowSkipUnconfigured;
    if (allowKeep) {
      options.push({
        value: KEEP_VALUE,
        label: formatKeepCurrentModelLabel({ configuredRaw, configuredLabel, resolvedKey }),
        hint:
          configuredRaw && configuredRaw !== resolvedKey
            ? t("wizard.model.resolvesTo", { value: resolvedKey })
            : undefined,
      });
    } else if (canSkipUnconfigured) {
      options.push({ value: KEEP_VALUE, label: t("common.skipForNow") });
    }
    options.push({ value: MANUAL_VALUE, label: t("wizard.model.enterManually") });
    if (offerCatalogBrowse) {
      options.push({
        value: BROWSE_VALUE,
        label: t("wizard.model.browseAll"),
        hint: t("wizard.model.loadsProviderCatalogs"),
      });
    } else if (configuredKey && !options.some((option) => option.value === configuredKey)) {
      options.push({
        value: configuredKey,
        label: configuredKey,
        hint: t("wizard.model.current"),
      });
    }
    const selection = await params.prompter.select({
      message: t("wizard.model.defaultModel"),
      options,
      initialValue: allowKeep || canSkipUnconfigured ? KEEP_VALUE : configuredKey || MANUAL_VALUE,
      searchable: false,
    });
    if (selection === KEEP_VALUE) {
      return {};
    }
    if (selection === MANUAL_VALUE) {
      return promptManual(false);
    }
    if (!offerCatalogBrowse || selection !== BROWSE_VALUE) {
      return { model: selection };
    }
  }

  const catalogProgress = params.prompter.progress(t("wizard.model.loadingModels"));
  let catalogSnapshot: ModelCatalogSnapshot;
  try {
    catalogSnapshot = (
      await loadPreparedModelCatalogView({
        kind: "picker",
        config: cfg,
        preferredProvider: providerScopedCatalog ? preferredProvider : undefined,
        preferLiveProviderCatalog: providerScopedCatalog,
        providerScoped: providerScopedCatalog,
        agentDir: pickerAgentDir,
        ...(params.workspaceDir !== undefined ? { workspaceDir: params.workspaceDir } : {}),
      })
    ).snapshot;
  } finally {
    catalogProgress.stop();
  }
  const catalog = catalogSnapshot.entries;
  if (catalog.length === 0) {
    return promptManual();
  }

  const aliasIndex = buildModelAliasIndex({
    cfg: pickerConfig,
    defaultProvider: DEFAULT_PROVIDER,
  });
  const hasAuth = createProviderAuthChecker({
    cfg,
    agentId: params.agentId,
    workspaceDir: params.workspaceDir,
    agentDir: pickerAgentDir,
  });
  const resolveModelRouteRuntime = createModelRouteRuntimeResolver({
    config: cfg,
  });
  const models = await resolvePickerLogicalCatalog({
    cfg: pickerConfig,
    canOffer,
    snapshot: catalogSnapshot,
    catalog,
    routeVariants: catalogSnapshot.routeVariants,
    defaultModel: resolved,
    ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
    hasAuth,
  });
  if (models.length === 0) {
    return promptManual();
  }

  const isVisibleProvider = createModelPickerVisibleProviderPredicate({
    config: cfg,
    includeSetupRegistry: !providerScopedCatalog,
  });
  const matchesPreferredProvider = preferredProvider
    ? createPreferredProviderMatcher({
        preferredProvider,
        cfg,
        workspaceDir: params.workspaceDir,
      })
    : undefined;
  const prompter = params.prompter;
  let filteredModels = models.filter((entry) => isVisibleProvider(entry.provider));
  const providerCounts = new Map<string, number>();
  for (const { provider } of filteredModels) {
    providerCounts.set(provider, (providerCounts.get(provider) ?? 0) + 1);
  }
  const shouldPromptProvider =
    !matchesPreferredProvider &&
    providerCounts.size > 1 &&
    filteredModels.length > PROVIDER_FILTER_THRESHOLD;
  if (shouldPromptProvider) {
    const selection = await prompter.select({
      message: t("wizard.model.filterByProvider"),
      options: [
        { value: "*", label: t("wizard.model.allProviders") },
        ...sortUniqueStrings(providerCounts.keys()).map((provider) => {
          const count = providerCounts.get(provider)!;
          return {
            value: provider,
            label: provider,
            hint: t("wizard.model.modelCount", { count, plural: count === 1 ? "" : "s" }),
          };
        }),
      ],
      searchable: true,
    });
    if (selection !== "*") {
      filteredModels = filteredModels.filter((entry) => entry.provider === selection);
    }
  }
  if (matchesPreferredProvider) {
    const filtered = filteredModels.filter((entry) => matchesPreferredProvider(entry.provider));
    if (filtered.length > 0) {
      filteredModels = filtered;
    }
  }
  if (filteredModels.length === 0) {
    return promptManual();
  }
  const literalPrefixProviders = await resolveCachedLiteralPrefixProviders();

  const configuredLabel = formatConfiguredDisplayLabel(literalPrefixProviders);

  const options: WizardSelectOption[] = [];
  if (allowKeep) {
    options.push({
      value: KEEP_VALUE,
      label: formatKeepCurrentModelLabel({ configuredRaw, configuredLabel, resolvedKey }),
    });
  }
  options.push({ value: MANUAL_VALUE, label: t("wizard.model.enterManually") });
  if (includeProviderPluginSetups && params.agentDir && !providerScopedCatalog) {
    options.push(
      ...(await resolveProviderPluginSetupOptions({
        cfg,
        workspaceDir: params.workspaceDir,
      })),
    );
  }

  const seen = new Set<string>();
  for (const entry of filteredModels) {
    await addModelSelectOption({
      entry,
      options,
      seen,
      aliasIndex,
      hasAuth,
      literalPrefixProviders,
      isVisibleProvider,
      resolveModelRouteRuntime,
    });
  }
  if (configuredKey && !seen.has(configuredKey)) {
    options.push({
      value: configuredKey,
      label: configuredLabel,
      hint: t("wizard.model.currentNotInCatalog"),
    });
  }

  const firstPreferredModel = preferredProvider
    ? filteredModels.find((entry) => matchesPreferredProvider?.(entry.provider))
    : undefined;
  const firstPreferredModelKey = firstPreferredModel
    ? modelCatalogEntryKey(firstPreferredModel)
    : undefined;
  const currentChoice = configuredRaw && seen.has(resolvedKey) ? resolvedKey : configuredKey;
  let initialValue: string | undefined = allowKeep ? KEEP_VALUE : currentChoice || undefined;
  if (!allowKeep && firstPreferredModelKey) {
    initialValue = firstPreferredModelKey;
  } else if (
    allowKeep &&
    firstPreferredModelKey &&
    preferredProvider &&
    !matchesPreferredProvider?.(resolved?.provider ?? "")
  ) {
    initialValue = firstPreferredModelKey;
  }

  const selection = await params.prompter.select({
    message: t("wizard.model.defaultModel"),
    options,
    initialValue,
    searchable: true,
  });
  const selectedValue = selection ?? "";
  if (selectedValue === KEEP_VALUE) {
    return {};
  }
  if (selectedValue === MANUAL_VALUE) {
    return promptManual(false);
  }

  return await applyProviderModelSelection({
    selection: selectedValue,
    cfg,
    configBeforeSetup: params.configBeforeSetup,
    prompter: params.prompter,
    agentDir: params.agentDir,
    workspaceDir: params.workspaceDir,
    runtime: params.runtime,
  });
}

export async function promptModelAllowlist(params: {
  config: OpenClawConfig;
  prompter: WizardPrompter;
  message?: string;
  agentId?: string;
  agentDir?: string;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  allowedKeys?: string[];
  initialSelections?: string[];
  preferredProvider?: string;
  loadCatalog?: boolean;
  providerScopedCatalog?: boolean;
  restrictsPicker?: boolean;
}): Promise<PromptModelAllowlistResult> {
  const cfg = resolveModelPickerConfig(params.config, params.agentId);
  const pickerAgentDir = params.agentDir ?? resolveDefaultAgentDir(cfg, params.env ?? process.env);
  const canOffer = createPickerListingPolicy(
    loadManifestMetadataSnapshot({
      config: cfg,
      workspaceDir: params.workspaceDir,
      env: params.env,
    }),
  );
  const canSeed = (key: string) => {
    const entry = splitModelKey(splitTrailingAuthProfile(key).model);
    return !entry || Boolean(canOffer(entry));
  };
  const existingKeys = resolveConfiguredModelKeys(cfg);
  const configuredRaw = resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model) ?? "";
  const allowedKeys = normalizeModelKeys(params.allowedKeys ?? []);
  const preferredProvider = normalizeProviderId(params.preferredProvider ?? "") || undefined;
  const resolved = resolveConfiguredModelRef({ cfg, defaultProvider: DEFAULT_PROVIDER });
  const resolvedKey = resolved ? modelKey(resolved.provider, resolved.model) : "";
  const resolvedProvider = resolved?.provider ?? DEFAULT_PROVIDER;
  const aliasIndex = buildModelAliasIndex({
    cfg,
    defaultProvider: DEFAULT_PROVIDER,
  });
  const fallbackAliasIndex =
    resolvedProvider === DEFAULT_PROVIDER
      ? aliasIndex
      : buildModelAliasIndex({
          cfg,
          defaultProvider: resolvedProvider,
        });
  const fallbackKeys = resolveFallbackModelKeys({
    cfg,
    rawFallbacks: resolveAgentModelFallbackValues(cfg.agents?.defaults?.model),
    defaultProvider: resolvedProvider,
    aliasIndex: fallbackAliasIndex,
  });
  const initialSeeds = normalizeModelKeys([
    ...existingKeys,
    resolvedKey,
    ...fallbackKeys,
    ...(params.initialSelections ?? []),
  ]);
  const seeds = createPickerSeeds({
    ...params,
    canSeed,
    initialSeeds,
    primary: resolvedKey,
    fallbacks: fallbackKeys,
  });
  const hasRealSeed =
    existingKeys.length > 0 ||
    fallbackKeys.length > 0 ||
    (params.initialSelections?.length ?? 0) > 0 ||
    configuredRaw.length > 0;
  const hasAuth = createProviderAuthChecker({
    cfg,
    agentId: params.agentId,
    workspaceDir: params.workspaceDir,
    agentDir: pickerAgentDir,
    env: params.env,
  });
  const resolveModelRouteRuntime = createModelRouteRuntimeResolver({
    config: cfg,
    env: params.env,
  });
  const matchesPreferredProvider = preferredProvider
    ? createPreferredProviderMatcher({
        preferredProvider,
        cfg,
        workspaceDir: params.workspaceDir,
        env: params.env,
      })
    : undefined;
  const loadCatalog = params.loadCatalog ?? true;

  const restrictsPicker = params.restrictsPicker ?? true;
  const promptSelection = async (
    options: WizardSelectOption[],
    initialKeys: string[],
    scopeKeys?: string[],
  ): Promise<PromptModelAllowlistResult> => {
    if (options.length === 0) {
      return {};
    }
    const selection = await params.prompter.multiselect({
      message:
        params.message ??
        t(restrictsPicker ? "wizard.model.allowlistPicker" : "wizard.model.fallbackPicker"),
      options,
      initialValues: initialKeys.length > 0 ? initialKeys : undefined,
      searchable: true,
    });
    const selected = normalizeModelKeys(selection);
    if (selected.length === 0 && (scopeKeys || existingKeys.length > 0)) {
      const confirmed = await params.prompter.confirm({
        message: t(
          restrictsPicker
            ? scopeKeys
              ? "wizard.model.removeProviderModels"
              : "wizard.model.clearAllowlist"
            : "wizard.model.clearFallbacks",
        ),
        initialValue: false,
      });
      if (!confirmed) {
        return {};
      }
    }
    return scopeKeys
      ? { models: selected, scopeKeys }
      : {
          models: seeds.retainHidden(
            selected,
            options.map(({ value }) => value),
          ),
        };
  };

  const scopedFastKeys =
    allowedKeys.length > 0
      ? allowedKeys
      : !loadCatalog && preferredProvider && hasRealSeed
        ? initialSeeds.filter((key) => {
            const entry = splitModelKey(key);
            return entry ? matchesPreferredProvider?.(entry.provider) === true : false;
          })
        : [];
  if (scopedFastKeys.length > 0) {
    const isVisibleProvider = createModelPickerVisibleProviderPredicate({
      config: cfg,
      env: params.env,
      includeSetupRegistry: true,
    });
    const scopeKeys = scopedFastKeys.filter(canSeed);
    if (!scopeKeys.length) {
      return {};
    }
    const initialKeys = seeds.scoped(scopeKeys);
    const options: WizardSelectOption[] = [];
    const seen = new Set<string>();
    for (const key of scopeKeys) {
      const entry = splitModelKey(key);
      if (!entry) {
        continue;
      }
      await addModelSelectOption({
        entry,
        options,
        seen,
        aliasIndex,
        hasAuth,
        isVisibleProvider,
        resolveModelRouteRuntime,
        fallbackHint:
          allowedKeys.length > 0 ? t("wizard.model.allowed") : t("wizard.model.configured"),
      });
    }
    return promptSelection(options, initialKeys, scopeKeys);
  }

  if (!loadCatalog) {
    return {};
  }

  const allowlistProgress = params.prompter.progress(t("wizard.model.loadingModels"));
  let catalogSnapshot: ModelCatalogSnapshot;
  try {
    catalogSnapshot = (
      await loadPreparedModelCatalogView({
        kind: "picker",
        config: cfg,
        preferredProvider,
        preferLiveProviderCatalog: Boolean(preferredProvider),
        providerScoped: Boolean(preferredProvider && params.providerScopedCatalog),
        allowStaticFallbackCatalog: !params.providerScopedCatalog,
        includeConfiguredProvider: matchesPreferredProvider,
        agentDir: pickerAgentDir,
        ...(params.workspaceDir !== undefined ? { workspaceDir: params.workspaceDir } : {}),
        ...(params.env !== undefined ? { env: params.env } : {}),
      })
    ).snapshot;
  } finally {
    allowlistProgress.stop();
  }
  let catalog = catalogSnapshot.entries;
  catalog = await resolvePickerLogicalCatalog({
    cfg,
    canOffer,
    snapshot: catalogSnapshot,
    catalog,
    routeVariants: catalogSnapshot.routeVariants,
    defaultModel: resolved,
    ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
    hasAuth,
  });
  if (catalog.length === 0) {
    const textPrompt = seeds.text(existingKeys);
    const raw = await params.prompter.text({
      message: params.message ?? textPrompt.message,
      initialValue: textPrompt.initialValue,
      placeholder: "provider/model, other-provider/model",
    });
    const models = normalizeModelKeys((raw ?? "").split(","));
    return models.length > 0 ? { models: seeds.retainHidden(models, []) } : {};
  }

  const literalPrefixProviders = await resolveLiteralPrefixProviderIds({
    cfg,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const isVisibleProvider = createModelPickerVisibleProviderPredicate({
    config: cfg,
    env: params.env,
    includeSetupRegistry: true,
  });
  const isVisibleModelRef = (ref: string): boolean => {
    if (!canSeed(ref) && !catalog.some((entry) => modelCatalogEntryKey(entry) === ref)) {
      return false;
    }
    const separatorIndex = ref.indexOf("/");
    return separatorIndex <= 0 || isVisibleProvider(ref.slice(0, separatorIndex));
  };

  const options: WizardSelectOption[] = [];
  const seen = new Set<string>();
  const allowedCatalog = catalog.filter((entry) => isVisibleProvider(entry.provider));
  const filteredCatalog =
    preferredProvider && allowedCatalog.some((entry) => matchesPreferredProvider?.(entry.provider))
      ? allowedCatalog.filter((entry) => matchesPreferredProvider?.(entry.provider))
      : allowedCatalog;
  const scopedConfiguredKeys = preferredProvider
    ? existingKeys.filter((key) => {
        if (!isVisibleModelRef(key)) {
          return false;
        }
        const entry = splitModelKey(key);
        return entry ? matchesPreferredProvider?.(entry.provider) === true : false;
      })
    : [];

  const scopeKeys = preferredProvider
    ? normalizeModelKeys([
        ...filteredCatalog.map((entry) => modelKey(entry.provider, entry.id)),
        ...scopedConfiguredKeys,
      ])
    : undefined;
  const selectableInitialSeeds = scopeKeys ? seeds.scoped(scopeKeys) : initialSeeds;
  const initialKeys = selectableInitialSeeds.filter(isVisibleModelRef);

  for (const entry of filteredCatalog) {
    await addModelSelectOption({
      entry,
      options,
      seen,
      aliasIndex,
      hasAuth,
      literalPrefixProviders,
      isVisibleProvider,
      resolveModelRouteRuntime,
    });
  }

  for (const key of initialKeys) {
    if (seen.has(key)) {
      continue;
    }
    options.push({
      value: key,
      label: key,
      hint: t("wizard.model.configuredNotInCatalog"),
    });
    seen.add(key);
  }
  return promptSelection(options, initialKeys, scopeKeys);
}

export function applyModelFallbacksFromSelection(
  cfg: OpenClawConfig,
  selection: string[],
  opts: { scopeKeys?: string[]; fallbacksOnly?: boolean } = {},
): OpenClawConfig {
  const normalized = normalizeModelKeys(selection);
  const scopeKeys = opts.scopeKeys ? normalizeModelKeys(opts.scopeKeys) : [];
  const scopeKeySet = scopeKeys.length > 0 ? new Set(scopeKeys) : null;
  if (normalized.length === 0 && !scopeKeySet) {
    return cfg;
  }

  const resolved = resolveConfiguredModelRef({ cfg, defaultProvider: DEFAULT_PROVIDER });
  const resolvedKey = resolved ? modelKey(resolved.provider, resolved.model) : "";
  const resolvedProvider = resolved?.provider ?? DEFAULT_PROVIDER;
  const includesResolvedPrimary = normalized.includes(resolvedKey);
  if (!includesResolvedPrimary && !scopeKeySet && !opts.fallbacksOnly) {
    return cfg;
  }

  const defaults = cfg.agents?.defaults;
  const existingModel = defaults?.model;
  const existingPrimary =
    typeof existingModel === "string"
      ? existingModel
      : existingModel && typeof existingModel === "object"
        ? existingModel.primary
        : undefined;
  const normalizedExistingPrimary =
    existingPrimary != null ? normalizeAgentModelRefForConfig(existingPrimary) : undefined;
  const preservedModelFields =
    existingModel && typeof existingModel === "object"
      ? (({ fallbacks: _oldFallbacks, ...rest }) => rest)(existingModel)
      : {};

  const aliasIndex = buildModelAliasIndex({
    cfg,
    defaultProvider: resolvedProvider,
  });
  const existingFallbacks = resolveFallbackModelKeys({
    cfg,
    rawFallbacks: resolveAgentModelFallbackValues(existingModel),
    defaultProvider: resolvedProvider,
    aliasIndex,
  });
  const existingFallbackSet = new Set(existingFallbacks);
  const rawSelectedFallbacks = normalized.filter((key) => key !== resolvedKey);
  const selectedFallbacks =
    scopeKeySet && !includesResolvedPrimary && !opts.fallbacksOnly
      ? rawSelectedFallbacks.filter((key) => existingFallbackSet.has(key))
      : rawSelectedFallbacks;
  const isVisibleProvider = createModelPickerVisibleProviderPredicate({
    config: cfg,
    includeSetupRegistry: true,
  });
  const isVisibleModelRef = (ref: string): boolean => {
    const separatorIndex = ref.indexOf("/");
    return separatorIndex <= 0 || isVisibleProvider(ref.slice(0, separatorIndex));
  };
  const selected = new Set(selectedFallbacks);
  const fallbacks: string[] = [];
  for (const fallback of existingFallbacks) {
    const preserve = scopeKeySet ? !scopeKeySet.has(fallback) : !isVisibleModelRef(fallback);
    if (preserve || selected.delete(fallback)) {
      fallbacks.push(fallback);
    }
  }
  for (const fallback of selectedFallbacks) {
    if (selected.has(fallback)) {
      fallbacks.push(fallback);
    }
  }
  const nextModel = {
    ...preservedModelFields,
    ...(normalizedExistingPrimary != null ? { primary: normalizedExistingPrimary } : {}),
    ...(fallbacks.length > 0 ? { fallbacks } : {}),
  };
  if (Object.keys(nextModel).length === 0) {
    if (!defaults || !Object.hasOwn(defaults, "model")) {
      return cfg;
    }
    const { model: _ignoredModel, ...restDefaults } = defaults;
    return {
      ...cfg,
      agents: {
        ...cfg.agents,
        defaults: restDefaults,
      },
    };
  }
  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...defaults,
        model: nextModel,
      },
    },
  };
}
