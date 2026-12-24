import { availableParallelism } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createUnavailableRuntime } from "./api-builder.js";
import { resolvePluginCandidateInstallOwner } from "./candidate-install-owner.js";
import type { PluginCapabilityCatalogHostContext } from "./capability-catalog-context.types.js";
import { normalizePluginsConfig, resolveEffectivePluginActivationState } from "./config-state.js";
import { isPluginEnabledByDefaultForPlatform } from "./default-enablement.js";
import { discoverOpenClawPlugins, type PluginDiscoveryResult } from "./discovery.js";
import { artifactKey } from "./installs.js";
import { isCachedPluginRegistryLoad } from "./loader-cache.js";
import {
  resolvePluginLoadCacheContext,
  resolvePluginLoadContext,
  resolveRuntimeSubagentMode,
} from "./loader-load-context.js";
import { createPluginLoadLoopState } from "./loader-load-loop-state.js";
import {
  createDeferredGatewayNodesRuntime,
  createDeferredGatewaySubagentRuntime,
  createLazyPluginRuntime,
  createPluginModuleLoader,
} from "./loader-module-runtime.js";
import {
  buildProvenanceIndex,
  warnAboutUntrackedLoadedPlugins,
  warnWhenAllowlistIsOpen,
} from "./loader-provenance.js";
import { formatPluginFailureSummary } from "./loader-records.js";
import { samePluginLoadInput } from "./loader-registration-config.js";
import { loadRuntimePluginCandidate } from "./loader-runtime-candidate.js";
import {
  finishPluginCandidate,
  finishPluginPreparations,
  type PendingPluginPreparation,
} from "./loader-runtime-preparation.js";
import {
  activatePluginRegistry,
  prepareRuntimePluginConfig,
  type PreparedPluginConfig,
  createPluginCandidatesFromManifestRegistry,
  maybeThrowOnPluginLoadError,
} from "./loader-shared.js";
import type { PluginLoadOptions } from "./loader-types.js";
import {
  loadPluginManifestRegistryCore,
  type PluginManifestRegistry,
} from "./manifest-registry.js";
import { getPluginCache } from "./plugin-cache.js";
import { PluginInventoryRetiredError } from "./plugin-instance-error.js";
import { pluginInvocationContext } from "./plugin-instance-scope.js";
import { normalizePluginPolicyId } from "./plugin-policy-id.js";
import { createPluginIdScopeSet, normalizePluginIdScope } from "./plugin-scope.js";
import {
  readPluginStateMigrationReadiness,
  readPluginStateMigrationReadinessAsync,
} from "./plugin-state-migration-readiness.js";
import { projectPluginContributions } from "./registry-contributions.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import type { PluginRegistryInspectionResources } from "./registry-inspection-resources.js";
import {
  bindPluginRegistryResourceOwner,
  getPluginRegistryGatewayOwner,
  isPluginRecordActive,
  isPluginRecordBorrowed,
  isPluginRegistryActivated,
  isPluginRegistryRetired,
  markPluginRecordBorrowed,
  withPluginRegistryPreparationScope,
} from "./registry-lifecycle.js";
import type { PluginRecord } from "./registry-types.js";
import { createPluginRegistry, type PluginRegistry } from "./registry.js";
import { degradedPluginMatchesRoot, findActiveDegradedPlugin } from "./runtime-degraded-state.js";
import {
  getPluginRuntimeLoadContextState,
  type PluginRuntimeLoadContextState,
} from "./runtime/load-context-state.js";
import {
  getPluginRuntimeLoadContext,
  setPluginRuntimeLoadContext,
} from "./runtime/load-context.js";
import type { PluginRuntime } from "./runtime/types.js";
import { hasKind } from "./slots.js";

type PluginLoadInput = {
  source: string;
  signature: string | undefined;
  borrowSignature?: string;
  config: PreparedPluginConfig;
};
const registryInputs = new WeakMap<PluginRegistry, Map<string, PluginLoadInput>>();

function resolvePluginRecordRetention(
  { previousRegistry, borrowRegistry }: PluginLoadOptions,
  pluginId: string,
  params: { signature?: string; borrowSignature?: string; replaced: boolean },
): { registry: PluginRegistry; record: PluginRecord; input: PluginLoadInput } | undefined {
  const previous = previousRegistry?.plugins.find((record) => record.id === pluginId);
  const previousInput = previousRegistry && registryInputs.get(previousRegistry)?.get(pluginId);
  if (
    previousRegistry &&
    previous &&
    previousInput &&
    !isPluginRecordBorrowed(previousRegistry, previous) &&
    params.signature !== undefined &&
    !params.replaced &&
    samePluginLoadInput(previousInput.signature, params.signature)
  ) {
    return { registry: previousRegistry, record: previous, input: previousInput };
  }
  const lent = borrowRegistry?.plugins.find((record) => record.id === pluginId);
  const lentInput = borrowRegistry && registryInputs.get(borrowRegistry)?.get(pluginId);
  return borrowRegistry &&
    lent &&
    lentInput?.borrowSignature !== undefined &&
    isPluginRecordActive(borrowRegistry, lent) &&
    samePluginLoadInput(lentInput.borrowSignature, params.borrowSignature)
    ? { registry: borrowRegistry, record: lent, input: lentInput }
    : undefined;
}

type PluginModuleLoaderOverrides = Pick<
  Parameters<typeof createPluginModuleLoader>[0],
  "tryNative" | "loaderFilename" | "installNativeSdkResolver"
>;
export type InternalPluginLoadOverrides = {
  moduleLoader: PluginModuleLoaderOverrides;
  runtime: Pick<PluginRuntime, "config" | "modelAuth" | "modelConfig">;
};

export type NativePluginLoadBindings = Pick<PluginRuntime, "modelAuth" | "modelConfig"> & {
  capabilityCatalogContext: PluginCapabilityCatalogHostContext;
};

function createCapabilityCatalogContextResolver(
  context: NativePluginLoadBindings["capabilityCatalogContext"],
) {
  return () => context;
}

function bindRuntimeLoadContext(
  registry: PluginRegistry,
  options: PluginLoadOptions,
  context: ReturnType<typeof resolvePluginLoadContext>,
  manifestRegistry: PluginManifestRegistry,
  logger: NonNullable<PluginLoadOptions["logger"]>,
  selectedContextEngine?: PluginRuntimeLoadContextState["selectedContextEngine"],
): void {
  setPluginRuntimeLoadContext(
    registry,
    {
      rawConfig: options.config ?? {},
      config: context.cfg,
      activationSourceConfig: context.activationSourceConfig,
      autoEnabledReasons: context.autoEnabledReasons,
      workspaceDir: options.workspaceDir,
      env: context.env,
      logger,
      manifestRegistry,
      selectedContextEngine,
      metadataSnapshot:
        context.metadataSnapshot?.manifestRegistry === manifestRegistry
          ? context.metadataSnapshot
          : undefined,
      installRecords: context.installRecords,
      preferBuiltPluginArtifacts: options.preferBuiltPluginArtifacts,
      expectedSourceDigests: options.expectedSourceDigests,
    },
    context.registrationConfigKey,
  );
}

export function bindBorrowedCachedRegistryView(
  cached: PluginRegistry,
  options: PluginLoadOptions,
  context: ReturnType<typeof resolvePluginLoadContext>,
  logger: NonNullable<PluginLoadOptions["logger"]> = options.logger ??
    createSubsystemLogger("plugins"),
): PluginRegistry {
  if (!options.borrowRegistry) {
    return cached;
  }
  const cachedContext = getPluginRuntimeLoadContext(cached);
  const suppliedManifestRegistry =
    options.manifestRegistry ??
    (options.discovery === undefined ? context.metadataSnapshot?.manifestRegistry : undefined);
  const manifestRegistry = suppliedManifestRegistry ?? cachedContext?.manifestRegistry;
  if (
    !cachedContext ||
    !manifestRegistry ||
    (cachedContext.workspaceDir === options.workspaceDir &&
      (context.metadataSnapshot === undefined ||
        cachedContext.metadataSnapshot === context.metadataSnapshot))
  ) {
    return cached;
  }
  const view: PluginRegistry = { ...cached };
  bindPluginRegistryResourceOwner(view, cached);
  bindRuntimeLoadContext(
    view,
    options,
    context,
    manifestRegistry,
    logger,
    cachedContext.selectedContextEngine,
  );
  return view;
}

export function loadOpenClawPluginsCore(
  ...args: Parameters<typeof loadOpenClawPluginsSteps>
): PluginRegistry {
  const steps = loadOpenClawPluginsSteps(...args);
  let step = steps.next();
  while (!step.done) {
    step = steps.next();
  }
  return step.value;
}

export function* loadOpenClawPluginsSteps(
  options: PluginLoadOptions,
  nativeBindings: NativePluginLoadBindings,
  overrides?: InternalPluginLoadOverrides,
  inspectionResources?: PluginRegistryInspectionResources,
  trackActivationCleanup?: (completion: Promise<void>) => void,
): Generator<(() => Promise<void>) | undefined, PluginRegistry> {
  if (getPluginCache().retirement) {
    throw new PluginInventoryRetiredError();
  }
  const requestedOnlyPluginIds = normalizePluginIdScope(options.onlyPluginIds);
  const requestedOnlyPluginIdSet = createPluginIdScopeSet(requestedOnlyPluginIds);
  if (requestedOnlyPluginIdSet && requestedOnlyPluginIdSet.size === 0) {
    const emptyRegistry = createEmptyPluginRegistry();
    inspectionResources?.attach(emptyRegistry);
    if (options.metadataSnapshot) {
      bindRuntimeLoadContext(
        emptyRegistry,
        options,
        resolvePluginLoadContext(options),
        options.manifestRegistry ?? options.metadataSnapshot.manifestRegistry,
        options.logger ?? createSubsystemLogger("plugins"),
      );
    }
    if (options.mode !== "cli-metadata" && options.activate !== false) {
      const runtimeSubagentMode = resolveRuntimeSubagentMode(options.runtimeOptions);
      activatePluginRegistry(
        emptyRegistry,
        `empty-plugin-scope::${runtimeSubagentMode}::${options.workspaceDir ?? ""}`,
        runtimeSubagentMode,
        options.workspaceDir,
        undefined,
        trackActivationCleanup,
      );
    }
    return emptyRegistry;
  }

  const context = resolvePluginLoadCacheContext(options);
  const logger = options.logger ?? createSubsystemLogger("plugins");
  const validateOnly = options.mode === "validate";
  const onlyPluginIdSet = createPluginIdScopeSet(context.onlyPluginIds);
  const cacheEnabled = isCachedPluginRegistryLoad(options);
  if (cacheEnabled) {
    const cached = context.cacheState.get(context.cacheKey);
    if (
      cached &&
      !isPluginRegistryRetired(cached) &&
      (!options.borrowRegistry || !isPluginRegistryRetired(options.borrowRegistry))
    ) {
      maybeThrowOnPluginLoadError(cached, options.throwOnLoadError);
      if (context.shouldActivate) {
        activatePluginRegistry(
          cached,
          context.cacheKey,
          context.runtimeSubagentMode,
          options.workspaceDir,
          undefined,
          trackActivationCleanup,
        );
      }
      return bindBorrowedCachedRegistryView(cached, options, context, logger);
    }
    if (cached) {
      context.cacheState.deleteValue(cached);
    }
  }

  context.cacheState.beginLoad(context.cacheKey);
  let registryBuilder: ReturnType<typeof createPluginRegistry> | undefined;
  try {
    let sourcePreparationConcurrency = 1;
    let pending = options.pendingStateMigrations;
    yield async () => {
      pending ??= await readPluginStateMigrationReadinessAsync({ env: context.env });
      sourcePreparationConcurrency = Math.min(4, availableParallelism());
    };
    pending ??= readPluginStateMigrationReadiness({ env: context.env });
    const pendingStateMigrations = new Map(
      pending.map((entry) => [normalizePluginPolicyId(entry.pluginId), entry]),
    );
    const loadPluginModule = createPluginModuleLoader({
      devSourceRoot: context.devSourceRoot,
      pluginSdkResolution: options.pluginSdkResolution,
      expectedSourceDigests: options.expectedSourceDigests,
      bundledCodeReloadPluginIds: options.bundledCodeReloadPluginIds,
      ...overrides?.moduleLoader,
    });
    const borrowedSubagent = context.borrowedGatewayRuntime
      ? createDeferredGatewaySubagentRuntime(context.borrowedGatewayRuntime)
      : undefined;
    const borrowedNodes = context.borrowedGatewayRuntime
      ? createDeferredGatewayNodesRuntime(context.borrowedGatewayRuntime)
      : undefined;
    const runtime =
      options.mode === "cli-metadata"
        ? createUnavailableRuntime("cli-metadata")
        : overrides?.runtime
          ? (overrides.runtime as PluginRuntime) // SAFETY: bundled-capability-runtime uses this base only for uncached, non-activating registration.
          : createLazyPluginRuntime({
              inspectionResources,
              devSourceRoot: context.devSourceRoot,
              pluginSdkResolution: options.pluginSdkResolution,
              runtimeOptions: {
                ...options.runtimeOptions,
                modelAuth: options.runtimeOptions?.modelAuth ?? { ...nativeBindings.modelAuth },
                modelConfig: options.runtimeOptions?.modelConfig ?? {
                  ...nativeBindings.modelConfig,
                },
                subagent: options.runtimeOptions?.subagent ?? borrowedSubagent,
                nodes: options.runtimeOptions?.nodes ?? borrowedNodes,
              },
            });
    registryBuilder = createPluginRegistry({
      logger,
      runtime,
      resolveCapabilityCatalogContext: createCapabilityCatalogContextResolver(
        options.capabilityCatalogContext ??
          options.capabilityCatalog?.context ??
          nativeBindings.capabilityCatalogContext,
      ),
      allowProcessHomeSessionCatalogs: options.allowProcessHomeSessionCatalogs ?? true,
      coreGatewayHandlers: options.coreGatewayHandlers,
      coreGatewayMethodNames: options.coreGatewayMethodNames,
      hostServices: options.hostServices,
      activateGlobalSideEffects: context.runtimeSideEffects,
    });
    const { registry } = registryBuilder;
    inspectionResources?.attach(registry);
    const suppliedManifestRegistry =
      options.manifestRegistry ??
      (options.discovery === undefined ? context.metadataSnapshot?.manifestRegistry : undefined);
    const discovery: PluginDiscoveryResult = suppliedManifestRegistry
      ? {
          candidates: createPluginCandidatesFromManifestRegistry(suppliedManifestRegistry),
          diagnostics: [],
        }
      : (options.discovery ??
        discoverOpenClawPlugins({
          workspaceDir: options.workspaceDir,
          extraPaths: context.normalized.loadPaths,
          env: context.env,
          installRecords: context.installRecords,
        }));
    const manifestRegistry =
      suppliedManifestRegistry ??
      loadPluginManifestRegistryCore({
        config: context.cfg,
        workspaceDir: options.workspaceDir,
        env: context.env,
        candidates: discovery.candidates,
        diagnostics: discovery.diagnostics,
        installRecords:
          Object.keys(context.installRecords).length > 0 ? context.installRecords : undefined,
      });
    const selectedContextEngine = context.selectContextEngineOwner(manifestRegistry.plugins);
    registry.diagnostics.push(...manifestRegistry.diagnostics);
    warnWhenAllowlistIsOpen({
      emitWarning: context.shouldActivate,
      logger,
      pluginsEnabled: context.normalized.enabled,
      allow: context.normalized.allow,
      warningCacheKey: context.cacheKey,
      warningCache: context.cacheState,
      explicitlyEnabledPluginIds: new Set(
        Object.entries(context.normalized.entries)
          .filter(([, entry]) => entry.enabled === true)
          .map(([pluginId]) => pluginId),
      ),
      discoverablePlugins: manifestRegistry.plugins.filter(
        (plugin) => !onlyPluginIdSet || onlyPluginIdSet.has(plugin.id),
      ),
    });
    const provenance = buildProvenanceIndex({
      normalizedLoadPaths: context.normalized.loadPaths,
      env: context.env,
      installRecords: context.installRecords,
    });
    const manifestBySource = new Map(
      manifestRegistry.plugins.map((record) => [record.source, record]),
    );
    const orderedCandidates = discovery.candidates.flatMap((candidate) => {
      const manifest = manifestBySource.get(candidate.source);
      return manifest ? [{ candidate, manifest }] : [];
    });
    const loaderCacheIdentity = Object.freeze({
      requestKey: context.cacheKey,
      resolvedKey: context.resolveManifestCacheKey(manifestRegistry),
    });
    bindRuntimeLoadContext(
      registry,
      options,
      context,
      manifestRegistry,
      logger,
      selectedContextEngine,
    );
    const replacedIds = new Set([
      ...(options.replacePluginIds ?? []),
      ...(options.moduleRecoveries?.keys() ?? []),
    ]);
    const memorySlot = context.normalized.slots.memory;
    const inputs = new Map<string, PluginLoadInput>();
    const retained = new Map<string, PluginRegistry["plugins"][number]>();
    const lendingConfig =
      options.borrowRegistry &&
      getPluginRegistryGatewayOwner(options.borrowRegistry)?.current() === options.borrowRegistry
        ? getRuntimeConfigSnapshot()
        : undefined;
    const lendingEntries = lendingConfig && normalizePluginsConfig(lendingConfig.plugins).entries;
    for (const { candidate, manifest } of orderedCandidates) {
      if (inputs.has(manifest.id) || (onlyPluginIdSet && !onlyPluginIdSet.has(manifest.id))) {
        continue;
      }
      const activation = resolveEffectivePluginActivationState({
        id: manifest.id,
        origin: candidate.origin,
        channelIds: manifest.channels,
        config: context.normalized,
        rootConfig: context.cfg,
        enabledByDefault: isPluginEnabledByDefaultForPlatform(manifest),
        activationSource: context.activationSource,
      });
      const installOwner = resolvePluginCandidateInstallOwner(candidate);
      const policyId = normalizePluginPolicyId(manifest.id);
      const {
        config: pluginConfig,
        enabled: _enabled,
        ...entryPolicy
      } = context.normalized.entries[policyId] ?? {};
      const preparedConfig: PreparedPluginConfig = { input: JSON.stringify(pluginConfig) };
      const degradedPlugin = findActiveDegradedPlugin(manifest.id);
      const { controlUi, schemaCacheKey: _schemaCacheKey, ...runtimeManifest } = manifest;
      const { installSpec: _installSpec, ...runtimeTrust } = manifest.trust ?? {};
      const identityInputs = [
        candidate.source,
        candidate.origin,
        [
          installOwner,
          installOwner ? artifactKey(context.installRecords[installOwner]) : undefined,
        ],
        {
          ...runtimeManifest,
          controlUi: controlUi !== undefined,
          trust: manifest.trust ? runtimeTrust : undefined,
        },
        activation,
        selectedContextEngine,
        pendingStateMigrations.get(policyId),
        entryPolicy,
        degradedPlugin && degradedPluginMatchesRoot(degradedPlugin, candidate.rootDir)
          ? degradedPlugin
          : undefined,
        hasKind(manifest.kind, "memory") ? memorySlot : undefined,
        context.channelPluginLoadIntent,
        context.includeSetupOnlyChannelPlugins,
        context.forceSetupOnlyChannelPlugins,
        validateOnly,
      ];
      const runtimeRegistration =
        !validateOnly && options.mode !== "cli-metadata" && options.toolDiscovery !== true;
      const lends = runtimeRegistration && context.runtimeSideEffects;
      const borrows =
        runtimeRegistration && !context.runtimeSideEffects && options.borrowRegistry !== undefined;
      let signature: string | undefined;
      let borrowSignature: string | undefined;
      try {
        signature = JSON.stringify([
          ...identityInputs,
          context.artifactPreference,
          context.runtimeSideEffects,
          options.toolDiscovery === true,
          options.mode,
        ]);
        borrowSignature = lends || borrows ? JSON.stringify(identityInputs) : undefined;
      } catch (error) {
        if (
          !(error instanceof RangeError) ||
          candidate.origin === "bundled" ||
          prepareRuntimePluginConfig({
            candidate,
            manifestRecord: manifest,
            context,
            preparedConfig,
          }).ok
        ) {
          throw error;
        }
      }
      inputs.set(manifest.id, {
        source: candidate.source,
        signature,
        ...(lends ? { borrowSignature } : {}),
        config: preparedConfig,
      });
      const retention = resolvePluginRecordRetention(options, manifest.id, {
        signature,
        borrowSignature: borrows ? borrowSignature : undefined,
        replaced: replacedIds.has(manifest.id),
      });
      if (retention) {
        if (retention.input.config.validation) {
          prepareRuntimePluginConfig({
            candidate,
            manifestRecord: manifest,
            context,
            preparedConfig,
          });
        }
        if (
          retention.registry === options.borrowRegistry && lendingEntries !== undefined
            ? lendingEntries !== null &&
              isDeepStrictEqual(pluginConfig, lendingEntries[policyId]?.config)
            : samePluginLoadInput(retention.input.config.input, preparedConfig.input)
        ) {
          retained.set(manifest.id, retention.record);
          if (retention.registry === options.borrowRegistry) {
            markPluginRecordBorrowed(registry, retention.record);
          }
          projectPluginContributions(retention.registry, retention.record, registry);
        }
      }
    }
    for (const source of [options.previousRegistry, options.borrowRegistry]) {
      registry.diagnostics.push(
        ...(source?.diagnostics.filter((entry) => {
          const record = entry.pluginId && retained.get(entry.pluginId);
          return record && source.plugins.includes(record);
        }) ?? []),
      );
    }
    const state = createPluginLoadLoopState(
      manifestRegistry.plugins,
      context.normalized.slots.memory,
    );
    const pluginLoadStartMs = performance.now();
    const runCandidate = <T>(run: () => T): T =>
      pluginInvocationContext.exit(() =>
        options.previousRegistry ? withPluginRegistryPreparationScope(registry, run) : run(),
      );
    const preparing: PendingPluginPreparation[] = [];
    for (const { candidate, manifest: manifestRecord } of orderedCandidates) {
      if (
        retained.has(manifestRecord.id) ||
        candidate.origin === "bundled" ||
        options.moduleRecoveries?.has(manifestRecord.id) ||
        state.seenIds.has(manifestRecord.id) ||
        preparing.some(({ id }) => id === manifestRecord.id)
      ) {
        yield* finishPluginPreparations(preparing, runCandidate);
      }
      const previous = retained.get(manifestRecord.id);
      if (previous && !state.seenIds.has(manifestRecord.id)) {
        registry.plugins.push(previous);
        state.seenIds.set(previous.id, previous.origin);
        if (previous.memorySlotSelected) {
          state.selectedMemoryPluginId = previous.id;
          state.memorySlotMatched = true;
        }
        continue;
      }
      const attemptedBefore = state.pluginLoadAttemptCount;
      const input = inputs.get(manifestRecord.id);
      const candidateSteps = loadRuntimePluginCandidate({
        candidate,
        manifestRecord,
        context,
        options,
        onlyPluginIdSet,
        validateOnly,
        registryBuilder,
        loadPluginModule,
        logger,
        state,
        preparedConfig: input?.source === candidate.source ? input.config : { input: undefined },
        pendingStateMigration: pendingStateMigrations.get(
          normalizePluginPolicyId(manifestRecord.id),
        ),
      });
      const candidateStep = runCandidate(() => candidateSteps.next());
      if (!candidateStep.done && candidateStep.value) {
        preparing.push({
          id: manifestRecord.id,
          steps: candidateSteps,
          prepare: candidateStep.value,
        });
        if (preparing.length === sourcePreparationConcurrency) {
          yield* finishPluginPreparations(preparing, runCandidate);
        }
        continue;
      }
      yield* finishPluginPreparations(preparing, runCandidate);
      yield* finishPluginCandidate(candidateSteps, candidateStep, runCandidate);
      if (state.pluginLoadAttemptCount !== attemptedBefore) {
        yield;
        if (getPluginCache().retirement) {
          throw new PluginInventoryRetiredError();
        }
      }
    }
    yield* finishPluginPreparations(preparing, runCandidate);
    const pluginLoadElapsedMs = performance.now() - pluginLoadStartMs;
    if (state.pluginLoadAttemptCount > 0) {
      logger.debug?.(
        `[plugins] loaded ${registry.plugins.length} plugin(s) (${state.pluginLoadAttemptCount} attempted) in ${pluginLoadElapsedMs.toFixed(1)}ms`,
      );
    }
    if (
      options.mode !== "cli-metadata" &&
      !onlyPluginIdSet &&
      typeof memorySlot === "string" &&
      !state.memorySlotMatched
    ) {
      registry.diagnostics.push({
        level: "warn",
        message: `memory slot plugin not found or not marked as memory: ${memorySlot}`,
      });
    }
    if (options.mode !== "cli-metadata") {
      warnAboutUntrackedLoadedPlugins({
        registry,
        provenance,
        allowlist: context.normalized.allow,
        emitWarning: context.shouldActivate,
        logger,
        env: context.env,
        installOwnerByPluginId: new Map(
          orderedCandidates.flatMap(({ candidate, manifest }) => {
            const installOwner = resolvePluginCandidateInstallOwner(candidate);
            return manifest.id && installOwner ? [[manifest.id, installOwner] as const] : [];
          }),
        ),
      });
    }
    maybeThrowOnPluginLoadError(
      registry,
      options.throwOnLoadError,
      retained,
      options.previousRegistry,
      replacedIds,
    );
    if (context.shouldActivate && options.mode !== "validate") {
      const failedPlugins = registry.plugins.filter((plugin) => plugin.failedAt != null);
      if (failedPlugins.length > 0) {
        logger.warn(
          `[plugins] ${failedPlugins.length} plugin(s) failed to initialize (${formatPluginFailureSummary(
            failedPlugins,
          )}). Run 'openclaw plugins inspect <id> --runtime --json' for runtime diagnostics and 'openclaw plugins list' for registry state. After fixing plugin code or load paths, run 'openclaw plugins reload <id>' to retry.`,
        );
      }
    }
    getPluginRuntimeLoadContextState(registry)!.loaderCacheIdentity = loaderCacheIdentity;
    if (context.shouldActivate) {
      activatePluginRegistry(
        registry,
        context.cacheKey,
        context.runtimeSubagentMode,
        options.workspaceDir,
        undefined,
        trackActivationCleanup,
      );
    }
    if (
      cacheEnabled &&
      (!options.borrowRegistry || !isPluginRegistryRetired(options.borrowRegistry)) &&
      !registry.diagnostics.some((diagnostic) => diagnostic.code === "plugin-state-migration")
    ) {
      context.cacheState.set(context.cacheKey, registry);
      if (loaderCacheIdentity.resolvedKey !== context.cacheKey) {
        context.cacheState.set(loaderCacheIdentity.resolvedKey, registry);
      }
    }
    registryInputs.set(registry, inputs);
    return registry;
  } catch (error) {
    if (registryBuilder && !isPluginRegistryActivated(registryBuilder.registry)) {
      for (const plugin of registryBuilder.registry.plugins.toReversed()) {
        if (
          !options.previousRegistry?.plugins.includes(plugin) &&
          !options.borrowRegistry?.plugins.includes(plugin)
        ) {
          registryBuilder.rollbackPluginGlobalSideEffects(plugin.id, plugin);
        }
      }
    }
    throw error;
  } finally {
    context.cacheState.finishLoad(context.cacheKey);
  }
}
