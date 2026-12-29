import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { raceWithTimeout } from "@openclaw/retry";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import {
  getProviderCatalogRefresh,
  resolveProviderCatalogDiscoveryTimeoutMs,
  withProviderCatalogExpiry,
  withProviderCatalogDiscoveryBudget,
} from "../plugins/provider-catalog-expiry.js";
import {
  resolveProviderCatalogFailure,
  type ProviderCatalogOutcome,
} from "../plugins/provider-catalog-outcome.js";
import {
  isProviderCatalogSourceAllowed,
  resolveConfiguredProviderCatalogBaseUrl,
} from "../plugins/provider-config-owner.js";
import {
  groupPluginDiscoveryProvidersByOrder,
  normalizePluginDiscoveryResult,
  prepareProviderStaticCatalog,
  resolveRuntimePluginDiscoveryProviders,
  runProviderCatalog,
  runProviderStaticCatalog,
  type PreparedProviderStaticCatalog,
} from "../plugins/provider-discovery.js";
import { matchesProviderPluginRef } from "../plugins/provider-registry-shared.js";
import { prepareProviderExternalAuthWithPlugin } from "../plugins/provider-runtime.js";
import { getPluginRuntimeGenerationRegistry } from "../plugins/runtime/generation-state.js";
import { getPluginRuntimeLoadContextState } from "../plugins/runtime/load-context-state.js";
import { resolveManifestSyntheticAuthProviderRefState } from "../plugins/synthetic-auth.runtime.js";
import { resolveNonEnvSecretRefApiKeyMarker } from "../secrets/provider-credential-values.js";
import { runTasksWithConcurrency } from "../utils/run-with-concurrency.js";
import { catalogAuthProfileScope } from "./auth-profiles/runtime-scope.js";
import { ensureAuthProfileStoreAsync } from "./auth-profiles/store-runtime.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { isNonSecretApiKeyMarker } from "./model-auth-markers.js";
import { scopeModelCatalogAuth } from "./model-catalog-auth-scope.js";
import { createPreparedModelCatalogProviderNormalizer } from "./model-catalog-provider-normalizer.js";
import { MODEL_RUNTIME_PROVIDER_DISCOVERY_TIMEOUT_MS } from "./model-catalog-timeouts.js";
import {
  mergeProviderModels,
  normalizeProviderMapKeys,
  type SourceModelFields,
} from "./models-config.merge.js";
import {
  buildPluginCatalogConfig,
  prepareProviderCatalogRun,
  reportProviderCatalogSecretFailure,
} from "./models-config.providers.catalog-context.js";
import {
  resolveImplicitProviderDiscoveryScope,
  type CustomCatalogTarget,
  type ProviderDiscoveryScope,
} from "./models-config.providers.discovery-scope.js";
import type {
  ProviderApiKeyResolver,
  ProviderAuthResolver,
  ProviderConfig,
} from "./models-config.providers.secrets.js";
import {
  createProviderApiKeyResolver,
  createProviderAuthResolver,
  resolveMissingProviderApiKey,
} from "./models-config.providers.secrets.js";
import {
  isRequestWideFailure,
  runProviderIsolated,
  skipFailedProvider,
} from "./provider-failure-isolation.js";

export type DiscoveredCatalogs = Map<string, { pluginId?: string; provider: ProviderConfig }>;

type ImplicitProviderParams = {
  agentDir: string;
  authStore?: AuthProfileStore;
  config?: OpenClawConfig;
  discoveryAuthConfig?: OpenClawConfig;
  discoveryAuthEnv?: NodeJS.ProcessEnv;
  sourceConfigForSecrets?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  workspaceDir?: string;
  explicitProviders?: Record<string, ProviderConfig> | null;
  pluginMetadataSnapshot?: Pick<PluginMetadataSnapshot, "index" | "manifestRegistry" | "owners">;
  preparedStaticProviderCatalog?: PreparedProviderStaticCatalog;
  providerDiscoveryProviderIds?: readonly string[];
  staticCatalogProviderIds?: readonly string[];
  providerDiscoveryTimeoutMs?: number;
  providerDiscoveryEntriesOnly?: boolean;
  onProviderCatalogOutcome?: (outcome: ProviderCatalogOutcome) => void;
  sourceModelFields?: SourceModelFields;
  discoveredCatalogs?: DiscoveredCatalogs;
};

type ImplicitProviderContext = ImplicitProviderParams & {
  customTargets: ReadonlyMap<string, CustomCatalogTarget>;
  authStore: AuthProfileStore;
  env: NodeJS.ProcessEnv;
  providerDiscoveryScope?: ProviderDiscoveryScope;
  resolveProviderApiKey: ProviderApiKeyResolver;
  resolveProviderAuth: ProviderAuthResolver;
  normalizeProviderForScope: (provider: string) => string;
};

function resolveLiveProviderCatalogTimeoutMs(env: NodeJS.ProcessEnv): number | null {
  const live =
    env.OPENCLAW_LIVE_TEST === "1" || env.OPENCLAW_LIVE_GATEWAY === "1" || env.LIVE === "1";
  if (!live) {
    return null;
  }
  const raw = env.OPENCLAW_LIVE_PROVIDER_DISCOVERY_TIMEOUT_MS?.trim();
  if (!raw) {
    return 15_000;
  }
  const parsed = Number(raw);
  return /^[+]?\d+$/.test(raw) && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 15_000;
}

function resolveExistingImplicitProviderFromContext(params: {
  ctx: ImplicitProviderContext;
  providerIds: readonly string[];
}): ProviderConfig | undefined {
  for (const configuredProviders of [
    params.ctx.explicitProviders,
    params.ctx.config?.models?.providers,
  ]) {
    for (const providerId of params.providerIds) {
      const configured = findNormalizedProviderValue(configuredProviders ?? undefined, providerId);
      if (configured) {
        return configured;
      }
    }
  }
  return undefined;
}

function hasRuntimeProviderCatalog(
  provider: import("../plugins/types.js").ProviderPlugin,
): boolean {
  return typeof provider.catalog?.run === "function";
}

async function resolvePluginImplicitProviders(
  ctx: ImplicitProviderContext,
  providers: import("../plugins/types.js").ProviderPlugin[],
  preparedStaticConfigs?: ReadonlyMap<
    string,
    Pick<PreparedProviderStaticCatalog["entries"][number], "providerConfigs" | "failed">
  >,
): Promise<Record<string, ProviderConfig>> {
  const byOrder = groupPluginDiscoveryProvidersByOrder(providers);
  const merged: Record<string, ProviderConfig> = {};
  const selectedProviderIds = ctx.providerDiscoveryScope
    ? new Set([...ctx.providerDiscoveryScope.values()].flat())
    : undefined;
  const catalogCountsByPluginId = new Map<string, number>();
  for (const provider of providers) {
    if (ctx.customTargets.has(provider.id) || (!provider.catalog && !provider.staticCatalog)) {
      continue;
    }
    const pluginId = provider.pluginId ?? normalizeProviderId(provider.id);
    catalogCountsByPluginId.set(pluginId, (catalogCountsByPluginId.get(pluginId) ?? 0) + 1);
  }
  for (const group of Object.values(byOrder)) {
    const discovered: Record<string, ProviderConfig> = {};
    const { results, hasError, firstError } = await runTasksWithConcurrency({
      limit: 4,
      errorMode: "stop",
      tasks: group.map((provider) => async () => {
        const custom = ctx.customTargets.get(provider.id);
        const pluginId = provider.pluginId ?? normalizeProviderId(provider.id);
        const soleCatalog = !custom && catalogCountsByPluginId.get(pluginId) === 1;
        const manifest = custom
          ? undefined
          : ctx.pluginMetadataSnapshot?.manifestRegistry.plugins.find(
              (plugin) => plugin.id === pluginId,
            );
        const useRuntimeCatalog =
          ctx.providerDiscoveryEntriesOnly !== true && hasRuntimeProviderCatalog(provider);
        const useStaticCatalog = Boolean(provider.staticCatalog) && !useRuntimeCatalog;
        const includeProvider = (providerId: string, sourceBaseUrl?: unknown) =>
          isProviderCatalogSourceAllowed({
            provider: providerId,
            config: ctx.config,
            plugin: manifest,
            sourceBaseUrl,
          });
        const canDiscoverProvider = (providerId: string) =>
          includeProvider(
            providerId,
            useRuntimeCatalog
              ? resolveConfiguredProviderCatalogBaseUrl(ctx.config, providerId)
              : undefined,
          );
        const providerIds = custom
          ? [provider.id]
          : ctx.providerDiscoveryScope &&
            (ctx.providerDiscoveryScope.get(pluginId) ?? []).filter(
              (id) =>
                (soleCatalog || matchesProviderPluginRef(provider, id)) && canDiscoverProvider(id),
            );
        const catalogProviderRefs = [
          provider.id,
          ...(provider.aliases ?? []),
          ...(provider.hookAliases ?? []),
          ...(soleCatalog ? (manifest?.providers ?? []) : []),
        ];
        if (
          providerIds?.length === 0 ||
          (providerIds === undefined && !catalogProviderRefs.some(canDiscoverProvider))
        ) {
          return undefined;
        }
        const catalogConfig = custom
          ? { ...ctx.config, models: { providers: { [provider.id]: custom.provider } } }
          : buildPluginCatalogConfig(ctx, provider);
        const resolveCatalogProviderApiKey = (providerId?: string) => {
          const resolvedProviderId = providerId?.trim() || provider.id;
          const resolved = ctx.resolveProviderApiKey(resolvedProviderId);
          if (resolved.apiKey) {
            return resolved;
          }

          if (!matchesProviderPluginRef(provider, resolvedProviderId)) {
            return resolved;
          }

          const synthetic = provider.resolveSyntheticAuth?.({
            config: catalogConfig,
            provider: resolvedProviderId,
            providerConfig: catalogConfig.models?.providers?.[resolvedProviderId],
          });
          const syntheticApiKey = synthetic?.apiKey?.trim();
          if (!syntheticApiKey) {
            return resolved;
          }

          return {
            apiKey: isNonSecretApiKeyMarker(syntheticApiKey)
              ? syntheticApiKey
              : resolveNonEnvSecretRefApiKeyMarker("file"),
            discoveryApiKey: undefined,
          };
        };

        if (ctx.providerDiscoveryEntriesOnly === true && !provider.staticCatalog) {
          return undefined;
        }
        const preparedStatic = preparedStaticConfigs?.get(
          `${provider.pluginId ?? ""}\0${normalizeProviderId(provider.id)}`,
        );
        const outcomes: ProviderCatalogOutcome[] = [];
        const normalizedResult = await withProviderCatalogExpiry(
          async () => {
            let result;
            if (!useStaticCatalog) {
              result = await runProviderCatalogWithTimeout({
                provider,
                normalizeProviderForScope: ctx.normalizeProviderForScope,
                authStore: ctx.authStore,
                ...(providerIds !== undefined ? { providerIds } : {}),
                config: catalogConfig,
                agentDir: ctx.agentDir,
                workspaceDir: ctx.workspaceDir,
                env: ctx.env,
                resolveProviderApiKey: resolveCatalogProviderApiKey,
                resolveProviderAuth: (providerId, options) =>
                  ctx.resolveProviderAuth(providerId?.trim() || provider.id, options),
                reportCatalogOutcome: (outcome) => outcomes.push(outcome),
                timeoutMs:
                  ctx.providerDiscoveryTimeoutMs ?? resolveLiveProviderCatalogTimeoutMs(ctx.env),
              });
            }
            if (useStaticCatalog || (!result && provider.staticCatalog)) {
              if (preparedStatic && !preparedStatic.failed) {
                return preparedStatic.providerConfigs;
              }
              const unavailable = providerIds ?? [provider.id];
              if (preparedStatic) {
                outcomes.push(
                  ...unavailable.map((id) => ({ provider: id, status: "unavailable" as const })),
                );
                return undefined;
              }
              result = await runProviderIsolated(
                {
                  providerIds: unavailable,
                  stage: "static catalog",
                  reportCatalogOutcome: (outcome) => outcomes.push(outcome),
                },
                async () => await runProviderStaticCatalog({ provider }),
              );
            }
            if (ctx.discoveredCatalogs && result && "provider" in result) {
              const defaults = result.modelContextDefaults;
              if (defaults?.size) {
                const models = result.provider.models.map((model) => {
                  const source = defaults.get(model.id);
                  if (!source) {
                    return model;
                  }
                  const { contextWindow, contextTokens } = source;
                  return { ...model, contextWindow, contextTokens };
                });
                result = { ...result, provider: { ...result.provider, models } };
              }
            }
            return result ? normalizePluginDiscoveryResult({ provider, result }) : undefined;
          },
          (acceptedProviders) =>
            custom && outcomes[0]?.status === "ready"
              ? [provider.id]
              : Object.keys(acceptedProviders ?? {}),
        );
        return { provider, normalizedResult, includeProvider, outcomes };
      }),
    });
    if (hasError) {
      throw firstError;
    }
    for (const result of results) {
      if (!result) {
        continue;
      }
      const { provider, normalizedResult, includeProvider, outcomes } = result;
      for (const outcome of outcomes) {
        ctx.onProviderCatalogOutcome?.(outcome);
      }
      if (!normalizedResult) {
        continue;
      }
      for (const [providerId, implicitProvider] of Object.entries(normalizedResult)) {
        if (
          !includeProvider(providerId, implicitProvider.baseUrl) ||
          (selectedProviderIds && !selectedProviderIds.has(normalizeProviderId(providerId)))
        ) {
          continue;
        }
        const prior = discovered[providerId] && ctx.discoveredCatalogs?.get(providerId);
        const existing =
          discovered[providerId] ??
          resolveExistingImplicitProviderFromContext({
            ctx,
            providerIds: [
              providerId,
              provider.id,
              ...(provider.aliases ?? []),
              ...(provider.hookAliases ?? []),
            ],
          });
        const combine = (base?: ProviderConfig, sourceModelFields?: SourceModelFields) =>
          !base || providerId === "ollama"
            ? implicitProvider
            : mergeProviderModels(implicitProvider, base, {
                providerId,
                sourceModelFields,
                owners: ctx.pluginMetadataSnapshot?.owners,
              });
        ctx.discoveredCatalogs?.set(providerId, {
          pluginId: provider.pluginId,
          provider: combine(prior?.provider),
        });
        discovered[providerId] = resolveMissingProviderApiKey({
          providerKey: providerId,
          provider: combine(existing, ctx.sourceModelFields),
          env: ctx.env,
          profileApiKey: undefined,
        });
      }
    }
    Object.assign(merged, discovered);
  }
  return merged;
}

export async function runProviderCatalogWithTimeout(
  params: Parameters<typeof runProviderCatalog>[0] & {
    agentDir: string;
    authStore: AuthProfileStore;
    timeoutMs: number | null;
  },
): Promise<Awaited<ReturnType<typeof runProviderCatalog>> | undefined> {
  const timeoutMs = params.timeoutMs;
  let active = true;
  const cleanup = new AsyncDisposableStack();
  const catalogParams = {
    ...params,
    deferCleanup: (release: () => Promise<void>) => {
      if (cleanup.disposed) {
        return false;
      }
      cleanup.defer(release);
      return true;
    },
    isActive: () => active && params.isActive?.() !== false,
    reportCatalogOutcome: (outcome: ProviderCatalogOutcome) => {
      if (active && params.isActive?.() !== false) {
        params.reportCatalogOutcome?.(outcome);
      }
    },
  };
  const runCatalog = async () => {
    const prepared = await prepareProviderCatalogRun(catalogParams);
    if (!active) {
      return undefined;
    }
    const result = await runProviderCatalog({ ...prepared, isActive: catalogParams.isActive });
    if (!active) {
      return undefined;
    }
    return prepared.finalizeCatalogResult ? prepared.finalizeCatalogResult(result) : result;
  };
  try {
    await using _ = cleanup;
    const providerTimeouts = Object.fromEntries(
      Object.entries(params.config?.models?.providers ?? {})
        .flatMap(([id, config]): [string, number][] =>
          config.timeoutSeconds === undefined
            ? []
            : [[normalizeProviderId(id), config.timeoutSeconds * 1_000]],
        )
        .toSorted(([left], [right]) => left.localeCompare(right)),
    );
    const catalogRun = withProviderCatalogDiscoveryBudget(
      timeoutMs || null,
      runCatalog,
      providerTimeouts,
    );
    if (!timeoutMs) {
      return await catalogRun;
    }
    return await raceWithTimeout(
      catalogRun,
      timeoutMs,
      () => {
        active = false;
        throw new Error(`provider catalog timed out after ${timeoutMs}ms: ${params.provider.id}`);
      },
      { ref: false },
    );
  } catch (error) {
    if (!isRequestWideFailure(error) && (await reportProviderCatalogSecretFailure(error, params))) {
      return undefined;
    }
    skipFailedProvider(error, {
      providerIds: params.providerIds ?? [params.provider.id],
      stage: "provider discovery",
      reportCatalogOutcome: params.reportCatalogOutcome,
    });
    return undefined;
  } finally {
    active = false;
  }
}

export async function prepareImplicitProviderStaticCatalog(
  params: Pick<
    ImplicitProviderParams,
    | "config"
    | "env"
    | "pluginMetadataSnapshot"
    | "providerDiscoveryProviderIds"
    | "staticCatalogProviderIds"
    | "workspaceDir"
  > & { signal?: AbortSignal },
): Promise<PreparedProviderStaticCatalog> {
  params.signal?.throwIfAborted();
  const env = params.env ?? process.env;
  const discoveryScope = resolveImplicitProviderDiscoveryScope(params);
  const registry = getPluginRuntimeGenerationRegistry();
  const loadContext = getPluginRuntimeLoadContextState(registry);
  const providers = await resolveRuntimePluginDiscoveryProviders({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env,
    onlyPluginIds: discoveryScope ? [...discoveryScope.keys()] : undefined,
    ...(params.pluginMetadataSnapshot
      ? { pluginMetadataSnapshot: params.pluginMetadataSnapshot }
      : {}),
    discoveryEntriesOnly: !registry,
    includeSyntheticAuthProviders: true,
  });
  const staticCatalogProviderIds = params.staticCatalogProviderIds
    ? new Set(params.staticCatalogProviderIds.map((provider) => normalizeProviderId(provider)))
    : undefined;
  const eligibleProviders = providers.filter((provider) => {
    const pluginId = provider.pluginId ?? normalizeProviderId(provider.id);
    const plugin = params.pluginMetadataSnapshot?.manifestRegistry.plugins.find(
      (candidate) => candidate.id === pluginId,
    );

    const soleStaticCatalog =
      providers.filter(
        (candidate) =>
          (candidate.pluginId ?? normalizeProviderId(candidate.id)) === pluginId &&
          candidate.staticCatalog,
      ).length === 1;
    const providerRefs = discoveryScope?.get(pluginId) ?? [
      provider.id,
      ...(provider.aliases ?? []),
      ...(provider.hookAliases ?? []),
      ...(soleStaticCatalog ? (plugin?.providers ?? []) : []),
    ];
    return providerRefs.some(
      (providerRef) =>
        (soleStaticCatalog || matchesProviderPluginRef(provider, providerRef)) &&
        isProviderCatalogSourceAllowed({ provider: providerRef, config: params.config, plugin }),
    );
  });
  const prepared = await prepareProviderStaticCatalog({
    signal: params.signal,
    ...(staticCatalogProviderIds ? { providerIds: [...staticCatalogProviderIds] } : {}),
    providers: staticCatalogProviderIds
      ? eligibleProviders.filter((provider) => {
          if ([...staticCatalogProviderIds].some((id) => matchesProviderPluginRef(provider, id))) {
            return true;
          }
          const ownerProviderIds = provider.pluginId
            ? discoveryScope?.get(provider.pluginId)
            : undefined;
          return (
            ownerProviderIds?.some((id) => staticCatalogProviderIds.has(id)) === true &&
            providers.filter(
              (candidate) => candidate.pluginId === provider.pluginId && candidate.staticCatalog,
            ).length === 1
          );
        })
      : eligibleProviders,
  });
  return Object.freeze({
    providers: Object.freeze(providers),
    ...(registry && loadContext
      ? {
          runtimeProvenance: Object.freeze({
            registry: new WeakRef(registry),
            loadContext: new WeakRef(loadContext),
          }),
        }
      : {}),
    entries: Object.freeze([
      ...prepared.entries.map((entry) => {
        const plugin = params.pluginMetadataSnapshot?.manifestRegistry.plugins.find(
          (candidate) => candidate.id === (entry.provider.pluginId ?? entry.provider.id),
        );
        const providerEntries = Object.entries(entry.providerConfigs);
        const eligible = providerEntries.filter(([provider]) =>
          isProviderCatalogSourceAllowed({ provider, config: params.config, plugin }),
        );
        if (eligible.length === providerEntries.length) {
          return entry;
        }
        const providerConfigs = Object.fromEntries(eligible);
        return {
          provider: entry.provider,
          providerConfigs,
        };
      }),
      ...providers
        .filter((provider) => provider.staticCatalog && !eligibleProviders.includes(provider))
        .map((provider) => ({ provider, providerConfigs: {} })),
    ]),
  });
}

export async function resolveImplicitProviders(
  params: ImplicitProviderParams,
): Promise<NonNullable<OpenClawConfig["models"]>["providers"]> {
  const env = params.env ?? process.env;
  const refresh = params.providerDiscoveryEntriesOnly ? undefined : getProviderCatalogRefresh();
  const providerDiscoveryProviderIds = refresh?.providerIds ?? params.providerDiscoveryProviderIds;
  const customTargets = new Map<string, CustomCatalogTarget>();
  const discoveryScope = resolveImplicitProviderDiscoveryScope({
    ...params,
    providerDiscoveryProviderIds,
    customTargets: refresh ? customTargets : undefined,
  });
  const discoveryPluginIds = discoveryScope ? [...discoveryScope.keys()] : undefined;
  const discoveryAuthConfig = params.discoveryAuthConfig ?? params.config;
  const discoveryAuthEnv = params.discoveryAuthEnv ?? env;
  const sourceConfigForSecrets = params.providerDiscoveryEntriesOnly
    ? undefined
    : (params.sourceConfigForSecrets ?? params.config);
  const inDiscoveryScope = (provider: { pluginId?: string }) =>
    discoveryPluginIds === undefined ||
    (provider.pluginId !== undefined && discoveryPluginIds.includes(provider.pluginId));
  const preparedStaticEntries = params.preparedStaticProviderCatalog
    ? params.preparedStaticProviderCatalog.entries.filter(({ provider }) =>
        inDiscoveryScope(provider),
      )
    : undefined;
  const provenance = params.preparedStaticProviderCatalog?.runtimeProvenance;
  const registry = getPluginRuntimeGenerationRegistry();
  const loadContext = getPluginRuntimeLoadContextState(registry);
  const reuseRuntimeProviders =
    registry !== undefined &&
    loadContext !== undefined &&
    provenance?.registry.deref() === registry &&
    provenance.loadContext.deref() === loadContext;
  const preparedProviders =
    (params.providerDiscoveryEntriesOnly === true || reuseRuntimeProviders) &&
    params.preparedStaticProviderCatalog?.providers
      ? params.preparedStaticProviderCatalog.providers.filter(
          (provider) =>
            inDiscoveryScope(provider) &&
            (params.providerDiscoveryEntriesOnly === true ||
              (provider.catalog ?? provider.staticCatalog)),
        )
      : [];
  const preparedPluginIds = new Set(
    preparedProviders.flatMap((provider) => (provider.pluginId ? [provider.pluginId] : [])),
  );
  const missingDiscoveryPluginIds =
    discoveryPluginIds?.filter((pluginId) => !preparedPluginIds.has(pluginId)) ??
    (preparedProviders.length > 0 ? undefined : discoveryPluginIds);
  const resolvedProviders =
    missingDiscoveryPluginIds === undefined || missingDiscoveryPluginIds.length > 0
      ? await resolveRuntimePluginDiscoveryProviders({
          config: params.config,
          workspaceDir: params.workspaceDir,
          env,
          onlyPluginIds: missingDiscoveryPluginIds,
          ...(params.pluginMetadataSnapshot
            ? { pluginMetadataSnapshot: params.pluginMetadataSnapshot }
            : {}),
          ...(params.providerDiscoveryEntriesOnly === true ? { discoveryEntriesOnly: true } : {}),
        })
      : [];
  const discoveryProviders = [
    ...new Map(
      [...resolvedProviders, ...preparedProviders].map((provider) => [
        `${provider.pluginId ?? ""}\0${normalizeProviderId(provider.id)}`,
        provider,
      ]),
    ).values(),
  ];
  const syntheticRefs = resolveManifestSyntheticAuthProviderRefState({
    config: discoveryAuthConfig,
    env,
    workspaceDir: params.workspaceDir,
    ...(params.pluginMetadataSnapshot ? { index: params.pluginMetadataSnapshot.index } : {}),
  }).refs.map(normalizeProviderId);
  const syntheticProviders = discoveryProviders.filter((provider) =>
    syntheticRefs.some((ref) => matchesProviderPluginRef(provider, ref)),
  );
  const configuredSyntheticRefs = Object.entries(
    discoveryAuthConfig?.models?.providers ?? {},
  ).flatMap(([provider, { api }]) =>
    api &&
    (syntheticRefs.includes(normalizeProviderId(api)) ||
      syntheticProviders.some((candidate) => matchesProviderPluginRef(candidate, api)))
      ? [normalizeProviderId(provider)]
      : [],
  );
  const scopedRefs = discoveryScope ? new Set([...discoveryScope.values()].flat()) : undefined;
  for (const provider of new Set([...syntheticRefs, ...configuredSyntheticRefs])) {
    if (scopedRefs && !scopedRefs.has(provider)) {
      continue;
    }
    await prepareProviderExternalAuthWithPlugin({
      config: discoveryAuthConfig,
      env: discoveryAuthEnv,
      workspaceDir: params.workspaceDir,
      provider,
      context: {
        config: discoveryAuthConfig,
        provider,
        providerConfig: findNormalizedProviderValue(
          discoveryAuthConfig?.models?.providers,
          provider,
        ),
      },
    });
  }
  const scopeAuthStore = (store: AuthProfileStore) =>
    scopeModelCatalogAuth({ store, config: discoveryAuthConfig, agentDir: params.agentDir, env });
  const authStore = scopeAuthStore(
    params.authStore ??
      (discoveryProviders.length > 0
        ? await ensureAuthProfileStoreAsync(params.agentDir, {
            allowKeychainPrompt: false,
            externalCliProviderIds: providerDiscoveryProviderIds,
          })
        : { version: 1, profiles: {} }),
  );
  const authInputs = [
    env,
    authStore,
    discoveryAuthConfig,
    sourceConfigForSecrets,
    params.workspaceDir,
    discoveryAuthEnv,
  ] as const;
  const metadata = params.pluginMetadataSnapshot;
  const context: ImplicitProviderContext = {
    ...params,
    customTargets,
    normalizeProviderForScope:
      discoveryScope && metadata
        ? createPreparedModelCatalogProviderNormalizer(
            { ...metadata, plugins: metadata.manifestRegistry.plugins },
            params.config ?? {},
            env,
          )
        : normalizeProviderId,
    authStore,
    env,
    ...(discoveryScope ? { providerDiscoveryScope: discoveryScope } : {}),
    resolveProviderApiKey: createProviderApiKeyResolver(...authInputs),
    resolveProviderAuth: createProviderAuthResolver(...authInputs),
  };
  const hasLiveCatalog = discoveryProviders.some(hasRuntimeProviderCatalog);
  if (params.providerDiscoveryEntriesOnly !== true && hasLiveCatalog) {
    const { prepareProviderDiscoveryAuth } =
      await import("./models-config.providers.discovery-auth.runtime.js");
    Object.assign(context, await prepareProviderDiscoveryAuth(context, discoveryAuthConfig));
  }
  const preparedStaticConfigs = new Map(
    preparedStaticEntries?.map(({ provider, providerConfigs, failed }) => [
      `${provider.pluginId ?? ""}\0${normalizeProviderId(provider.id)}`,
      { providerConfigs, failed },
    ]) ?? [],
  );
  if (customTargets.size > 0) {
    const prepared = normalizeProviderMapKeys(params.discoveryAuthConfig?.models?.providers);
    for (const [id, target] of customTargets) {
      const { provider } = target;
      if (discoveryProviders.some((entry) => matchesProviderPluginRef(entry, id))) {
        customTargets.delete(id);
        continue;
      }
      const transport = prepared[id] ?? provider;
      discoveryProviders.push({
        id,
        label: id,
        auth: [],
        catalog: {
          async run(ctx) {
            const { discoverOpenAICompatibleLocalModels, recordOpenAICompatibleModelFacts } =
              await import("../plugins/provider-self-hosted-discovery.js");
            const result = await discoverOpenAICompatibleLocalModels({
              baseUrl: provider.baseUrl,
              label: id,
              configuredProvider: {
                config: ctx.config,
                id,
                catalogDeclaration: transport,
              },
              timeoutMs: resolveProviderCatalogDiscoveryTimeoutMs(
                id,
                resolveTimeoutMs(
                  "agents.model-catalog.model-runtime-provider-discovery",
                  MODEL_RUNTIME_PROVIDER_DISCOVERY_TIMEOUT_MS,
                ),
              ),
              env: ctx.env,
              signal: ctx.signal,
              rawResult: true,
              discoverRuntimeContext: false,
            });
            if (result.kind === "success") {
              recordOpenAICompatibleModelFacts(result, provider.baseUrl, target);
              return { providers: {}, outcomes: [{ provider: id, status: "ready" }] };
            }
            const outcome = resolveProviderCatalogFailure(
              { provider: id },
              result.kind === "http-error" ? result.status : undefined,
            );
            return { providers: {}, outcomes: [outcome] };
          },
        },
      });
    }
  }
  return catalogAuthProfileScope.run(scopeAuthStore, () =>
    resolvePluginImplicitProviders(context, discoveryProviders, preparedStaticConfigs),
  );
}
