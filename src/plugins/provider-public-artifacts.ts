import path from "node:path";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveBundledPluginsDir } from "./bundled-dir.js";
import { normalizePluginsConfig } from "./config-state.js";
import { shouldRejectHardlinkedPluginFiles } from "./hardlink-policy.js";
import { passesManifestOwnerBasePolicy } from "./manifest-owner-policy.js";
import { loadPluginManifestRegistryCore, type PluginManifestRecord } from "./manifest-registry.js";
import { getPluginMetadataSnapshotCache, withPluginCache } from "./plugin-cache.js";
import { hasPluginGenerationSourceCustody } from "./plugin-generation-source-lookup.js";
import { getCurrentPluginMetadataSnapshotRuntime } from "./plugin-metadata-snapshot.runtime.js";
import { preparePluginModule } from "./plugin-module-loader-cache.js";
import {
  getPluginSetupModuleLoader,
  preparePluginSetupModuleLoader,
  withPluginSetupPreparation,
} from "./plugin-setup-module.js";
import {
  listProviderPolicyOwners,
  listTrustedExternalProviderPolicyOwners,
  resolveBundledProviderPolicyOwner,
} from "./provider-policy-owners.js";
import {
  resolveDirectBundledProviderPolicySurface,
  extractProviderPolicySurface,
  PROVIDER_POLICY_ARTIFACT,
  type BundledProviderPolicySurface,
  type ProviderPolicySurface,
} from "./provider-policy-surface.js";
import { loadValidatedPublicSurfaceModule } from "./public-surface-loader.js";
import { resolvePluginRootPublicSurfaceLocation } from "./public-surface-runtime.js";
import { resolvePluginRuntimeRecord } from "./runtime-context.js";

export { listProviderPolicyOwners } from "./provider-policy-owners.js";

type ProviderPolicyRegistry = { plugins: readonly PluginManifestRecord[] };

type ProviderPolicyMetadata = {
  manifestRegistry?: ProviderPolicyRegistry;
  loadManifestRegistry?: () => ProviderPolicyRegistry | undefined;
  directSurface?: BundledProviderPolicySurface | null;
};

export function resolveBundledProviderPolicySurface(
  providerId: string,
  options: ProviderPolicyMetadata = {},
): BundledProviderPolicySurface | null {
  const normalizedProviderId = normalizeProviderId(providerId);
  if (!normalizedProviderId) {
    return null;
  }
  const directSurface =
    options.directSurface === undefined
      ? resolveDirectBundledProviderPolicySurface(normalizedProviderId)
      : options.directSurface;
  if (directSurface) {
    return directSurface;
  }
  if (!resolveBundledPluginsDir()) {
    return null;
  }
  const registry =
    options.manifestRegistry ??
    options.loadManifestRegistry?.() ??
    loadPluginManifestRegistryCore();
  const ownerPlugin = resolveBundledProviderPolicyOwner(normalizedProviderId, registry);
  if (!ownerPlugin) {
    return null;
  }
  return (
    resolveDirectBundledProviderPolicySurface(ownerPlugin.id) ??
    resolveDirectBundledProviderPolicySurface(path.basename(ownerPlugin.rootDir))
  );
}

export function resolveProviderPolicySurface(
  providerId: string,
  options: {
    manifestRegistry?: ProviderPolicyRegistry;
    config?: OpenClawConfig;
    directSurface?: BundledProviderPolicySurface | null;
  } = {},
): ProviderPolicySurface | null {
  if (options.config?.plugins) {
    const registry =
      options.manifestRegistry ??
      getCurrentPluginMetadataSnapshotRuntime({
        config: options.config,
        allowScopedSnapshot: true,
      })?.manifestRegistry ??
      loadPluginManifestRegistryCore({ config: options.config });
    const normalizedConfig = normalizePluginsConfig(options.config.plugins);
    for (const owner of listProviderPolicyOwners(providerId, registry)) {
      if (!passesManifestOwnerBasePolicy({ plugin: owner, normalizedConfig })) {
        continue;
      }
      const surface =
        owner.origin === "bundled"
          ? resolveDirectBundledProviderPolicySurface(path.basename(owner.rootDir))
          : withPluginCache(getPluginMetadataSnapshotCache(registry), () =>
              resolveProviderPolicySurfaceForOwner(owner),
            );
      if (surface) {
        return surface;
      }
    }
    return null;
  }
  const bundledSurface = resolveBundledProviderPolicySurface(providerId, options);
  if (bundledSurface) {
    return bundledSurface;
  }
  const normalizedProviderId = normalizeProviderId(providerId);
  if (!normalizedProviderId || !options.manifestRegistry) {
    return null;
  }
  const registry = options.manifestRegistry;
  return (
    withPluginCache(getPluginMetadataSnapshotCache(registry), () =>
      loadProviderPolicyArtifacts(listTrustedExternalProviderPolicyOwners(providerId, registry)),
    )?.surface ?? null
  );
}

function loadProviderPolicyArtifacts(owners: readonly PluginManifestRecord[]) {
  for (const owner of owners) {
    const surface = resolveProviderPolicySurfaceForOwner(owner);
    if (surface) {
      return { owner, surface };
    }
  }
  const owner = owners[0];
  return owner ? { owner, surface: null } : null;
}

export async function loadProviderPolicyArtifactsAsync(owners: readonly PluginManifestRecord[]) {
  return await withPluginSetupPreparation({}, async ({ assertCurrent }) => {
    for (const owner of owners) {
      const plan = prepareProviderPolicySurfaceForOwner(owner);
      if (!plan) {
        continue;
      }
      await plan.prepare?.(assertCurrent);
      assertCurrent();
      const surface = plan.load();
      if (surface) {
        return { owner, surface };
      }
    }
    const owner = owners[0];
    return owner ? { owner, surface: null } : null;
  });
}

export async function prepareTrustedExternalProviderPolicySurfaces(
  registry: ProviderPolicyRegistry,
): Promise<void> {
  if (!hasPluginGenerationSourceCustody()) {
    return;
  }
  await withPluginCache(getPluginMetadataSnapshotCache(registry), () =>
    withPluginSetupPreparation({}, async ({ assertCurrent }) => {
      for (const owner of registry.plugins) {
        if (owner.origin !== "bundled" && owner.trustedOfficialInstall === true) {
          await prepareProviderPolicySurfaceForOwner(owner)?.prepare?.(assertCurrent);
          assertCurrent();
        }
      }
    }),
  );
}

export function resolveProviderPolicySurfaceForOwner(
  record: PluginManifestRecord,
): ProviderPolicySurface | null {
  return prepareProviderPolicySurfaceForOwner(record)?.load() ?? null;
}

function prepareProviderPolicySurfaceForOwner(record: PluginManifestRecord): {
  prepare?: (assertCurrent: () => void) => Promise<void>;
  load: () => ProviderPolicySurface | null;
} | null {
  if (record.origin !== "bundled" && record.trustedOfficialInstall !== true) {
    return null;
  }
  const resolved = resolvePluginRootPublicSurfaceLocation({
    pluginRoot: record.rootDir,
    pluginId: record.id,
    entrySource: record.source,
    artifactBasename: PROVIDER_POLICY_ARTIFACT,
  });
  if (!resolved) {
    return null;
  }
  const location = {
    ...resolved,
    surfaceLabel: `plugin public surface ${PROVIDER_POLICY_ARTIFACT}`,
    origin: record.origin,
    pluginId: record.id,
  };
  const runtime = resolvePluginRuntimeRecord({ pluginRoot: record.rootDir, pluginId: record.id });
  if (runtime?.status === "loaded") {
    return {
      load: () =>
        extractProviderPolicySurface(
          // SAFETY: The public-artifact extractor validates each named export before exposing it.
          loadValidatedPublicSurfaceModule(location) as Record<string, unknown>,
        ),
    };
  }
  const source = preparePluginModule({
    ...location,
    boundaryLabel: "plugin root",
    rejectHardlinks: shouldRejectHardlinkedPluginFiles(record),
  }).modulePath;
  return {
    prepare: (assertCurrent) =>
      preparePluginSetupModuleLoader(record, source, resolved.boundaryRoot, { assertCurrent }),
    load: () => {
      const loader = getPluginSetupModuleLoader(record, source, resolved.boundaryRoot);
      return loader.initialize(() =>
        // SAFETY: The public-artifact extractor validates each named export before exposing it.
        extractProviderPolicySurface(loader(source) as Record<string, unknown>),
      );
    },
  };
}
