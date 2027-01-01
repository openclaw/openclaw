import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizePluginsConfig } from "./config-state.js";
import { shouldRejectHardlinkedPluginFiles } from "./hardlink-policy.js";
import {
  listAvailableManifestContractPlugins,
  loadManifestMetadataSnapshot,
} from "./manifest-contract-eligibility.js";
import { passesManifestOwnerBasePolicy } from "./manifest-owner-policy.js";
import { preparePluginModule } from "./plugin-module-loader-cache.js";
import { getPluginSetupModuleLoader } from "./plugin-setup-module.js";
import { resolvePluginRootPublicSurfaceLocation } from "./public-surface-runtime.js";
import type {
  SuggestedWorkerProfile,
  WorkerProfileSuggestionDiscovery,
  WorkerProfileSuggestionsDiscovery,
} from "./worker-profile-suggestion.types.js";

const log = createSubsystemLogger("plugins");

export async function resolveSuggestedWorkerProfiles(params: {
  config: OpenClawConfig;
  refresh?: boolean;
  id?: string;
}): Promise<SuggestedWorkerProfile[]> {
  const profiles = params.config.cloudWorkers?.profiles ?? {};
  const normalizedConfig = normalizePluginsConfig(params.config.plugins);
  const snapshot = loadManifestMetadataSnapshot({ config: params.config });
  const owners = listAvailableManifestContractPlugins({
    snapshot,
    config: params.config,
    contract: "workerProfileSuggestions",
  }).filter((plugin) => passesManifestOwnerBasePolicy({ plugin, normalizedConfig }));
  const suggestions: SuggestedWorkerProfile[] = [];
  for (const owner of owners) {
    try {
      const location = resolvePluginRootPublicSurfaceLocation({
        pluginRoot: owner.rootDir,
        pluginId: owner.id,
        entrySource: owner.source,
        artifactBasename: "worker-profile-api.js",
      });
      if (!location) {
        throw new Error("missing worker-profile-api discovery artifact");
      }
      const source = preparePluginModule({
        ...location,
        boundaryLabel: "plugin root",
        surfaceLabel: "worker profile discovery",
        origin: owner.origin,
        pluginId: owner.id,
        rejectHardlinks: shouldRejectHardlinkedPluginFiles(owner),
      }).modulePath;
      const loader = getPluginSetupModuleLoader(owner, source, location.boundaryRoot);
      const discover = loader.initialize(() => {
        const module = loader(source);
        if (module && typeof module === "object") {
          if (
            "discoverWorkerProfiles" in module &&
            typeof module.discoverWorkerProfiles === "function"
          ) {
            // SAFETY: Manifest admission owns the SDK contract; the named export was checked callable.
            const discoverAll = module.discoverWorkerProfiles as WorkerProfileSuggestionsDiscovery;
            return discoverAll;
          }
          if (
            "discoverWorkerProfile" in module &&
            typeof module.discoverWorkerProfile === "function"
          ) {
            // SAFETY: Manifest admission owns the SDK contract; the named export was checked callable.
            const discoverOne = module.discoverWorkerProfile as WorkerProfileSuggestionDiscovery;
            const discoverAll: WorkerProfileSuggestionsDiscovery = async (request) => {
              if (Object.keys(request.profiles).length > 0) {
                return [];
              }
              const suggestion = await discoverOne({ refresh: request.refresh });
              return suggestion ? [suggestion] : [];
            };
            return discoverAll;
          }
        }
        throw new Error(
          "worker-profile-api must export discoverWorkerProfiles or discoverWorkerProfile",
        );
      });
      const discovered = await discover({
        refresh: params.refresh,
        profiles,
        ...(params.id ? { id: params.id } : {}),
        checkTimeoutMs: resolveTimeoutMs("gateway.cloud-backend-check", 30_000, params.config),
      });
      for (const suggestion of discovered) {
        if (!owner.contracts?.workerProfileSuggestions?.includes(suggestion.profile.provider)) {
          throw new Error("suggested profile uses an undeclared worker provider");
        }
        if (
          !Object.hasOwn(profiles, suggestion.id) &&
          !suggestions.some((existing) => existing.id === suggestion.id)
        ) {
          suggestions.push(suggestion);
        }
      }
    } catch (error) {
      log.warn(`Worker profile discovery unavailable for ${owner.id}: ${String(error)}`);
    }
  }
  return suggestions;
}
