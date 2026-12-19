import fs from "node:fs";
import path from "node:path";
import { tryResolveConfiguredAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import { resolveDefaultAgentWorkspaceDir } from "../agents/workspace-default.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { listDatabaseEngineStores } from "../infra/database-engine/registry.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { isPathInside } from "../infra/path-guards.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { normalizePluginsConfig } from "./config-state.js";
import { resolveDefaultPluginExtensionsDir } from "./install-paths.js";
import { loadInstalledPluginIndexInstallRecordsSync } from "./installed-plugin-index-record-reader.js";
import { isManifestPluginAvailableForControlPlane } from "./manifest-contract-eligibility.js";
import { isActivatedManifestOwner } from "./manifest-owner-policy.js";
import type { PluginDiagnostic, PluginManifestBackupResource } from "./manifest-types.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import { resolvePluginMetadataSnapshot } from "./plugin-metadata-snapshot.js";

const postgresFamilies = new Set<string>(
  listDatabaseEngineStores()
    .filter((store) => store.postgres)
    .map((store) => store.id),
);

export type ResolvedPluginBackupResource = PluginManifestBackupResource & {
  pluginId: string;
};

export type ActivatedPluginBackupInventory = {
  pluginRoots: string[];
  resources: ResolvedPluginBackupResource[];
};

function listPluginInstallRoots(env: NodeJS.ProcessEnv | undefined): string[] {
  const extensionsDir = resolveDefaultPluginExtensionsDir(env);
  try {
    return fs
      .readdirSync(extensionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => path.join(extensionsDir, entry.name));
  } catch (error) {
    ignoreMissingPath(error);
    return [];
  }
}

type PluginResourceInventoryParams = {
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  workspaceDirs?: readonly string[];
};

export function resolveActivatedPluginBackupInventory(
  params: PluginResourceInventoryParams,
): ActivatedPluginBackupInventory {
  const inventory = resolvePluginResourceInventory(params, false);
  return { pluginRoots: inventory.pluginRoots, resources: inventory.resources };
}

export function resolveRetainedPluginResources(params: PluginResourceInventoryParams): {
  resources: ResolvedPluginBackupResource[];
  diagnostics: PluginDiagnostic[];
} {
  // Destructive planning needs today's declarations, not an activation snapshot.
  // Keep tracked installs while discarding cached discovery, without touching state.
  return withPluginCache(createPluginCache({ discoveryPermissionPolicy: "preserve" }), () =>
    withArtifactPreservingStateReads(() => {
      const installRecords = loadInstalledPluginIndexInstallRecordsSync({
        env: params.env,
        stateDir: params.stateDir,
        artifactPreservingReadOnly: true,
      });
      // Supplied scopes are complete; [] deliberately skips workspace discovery.
      const workspaceDirs = params.workspaceDirs ?? [
        tryResolveConfiguredAgentWorkspaceDir(params.config, params.env) ??
          resolveDefaultAgentWorkspaceDir(params.env),
      ];
      const { resources, diagnostics } = resolvePluginResourceInventory(
        { ...params, workspaceDirs },
        true,
        installRecords,
      );
      const incomplete = diagnostics.find(
        (diagnostic) =>
          diagnostic.code === "plugin-manifest-inspection-failed" ||
          diagnostic.code === "plugin-discovery-inspection-failed" ||
          diagnostic.code === "configured-plugin-path-inspection-failed",
      );
      if (incomplete) {
        throw new Error(
          `Cannot verify retained plugin resources: ${incomplete.message}. Restore access to plugin metadata and retry.`,
        );
      }
      return {
        resources: resources.filter((resource) => resource.disposition === "include"),
        diagnostics,
      };
    }),
  );
}

function resolvePluginResourceInventory(
  params: PluginResourceInventoryParams,
  retainInactive: boolean,
  installRecords?: Record<string, PluginInstallRecord>,
): ActivatedPluginBackupInventory & { diagnostics: PluginDiagnostic[] } {
  const normalizedConfig = normalizePluginsConfig(params.config.plugins);
  const workspaceScopes = params.workspaceDirs?.length
    ? [...new Set(params.workspaceDirs)]
    : [undefined];
  const backupRoots = [params.stateDir, ...(params.workspaceDirs ?? [])]
    .filter((root): root is string => Boolean(root))
    .map((root) => path.resolve(root));
  const pluginRoots = new Set<string>();
  const addPluginRoot = (pluginRoot: string): void => {
    const resolvedRoot = path.resolve(pluginRoot);
    if (
      backupRoots.some(
        (backupRoot) => resolvedRoot === backupRoot || isPathInside(backupRoot, resolvedRoot),
      )
    ) {
      pluginRoots.add(resolvedRoot);
    }
  };
  if (!retainInactive) {
    for (const pluginRoot of listPluginInstallRoots(params.env)) {
      addPluginRoot(pluginRoot);
    }
  }
  const resources = new Map<string, ResolvedPluginBackupResource>();
  const addResource = (pluginId: string, resource: PluginManifestBackupResource): void => {
    const key = `${pluginId}\0${resource.scope}\0${resource.relativePath}\0${resource.disposition}\0${resource.databaseFamily ?? ""}\0${resource.profile ?? ""}`;
    if (!resources.has(key)) {
      resources.set(key, { pluginId, ...resource });
    }
  };
  const diagnostics = new Map<string, PluginDiagnostic>();
  for (const workspaceDir of workspaceScopes) {
    const snapshot = resolvePluginMetadataSnapshot({
      config: params.config,
      env: params.env,
      ...(params.stateDir ? { stateDir: params.stateDir } : {}),
      ...(workspaceDir ? { workspaceDir } : {}),
      ...(retainInactive ? { allowCurrent: false, preferPersisted: false, installRecords } : {}),
    });
    if (!retainInactive) {
      for (const candidate of snapshot.discovery?.candidates ?? []) {
        addPluginRoot(candidate.rootDir);
      }
    }
    for (const diagnostic of snapshot.diagnostics) {
      diagnostics.set(`${diagnostic.source}\0${diagnostic.message}`, diagnostic);
    }
    const invalidDeclaration = normalizedConfig.enabled
      ? snapshot.diagnostics.find((diagnostic) => {
          if (diagnostic.code !== "backup-resource-declaration-invalid") {
            return false;
          }
          if (!diagnostic.pluginId) {
            return true;
          }
          const indexedOwner = snapshot.index.plugins.find(
            (owner) => owner.pluginId === diagnostic.pluginId,
          );
          const discoveredOwner = snapshot.discovery?.candidates.find(
            (owner) => (owner.diagnosticIdHint ?? owner.idHint) === diagnostic.pluginId,
          );
          const owner = indexedOwner ?? discoveredOwner;
          if (!owner) {
            return true;
          }
          const plugin = {
            id: diagnostic.pluginId,
            origin: owner.origin,
            enabledByDefault: indexedOwner?.enabledByDefault,
            enabledByDefaultOnPlatforms: indexedOwner?.enabledByDefaultOnPlatforms?.slice(),
          };
          return (
            isActivatedManifestOwner({ plugin, normalizedConfig, rootConfig: params.config }) &&
            (!indexedOwner ||
              isManifestPluginAvailableForControlPlane({ snapshot, plugin, config: params.config }))
          );
        })
      : undefined;
    if (invalidDeclaration && !retainInactive) {
      throw new Error(invalidDeclaration.message);
    }
    for (const plugin of snapshot.plugins) {
      const activated =
        retainInactive ||
        (normalizedConfig.enabled &&
          isActivatedManifestOwner({ plugin, normalizedConfig, rootConfig: params.config }) &&
          isManifestPluginAvailableForControlPlane({
            snapshot,
            plugin,
            config: params.config,
          }));
      for (const resource of plugin.backupResources ?? []) {
        // Retained databases still need matched capture when their plugin is disabled.
        if (!activated && !postgresFamilies.has(resource.databaseFamily ?? plugin.id)) {
          continue;
        }
        addResource(plugin.id, resource);
      }
    }
    if (retainInactive) {
      // Runtime/index winners do not own retention: disabled or incomplete
      // installations and same-id roots can still declare persistent data.
      for (const declaration of snapshot.discovery?.resourceDeclarations ?? []) {
        for (const resource of declaration.resources) {
          addResource(declaration.pluginId, resource);
        }
      }
    }
  }
  return {
    pluginRoots: [...pluginRoots].toSorted(),
    resources: [...resources.entries()]
      .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([, resource]) => resource),
    diagnostics: [...diagnostics.values()],
  };
}
