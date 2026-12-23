import { isDeepStrictEqual } from "node:util";
import { resolveConfigWidePluginMetadataSnapshot } from "../../../config/io.plugin-metadata.js";
import { findLegacyConfigRuleIssues } from "../../../config/legacy.shared.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../../../config/types.js";
import type { PluginInstallRecord } from "../../../config/types.plugins.js";
import {
  readDeferredPluginMigrationsAsync,
  withDeferredPluginConfigCompletion,
} from "../../../infra/deferred-plugin-migrations.js";
import { withPluginMetadataSnapshotScope } from "../../../plugins/current-plugin-metadata-snapshot.js";
import { isConfiguredPluginPathDiagnosticCode } from "../../../plugins/discovery-availability.js";
import { resolvePluginDoctorContractArtifact } from "../../../plugins/doctor-contract-artifact.js";
import { preparePluginDoctorContractModules } from "../../../plugins/doctor-contract-preparation.js";
import {
  applyPluginDoctorCompatibilityMigrations,
  collectDoctorConfigRepairPluginIds,
  listPluginDoctorLegacyConfigRules,
  listPluginDoctorStateMigrationEntries,
  withDeferredPluginDoctorMigrations,
} from "../../../plugins/doctor-contract-registry.js";
import { resolvePluginManifestInstallOwner } from "../../../plugins/manifest-install-owner.js";
import type { PluginDiagnostic } from "../../../plugins/manifest-types.js";
import { createPluginCache, withPluginCache } from "../../../plugins/plugin-cache.js";
import {
  prepareDoctorConfigReferenceSource,
  restoreDoctorConfigEnvRefs,
} from "./config-flow-steps.js";
import { HISTORICAL_WEBHOOK_CHANNELS } from "./legacy-webhook-pins.js";
import { inspectPluginMigrationAvailability } from "./plugin-migration-availability.js";

/** Complete selected config repairs within the package owner's publication and compensation. */
export async function preparePluginUpdateConfigMigration(params: {
  config: OpenClawConfig;
  snapshot: ConfigFileSnapshot;
  installRecords: Record<string, PluginInstallRecord>;
  installOwners: readonly string[];
  assertCurrent: () => void;
  /** Keep the plugins that migrated and return the others' warnings instead of throwing. */
  keepMigratedOnWarning?: boolean;
}) {
  params.assertCurrent();
  const pending = await readDeferredPluginMigrationsAsync();
  params.assertCurrent();
  const selectedOwners = new Set(params.installOwners);
  const cache = createPluginCache();
  const inspect = <T>(
    config: OpenClawConfig,
    run: (metadata: ReturnType<typeof resolveConfigWidePluginMetadataSnapshot>) => T,
  ) =>
    withPluginCache(cache, () => {
      const metadata = resolveConfigWidePluginMetadataSnapshot({
        config,
        installRecords: params.installRecords,
        allowCurrent: false,
      });
      return withPluginMetadataSnapshotScope(metadata, () => run(metadata), { config });
    });
  try {
    const prepared = await inspect(params.config, async (metadata) => {
      const selectedIds = new Set(params.installOwners);
      for (const plugin of metadata.plugins) {
        const installOwner = resolvePluginManifestInstallOwner(plugin);
        if (installOwner && selectedOwners.has(installOwner)) {
          selectedIds.add(plugin.id);
        }
      }
      const selectedPending = pending.filter((entry) => selectedIds.has(entry.pluginId));
      await preparePluginDoctorContractModules({
        config: params.config,
        pluginIds: [...selectedIds],
        manifestRegistry: metadata.manifestRegistry,
        surfaces: ["configRepair"],
        assertCurrent: params.assertCurrent,
      });
      params.assertCurrent();
      // A package with no Doctor contract or artifact has no config repair to inspect.
      // A failed artifact load never reports, so it still refuses below.
      const inspected = new Map(
        metadata.plugins
          .filter(
            (plugin) =>
              selectedIds.has(plugin.id) &&
              !plugin.doctorContract &&
              !resolvePluginDoctorContractArtifact(plugin),
          )
          .map((plugin) => [plugin.id, false]),
      );
      let skippedForDiscovery: PluginDiagnostic | undefined;
      const migrated = applyPluginDoctorCompatibilityMigrations(params.config, {
        historicalWebhookListeners: HISTORICAL_WEBHOOK_CHANNELS.some((id) => selectedIds.has(id)),
        config: params.config,
        pluginIds: [...selectedIds],
        manifestRegistry: metadata.manifestRegistry,
        onSkippedForDiscovery: (diagnostic) => {
          skippedForDiscovery = diagnostic;
        },
        onInspectedPlugin: (pluginId, hasConfigRepair) => inspected.set(pluginId, hasConfigRepair),
      });
      if (
        params.keepMigratedOnWarning &&
        skippedForDiscovery &&
        isConfiguredPluginPathDiagnosticCode(skippedForDiscovery.code)
      ) {
        return {
          config: params.config,
          selectedIds,
          selectedPending,
          inspected,
          warnings: [],
          skippedForDiscovery,
        };
      }
      if (migrated.warnings?.length && !params.keepMigratedOnWarning) {
        throw new Error(migrated.warnings.join("\n"));
      }
      const unavailable = metadata.plugins.filter(
        (plugin) =>
          selectedIds.has(plugin.id) &&
          plugin.doctorContract?.configRepair === true &&
          inspected.get(plugin.id) !== true,
      );
      if (unavailable.length > 0 && !params.keepMigratedOnWarning) {
        throw new Error(
          `Plugin config repair could not be inspected: ${unavailable.map((plugin) => plugin.id).join(", ")}. Repair the plugin's Doctor artifact, then retry the update.`,
        );
      }
      const warnings = [
        ...(migrated.warnings ?? []),
        ...unavailable.map(
          (plugin) =>
            `Plugin "${plugin.id}" config repair could not be loaded. Its config was preserved; run \`openclaw doctor --fix\` after repairing the plugin.`,
        ),
      ];
      if (migrated.changes.length === 0 && selectedPending.length === 0) {
        return { config: params.config, selectedIds, selectedPending, inspected, warnings };
      }
      const unselected = collectDoctorConfigRepairPluginIds(params.config).filter(
        (id) => !selectedIds.has(id),
      );
      const config = withDeferredPluginDoctorMigrations(unselected, () =>
        restoreDoctorConfigEnvRefs(
          migrated.config,
          prepareDoctorConfigReferenceSource(params.snapshot),
          undefined,
          {
            // Policy migration must not send reference replay to the prior package generation.
            pluginCompatibility: {
              pluginIds: [...selectedIds],
              manifestRegistry: metadata.manifestRegistry,
            },
          },
        ),
      );
      return { config, selectedIds, selectedPending, inspected, warnings };
    });
    params.assertCurrent();
    const { config, selectedIds, selectedPending, inspected, warnings } = prepared;
    let activationWarning: string | undefined;
    return {
      config,
      warnings,
      skippedForDiscovery: prepared.skippedForDiscovery,
      deferredPluginMigrations: pending,
      changed: selectedPending.length > 0 || !isDeepStrictEqual(config, params.config),
      get activationWarning() {
        return activationWarning;
      },
      async [Symbol.asyncDispose]() {
        await cache[Symbol.asyncDispose]();
      },
      async publish<T>(activationConfig: OpenClawConfig, commit: () => Promise<T>): Promise<T> {
        params.assertCurrent();
        const availability =
          selectedPending.length > 0
            ? await inspectPluginMigrationAvailability({
                cfg: activationConfig,
                env: process.env,
                installRecords: params.installRecords,
                retainedPluginIds: [...selectedIds],
                deferInstallation: false,
              })
            : undefined;
        params.assertCurrent();
        // Install owns enablement after normalization. Inspect state obligations against
        // that final policy; inactive owners retain their inputs without running state work.
        const resolvedPluginIds = await inspect(activationConfig, async (metadata) => {
          await preparePluginDoctorContractModules({
            config: activationConfig,
            pluginIds: [...selectedIds],
            manifestRegistry: metadata.manifestRegistry,
            surfaces: ["configRepair", "stateMigrations"],
            assertCurrent: params.assertCurrent,
          });
          params.assertCurrent();
          const rules = listPluginDoctorLegacyConfigRules({
            config: activationConfig,
            pluginIds: [...selectedIds],
            manifestRegistry: metadata.manifestRegistry,
            activeOnly: true,
          });
          const legacyIssues = findLegacyConfigRuleIssues(activationConfig, rules);
          if (legacyIssues.length > 0) {
            throw new Error(
              `Plugin config repair is incomplete: ${legacyIssues.map((issue) => `${issue.path}: ${issue.message}`).join("\n")}`,
            );
          }
          if (selectedPending.length === 0) {
            return [];
          }
          const active = new Set<string>();
          const stateless = new Set(
            availability?.statelessPlugins.map(({ id }) => id).filter((id) => selectedIds.has(id)),
          );
          listPluginDoctorStateMigrationEntries({
            config: activationConfig,
            pluginIds: [...selectedIds],
            manifestRegistry: metadata.manifestRegistry,
            onSelectedPlugin: (id) => active.add(id),
            onInspectedStatelessPlugin: (id) => stateless.add(id),
          });
          const known = new Map(metadata.plugins.map((plugin) => [plugin.id, plugin]));
          const uninspected = selectedPending.filter(
            (entry) =>
              active.has(entry.pluginId) &&
              (entry.configPaths?.length ||
                entry.validationExcludedPaths?.length ||
                (!known.get(entry.pluginId)?.doctorContract && entry.requiresDoctorInspection)) &&
              !inspected.has(entry.pluginId),
          );
          if (uninspected.length > 0) {
            throw new Error(
              `Plugin config repair could not be inspected: ${uninspected.map((entry) => entry.pluginId).join(", ")}. Repair the plugin's Doctor artifact, then retry the update.`,
            );
          }
          const unresolved = selectedPending.filter(
            (entry) =>
              !known.has(entry.pluginId) ||
              (active.has(entry.pluginId) &&
                (entry.requiresStateMigration || !stateless.has(entry.pluginId))),
          );
          if (unresolved.length > 0) {
            // Doctor needs the repaired package before it can finish its retained state work.
            activationWarning = `Plugin packages are saved; activation is deferred for ${unresolved.map((entry) => entry.pluginId).join(", ")}. Existing data and settings are kept. Run openclaw doctor --fix to complete their data migrations, then reload the plugins.`;
          }
          const unresolvedIds = new Set(unresolved.map((entry) => entry.pluginId));
          return selectedPending
            .filter((entry) => active.has(entry.pluginId) && !unresolvedIds.has(entry.pluginId))
            .map((entry) => entry.pluginId);
        });
        params.assertCurrent();
        if (resolvedPluginIds.length === 0) {
          return await commit();
        }
        return await withDeferredPluginConfigCompletion(
          {
            configPath: params.snapshot.path,
            expectedPending: pending,
            resolvedPluginIds,
            assertCurrent: params.assertCurrent,
          },
          commit,
        );
      },
    };
  } catch (error) {
    try {
      await cache[Symbol.asyncDispose]();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Plugin config migration preparation and cleanup failed",
        { cause: cleanupError },
      );
    }
    throw error;
  }
}
