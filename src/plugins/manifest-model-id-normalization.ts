import {
  collectManifestModelIdNormalizationPolicies,
  type ManifestModelIdNormalizationProvider,
} from "@openclaw/model-catalog-core/provider-model-id-normalization";
import type { PluginManifestRecord } from "./manifest-registry.js";
import {
  getCurrentPluginMetadataSnapshotRuntime,
  resolvePluginMetadataSnapshotRuntime,
} from "./plugin-metadata-snapshot.runtime.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";
import { getActivePluginRegistryWorkspaceDirFromStateCore } from "./runtime-workspace-state.js";

export type ManifestModelIdNormalizationSource =
  | readonly (Pick<PluginManifestRecord, "modelIdNormalization"> &
      Partial<Pick<PluginManifestRecord, "providers">>)[]
  | {
      owners: Pick<PluginMetadataSnapshot["owners"], "modelIdNormalizationPolicies"> &
        Partial<Pick<PluginMetadataSnapshot["owners"], "providers">>;
    };

type ManifestModelIdNormalizationLookupParams = {
  plugins?: ManifestModelIdNormalizationSource;
};

export function resolveManifestModelIdNormalizationPolicies(
  params: ManifestModelIdNormalizationLookupParams = {},
): ReadonlyMap<string, ManifestModelIdNormalizationProvider> {
  if (params.plugins) {
    return "owners" in params.plugins
      ? params.plugins.owners.modelIdNormalizationPolicies
      : collectManifestModelIdNormalizationPolicies(params.plugins);
  }
  const env = process.env;
  const workspaceDir = getActivePluginRegistryWorkspaceDirFromStateCore();
  const currentSnapshot = getCurrentPluginMetadataSnapshotRuntime({
    env,
    workspaceDir,
    allowWorkspaceScopedSnapshot: true,
    requireDefaultDiscoveryContext: true,
  });
  if (currentSnapshot) {
    return currentSnapshot.owners.modelIdNormalizationPolicies;
  }
  const snapshot = resolvePluginMetadataSnapshotRuntime({
    config: {},
    env,
    workspaceDir,
    allowWorkspaceScopedCurrent: true,
  });
  return snapshot ? snapshot.owners.modelIdNormalizationPolicies : new Map();
}
