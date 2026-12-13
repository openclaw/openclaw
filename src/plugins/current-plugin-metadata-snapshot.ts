import fs from "node:fs";
import path from "node:path";
import { safeStatSync } from "@openclaw/fs-safe/path";
import { listAgentWorkspaceDirs } from "../agents/workspace-dirs.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasErrnoCode } from "../infra/errno.js";
import { isPathInside } from "../infra/path-guards.js";
import { resolveUserPath } from "../utils.js";
import { resolveImmutableInstallIdentity } from "./candidate-install-owner.js";
import type {
  PluginMetadataSnapshotCandidate,
  ScopedPluginMetadataSnapshot,
} from "./current-plugin-metadata-snapshot.types.js";
import {
  currentPluginMetadataConfigIdentityCache,
  getGatewayPluginMetadataSnapshot,
  getCurrentPluginMetadataSnapshotState,
  setCurrentPluginMetadataSnapshotState,
  selectCurrentPluginMetadataCache,
} from "./current-plugin-metadata-state.js";
import { hashStableJson } from "./installed-plugin-index-hash.js";
import { resolveInstalledPluginIndexInstallOwner } from "./installed-plugin-index-install-owner.js";
import { resolveInstalledPluginIndexPolicyHash } from "./installed-plugin-index-policy.js";
import {
  inspectPersistedInstalledPluginIndexInstallRecords,
  inspectPersistedInstalledPluginIndexInstallRecordsSync,
  preparePluginMetadataMachineState,
} from "./installed-plugin-index-record-state.js";
import { resolveInstalledPluginIndexStorePath } from "./installed-plugin-index-store-path.js";
import { resolveInstalledManifestRegistryIndexFingerprint } from "./manifest-registry-installed.js";
import { safeRealpathSync } from "./path-safety.js";
import type { InspectionNativeEsmPolicy } from "./plugin-cache-artifacts.js";
import {
  getPluginCache,
  getPluginMetadataSnapshotCache,
  getScopedPluginCaches,
  invalidatePluginCacheMetadata,
  getProcessPluginCache,
  getScopedPluginCache,
  runOutsidePluginCache,
  withPluginCache,
  type PluginCache,
} from "./plugin-cache.js";
import {
  resolvePluginControlPlaneFingerprint,
  resolvePluginDiscoveryContext,
} from "./plugin-control-plane-context.js";
import {
  createPluginExecutionFrame,
  getPluginExecutionFrame,
  runWithPluginExecutionFrame,
} from "./plugin-instance-invocation.js";
import type { PluginExecutionFrame } from "./plugin-instance-invocation.types.js";
import { resolvePluginMetadataEnvFingerprint } from "./plugin-metadata-env.js";
import { registerPluginMetadataProcessMemoLifecycleClear } from "./plugin-metadata-lifecycle.js";
import { registerPluginMetadataSnapshotReaders } from "./plugin-metadata-snapshot-readers.js";
import type {
  PluginMetadataSnapshot,
  PluginMetadataSnapshotPluginIdScope,
} from "./plugin-metadata-snapshot.types.js";
import {
  preparePluginNativeAdmissions,
  publishInspectionNativeEsmPolicy,
} from "./plugin-native-admission-state.js";
import {
  resolvePluginRuntimeArtifactSelection,
  resolvePluginRuntimeExecutionArtifact,
} from "./plugin-runtime-artifact-selection.js";
import { normalizePluginIdScope, serializePluginIdScope } from "./plugin-scope.js";

type CurrentPluginMetadataSnapshotOptions = {
  config?: OpenClawConfig;
  compatibleConfigs?: readonly OpenClawConfig[];
  env?: NodeJS.ProcessEnv;
  /** Only immutable runtime generations may trust identity across policy drift. */
  trustConfigIdentity?: boolean;
  workspaceDir?: string;
};

type PluginMetadataSnapshotScopeOptions = CurrentPluginMetadataSnapshotOptions & {
  /** Borrow inventory without adopting its producer's module and cleanup ownership. */
  cache?: PluginCache;
};

export type CurrentPluginMetadataSnapshotParams = {
  /** Stop before policy-state validation so async owners can prepare it before retrying. */
  allowSynchronousPolicyRead?: boolean;
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  allowScopedSnapshot?: boolean;
  pluginIds?: readonly string[];
  pluginIdScope?: PluginMetadataSnapshotPluginIdScope;
  workspaceDir?: string;
  allowWorkspaceScopedSnapshot?: boolean;
  requireDefaultDiscoveryContext?: boolean;
};

export type PluginMetadataSnapshotScopeRunner = <T>(
  params: {
    config: OpenClawConfig;
    workspaceDir?: string;
  },
  run: () => T,
) => T;

function prepareInspectionNativeEsmPolicy(
  snapshot: PluginMetadataSnapshot,
  workspaces: readonly string[],
  options: CurrentPluginMetadataSnapshotOptions,
): InspectionNativeEsmPolicy {
  const sources = new Map<string, string>();
  const manifests = new Map(
    snapshot.manifestRegistry.plugins.map((manifest) => [
      `${manifest.rootDir}\0${manifest.id}`,
      manifest,
    ]),
  );
  for (const record of snapshot.index.plugins) {
    const identity = resolveImmutableInstallIdentity(
      record.origin,
      resolveInstalledPluginIndexInstallOwner(record),
      snapshot.index.installRecords,
    );
    const manifest = manifests.get(`${record.rootDir}\0${record.pluginId}`);
    if (!identity || !manifest) {
      continue;
    }
    for (const entryKind of ["runtime", "setup"] as const) {
      const source = entryKind === "runtime" ? manifest.source : manifest.setupSource;
      if (!source) {
        continue;
      }
      for (const preferBuiltPluginArtifacts of [false, true]) {
        const artifact = resolvePluginRuntimeExecutionArtifact(
          resolvePluginRuntimeArtifactSelection({
            ...manifest,
            source,
            entryKind,
            preferBuiltPluginArtifacts,
          }),
        );
        const canonicalSource = safeRealpathSync(artifact.source);
        if (canonicalSource) {
          sources.set(canonicalSource, identity);
        }
      }
    }
  }
  return {
    workspaces: new Set(workspaces),
    sources,
    devSourceRoot: resolvePluginDiscoveryContext({
      config: options.config,
      env: options.env,
      workspaceDir: options.workspaceDir ?? snapshot.workspaceDir,
    }).devSourceRoot,
  };
}

function prepareConfigCompatibility(
  snapshot: PluginMetadataSnapshot,
  options: CurrentPluginMetadataSnapshotOptions,
  fingerprint: (config: OpenClawConfig, policyHash: string | undefined) => string,
) {
  const compatiblePolicyHashes = options.compatibleConfigs?.map((config) =>
    resolveInstalledPluginIndexPolicyHash(config, options.env),
  );
  const compatibleConfigFingerprints = options.compatibleConfigs?.map((config, index) =>
    fingerprint(config, compatiblePolicyHashes?.[index]),
  );
  const configIdentities = [...(options.compatibleConfigs ?? [])];
  if (options.config) {
    const policyHash = resolveInstalledPluginIndexPolicyHash(options.config, options.env);
    if (policyHash === snapshot.policyHash || compatiblePolicyHashes?.includes(policyHash)) {
      configIdentities.push(options.config);
    }
  }
  return { compatibleConfigFingerprints, configIdentities };
}

function prepareCurrentPluginMetadataSnapshotPublication(
  snapshot: PluginMetadataSnapshot,
  options: CurrentPluginMetadataSnapshotOptions,
  owner: "gateway" | "operation" = "operation",
): () => void {
  const fingerprint = (config: OpenClawConfig | undefined, policyHash: string | undefined) =>
    resolvePluginControlPlaneFingerprint({
      config,
      env: options.env,
      index: snapshot.index,
      policyHash,
      workspaceDir: options.workspaceDir ?? snapshot.workspaceDir,
    });
  const { compatibleConfigFingerprints, configIdentities } = prepareConfigCompatibility(
    snapshot,
    options,
    fingerprint,
  );
  const configFingerprint = fingerprint(options.config, snapshot.policyHash);
  const defaultDiscoveryConfigFingerprint = fingerprint({}, snapshot.policyHash);
  const defaultDiscoveryCompatible =
    configFingerprint === defaultDiscoveryConfigFingerprint ||
    snapshot.configFingerprint === defaultDiscoveryConfigFingerprint ||
    Boolean(compatibleConfigFingerprints?.includes(defaultDiscoveryConfigFingerprint));
  const envFingerprint = resolvePluginMetadataEnvFingerprint(options.env);
  const agentWorkspaces =
    owner === "gateway" && options.config
      ? listAgentWorkspaceDirs(options.config, options.env)
      : undefined;
  const agentWorkspaceFingerprint = agentWorkspaces && JSON.stringify(agentWorkspaces);
  const inspectionPolicy =
    agentWorkspaces && prepareInspectionNativeEsmPolicy(snapshot, agentWorkspaces, options);
  return () => {
    if (getCurrentPluginMetadataSnapshotState().owner === "gateway" && owner !== "gateway") {
      throw new Error("Gateway plugin metadata can only be replaced after shutdown");
    }
    currentPluginMetadataConfigIdentityCache.clear();
    setCurrentPluginMetadataSnapshotState(
      snapshot,
      configFingerprint,
      compatibleConfigFingerprints,
      owner === "gateway" || defaultDiscoveryCompatible
        ? snapshot.owners.modelIdNormalizationPolicies
        : undefined,
      owner,
      envFingerprint,
      defaultDiscoveryCompatible,
      agentWorkspaceFingerprint,
    );
    if (inspectionPolicy) {
      publishInspectionNativeEsmPolicy(getProcessPluginCache(), inspectionPolicy);
    }
    for (const config of configIdentities) {
      currentPluginMetadataConfigIdentityCache.add(config);
    }
  };
}

/** Prepares fingerprints before the Gateway's synchronous runtime publication edge. */
export function prepareGatewayPluginMetadataSnapshotPublication(
  snapshot: PluginMetadataSnapshot,
  options: CurrentPluginMetadataSnapshotOptions = {},
): () => void {
  if (snapshot.pluginIds !== undefined) {
    throw new Error("Gateway plugin metadata must include the complete startup inventory");
  }
  const cache = getPluginMetadataSnapshotCache(snapshot);
  const publish = withPluginCache(cache, () =>
    prepareCurrentPluginMetadataSnapshotPublication(snapshot, options, "gateway"),
  );
  return () => {
    selectCurrentPluginMetadataCache(cache);
    publish();
  };
}

/** Only the Gateway lifecycle publishes a complete replacement inventory. */
export function setGatewayPluginMetadataSnapshot(
  snapshot: PluginMetadataSnapshot | undefined,
  options: CurrentPluginMetadataSnapshotOptions = {},
): void {
  if (snapshot) {
    prepareGatewayPluginMetadataSnapshotPublication(snapshot, options)();
  }
}

/** Publishes a prepared CLI snapshot without displacing a lifecycle owner. */
export function adoptCurrentPluginMetadataSnapshotIfAbsent(
  snapshot: PluginMetadataSnapshot,
  options: CurrentPluginMetadataSnapshotOptions = {},
): void {
  if (
    getScopedPluginCache()?.kind === "operation" ||
    getCurrentPluginMetadataSnapshotState().snapshot !== undefined
  ) {
    return;
  }
  prepareCurrentPluginMetadataSnapshotPublication(snapshot, options)();
}

/** Explicit installation refreshes the command before its next metadata phase. */
function clearCurrentPluginMetadataOperation(): void {
  const caches = new Set(getScopedPluginCaches());
  const runtimeCaches = new Set();
  for (let scope = getPluginExecutionFrame()?.metadataScope; scope; scope = scope.parent) {
    if (scope.immutableRuntimeGeneration) {
      runtimeCaches.add(scope.cache);
    } else {
      caches.add(scope.cache);
    }
  }
  for (const cache of caches) {
    if (cache.kind === "operation" && !runtimeCaches.has(cache)) {
      invalidatePluginCacheMetadata(cache);
    }
  }
}

function isScopedSnapshotInCurrentCache(scoped: ScopedPluginMetadataSnapshot): boolean {
  if (!scoped.immutableRuntimeGeneration && scoped.metadata !== scoped.cache.metadata) {
    return false;
  }
  const cache = getScopedPluginCache();
  return cache?.kind !== "operation" || scoped.cache === cache;
}

/** Carries one owner-prepared metadata generation through nested async plugin lookups. */
export function withPluginMetadataSnapshotScope<T>(
  snapshot: PluginMetadataSnapshot,
  run: () => T,
  options: PluginMetadataSnapshotScopeOptions = {},
): T {
  return runWithPluginExecutionFrame(createPluginMetadataSnapshotFrame(snapshot, options), run);
}

/** Compose metadata and its cache before the runtime owner enters the async scope. */
export function createPluginMetadataSnapshotFrame(
  snapshot: PluginMetadataSnapshot,
  options: PluginMetadataSnapshotScopeOptions = {},
): PluginExecutionFrame {
  const current = getPluginExecutionFrame();
  const cache = options.cache ?? getPluginMetadataSnapshotCache(snapshot);
  // Complete runtime inventories already own policy; projections still need scope matching.
  const immutableRuntimeGeneration =
    options.trustConfigIdentity === true ||
    (snapshot.pluginIds === undefined &&
      isCurrentPluginMetadataSnapshotRuntimeGeneration(snapshot));
  // A retained metadata owner can be borrowed inside a different private state view.
  preparePluginNativeAdmissions(snapshot.index, cache);
  const workspaceDir = options.workspaceDir ?? snapshot.workspaceDir;
  const fingerprint = (config: OpenClawConfig, policyHash: string | undefined) =>
    resolvePluginControlPlaneFingerprint({
      config,
      env: options.env,
      inventoryFingerprint: withPluginCache(cache, () =>
        resolveInstalledManifestRegistryIndexFingerprint(snapshot.index),
      ),
      policyHash,
      workspaceDir,
    });
  const compatibility = immutableRuntimeGeneration
    ? undefined
    : prepareConfigCompatibility(snapshot, options, fingerprint);
  const configFingerprint =
    !immutableRuntimeGeneration && options.config
      ? fingerprint(options.config, snapshot.policyHash)
      : snapshot.configFingerprint;
  const capturedConfigIdentities = compatibility && new WeakSet(compatibility.configIdentities);
  return createPluginExecutionFrame(
    {
      ...current,
      cacheScope: { cache, parent: current?.cacheScope },
      metadataScope: {
        snapshot,
        cache,
        metadata: cache.metadata,
        configFingerprint,
        envFingerprint: resolvePluginMetadataEnvFingerprint(options.env),
        compatibleConfigFingerprints: compatibility?.compatibleConfigFingerprints,
        hasConfigIdentity: capturedConfigIdentities
          ? (config) => capturedConfigIdentities.has(config)
          : undefined,
        immutableRuntimeGeneration,
        parent: current?.metadataScope,
      },
    },
    current,
  );
}

export function runOutsidePluginMetadataSnapshotScope<T>(run: () => T): T {
  const current = getPluginExecutionFrame();
  return runWithPluginExecutionFrame(
    createPluginExecutionFrame({ ...current, metadataScope: undefined }, current),
    () => runOutsidePluginCache(run),
  );
}

const NEEDS_PREPARED_POLICY = Symbol("needs-prepared-policy");

function resolveCompatiblePluginMetadataSnapshot(
  candidate: PluginMetadataSnapshotCandidate,
  params: CurrentPluginMetadataSnapshotParams,
  options: { scopedOwnerContext?: boolean } = {},
): PluginMetadataSnapshot | typeof NEEDS_PREPARED_POLICY | undefined {
  const snapshot = candidate.snapshot;
  if (!snapshot) {
    return undefined;
  }
  // Runtime selection projects the boot inventory in memory. Policy, run workspaces,
  // and narrower scopes must never send a runtime reader back into discovery.
  if (candidate.immutableRuntimeGeneration) {
    return snapshot;
  }
  const env = params.env ?? process.env;
  if (candidate.envFingerprint !== resolvePluginMetadataEnvFingerprint(env)) {
    return undefined;
  }
  const requestedPluginIds = normalizePluginIdScope(
    params.pluginIds ?? params.pluginIdScope?.resolve({ index: snapshot.index }),
  );
  const snapshotPluginIds = normalizePluginIdScope(snapshot.pluginIds);
  if (
    requestedPluginIds !== undefined &&
    serializePluginIdScope(snapshotPluginIds) !== serializePluginIdScope(requestedPluginIds)
  ) {
    return undefined;
  }
  if (
    snapshotPluginIds !== undefined &&
    requestedPluginIds === undefined &&
    params.allowScopedSnapshot !== true
  ) {
    return undefined;
  }
  const requestedWorkspaceDir =
    params.workspaceDir ??
    (params.allowWorkspaceScopedSnapshot === true || options.scopedOwnerContext === true
      ? snapshot.workspaceDir
      : undefined);
  if (snapshot.workspaceDir !== undefined && requestedWorkspaceDir === undefined) {
    return undefined;
  }
  if (
    requestedWorkspaceDir !== undefined &&
    (snapshot.workspaceDir ?? "") !== (requestedWorkspaceDir ?? "")
  ) {
    return undefined;
  }
  const canReuseCachedConfig = Boolean(
    params.config && candidate.hasConfigIdentity?.(params.config),
  );
  if (canReuseCachedConfig && params.requireDefaultDiscoveryContext !== true) {
    return snapshot;
  }
  if (params.config && !canReuseCachedConfig && params.allowSynchronousPolicyRead === false) {
    return NEEDS_PREPARED_POLICY;
  }
  const requestedPolicyHash =
    params.config && !canReuseCachedConfig
      ? resolveInstalledPluginIndexPolicyHash(params.config, params.env)
      : undefined;
  if (params.config && !canReuseCachedConfig) {
    const requestedConfigFingerprint = resolvePluginControlPlaneFingerprint({
      config: params.config,
      env,
      index: snapshot.index,
      policyHash: requestedPolicyHash,
      workspaceDir: requestedWorkspaceDir,
    });
    const fingerprintMatches =
      candidate.configFingerprint === requestedConfigFingerprint ||
      snapshot.configFingerprint === requestedConfigFingerprint ||
      Boolean(candidate.compatibleConfigFingerprints?.includes(requestedConfigFingerprint));
    if (!fingerprintMatches) {
      return undefined;
    }
  }
  if (
    params.requireDefaultDiscoveryContext === true &&
    options.scopedOwnerContext !== true &&
    candidate.defaultDiscoveryCompatible !== true
  ) {
    return undefined;
  }
  return snapshot;
}

function parseAgentWorkspaceFingerprint(fingerprint: string | undefined): string[] | undefined {
  if (!fingerprint) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(fingerprint);
    return Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string")
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function isHomePrefixedPath(trimmed: string): boolean {
  return trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\");
}

function hasRelativePluginLoadPaths(config: OpenClawConfig): boolean {
  const loadPaths = config.plugins?.load?.paths;
  if (!Array.isArray(loadPaths)) {
    return false;
  }
  return loadPaths.some((entry) => {
    if (typeof entry !== "string") {
      return false;
    }
    const trimmed = entry.trim();
    return Boolean(trimmed) && !isHomePrefixedPath(trimmed) && !path.isAbsolute(trimmed);
  });
}

function hasWorkspaceScopedSnapshotEntries(
  snapshot: PluginMetadataSnapshot,
  publishedWorkspaceDirs: readonly string[],
  env: NodeJS.ProcessEnv,
): boolean {
  if (
    snapshot.plugins.some((plugin) => plugin.origin === "workspace") ||
    snapshot.index.plugins.some((plugin) => plugin.origin === "workspace") ||
    snapshot.discovery?.candidates.some((candidate) => candidate.origin === "workspace")
  ) {
    return true;
  }
  const diagnostics = [...snapshot.diagnostics, ...(snapshot.discovery?.diagnostics ?? [])];
  if (diagnostics.length === 0) {
    return false;
  }
  const resolvedWorkspaces = publishedWorkspaceDirs.map((dir) => resolveUserPath(dir, env));
  return diagnostics.some((diagnostic) => {
    // Source-less diagnostics (such as cross-workspace duplicate ID conflicts from mergeRegistries)
    // can resolve when a workspace is removed, so never reuse them across workspace roster changes.
    if (typeof diagnostic.source !== "string" || diagnostic.source.length === 0) {
      return true;
    }
    return resolvedWorkspaces.some((root) => isPathInside(root, diagnostic.source!));
  });
}

function areGatewayAgentWorkspacesMetadataCompatible(params: {
  snapshot: PluginMetadataSnapshot;
  publishedFingerprint: string | undefined;
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
}): boolean {
  const nextWorkspaceDirs = listAgentWorkspaceDirs(params.config, params.env);
  if (params.publishedFingerprint === JSON.stringify(nextWorkspaceDirs)) {
    return true;
  }
  const publishedWorkspaceDirs = parseAgentWorkspaceFingerprint(params.publishedFingerprint);
  if (!publishedWorkspaceDirs || hasRelativePluginLoadPaths(params.config)) {
    return false;
  }
  if (hasWorkspaceScopedSnapshotEntries(params.snapshot, publishedWorkspaceDirs, params.env)) {
    return false;
  }
  const publishedSet = new Set(publishedWorkspaceDirs);
  for (const workspaceDir of nextWorkspaceDirs) {
    if (publishedSet.has(workspaceDir)) {
      continue;
    }
    const workspaceRoot = resolveUserPath(workspaceDir, params.env);
    if (!safeStatSync(workspaceRoot)?.isDirectory()) {
      return false;
    }
    try {
      fs.lstatSync(path.join(workspaceRoot, ".openclaw", "extensions"));
      return false;
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENOTDIR")) {
        return false;
      }
    }
  }
  return true;
}

function persistedInstallRecordsMatchGatewaySnapshot(
  snapshot: PluginMetadataSnapshot,
  env: NodeJS.ProcessEnv,
  allowSynchronousPolicyRead: boolean,
): boolean {
  const storePath = path.resolve(resolveInstalledPluginIndexStorePath({ env }));
  let cached = getPluginCache().persistedInstalledIndex.get(storePath);
  if (!cached || !("value" in cached)) {
    if (!allowSynchronousPolicyRead) {
      return false;
    }
    preparePluginMetadataMachineState({ env, artifactPreservingReadOnly: true });
    cached = getPluginCache().persistedInstalledIndex.get(storePath);
  }
  const records =
    cached && "value" in cached
      ? inspectPersistedInstalledPluginIndexInstallRecords(cached.value)
      : inspectPersistedInstalledPluginIndexInstallRecordsSync({
          env,
          artifactPreservingReadOnly: true,
        });
  if (records.status === "invalid") {
    return false;
  }
  const currentRecords = records.status === "valid" ? records.records : {};
  return hashStableJson(currentRecords) === hashStableJson(snapshot.index.installRecords ?? {});
}

/** Reads Gateway-owned metadata from an operation cache only when its inputs still match. */
export function getCompatibleProcessGatewayPluginMetadataSnapshot(
  params: CurrentPluginMetadataSnapshotParams = {},
): PluginMetadataSnapshot | undefined {
  const state = getCurrentPluginMetadataSnapshotState();
  if (state.owner !== "gateway" || !state.snapshot || !params.config) {
    return undefined;
  }
  const env = params.env ?? process.env;
  if (
    !areGatewayAgentWorkspacesMetadataCompatible({
      snapshot: state.snapshot,
      publishedFingerprint: state.agentWorkspaceFingerprint,
      config: params.config,
      env,
    })
  ) {
    return undefined;
  }
  if (
    !persistedInstallRecordsMatchGatewaySnapshot(
      state.snapshot,
      env,
      params.allowSynchronousPolicyRead !== false,
    )
  ) {
    return undefined;
  }
  const compatible = resolveCompatiblePluginMetadataSnapshot(
    {
      ...state,
      hasConfigIdentity: (config) => currentPluginMetadataConfigIdentityCache.has(config),
    },
    params,
  );
  return compatible === NEEDS_PREPARED_POLICY ? undefined : compatible;
}

export function isCurrentPluginMetadataSnapshotRuntimeGeneration(
  snapshot: Pick<PluginMetadataSnapshot, "index">,
): boolean {
  const gatewaySnapshot = getGatewayPluginMetadataSnapshot();
  if (gatewaySnapshot && gatewaySnapshot.index === snapshot.index) {
    return true;
  }
  for (let scoped = getPluginExecutionFrame()?.metadataScope; scoped; scoped = scoped.parent) {
    if (!isScopedSnapshotInCurrentCache(scoped)) {
      continue;
    }
    if (scoped.snapshot?.index === snapshot.index && scoped.immutableRuntimeGeneration === true) {
      return true;
    }
  }
  return false;
}

export function getCurrentPluginMetadataSnapshot(
  params: CurrentPluginMetadataSnapshotParams = {},
): PluginMetadataSnapshot | undefined {
  for (let scoped = getPluginExecutionFrame()?.metadataScope; scoped; scoped = scoped.parent) {
    if (!isScopedSnapshotInCurrentCache(scoped)) {
      continue;
    }
    // An explicit async owner scope is the discovery context for nested configless readers.
    // Global snapshots still require proof that they match the default discovery context.
    const compatibleScoped = resolveCompatiblePluginMetadataSnapshot(scoped, params, {
      scopedOwnerContext: true,
    });
    if (compatibleScoped === NEEDS_PREPARED_POLICY) {
      return undefined;
    }
    if (compatibleScoped) {
      return compatibleScoped;
    }
  }

  const scopedCache = getScopedPluginCache();
  if (scopedCache && scopedCache !== getProcessPluginCache()) {
    return undefined;
  }

  const state = getCurrentPluginMetadataSnapshotState();
  const compatible = resolveCompatiblePluginMetadataSnapshot(
    {
      ...state,
      hasConfigIdentity: (config) => currentPluginMetadataConfigIdentityCache.has(config),
      immutableRuntimeGeneration: state.owner === "gateway",
    },
    params,
  );
  return compatible === NEEDS_PREPARED_POLICY ? undefined : compatible;
}

// Register before callers can publish a snapshot; current-only light bridge
// reads consume this owner without loading a cold metadata graph.
registerPluginMetadataSnapshotReaders({
  adoptCurrentPluginMetadataSnapshotIfAbsent,
  getCurrentPluginMetadataSnapshot,
});

registerPluginMetadataProcessMemoLifecycleClear(clearCurrentPluginMetadataOperation, {
  owner: "operation",
});
