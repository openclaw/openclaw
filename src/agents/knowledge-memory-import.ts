import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveStateDir } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizePluginsConfig, resolveMemorySlotDecision } from "../plugins/config-state.js";
import { shouldRejectHardlinkedPluginFiles } from "../plugins/hardlink-policy.js";
import {
  isManifestOwnerTrustedForInspection,
  passesManifestOwnerBasePolicy,
} from "../plugins/manifest-owner-policy.js";
import type { PluginManifestRecord } from "../plugins/manifest-registry.js";
import { preparePluginModule } from "../plugins/plugin-module-loader-cache.js";
import { loadPluginManifestRegistryForPluginRegistry } from "../plugins/plugin-registry.js";
import {
  getPluginSetupModuleLoader,
  withPreparedPluginSetupRead,
} from "../plugins/plugin-setup-module.js";
import { resolvePluginRootPublicSurfaceLocation } from "../plugins/public-surface-runtime.js";
import { resolvePluginRootArtifactPath } from "../plugins/root-artifact-path.js";
import { resolvePluginRuntimeRecord } from "../plugins/runtime-context.js";
import { hasLanceDbImportSource } from "./knowledge-memory-scribe.js";

function resolveReaderLocation(plugin: PluginManifestRecord, slot: string | null | undefined) {
  const surface = {
    pluginRoot: plugin.rootDir,
    pluginId: plugin.id,
    entrySource: plugin.source,
    origin: plugin.origin,
    artifactBasename: "api.js",
  };
  const runtime = resolvePluginRootPublicSurfaceLocation(surface);
  if (runtime) {
    return runtime;
  }
  const owner = resolvePluginRuntimeRecord(surface);
  if (owner?.status === "disabled" && owner.activationReason && slot && slot !== plugin.id) {
    const decision = resolveMemorySlotDecision({
      id: plugin.id,
      kind: owner.kind,
      slot,
      selectedId: slot,
    });
    if (!decision.enabled && owner.activationReason === decision.reason) {
      // The unselected memory slot retired its runtime instance. The installed
      // inventory still owns this explicitly trusted, separately captured setup read.
      const entry = path.parse(plugin.source);
      const modulePath = resolvePluginRootArtifactPath(entry.dir, ["api" + entry.ext, "api.js"]);
      return modulePath && { modulePath, boundaryRoot: plugin.rootDir };
    }
  }
  return null;
}

export async function readLanceDbImportPage(
  config: OpenClawConfig,
  agentId: string,
  cursor?: string,
  signal?: AbortSignal,
  idFilter?: string,
): Promise<unknown> {
  const id = "memory-lancedb";
  const stateDir = resolveStateDir();
  const registry = loadPluginManifestRegistryForPluginRegistry({
    config,
    pluginIds: [id],
    includeDisabled: true,
  });
  const plugin = registry.plugins.find((record) => record.id === id);
  if (plugin) {
    const policy = {
      plugin,
      normalizedConfig: normalizePluginsConfig(config.plugins),
      rootConfig: config,
    };
    if (passesManifestOwnerBasePolicy(policy) && isManifestOwnerTrustedForInspection(policy)) {
      const location = resolveReaderLocation(plugin, policy.normalizedConfig.slots.memory);
      if (location) {
        const source = preparePluginModule({
          ...location,
          boundaryLabel: "plugin root",
          surfaceLabel: "LanceDB memory import reader",
          rejectHardlinks: shouldRejectHardlinkedPluginFiles(plugin),
        }).modulePath;
        return await withPreparedPluginSetupRead(() => {
          const loader = getPluginSetupModuleLoader(plugin, source, location.boundaryRoot);
          const reader = loader.initialize(() => loader(source));
          if (!isRecord(reader) || typeof reader.readMemoryImportPage !== "function") {
            return { lanceDbStatus: "plugin-required" };
          }
          return reader.readMemoryImportPage({
            config,
            agentId,
            cursor,
            idFilter,
            signal,
            stateDir,
            pluginRoot: plugin.rootDir,
          });
        });
      }
    }
  }
  if (hasLanceDbImportSource(config, stateDir)) {
    return { lanceDbStatus: "plugin-required" };
  }
  return { entries: [] };
}
