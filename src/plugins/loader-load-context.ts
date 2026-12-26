import { createHash } from "node:crypto";
import { resolveConfigEnvVars } from "../config/env-substitution.js";
import { createConfigRuntimeEnv } from "../config/env-vars.js";
import { getRuntimeConfigCapture } from "../config/runtime-config-capture-state.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { captureRuntimeConfig } from "../config/runtime-source-projection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveUserPath } from "../utils.js";
import { resolvePluginActivationSourceConfig } from "./activation-source-config.js";
import {
  applyTestPluginDefaults,
  createPluginActivationSource,
  normalizePluginsConfig,
  resolvePreparedPluginRegistrationConfigKey,
  resolveEligibleContextEngineDeclaredOwners,
  resolveEligibleContextEngineOwnerIds,
  withContextEngineOwner,
  type ContextEngineOwnerMetadata,
  type NormalizedPluginsConfig,
  type PluginActivationConfigSource,
} from "./config-state.js";
import { getCurrentPluginMetadataSnapshot } from "./current-plugin-metadata-snapshot.js";
import { extractPluginInstallRecordsFromInstalledPluginIndex } from "./installed-plugin-index-install-records.js";
import { loadInstalledPluginIndexInstallRecordsSync } from "./installed-plugin-index-record-reader.js";
import type { PluginLoadOptions, PluginRuntimeSubagentMode } from "./loader-types.js";
import { getPluginCache } from "./plugin-cache.js";
import { resolvePluginDiscoveryContext } from "./plugin-control-plane-context.js";
import { resolvePluginRuntimeArtifactPreference } from "./plugin-runtime-artifact-selection.js";
import { normalizePluginIdScope } from "./plugin-scope.js";
import { inheritPreparedSyntheticAuthScope } from "./provider-synthetic-auth.js";
import {
  getPluginLoaderCacheState,
  getPluginRegistryGatewayOwner,
  getPluginRegistryResourceOwner,
  isPluginRegistryRetired,
} from "./registry-lifecycle.js";
import { getPluginRegistryRuntime } from "./registry-runtime-binding.js";
import type { PluginRegistry } from "./registry-types.js";
import { getActivePluginRegistry, getPluginRegistryForContext } from "./runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "./runtime/gateway-request-scope.js";
import { getPluginRuntimeGenerationRegistry } from "./runtime/generation-state.js";
import type { PluginRuntimeLoadContextState } from "./runtime/load-context-state.js";
import { activationConfigFingerprint } from "./runtime/load-context.js";

const runtimeBindingCacheIds = new WeakMap<object, number>();
let nextRuntimeBindingCacheId = 1;

function resolveRuntimeBindingCacheId(value: object | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const existing = runtimeBindingCacheIds.get(value);
  if (existing !== undefined) {
    return existing;
  }
  const id = nextRuntimeBindingCacheId++;
  runtimeBindingCacheIds.set(value, id);
  return id;
}

function buildActivationMetadataHash(params: {
  activationSource: PluginActivationConfigSource;
  autoEnabledReasons: Readonly<Record<string, string[]>>;
}): string {
  const sourceChannelEnablement = Object.entries(
    (params.activationSource.rootConfig?.channels as Record<string, unknown>) ?? {},
  )
    .flatMap(([channelId, value]) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return [];
      }
      const enabled = (value as { enabled?: unknown }).enabled;
      return typeof enabled === "boolean" ? [[channelId, enabled] as const] : [];
    })
    .toSorted(([left], [right]) => left.localeCompare(right));
  const pluginEntryInputs = Object.entries(params.activationSource.plugins.entries)
    .map(([pluginId, { enabled }]) => [pluginId, enabled] as const)
    .toSorted(([left], [right]) => left.localeCompare(right));
  const autoEnableReasonEntries = Object.entries(params.autoEnabledReasons)
    .map(([pluginId, reasons]) => [pluginId, [...reasons]] as const)
    .toSorted(([left], [right]) => left.localeCompare(right));

  return createHash("sha256")
    .update(
      JSON.stringify({
        enabled: params.activationSource.plugins.enabled,
        allow: params.activationSource.plugins.allow,
        deny: params.activationSource.plugins.deny,
        memorySlot: params.activationSource.plugins.slots.memory,
        contextEngineSlot: params.activationSource.plugins.slots.contextEngine,
        entries: pluginEntryInputs,
        channelEnablement: sourceChannelEnablement,
        autoEnabledReasons: autoEnableReasonEntries,
      }),
    )
    .digest("hex");
}

export function resolveRuntimeSubagentMode(
  runtimeOptions: PluginLoadOptions["runtimeOptions"],
): PluginRuntimeSubagentMode {
  if (runtimeOptions?.allowGatewaySubagentBinding === true) {
    return "gateway-bindable";
  }
  return runtimeOptions?.subagent ? "explicit" : "default";
}

function resolveOwnedGatewayRegistry(
  registry: PluginRegistry | undefined,
): PluginRegistry | undefined {
  if (!registry || isPluginRegistryRetired(registry)) {
    return undefined;
  }
  const gatewayOwner = getPluginRegistryGatewayOwner(registry);
  if (gatewayOwner) {
    const current = gatewayOwner.current();
    return current && !isPluginRegistryRetired(current)
      ? getPluginRegistryResourceOwner(current)
      : undefined;
  }
  return getPluginRegistryResourceOwner(registry);
}

function resolveAdmittedGatewayContextDonorRegistry(
  options: PluginLoadOptions,
): PluginRegistry | undefined {
  if (options.borrowRegistry) {
    return resolveOwnedGatewayRegistry(options.borrowRegistry);
  }
  let requestRegistry: PluginRegistry | undefined;
  try {
    requestRegistry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
  } catch {
    return undefined;
  }
  if (requestRegistry) {
    return resolveOwnedGatewayRegistry(requestRegistry);
  }
  const generationRegistry = getPluginRuntimeGenerationRegistry();
  if (generationRegistry) {
    return resolveOwnedGatewayRegistry(generationRegistry);
  }
  return undefined;
}

function resolveCoreGatewayMethodNames(options: PluginLoadOptions): string[] {
  return [
    ...new Set([
      ...(options.coreGatewayMethodNames ?? []),
      ...Object.keys(options.coreGatewayHandlers ?? {}),
    ]),
  ].toSorted();
}

function mergePluginTrustList(runtimeList: string[], sourceList: readonly string[]): string[] {
  if (runtimeList === sourceList || sourceList.length === 0) {
    return runtimeList;
  }
  const merged = [...runtimeList];
  const seen = new Set(merged);
  for (const entry of sourceList) {
    if (!seen.has(entry)) {
      merged.push(entry);
      seen.add(entry);
    }
  }
  return merged.length === runtimeList.length ? runtimeList : merged;
}

function mergeTrustPluginConfigFromActivationSource(params: {
  normalized: NormalizedPluginsConfig;
  activationSource: PluginActivationConfigSource;
}): NormalizedPluginsConfig {
  const source = params.activationSource.plugins;
  const allow = mergePluginTrustList(params.normalized.allow, source.allow);
  const deny = mergePluginTrustList(params.normalized.deny, source.deny);
  const loadPaths = mergePluginTrustList(params.normalized.loadPaths, source.loadPaths);
  if (
    allow === params.normalized.allow &&
    deny === params.normalized.deny &&
    loadPaths === params.normalized.loadPaths
  ) {
    return params.normalized;
  }
  return { ...params.normalized, allow, deny, loadPaths };
}

export function resolvePluginLoadContext(options: PluginLoadOptions) {
  const cacheState = getPluginLoaderCacheState();
  const shouldResolveRawConfigEnvVars = options.resolveRawConfigEnvVars === true;
  const baseEnv = options.env ?? process.env;
  const rawConfig = options.config ?? {};
  const rawActivationSourceConfig = resolvePluginActivationSourceConfig({
    config: options.config,
    activationSourceConfig: options.activationSourceConfig,
  });
  const env = shouldResolveRawConfigEnvVars ? createConfigRuntimeEnv(rawConfig, baseEnv) : baseEnv;
  const runtimeConfig = applyTestPluginDefaults(
    shouldResolveRawConfigEnvVars
      ? (resolveConfigEnvVars(rawConfig, env, {
          onMissing: () => undefined,
        }) as OpenClawConfig)
      : rawConfig,
    env,
  );
  const activationConfig = shouldResolveRawConfigEnvVars
    ? (resolveConfigEnvVars(rawActivationSourceConfig, env, {
        onMissing: () => undefined,
      }) as OpenClawConfig)
    : rawActivationSourceConfig;
  const normalized = normalizePluginsConfig(runtimeConfig.plugins);
  const activationSource = createPluginActivationSource({
    config: activationConfig,
    plugins: runtimeConfig.plugins === activationConfig.plugins ? normalized : undefined,
  });
  const trustNormalized = mergeTrustPluginConfigFromActivationSource({
    normalized,
    activationSource,
  });
  const onlyPluginIds = normalizePluginIdScope(options.onlyPluginIds);
  const includeSetupOnlyChannelPlugins = options.includeSetupOnlyChannelPlugins === true;
  const forceSetupOnlyChannelPlugins = options.forceSetupOnlyChannelPlugins === true;
  const channelPluginLoadIntent = options.channelPluginLoadIntent ?? "full";
  const artifactPreference = resolvePluginRuntimeArtifactPreference(
    options.preferBuiltPluginArtifacts,
  );
  const runtimeSubagentMode = resolveRuntimeSubagentMode(options.runtimeOptions);
  const activeRegistry =
    runtimeSubagentMode === "gateway-bindable" &&
    options.mode !== "cli-metadata" &&
    (!options.runtimeOptions?.nodes || !options.runtimeOptions?.subagent)
      ? getActivePluginRegistry()
      : undefined;
  const borrowedGatewayRuntime = activeRegistry
    ? getPluginRegistryRuntime(activeRegistry)
    : undefined;
  const coreGatewayMethodNames = resolveCoreGatewayMethodNames(options);
  const currentMetadataSnapshot =
    options.metadataSnapshot ??
    (options.installRecords === undefined &&
    trustNormalized.loadPaths === normalized.loadPaths &&
    !shouldResolveRawConfigEnvVars &&
    (options.env === undefined || options.env === process.env)
      ? (getCurrentPluginMetadataSnapshot({
          config: rawConfig,
          env,
          workspaceDir: options.workspaceDir,
        }) ??
        (onlyPluginIds !== undefined
          ? getCurrentPluginMetadataSnapshot({
              config: rawConfig,
              env,
              workspaceDir: options.workspaceDir,
              pluginIds: onlyPluginIds,
            })
          : undefined))
      : undefined);
  const installRecords = {
    ...(options.installRecords ??
      (currentMetadataSnapshot
        ? extractPluginInstallRecordsFromInstalledPluginIndex(currentMetadataSnapshot.index)
        : loadInstalledPluginIndexInstallRecordsSync({ env }))),
    ...runtimeConfig.plugins?.installs,
  };
  const discoveryContext = resolvePluginDiscoveryContext({
    workspaceDir: options.workspaceDir,
    loadPaths: trustNormalized.loadPaths,
    env,
  });
  const registrationConfigKey = resolvePreparedPluginRegistrationConfigKey({
    runtimeConfig: runtimeConfig.plugins,
    sourceConfig: activationConfig.plugins,
  });
  const shouldActivate = options.mode !== "cli-metadata" && options.activate !== false;
  const runtimeSideEffects = options.runtimeSideEffects ?? shouldActivate;
  const usesProcessEnv = options.env === undefined || options.env === process.env;
  const borrowedChannelRuntimeContextsRegistry =
    !runtimeSideEffects &&
    runtimeSubagentMode === "gateway-bindable" &&
    options.mode !== "cli-metadata" &&
    usesProcessEnv &&
    !options.runtimeOptions?.channelRuntimeContextsDonor
      ? resolveAdmittedGatewayContextDonorRegistry(options)
      : undefined;
  const registrationConfigOrigin = options.registrationConfigOrigin;
  const registrationGeneration =
    !shouldActivate && registrationConfigOrigin && getRuntimeConfigCapture(registrationConfigOrigin)
      ? resolveRuntimeBindingCacheId(registrationConfigOrigin)
      : undefined;
  const { roots, loadPaths, devSourceRoot } = discoveryContext;
  const installs = Object.fromEntries(
    Object.entries(installRecords).map(([pluginId, install]) => [
      pluginId,
      {
        ...install,
        installPath:
          typeof install.installPath === "string"
            ? resolveUserPath(install.installPath, env)
            : install.installPath,
        sourcePath:
          typeof install.sourcePath === "string"
            ? resolveUserPath(install.sourcePath, env)
            : install.sourcePath,
      },
    ]),
  );
  const cacheIdentity = {
    metadataSnapshot: resolveRuntimeBindingCacheId(currentMetadataSnapshot),
    roots,
    devSourceRoot,
    plugins: {
      ...trustNormalized,
      loadPaths,
      entries: Object.entries(trustNormalized.entries).map(([id, entry]) => [id, entry.enabled]),
    },
    registrationConfigKey,
    installs,
    discoverySources: (options.manifestRegistry ? undefined : options.discovery)?.candidates.map(
      (candidate) => [
        candidate.effectivePluginId ?? candidate.idHint,
        candidate.origin,
        candidate.rootDir,
        candidate.source,
        candidate.setupSource,
        candidate.sourcePreferred,
        candidate.configSelected,
        candidate.packageManifest?.build?.bundledDist,
      ],
    ),
    activationMetadataKey: buildActivationMetadataHash({
      activationSource,
      autoEnabledReasons: options.autoEnabledReasons ?? {},
    }),
    capabilityCatalogIdentity: options.capabilityCatalog
      ? JSON.stringify([
          options.capabilityCatalog.family,
          resolveRuntimeBindingCacheId(options.capabilityCatalog.context),
          resolveRuntimeBindingCacheId(getPluginCache()),
          resolveRuntimeBindingCacheId(getPluginRegistryForContext() ?? undefined),
        ])
      : undefined,
    allowProcessHomeSessionCatalogs: options.allowProcessHomeSessionCatalogs !== false,
    onlyPluginIds,
    includeSetupOnlyChannelPlugins,
    forceSetupOnlyChannelPlugins,
    channelPluginLoadIntent,
    artifactPreference,
    resolveRawConfigEnvVars: options.resolveRawConfigEnvVars === true,
    loadModules: options.loadModules !== false,
    toolDiscovery: options.toolDiscovery === true,
    runtimeSubagentMode,
    runtimeBindingIdentity: JSON.stringify({
      capabilityCatalogContext: resolveRuntimeBindingCacheId(options.capabilityCatalogContext),
      modelAuth: resolveRuntimeBindingCacheId(options.runtimeOptions?.modelAuth),
      modelConfig: resolveRuntimeBindingCacheId(options.runtimeOptions?.modelConfig),
      nodes: resolveRuntimeBindingCacheId(options.runtimeOptions?.nodes),
      subagent: resolveRuntimeBindingCacheId(options.runtimeOptions?.subagent),
      borrowRegistry: resolveRuntimeBindingCacheId(options.borrowRegistry),
      borrowLendingConfig:
        options.borrowRegistry &&
        getPluginRegistryGatewayOwner(options.borrowRegistry)?.current() === options.borrowRegistry
          ? resolveRuntimeBindingCacheId(getRuntimeConfigSnapshot() ?? undefined)
          : undefined,
      channelRuntimeContextsDonor: resolveRuntimeBindingCacheId(
        options.runtimeOptions?.channelRuntimeContextsDonor,
      ),
      borrowedChannelRuntimeContextsRegistry: runtimeSideEffects
        ? undefined
        : resolveRuntimeBindingCacheId(borrowedChannelRuntimeContextsRegistry),
      borrowedGatewayRuntime: shouldActivate
        ? undefined
        : resolveRuntimeBindingCacheId(borrowedGatewayRuntime),
    }),
    pluginSdkResolution: options.pluginSdkResolution ?? "auto",
    coreGatewayMethodNames,
    activate: shouldActivate,
    runtimeSideEffects,
    mode: options.mode ?? "full",
    expectedSourceDigests: options.expectedSourceDigests
      ? Object.entries(options.expectedSourceDigests).toSorted(([a], [b]) => a.localeCompare(b))
      : undefined,
  };
  const registrationSnapshots = registrationGeneration
    ? [activationConfigFingerprint(runtimeConfig), activationConfigFingerprint(activationConfig)]
    : undefined;
  let requestIdentity: string | undefined;
  let preparedIdentity: string | undefined;
  let borrowedManifestIdentity: string | undefined;
  const resolveRequestIdentity = () => (requestIdentity ??= JSON.stringify(cacheIdentity));
  const resolvePreparedIdentity = () =>
    (preparedIdentity ??= registrationSnapshots
      ? JSON.stringify({
          ...cacheIdentity,
          roots: { ...roots, workspace: undefined },
          registrationConfigOrigin: registrationGeneration,
          registrationSnapshots,
        })
      : resolveRequestIdentity());
  const resolveBorrowedManifestIdentity = () =>
    (borrowedManifestIdentity ??= (() => {
      const { metadataSnapshot: _metadataSnapshotId, ...rest } = cacheIdentity;
      return JSON.stringify({
        ...rest,
        roots: { ...roots, workspace: undefined },
        ...(registrationSnapshots
          ? { registrationConfigOrigin: registrationGeneration, registrationSnapshots }
          : {}),
      });
    })());
  const resolveManifestCacheKey = (registry: PluginLoadOptions["manifestRegistry"]) => {
    const baseIdentity = !registry
      ? resolveRequestIdentity()
      : options.borrowRegistry && !registry.plugins.some((plugin) => plugin.origin === "workspace")
        ? resolveBorrowedManifestIdentity()
        : resolvePreparedIdentity();
    return createHash("sha256")
      .update(baseIdentity)
      .update(
        JSON.stringify(
          registry
            ? {
                plugins: registry.plugins.map((plugin) => [
                  plugin.id,
                  plugin.contextEngineIds,
                  plugin.origin,
                  plugin.rootDir,
                  plugin.source,
                  plugin.setupSource,
                  plugin.providerDiscoverySource,
                  plugin.capabilityCatalogSource,
                  plugin.sourcePreferred,
                  plugin.packageManifest?.build?.bundledDist,
                ]),
                diagnostics: registry.diagnostics.map((diagnostic) => [
                  diagnostic.level,
                  diagnostic.pluginId,
                  diagnostic.code,
                  diagnostic.message,
                  diagnostic.source,
                ]),
              }
            : "",
        ),
      )
      .digest("hex");
  };
  let captured:
    | {
        cfg: OpenClawConfig;
        activationSourceConfig: OpenClawConfig;
        activationSource: PluginActivationConfigSource;
        normalized: NormalizedPluginsConfig;
      }
    | undefined;
  const capture = () => {
    if (!captured) {
      const cfg = captureRuntimeConfig(runtimeConfig);
      if (!shouldResolveRawConfigEnvVars) {
        inheritPreparedSyntheticAuthScope(rawConfig, cfg);
      }
      if (registrationGeneration !== undefined && cfg !== runtimeConfig) {
        runtimeBindingCacheIds.set(cfg, registrationGeneration);
      }
      const activationSourceConfig =
        activationConfig === runtimeConfig ? cfg : captureRuntimeConfig(activationConfig);
      const capturedNormalized = normalizePluginsConfig(cfg.plugins);
      const capturedActivationSource = createPluginActivationSource({
        config: activationSourceConfig,
        plugins: cfg.plugins === activationSourceConfig.plugins ? capturedNormalized : undefined,
      });
      captured = {
        cfg,
        activationSourceConfig,
        activationSource: capturedActivationSource,
        normalized: mergeTrustPluginConfigFromActivationSource({
          normalized: capturedNormalized,
          activationSource: capturedActivationSource,
        }),
      };
    }
    return captured;
  };
  return {
    cacheState,
    env,
    get cfg() {
      return capture().cfg;
    },
    registrationConfigKey,
    metadataSnapshot: currentMetadataSnapshot,
    get normalized() {
      return capture().normalized;
    },
    get activationSourceConfig() {
      return capture().activationSourceConfig;
    },
    get activationSource() {
      return capture().activationSource;
    },
    selectContextEngineOwner(
      manifestPlugins: readonly ContextEngineOwnerMetadata[],
    ): PluginRuntimeLoadContextState["selectedContextEngine"] {
      const records = currentMetadataSnapshot?.registryIndex.plugins ?? manifestPlugins;
      const current = capture();
      const engineId = current.normalized.slots.contextEngine;
      const eligibleOwners = resolveEligibleContextEngineOwnerIds(
        current.normalized,
        engineId,
        records,
      );
      if (eligibleOwners.length > 1) {
        const declaredOwners = resolveEligibleContextEngineDeclaredOwners(
          current.normalized,
          engineId,
          records,
        ).pluginIds;
        const ownerKind = declaredOwners.length === eligibleOwners.length ? "declared" : "approved";
        throw new Error(
          `Context engine "${engineId}" has ambiguous ${ownerKind} owners: ${eligibleOwners.toSorted().join(", ")}. Select an engine with a unique plugin owner.`,
        );
      }
      current.normalized = withContextEngineOwner(current.normalized, records);
      current.activationSource = {
        ...current.activationSource,
        plugins: withContextEngineOwner(current.activationSource.plugins, records),
      };
      const selectedOwner = eligibleOwners[0];
      return engineId &&
        (current.normalized.contextEngineOwnerId ||
          records.some((plugin) => plugin.contextEngineIds?.includes(engineId)))
        ? Object.freeze({ engineId, owner: selectedOwner ? `plugin:${selectedOwner}` : null })
        : undefined;
    },
    autoEnabledReasons: options.autoEnabledReasons ?? {},
    onlyPluginIds,
    includeSetupOnlyChannelPlugins,
    forceSetupOnlyChannelPlugins,
    channelPluginLoadIntent,
    artifactPreference,
    shouldActivate,
    runtimeSideEffects,
    shouldLoadModules: options.loadModules !== false,
    runtimeSubagentMode,
    borrowedGatewayRuntime,
    borrowedChannelRuntimeContextsRegistry,
    installRecords,
    devSourceRoot: discoveryContext.devSourceRoot,
    resolveManifestCacheKey,
  };
}

export function resolvePluginLoadCacheContext(options: PluginLoadOptions = {}) {
  const context = resolvePluginLoadContext(options);
  const manifestRegistry =
    options.manifestRegistry ??
    (options.discovery === undefined ? context.metadataSnapshot?.manifestRegistry : undefined);
  return Object.assign(context, { cacheKey: context.resolveManifestCacheKey(manifestRegistry) });
}

export type PluginLoadCacheContext = ReturnType<typeof resolvePluginLoadCacheContext>;
