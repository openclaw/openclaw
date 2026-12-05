import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { findSnapshotModelDisplayName } from "../agents/model-catalog-manifest.js";
import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  getActiveDiagnosticsTimelineSpan,
  measureDiagnosticsTimelineSpanSync,
} from "../infra/diagnostics-timeline.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { freezeTrustedJsonSnapshot, isDeeplyFrozenPlainData } from "../shared/immutable-data.js";
import { prepareBundledDiscoveryMode } from "./bundled-discovery-state.js";
import {
  getCurrentPluginMetadataSnapshot,
  isCurrentPluginMetadataSnapshotRuntimeGeneration,
} from "./current-plugin-metadata-snapshot.js";
import { hashJson } from "./installed-plugin-index-hash.js";
import { resolveInstalledPluginIndexPolicyHash } from "./installed-plugin-index-policy.js";
import { preparePluginMetadataMachineStateAsync } from "./installed-plugin-index-record-state.js";
import type { InstalledPluginIndex } from "./installed-plugin-index.js";
import { loadBundledPluginManifestRegistry } from "./manifest-registry-build.js";
import {
  loadPluginManifestRegistryForInstalledIndex,
  resolveInstalledManifestRegistryIndexFingerprint,
  selectInstalledPluginManifestRecords,
} from "./manifest-registry-installed.js";
import type { PluginManifestRecord, PluginManifestRegistry } from "./manifest-registry.types.js";
import {
  bindPluginMetadataSnapshotCache,
  createPluginCache,
  getPluginCache,
  getPluginMetadataSnapshotCache,
  withPluginCache,
} from "./plugin-cache.js";
import { resolvePluginControlPlaneFingerprint } from "./plugin-control-plane-context.js";
import {
  listPluginManifestContributionIds,
  PLUGIN_METADATA_CONTRIBUTION_KEYS,
  type PluginMetadataContributionKey,
} from "./plugin-metadata-contributions.js";
import { resolvePluginMetadataEnvFingerprint } from "./plugin-metadata-env.js";
import { buildPluginMetadataProviderFacts } from "./plugin-metadata-provider-facts.js";
import { loadPluginMetadataSnapshotInput } from "./plugin-metadata-snapshot-input.js";
import { registerPluginMetadataSnapshotReaders } from "./plugin-metadata-snapshot-readers.js";
import { adoptCurrentPluginMetadataSnapshotIfAbsentRuntime } from "./plugin-metadata-snapshot.runtime.js";
import type {
  LoadPluginMetadataSnapshotParams,
  PluginMetadataSnapshot,
  PluginMetadataSnapshotInput,
  PluginMetadataSnapshotOwnerMaps,
  ResolvePluginMetadataSnapshotParams,
} from "./plugin-metadata-snapshot.types.js";
import { preparePluginNativeAdmissions } from "./plugin-native-admission-state.js";
import { createPluginRegistryIdNormalizer } from "./plugin-registry-id-normalizer.js";
import {
  canReusePluginRegistrySnapshot,
  getCurrentPluginMetadataSnapshotForRegistry,
  type LoadPluginRegistryParams,
  type preparePluginRegistrySnapshotReader,
} from "./plugin-registry-snapshot.js";
import { normalizePluginIdScope, serializePluginIdScope } from "./plugin-scope.js";
import { withConfiguredPluginStateEngine } from "./plugin-state-database-engine.js";
import { buildDeclaredProviderOwnerIndex } from "./provider-owner-index.js";
import { registerProviderPolicyOwnerIndexes } from "./provider-policy-owners.js";

const MAX_PLUGIN_METADATA_PROJECTIONS = 64;
export const MAX_CACHED_PLUGIN_METADATA_SNAPSHOTS = 64;

/** Keep recently used discovery views; active scopes retain their own snapshot references. */
export function readPluginMetadataSnapshotCache(key: string): PluginMetadataSnapshot | undefined {
  const cache = getPluginCache();
  const snapshots = cache.metadata.snapshots;
  const snapshot = snapshots.get(key);
  if (snapshot) {
    snapshots.delete(key);
    snapshots.set(key, snapshot);
    preparePluginNativeAdmissions(snapshot.index, cache);
  }
  return snapshot;
}

export function cachePluginMetadataSnapshot(key: string, snapshot: PluginMetadataSnapshot): void {
  const snapshots = getPluginCache().metadata.snapshots;
  snapshots.delete(key);
  snapshots.set(key, snapshot);
  pruneMapToMaxSize(snapshots, MAX_CACHED_PLUGIN_METADATA_SNAPSHOTS);
}

export type {
  PluginMetadataSnapshot,
  PluginMetadataSnapshotOwnerMaps,
} from "./plugin-metadata-snapshot.types.js";

export { resolvePluginMetadataEnvFingerprint } from "./plugin-metadata-env.js";

function indexesMatch(
  left: InstalledPluginIndex | undefined,
  right: InstalledPluginIndex | undefined,
): boolean {
  if (!left || !right) {
    return true;
  }
  return (
    resolveInstalledManifestRegistryIndexFingerprint(left) ===
    resolveInstalledManifestRegistryIndexFingerprint(right)
  );
}

/** Finalizes process-local facts; worker transfers must use restorePluginMetadataSnapshot. */
export function finalizePluginMetadataSnapshot(
  snapshot: PluginMetadataSnapshot,
): PluginMetadataSnapshot {
  // Index freezing admits reusable facts; descriptive views rely on their readonly contract.
  freezeTrustedJsonSnapshot(snapshot.index);
  freezeTrustedJsonSnapshot(snapshot.registryIndex);
  bindPluginMetadataSnapshotCache(snapshot);
  const cache = getPluginMetadataSnapshotCache(snapshot);
  preparePluginNativeAdmissions(snapshot.index, cache);
  registerProviderPolicyOwnerIndexes(snapshot, cache);
  return snapshot;
}

/** Restores process-local behavior and index ownership after a worker transfer. */
export function restorePluginMetadataSnapshot(
  snapshot: Omit<PluginMetadataSnapshot, "normalizePluginId">,
): PluginMetadataSnapshot {
  // Worker cloning thaws data; restore the new scalar payload's isolation before hooks see it.
  for (const plugin of snapshot.manifestRegistry.plugins) {
    if (plugin.manifestModelDefaults) {
      freezeTrustedJsonSnapshot(plugin.manifestModelDefaults);
    }
  }
  return finalizePluginMetadataSnapshot({
    ...snapshot,
    normalizePluginId: createPluginRegistryIdNormalizer(snapshot.index, {
      manifestRegistry: snapshot.manifestRegistry,
    }),
  });
}

export function isPluginMetadataSnapshotCompatible(params: {
  snapshot: Pick<
    PluginMetadataSnapshot,
    "configFingerprint" | "index" | "pluginIds" | "policyHash" | "workspaceDir"
  >;
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  workspaceDir?: string;
}): boolean {
  const env = params.env ?? process.env;
  if (isCurrentPluginMetadataSnapshotRuntimeGeneration(params.snapshot)) {
    return true;
  }
  return (
    normalizePluginIdScope(params.snapshot.pluginIds) === undefined &&
    params.snapshot.policyHash === resolveInstalledPluginIndexPolicyHash(params.config, env) &&
    (!params.snapshot.configFingerprint ||
      params.snapshot.configFingerprint ===
        resolvePluginControlPlaneFingerprint({
          config: params.config,
          env,
          index: params.snapshot.index,
          policyHash: params.snapshot.policyHash,
          workspaceDir: params.workspaceDir,
        })) &&
    (params.snapshot.workspaceDir ?? "") === (params.workspaceDir ?? "")
  );
}

function appendOwner(owners: Map<string, string[]>, ownedId: string, pluginId: string): void {
  const existing = owners.get(ownedId) ?? [];
  if (!existing.includes(pluginId)) {
    owners.set(ownedId, [...existing, pluginId]);
  }
}

function buildPluginMetadataOwnerMaps(
  manifestRegistry: PluginManifestRegistry,
  index: InstalledPluginIndex,
): PluginMetadataSnapshotOwnerMaps {
  const plugins = manifestRegistry.plugins;
  const owners: Record<PluginMetadataContributionKey, Map<string, string[]>> = {
    channels: new Map(),
    channelConfigs: new Map(),
    providers: new Map(),
    modelCatalogProviders: new Map(),
    cliBackends: new Map(),
    setupProviders: new Map(),
    commandAliases: new Map(),
    contracts: new Map(),
  };

  for (const plugin of plugins) {
    for (const contribution of PLUGIN_METADATA_CONTRIBUTION_KEYS) {
      for (const id of listPluginManifestContributionIds(plugin, contribution)) {
        appendOwner(
          owners[contribution],
          contribution === "cliBackends" ? normalizeProviderId(id) : id,
          plugin.id,
        );
      }
    }
    for (const [rawAlias, target] of Object.entries(plugin.providerAuthAliases ?? {})) {
      if (typeof target !== "string") {
        continue;
      }
      const alias = normalizeProviderId(rawAlias);
      const targetProvider = normalizeProviderId(target);
      if (
        alias &&
        targetProvider &&
        (plugin.providers ?? []).some(
          (providerId) => normalizeProviderId(providerId) === targetProvider,
        )
      ) {
        appendOwner(owners.providers, alias, plugin.id);
      }
    }
  }

  const channelAccountKeyPolicies = new Map<
    string,
    NonNullable<PluginManifestRecord["channelAccountKeyPolicies"]>[string]
  >();
  const selectedChannels = new Set<string>();
  const enabledPluginIds = new Set(
    index.plugins.filter((plugin) => plugin.enabled).map((plugin) => plugin.pluginId),
  );
  // Maintenance can load a disabled owner; active owners retain runtime precedence.
  const channelOwners = selectInstalledPluginManifestRecords(
    index,
    manifestRegistry,
    null,
    true,
  ).toSorted((a, b) => Number(enabledPluginIds.has(b.id)) - Number(enabledPluginIds.has(a.id)));
  for (const owner of channelOwners) {
    for (const channel of owner.channels) {
      if (selectedChannels.has(channel)) {
        continue;
      }
      selectedChannels.add(channel);
      const policy = owner.channelAccountKeyPolicies?.[channel];
      if (policy) {
        channelAccountKeyPolicies.set(channel, policy);
      }
    }
  }
  return {
    ...owners,
    channelAccountKeyPolicies,
    ...buildPluginMetadataProviderFacts(plugins, enabledPluginIds),
  };
}

function buildPluginMetadataManifestFacts(
  manifestRegistry: PluginManifestRegistry,
  index: InstalledPluginIndex,
) {
  const cache = getPluginCache().metadata.snapshotManifestFacts;
  const key = resolveInstalledManifestRegistryIndexFingerprint(index);
  let entries = cache.get(manifestRegistry);
  const cached = entries?.get(key);
  if (cached) {
    return cached;
  }
  const plugins = manifestRegistry.plugins;
  const facts = {
    manifestRegistry,
    plugins,
    diagnostics: manifestRegistry.diagnostics,
    byPluginId: new Map(plugins.map((plugin) => [plugin.id, plugin])),
    owners: buildPluginMetadataOwnerMaps(manifestRegistry, index),
    declaredProviderOwners: buildDeclaredProviderOwnerIndex(plugins),
  };
  if (!entries) {
    cache.set(manifestRegistry, (entries = new Map()));
  }
  entries.set(key, facts);
  pruneMapToMaxSize(entries, MAX_CACHED_PLUGIN_METADATA_SNAPSHOTS);
  return facts;
}

export function listPluginOriginsFromMetadataSnapshot(
  snapshot: Pick<PluginMetadataSnapshot, "plugins">,
): ReadonlyMap<string, PluginManifestRecord["origin"]> {
  return new Map(snapshot.plugins.map((record) => [record.id, record.origin]));
}

/** Rebuilds every manifest-derived snapshot fact from one authoritative registry. */
export function rebasePluginMetadataSnapshotManifestRegistry(
  snapshot: Omit<
    PluginMetadataSnapshot,
    | "manifestRegistry"
    | "plugins"
    | "diagnostics"
    | "byPluginId"
    | "owners"
    | "declaredProviderOwners"
  >,
  manifestRegistry: PluginManifestRegistry,
): PluginMetadataSnapshot {
  const rebased = {
    ...snapshot,
    ...buildPluginMetadataManifestFacts(manifestRegistry, snapshot.index),
    normalizePluginId: createPluginRegistryIdNormalizer(snapshot.index, { manifestRegistry }),
    metrics: { ...snapshot.metrics, manifestPluginCount: manifestRegistry.plugins.length },
  };
  // Rebuilt views retain the original generation even when consumed in another scope.
  bindPluginMetadataSnapshotCache(rebased, getPluginMetadataSnapshotCache(snapshot));
  return rebased;
}

export function projectPluginMetadataSnapshot(
  snapshot: PluginMetadataSnapshot,
  pluginIds: readonly string[] | undefined,
): PluginMetadataSnapshot {
  const selectedIds = normalizePluginIdScope(pluginIds);
  if (selectedIds === undefined) {
    return snapshot;
  }
  const key = serializePluginIdScope(selectedIds);
  if (key === serializePluginIdScope(snapshot.pluginIds)) {
    return snapshot;
  }
  const cache = getPluginMetadataSnapshotCache(snapshot);
  let selections = cache.metadata.projections.get(snapshot);
  if (!selections) {
    selections = new Map();
    cache.metadata.projections.set(snapshot, selections);
  }
  const cached = selections.get(key);
  if (cached) {
    return cached;
  }
  const selected = new Set(selectedIds);
  const projected = {
    ...rebasePluginMetadataSnapshotManifestRegistry(snapshot, {
      plugins: snapshot.plugins.filter((plugin) => selected.has(plugin.id)),
      diagnostics: snapshot.manifestRegistry.diagnostics,
    }),
    pluginIds: selectedIds,
  };
  bindPluginMetadataSnapshotCache(projected, cache);
  registerProviderPolicyOwnerIndexes(projected, cache);
  cache.metadata.projectionSources.set(projected, snapshot);
  selections.set(key, projected);
  // Request-specific selections may be unbounded; evicting a view never discards package facts.
  pruneMapToMaxSize(selections, MAX_PLUGIN_METADATA_PROJECTIONS);
  return projected;
}

/** Uses semantic inputs only: checking freshness here would defeat first-access reuse. */
export function resolvePluginMetadataSnapshotCacheKey(
  params: LoadPluginMetadataSnapshotParams,
): string {
  return hashJson({
    env: resolvePluginMetadataEnvFingerprint(params.env ?? process.env),
    policy: resolveInstalledPluginIndexPolicyHash(params.config, params.env),
    loadPaths: params.config?.plugins?.load?.paths,
    workspaceDir: params.workspaceDir,
    stateDir: params.stateDir,
    index: params.index
      ? resolveInstalledManifestRegistryIndexFingerprint(params.index)
      : undefined,
    installRecords: params.installRecords,
    preferPersisted: params.installRecords === undefined && params.preferPersisted !== false,
  });
}

export function loadPluginMetadataSnapshot(
  params: LoadPluginMetadataSnapshotParams,
): PluginMetadataSnapshot {
  if (params.allowCurrent === false && getPluginCache().kind !== "operation") {
    return withPluginCache(createPluginCache(), () => loadPluginMetadataSnapshot(params));
  }
  if (
    params.allowCurrent !== false &&
    params.installRecords === undefined &&
    params.stateDir === undefined &&
    params.preferPersisted !== false
  ) {
    const current = getCurrentPluginMetadataSnapshot({
      config: params.config,
      env: params.env,
      workspaceDir: params.workspaceDir,
      allowWorkspaceScopedSnapshot: true,
      ...(params.config === undefined ? { requireDefaultDiscoveryContext: true } : {}),
    });
    if (
      current &&
      (isCurrentPluginMetadataSnapshotRuntimeGeneration(current) ||
        ((current.workspaceDir ?? "") === (params.workspaceDir ?? "") &&
          indexesMatch(current.index, params.index)))
    ) {
      return projectPluginMetadataSnapshot(
        current,
        params.pluginIds ?? params.pluginIdScope?.resolve({ index: current.index }),
      );
    }
  }
  return loadCachedPluginMetadataSnapshot(params);
}

/** Registry readers retain their exact current-snapshot selection without publishing cold loads. */
export function loadPluginMetadataSnapshotForRegistry(
  params: LoadPluginRegistryParams,
): PluginMetadataSnapshot | undefined {
  if (!canReusePluginRegistrySnapshot(params) || params.artifactPreservingReadOnly !== undefined) {
    return undefined;
  }
  return (
    getCurrentPluginMetadataSnapshotForRegistry(params) ??
    loadCachedPluginMetadataSnapshot({
      config: params.config,
      env: params.env,
      workspaceDir: params.workspaceDir,
    })
  );
}

function loadCachedPluginMetadataSnapshot(
  params: LoadPluginMetadataSnapshotParams,
): PluginMetadataSnapshot {
  const key = resolvePluginMetadataSnapshotCacheKey(params);
  const cached = readPluginMetadataSnapshotCache(key);
  if (cached) {
    return projectPluginMetadataSnapshot(
      cached,
      params.pluginIds ?? params.pluginIdScope?.resolve({ index: cached.index }),
    );
  }
  const activeTimelineSpan = getActiveDiagnosticsTimelineSpan();
  const snapshot = measureDiagnosticsTimelineSpanSync(
    "plugins.metadata.scan",
    () => buildPluginMetadataSnapshot(loadPluginMetadataSnapshotInput(params), params),
    {
      phase: activeTimelineSpan?.phase ?? "startup",
      config: params.config,
      env: params.env,
      attributes: {
        hasWorkspaceDir: params.workspaceDir !== undefined,
        hasInstalledIndex: params.index !== undefined,
      },
    },
  );
  const frozen = measureDiagnosticsTimelineSpanSync(
    "plugins.metadata.freeze",
    () => restorePluginMetadataSnapshot(snapshot),
    {
      phase: activeTimelineSpan?.phase ?? "startup",
      config: params.config,
      env: params.env,
      attributes: {
        indexPluginCount: snapshot.index.plugins.length,
        manifestPluginCount: snapshot.plugins.length,
      },
    },
  );
  cachePluginMetadataSnapshot(key, frozen);
  return projectPluginMetadataSnapshot(
    frozen,
    params.pluginIds ?? params.pluginIdScope?.resolve({ index: frozen.index }),
  );
}

/** Promotes a planning-scoped graph to the complete process-lifecycle metadata snapshot. */
export function completePluginMetadataSnapshot(params: {
  snapshot?: PluginMetadataSnapshot;
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  workspaceDir?: string;
}): PluginMetadataSnapshot | undefined {
  if (
    !params.snapshot ||
    (params.snapshot.pluginIds === undefined && params.snapshot.bundledManifestRegistry)
  ) {
    return params.snapshot;
  }
  const snapshot = params.snapshot;
  const cache = getPluginMetadataSnapshotCache(snapshot);
  const cached = cache.metadata.completions.get(snapshot);
  if (cached) {
    return cached;
  }
  const source = cache.metadata.projectionSources.get(snapshot);
  if (source) {
    const completed = completePluginMetadataSnapshot({ ...params, snapshot: source });
    if (completed) {
      cache.metadata.completions.set(snapshot, completed);
    }
    return completed;
  }
  return withPluginCache(cache, () => {
    const inputs = { ...params, snapshot };
    const workspaceDir = inputs.workspaceDir ?? inputs.snapshot.workspaceDir;
    const manifestStartedAt = performance.now();
    const manifestRegistry =
      inputs.snapshot.pluginIds === undefined
        ? inputs.snapshot.manifestRegistry
        : loadPluginManifestRegistryForInstalledIndex({
            index: inputs.snapshot.index,
            config: inputs.config,
            env: inputs.env ?? process.env,
            ...(workspaceDir ? { workspaceDir } : {}),
            includeDisabled: true,
          });
    // Bundled fallback contracts cannot come from a same-id external winner.
    // Capture their separately validated roots before runtime readers lose discovery access.
    const bundledManifestRegistry =
      inputs.snapshot.bundledManifestRegistry ??
      loadBundledPluginManifestRegistry({ env: inputs.env });
    const manifestRegistryMs = performance.now() - manifestStartedAt;
    const rebased =
      snapshot.pluginIds === undefined
        ? snapshot
        : rebasePluginMetadataSnapshotManifestRegistry(snapshot, manifestRegistry);
    const { pluginIds: _pluginIds, ...unscoped } = rebased;
    const completed = finalizePluginMetadataSnapshot({
      ...unscoped,
      bundledManifestRegistry,
      configFingerprint: resolvePluginControlPlaneFingerprint({
        config: inputs.config,
        env: inputs.env,
        index: rebased.index,
        policyHash: rebased.policyHash,
        workspaceDir,
      }),
      metrics: {
        ...rebased.metrics,
        manifestRegistryMs,
        totalMs: rebased.metrics.totalMs + manifestRegistryMs,
      },
    });
    cache.metadata.completions.set(snapshot, completed);
    return completed;
  });
}

type PluginMetadataSnapshotSelection =
  | { kind: "current"; snapshot: PluginMetadataSnapshot }
  | { kind: "load"; adoptCurrent: boolean };

function selectPluginMetadataSnapshot(
  params: ResolvePluginMetadataSnapshotParams,
  allowSynchronousPolicyRead = true,
): PluginMetadataSnapshotSelection {
  const canUseCurrentSnapshot =
    params.allowCurrent !== false &&
    params.installRecords === undefined &&
    params.stateDir === undefined &&
    params.preferPersisted !== false;
  if (canUseCurrentSnapshot) {
    const current = getCurrentPluginMetadataSnapshot({
      allowSynchronousPolicyRead,
      config: params.config,
      env: params.env,
      ...(params.config === undefined ? { requireDefaultDiscoveryContext: true } : {}),
      ...(params.pluginIds !== undefined ? { pluginIds: params.pluginIds } : {}),
      ...(params.pluginIdScope !== undefined ? { pluginIdScope: params.pluginIdScope } : {}),
      ...(params.workspaceDir !== undefined ? { workspaceDir: params.workspaceDir } : {}),
      ...(params.allowWorkspaceScopedCurrent === true
        ? { allowWorkspaceScopedSnapshot: true }
        : {}),
    });
    if (!current) {
      return { kind: "load", adoptCurrent: true };
    }
    if (isCurrentPluginMetadataSnapshotRuntimeGeneration(current)) {
      return {
        kind: "current",
        snapshot: projectPluginMetadataSnapshot(
          current,
          params.pluginIds ?? params.pluginIdScope?.resolve({ index: current.index }),
        ),
      };
    }
    if (!params.index) {
      return { kind: "current", snapshot: current };
    }
    if (allowSynchronousPolicyRead && indexesMatch(current.index, params.index)) {
      return { kind: "current", snapshot: current };
    }
  }
  return { kind: "load", adoptCurrent: false };
}

export function resolvePluginMetadataSnapshot(
  params: ResolvePluginMetadataSnapshotParams,
): PluginMetadataSnapshot {
  const selection = selectPluginMetadataSnapshot(params);
  if (selection.kind === "current") {
    return selection.snapshot;
  }
  const snapshot = loadPluginMetadataSnapshot(params);
  // Scoped or caller-owned discovery must never become process-wide metadata.
  if (
    selection.adoptCurrent &&
    params.index === undefined &&
    params.workspaceDir === undefined &&
    params.pluginIds === undefined &&
    params.pluginIdScope === undefined &&
    snapshot.workspaceDir === undefined &&
    snapshot.pluginIds === undefined
  ) {
    adoptCurrentPluginMetadataSnapshotIfAbsentRuntime(snapshot, params);
  }
  return snapshot;
}

/** Prepare database facts while retaining the existing metadata selection and cache owner. */
export async function resolvePluginMetadataSnapshotAsync(
  params: ResolvePluginMetadataSnapshotParams,
): Promise<PluginMetadataSnapshot> {
  const captured = { ...params, env: cloneEnvWithPlatformSemantics(params.env ?? process.env) };
  if (captured.allowCurrent === false && getPluginCache().kind !== "operation") {
    return withPluginCache(createPluginCache(), () => resolvePluginMetadataSnapshotAsync(captured));
  }
  const cache = getPluginCache();
  return withPluginCache(cache, () =>
    withConfiguredPluginStateEngine(
      {
        config: captured.config,
        env: captured.env,
        stateDir: captured.stateDir,
        allowUnavailableMetadataOnly: true,
      },
      async () => {
        const current = selectPluginMetadataSnapshot(captured, false);
        if (current.kind === "current") {
          return current.snapshot;
        }
        const activateDiscovery = await (captured.index === undefined &&
        captured.installRecords === undefined &&
        captured.preferPersisted !== false
          ? preparePluginMetadataMachineStateAsync({
              env: captured.env,
              stateDir: captured.stateDir,
            })
          : prepareBundledDiscoveryMode(captured.env));
        activateDiscovery();
        return resolvePluginMetadataSnapshot(captured);
      },
    ),
  );
}

/** Reuse prepared workspace facts without materializing an intermediate immutable graph. */
export function resolvePluginMetadataSnapshotInput(
  params: ResolvePluginMetadataSnapshotParams,
  registryReader: ReturnType<typeof preparePluginRegistrySnapshotReader>,
): PluginMetadataSnapshotInput {
  const selection = selectPluginMetadataSnapshot(params);
  if (selection.kind === "current") {
    return selection.snapshot;
  }
  return (
    readPluginMetadataSnapshotCache(resolvePluginMetadataSnapshotCacheKey(params)) ??
    loadPluginMetadataSnapshotInput(params, () => registryReader(params.workspaceDir))
  );
}

export function buildPluginMetadataSnapshot(
  input: PluginMetadataSnapshotInput,
  params: Pick<LoadPluginMetadataSnapshotParams, "config" | "env">,
): Omit<PluginMetadataSnapshot, "normalizePluginId"> {
  const startedAt = performance.now();
  const cloneIndex = (index: InstalledPluginIndex) =>
    isDeeplyFrozenPlainData(index) ? index : structuredClone(index);
  const index = cloneIndex(input.index);
  const registryIndex =
    input.registryIndex === input.index ? index : cloneIndex(input.registryIndex);
  const manifestFacts = buildPluginMetadataManifestFacts(input.manifestRegistry, index);
  const ownerMapsMs = performance.now() - startedAt;
  return {
    ...input,
    index,
    registryIndex,
    ...manifestFacts,
    configFingerprint: resolvePluginControlPlaneFingerprint({
      config: params.config,
      env: params.env,
      index,
      policyHash: input.policyHash,
      workspaceDir: input.workspaceDir,
    }),
    metrics: {
      ...input.metrics,
      ownerMapsMs,
      totalMs: input.metrics.totalMs + ownerMapsMs,
    },
  };
}

// Light bridges (plugin-metadata-snapshot.runtime.ts) serve loads through this
// instance whenever the metadata system is loaded; the require fallback only
// covers cold processes.
registerPluginMetadataSnapshotReaders({
  findSnapshotModelDisplayName,
  resolvePluginMetadataSnapshot,
  loadPluginMetadataSnapshot,
});
