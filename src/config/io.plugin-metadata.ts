import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { listAgentWorkspaceDirs } from "../agents/workspace-dirs.js";
import { prepareBundledDiscoveryMode } from "../plugins/bundled-discovery-state.js";
import { getCompatibleProcessGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { getGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import { isConfiguredPluginPathDiagnosticCode } from "../plugins/discovery-availability.js";
import { adoptSharedPluginDiscovery } from "../plugins/discovery.js";
import { hashStableJson } from "../plugins/installed-plugin-index-hash.js";
import { loadInstalledPluginIndexInstallRecordsSync } from "../plugins/installed-plugin-index-record-reader.js";
import {
  preparePluginMetadataMachineState,
  preparePluginMetadataMachineStateAsync,
} from "../plugins/installed-plugin-index-record-state.js";
import {
  loadPluginManifestRegistryCore,
  type PluginManifestRegistry,
} from "../plugins/manifest-registry.js";
import {
  createPluginCache,
  getPluginCache,
  getPluginMetadataSnapshotCache,
  withPluginCache,
} from "../plugins/plugin-cache.js";
import { getPluginMetadataReadCache } from "../plugins/plugin-load-state.js";
import {
  buildPluginMetadataSnapshot,
  cachePluginMetadataSnapshot,
  projectPluginMetadataSnapshot,
  readPluginMetadataSnapshotCache,
  resolvePluginMetadataSnapshot,
  resolvePluginMetadataSnapshotInput,
  resolvePluginMetadataSnapshotCacheKey,
  restorePluginMetadataSnapshot,
  type PluginMetadataSnapshot,
} from "../plugins/plugin-metadata-snapshot.js";
import { normalizePluginPolicyId } from "../plugins/plugin-policy-id.js";
import { preparePluginRegistrySnapshotReader } from "../plugins/plugin-registry-snapshot.js";
import { withSynchronousArtifactPreservingStateSnapshot } from "../state/openclaw-state-db-readonly.js";
import { cloneEnvWithPlatformSemantics } from "./config-env-vars.js";
import type { OpenClawConfig } from "./types.openclaw.js";
import type { PluginInstallRecord } from "./types.plugins.js";

function dedupeConfiguredPathDiagnostics(diagnostics: PluginManifestRegistry["diagnostics"]) {
  const seen = new Set<string>();
  return diagnostics.filter((diagnostic) => {
    if (!isConfiguredPluginPathDiagnosticCode(diagnostic.code)) {
      return true;
    }
    const key = stableStringify(diagnostic);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function mergeRegistries(registries: readonly PluginManifestRegistry[]): PluginManifestRegistry {
  const grouped = new Map<
    string,
    { plugin: PluginManifestRegistry["plugins"][number]; sources: Set<string> }
  >();
  const diagnostics = dedupeConfiguredPathDiagnostics(
    registries.flatMap((registry) => registry.diagnostics),
  );
  for (const registry of registries) {
    for (const plugin of registry.plugins) {
      const id = normalizePluginPolicyId(plugin.id);
      const group = grouped.get(id) ?? { plugin, sources: new Set<string>() };
      group.plugin = plugin;
      group.sources.add(plugin.source);
      grouped.set(id, group);
    }
  }
  const plugins = [...grouped.entries()].flatMap(([pluginId, group]) => {
    if (group.sources.size === 1) {
      return [group.plugin];
    }
    diagnostics.push({
      level: "error",
      pluginId,
      message: `plugin id ${JSON.stringify(pluginId)} is present in multiple agent workspaces: ${[...group.sources].toSorted().join(", ")}`,
    });
    return [];
  });
  return { plugins, diagnostics };
}

export function discoverConfigWidePluginManifestRegistry(params: {
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  workspaceDir?: string;
  artifactPreservingReadOnly?: boolean;
}): PluginManifestRegistry {
  const env = params.env ?? process.env;
  const workspaceDirs =
    params.workspaceDir !== undefined
      ? [params.workspaceDir]
      : params.config
        ? listAgentWorkspaceDirs(params.config, env)
        : [];
  const installRecords = loadInstalledPluginIndexInstallRecordsSync({
    env,
    artifactPreservingReadOnly: params.artifactPreservingReadOnly,
  });
  return mergeRegistries(
    (workspaceDirs.length > 0 ? workspaceDirs : [undefined]).map((workspaceDir) =>
      loadPluginManifestRegistryCore({ config: params.config, env, workspaceDir, installRecords }),
    ),
  );
}

type ResolveConfigWidePluginMetadataParams = {
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  allowCurrent?: boolean;
  installRecords?: Record<string, PluginInstallRecord>;
  resolved?: PluginMetadataSnapshot;
};

const configWideSnapshotInputs = new WeakMap<PluginMetadataSnapshot, string>();

function resolveConfigWideSnapshotInput(
  key: string,
  params: ResolveConfigWidePluginMetadataParams,
): string {
  if (params.installRecords !== undefined) {
    return key;
  }
  const records = loadInstalledPluginIndexInstallRecordsSync({
    env: params.env ?? process.env,
    ...(params.stateDir !== undefined ? { stateDir: params.stateDir } : {}),
  });
  return `${key}\0${hashStableJson(records)}`;
}

function resolveReusableGatewayPluginMetadataSnapshot(
  params: ResolveConfigWidePluginMetadataParams,
  allowSynchronousPolicyRead = true,
): PluginMetadataSnapshot | undefined {
  if (
    params.allowCurrent === false ||
    params.stateDir !== undefined ||
    params.installRecords !== undefined
  ) {
    return undefined;
  }
  return (
    getGatewayPluginMetadataSnapshot() ??
    getCompatibleProcessGatewayPluginMetadataSnapshot({
      config: params.config,
      env: params.env,
      allowWorkspaceScopedSnapshot: true,
      allowSynchronousPolicyRead,
    })
  );
}

export async function resolveConfigWidePluginMetadataSnapshotAsync(
  params: ResolveConfigWidePluginMetadataParams,
): Promise<PluginMetadataSnapshot> {
  const captured = { ...params, env: cloneEnvWithPlatformSemantics(params.env ?? process.env) };
  if (captured.allowCurrent === false && getPluginCache().kind !== "operation") {
    return withPluginCache(createPluginCache(), () =>
      resolveConfigWidePluginMetadataSnapshotAsync(captured),
    );
  }
  const current = resolveReusableGatewayPluginMetadataSnapshot(captured, false);
  if (current) {
    return current;
  }
  const cache = getPluginMetadataReadCache(captured.config);
  return withPluginCache(cache, async () => {
    const activateDiscovery =
      captured.installRecords === undefined
        ? await preparePluginMetadataMachineStateAsync({
            env: captured.env,
            stateDir: captured.stateDir,
          })
        : await prepareBundledDiscoveryMode(captured.env);
    activateDiscovery();
    return resolveConfigWidePluginMetadataSnapshot(captured);
  });
}

function resolveConfigWideMetadataSelection(params: ResolveConfigWidePluginMetadataParams) {
  const env = params.env ?? process.env;
  const dirs = listAgentWorkspaceDirs(params.config, env);
  const workspaceDirs: Array<string | undefined> = dirs.length ? dirs : [undefined];
  return {
    workspaceDirs,
    key: JSON.stringify([
      "config-wide",
      resolvePluginMetadataSnapshotCacheKey(params),
      workspaceDirs,
    ]),
  };
}

export function resolveConfigWidePluginMetadataSnapshot(
  params: ResolveConfigWidePluginMetadataParams,
): PluginMetadataSnapshot {
  if (params.allowCurrent === false && getPluginCache().kind !== "operation") {
    return withPluginCache(createPluginCache(), () =>
      resolveConfigWidePluginMetadataSnapshot(params),
    );
  }
  const gatewaySnapshot = resolveReusableGatewayPluginMetadataSnapshot(params);
  if (gatewaySnapshot) {
    return gatewaySnapshot;
  }
  return withSynchronousArtifactPreservingStateSnapshot(() => {
    if (params.installRecords === undefined) {
      preparePluginMetadataMachineState({
        env: params.env ?? process.env,
        stateDir: params.stateDir,
      });
    }
    const { key, workspaceDirs } = resolveConfigWideMetadataSelection(params);
    const cached = readPluginMetadataSnapshotCache(key);
    if (cached) {
      return cached;
    }
    const input = resolveConfigWideSnapshotInput(key, params);
    const snapshot =
      params.resolved && configWideSnapshotInputs.get(params.resolved) === input
        ? adoptConfigWidePluginMetadataSnapshot(params.resolved, params)
        : resolveConfigWidePluginMetadataSnapshotImpl(params, workspaceDirs);
    configWideSnapshotInputs.set(snapshot, input);
    cachePluginMetadataSnapshot(key, snapshot);
    return snapshot;
  });
}

function adoptConfigWidePluginMetadataSnapshot(
  resolved: PluginMetadataSnapshot,
  params: ResolveConfigWidePluginMetadataParams,
): PluginMetadataSnapshot {
  adoptSharedPluginDiscovery(getPluginMetadataSnapshotCache(resolved));
  return restorePluginMetadataSnapshot(buildPluginMetadataSnapshot(resolved, params));
}

function resolveConfigWidePluginMetadataSnapshotImpl(
  params: ResolveConfigWidePluginMetadataParams,
  workspaceDirs: Array<string | undefined>,
): PluginMetadataSnapshot {
  const env = params.env ?? process.env;
  const workspaceParams = (workspaceDir: string | undefined) => ({
    config: params.config,
    ...(workspaceDir ? { workspaceDir } : {}),
    ...(params.stateDir ? { stateDir: params.stateDir } : {}),
    env,
    allowCurrent: params.allowCurrent,
    ...(params.installRecords ? { installRecords: params.installRecords } : {}),
    allowWorkspaceScopedCurrent: true,
  });
  if (workspaceDirs.length === 1) {
    return resolvePluginMetadataSnapshot(workspaceParams(workspaceDirs[0]));
  }
  const registryReader = preparePluginRegistrySnapshotReader({
    ...params,
    ...(params.installRecords !== undefined ? { preferPersisted: false } : {}),
  });
  const firstSnapshot = resolvePluginMetadataSnapshotInput(
    workspaceParams(workspaceDirs[0]),
    registryReader,
  );
  const snapshots = [
    firstSnapshot,
    ...workspaceDirs
      .slice(1)
      .map((workspaceDir) =>
        resolvePluginMetadataSnapshotInput(workspaceParams(workspaceDir), registryReader),
      ),
  ];
  const manifestRegistry = mergeRegistries(snapshots.map((snapshot) => snapshot.manifestRegistry));
  const selectedPlugins = new Map(
    manifestRegistry.plugins.map((plugin) => [normalizePluginPolicyId(plugin.id), plugin]),
  );
  const indexPlugins = new Map(
    snapshots.flatMap((snapshot) =>
      snapshot.index.plugins.flatMap((record) => {
        const id = normalizePluginPolicyId(record.pluginId);
        const selected = selectedPlugins.get(id);
        return selected && selected.manifestPath === record.manifestPath
          ? [[id, record] as const]
          : [];
      }),
    ),
  );
  const index = {
    ...firstSnapshot.index,
    plugins: [...indexPlugins.values()],
    installRecords: Object.fromEntries(
      snapshots.flatMap((snapshot) => Object.entries(snapshot.index.installRecords)),
    ),
    diagnostics: manifestRegistry.diagnostics,
  };
  const sources = new Set(manifestRegistry.plugins.map((plugin) => plugin.source));
  const discovery = snapshots.every((snapshot) => snapshot.discovery)
    ? {
        candidates: [
          ...new Map(
            snapshots.flatMap((snapshot) =>
              (snapshot.discovery?.candidates ?? [])
                .filter((candidate) => sources.has(candidate.source))
                .map(
                  (candidate) =>
                    [
                      `${candidate.effectivePluginId ?? candidate.idHint}\0${candidate.source}`,
                      candidate,
                    ] as const,
                ),
            ),
          ).values(),
        ],
        diagnostics: dedupeConfiguredPathDiagnostics(
          snapshots.flatMap((snapshot) => snapshot.discovery?.diagnostics ?? []),
        ),
      }
    : undefined;
  const sumMetric = (key: keyof PluginMetadataSnapshot["metrics"]) =>
    snapshots.reduce((total, snapshot) => total + snapshot.metrics[key], 0);
  return restorePluginMetadataSnapshot(
    buildPluginMetadataSnapshot(
      {
        ...firstSnapshot,
        index,
        discovery,
        manifestRegistry,
        registryDiagnostics: snapshots.flatMap((snapshot) => snapshot.registryDiagnostics),
        metrics: {
          registrySnapshotMs: sumMetric("registrySnapshotMs"),
          manifestRegistryMs: sumMetric("manifestRegistryMs"),
          ownerMapsMs: 0,
          totalMs: sumMetric("totalMs"),
          indexPluginCount: index.plugins.length,
          manifestPluginCount: manifestRegistry.plugins.length,
        },
      },
      params,
    ),
  );
}

export function resolveConfigWidePluginManifestRegistry(
  params: ResolveConfigWidePluginMetadataParams & { pluginIds?: readonly string[] },
): PluginManifestRegistry {
  const snapshot = resolveConfigWidePluginMetadataSnapshot(params);
  return projectPluginMetadataSnapshot(snapshot, params.pluginIds).manifestRegistry;
}
