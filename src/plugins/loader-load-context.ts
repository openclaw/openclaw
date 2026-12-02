import { createHash } from "node:crypto";
import { resolveConfigEnvVars } from "../config/env-substitution.js";
import { createConfigRuntimeEnv } from "../config/env-vars.js";
import { getRuntimeConfigCapture } from "../config/runtime-config-capture-state.js";
import { captureRuntimeConfig } from "../config/runtime-source-projection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveUserPath } from "../utils.js";
import { resolvePluginActivationSourceConfig } from "./activation-source-config.js";
import {
  applyTestPluginDefaults,
  createPluginActivationSource,
  normalizePluginsConfig,
  normalizePackEntryConfig,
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
import { loadInstalledPluginIndexInstallRecordsSync } from "./installed-plugin-index-records.js";
import type { PluginLoadOptions, PluginRuntimeSubagentMode } from "./loader-types.js";
import { readPackEntryAlias } from "./pack-entry-alias.js";
import { getPluginCache } from "./plugin-cache.js";
import { resolvePluginDiscoveryContext } from "./plugin-control-plane-context.js";
import { createPackEntryRecordNormalizer } from "./plugin-manifest-id-normalizer.js";
import { resolvePluginRuntimeArtifactPreference } from "./plugin-runtime-artifact-selection.js";
import { normalizePluginIdScope } from "./plugin-scope.js";
import { inheritPreparedSyntheticAuthScope } from "./provider-synthetic-auth.js";
import { getPluginLoaderCacheState } from "./registry-lifecycle.js";
import { getPluginRegistryRuntime } from "./registry-runtime-binding.js";
import { getActivePluginRegistry, getPluginRegistryForContext } from "./runtime.js";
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
  // Both sides of channels.<id>.enabled steer activation, so an added or flipped
  // flag must miss the cache instead of reusing a registry built without it.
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
  // Registration inputs are keyed separately; source enablement still steers activation.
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

export function resolvePluginLoadCacheContext(options: PluginLoadOptions = {}) {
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
  // Identical plugin inputs may share facts; source channel policy keeps its own root config.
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
  // Config identity cannot prove a custom profile's environment. Only borrow
  // the process-owned generation; full snapshots cover narrower loads, while
  // scoped snapshots must match exactly to protect activation boundaries.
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
  // Manifest projections select plugins; the prepared inventory still owns their install ledger.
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
  // Staged runtime registration is independent of publishing the process registry.
  const runtimeSideEffects = options.runtimeSideEffects ?? shouldActivate;
  const registrationConfigOrigin = options.registrationConfigOrigin;
  const registrationGeneration =
    !shouldActivate && registrationConfigOrigin && getRuntimeConfigCapture(registrationConfigOrigin)
      ? resolveRuntimeBindingCacheId(registrationConfigOrigin)
      : undefined;
  const manifestRegistry =
    options.manifestRegistry ??
    (options.discovery === undefined ? currentMetadataSnapshot?.manifestRegistry : undefined);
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
    // Supplied candidates own physical source selection even when ids/config match.
    // Keep the selection facts in the loader key instead of a second hook cache.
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
      // Root publication becomes the next donor; only caller-owned handles track donor changes.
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
  const requestIdentity = JSON.stringify(cacheIdentity);
  // Routine provider lookups share captured inputs; explicit workspace owners stay distinct.
  const preparedIdentity = registrationSnapshots
    ? JSON.stringify({
        ...cacheIdentity,
        roots: { ...roots, workspace: undefined },
        registrationConfigOrigin: registrationGeneration,
        registrationSnapshots,
      })
    : requestIdentity;
  const resolveManifestCacheKey = (registry: PluginLoadOptions["manifestRegistry"]) =>
    createHash("sha256")
      .update(registry ? preparedIdentity : requestIdentity)
      .update(
        JSON.stringify(
          registry?.plugins.map((plugin) => [
            plugin.id,
            readPackEntryAlias(plugin),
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
        ) ?? "",
      )
      .digest("hex");
  const cacheKey = resolveManifestCacheKey(manifestRegistry);
  // Cache probes need selection facts only. Capture callbacks' immutable inputs on a miss.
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
      // Raw substitution changes auth inputs; only policy/capture views inherit closed facts.
      if (!shouldResolveRawConfigEnvVars) {
        inheritPreparedSyntheticAuthScope(rawConfig, cfg);
      }
      if (registrationGeneration !== undefined && cfg !== runtimeConfig) {
        // api.config reentry belongs to the load already registering this generation.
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
    /** Admits the selected engine's unique eligible owner before any plugin module imports. */
    prepareManifestPolicy(
      manifestPlugins: readonly ContextEngineOwnerMetadata[],
    ): PluginRuntimeLoadContextState["selectedContextEngine"] {
      const records = currentMetadataSnapshot?.registryIndex.plugins ?? manifestPlugins;
      const current = capture();
      const resolve = createPackEntryRecordNormalizer(manifestPlugins);
      if (resolve) {
        const packConfig = normalizePackEntryConfig(current.cfg.plugins, resolve);
        current.activationSource = createPluginActivationSource({
          config: current.activationSourceConfig,
          plugins:
            current.cfg.plugins === current.activationSourceConfig.plugins
              ? packConfig
              : normalizePackEntryConfig(current.activationSourceConfig.plugins, resolve),
        });
        current.normalized = mergeTrustPluginConfigFromActivationSource({
          normalized: packConfig,
          activationSource: current.activationSource,
        });
      }
      const engineId = current.normalized.slots.contextEngine;
      const eligibleOwners = resolveEligibleContextEngineOwnerIds(
        current.normalized,
        engineId,
        records,
        resolve,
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
      current.normalized = withContextEngineOwner(current.normalized, records, resolve);
      current.activationSource = {
        ...current.activationSource,
        plugins: withContextEngineOwner(current.activationSource.plugins, records, resolve),
      };
      const selectedOwner = eligibleOwners[0];
      // Preserve an unresolved declaration without hiding ordinary missing-engine diagnostics.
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
    installRecords,
    devSourceRoot: discoveryContext.devSourceRoot,
    cacheKey,
    resolveManifestCacheKey,
  };
}

export type PluginLoadCacheContext = ReturnType<typeof resolvePluginLoadCacheContext>;
