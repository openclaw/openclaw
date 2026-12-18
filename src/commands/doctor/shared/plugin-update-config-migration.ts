import { isDeepStrictEqual } from "node:util";
import { resolveConfigWidePluginMetadataSnapshot } from "../../../config/io.plugin-metadata.js";
import { findLegacyConfigRuleIssues } from "../../../config/legacy.shared.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../../../config/types.js";
import type { PluginInstallRecord } from "../../../config/types.plugins.js";
import {
  readDeferredPluginMigrationsAsync,
  withDeferredPluginConfigCompletion,
} from "../../../infra/deferred-plugin-migrations.js";
import { recordUpdateDoctorConfigMigration } from "../../../infra/update-doctor-config-capture.js";
import { withPluginMetadataSnapshotScope } from "../../../plugins/current-plugin-metadata-snapshot.js";
import { isConfiguredPluginPathDiagnosticCode } from "../../../plugins/discovery-availability.js";
import { resolvePluginDoctorContractArtifact } from "../../../plugins/doctor-contract-artifact.js";
import {
  collectDoctorConfigRepairPluginIds,
  readPluginDoctorContracts,
  withDeferredPluginDoctorMigrations,
} from "../../../plugins/doctor-contract-registry.js";
import { resolvePluginManifestInstallOwner } from "../../../plugins/manifest-install-owner.js";
import { createPluginCache, withPluginCache } from "../../../plugins/plugin-cache.js";
import {
  prepareDoctorConfigReferenceSource,
  restoreDoctorConfigReferences,
} from "./config-flow-steps.js";
import { HISTORICAL_WEBHOOK_CHANNELS } from "./legacy-webhook-pins.js";
import { inspectPluginMigrationAvailability } from "./plugin-migration-availability.js";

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
      const unselected = collectDoctorConfigRepairPluginIds(params.config).filter(
        (id) => !selectedIds.has(id),
      );
      const contracts = await withDeferredPluginDoctorMigrations(unselected, () =>
        readPluginDoctorContracts({
          config: params.config,
          pluginIds: [...selectedIds],
          manifestRegistry: metadata.manifestRegistry,
          surface: "configRepair",
          historicalWebhookListeners: HISTORICAL_WEBHOOK_CHANNELS.some((id) => selectedIds.has(id)),
          assertCurrent: params.assertCurrent,
        }),
      );
      params.assertCurrent();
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
      if (
        params.keepMigratedOnWarning &&
        contracts.skippedForDiscovery &&
        isConfiguredPluginPathDiagnosticCode(contracts.skippedForDiscovery.code)
      ) {
        return {
          config: params.config,
          changes: [],
          selectedIds,
          selectedPending,
          inspected,
          warnings: [],
          skippedForDiscovery: contracts.skippedForDiscovery,
        };
      }
      const migrated = contracts.applyCompatibilityMigrations(params.config, {
        onInspectedPlugin: (pluginId, hasConfigRepair) => inspected.set(pluginId, hasConfigRepair),
      });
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
        return {
          config: params.config,
          changes: [],
          selectedIds,
          selectedPending,
          inspected,
          warnings,
        };
      }
      const config = restoreDoctorConfigReferences(
        contracts,
        migrated.config,
        prepareDoctorConfigReferenceSource(params.snapshot),
      );
      return {
        config,
        changes: migrated.changes,
        selectedIds,
        selectedPending,
        inspected,
        warnings,
      };
    });
    params.assertCurrent();
    const { config, changes, selectedIds, selectedPending, inspected, warnings } = prepared;
    let activationWarning: string | undefined;
    return {
      config,
      changes,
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
        const resolvedPluginIds = await inspect(activationConfig, async (metadata) => {
          const contracts = await readPluginDoctorContracts({
            config: activationConfig,
            pluginIds: [...selectedIds],
            manifestRegistry: metadata.manifestRegistry,
            surface: "configRepair",
            activeOnly: true,
            deferredPluginMigrations: [],
            assertCurrent: params.assertCurrent,
          });
          params.assertCurrent();
          const rules = contracts.legacyConfigRules();
          const legacyIssues = findLegacyConfigRuleIssues(activationConfig, rules).filter(
            (issue) => !issue.reviewOnly,
          );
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
          await readPluginDoctorContracts({
            surface: "stateMigrations",
            deferredPluginMigrations: [],
            assertCurrent: params.assertCurrent,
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
            activationWarning = `Plugin packages are saved; activation is deferred for ${unresolved.map((entry) => entry.pluginId).join(", ")}. Existing data and settings are kept. Run openclaw doctor --fix to complete their data migrations, then reload the plugins.`;
          }
          const unresolvedIds = new Set(unresolved.map((entry) => entry.pluginId));
          return selectedPending
            .filter((entry) => active.has(entry.pluginId) && !unresolvedIds.has(entry.pluginId))
            .map((entry) => entry.pluginId);
        });
        params.assertCurrent();
        const committed = async () => {
          const result = await commit();
          for (const message of changes) {
            recordUpdateDoctorConfigMigration(message);
          }
          return result;
        };
        return resolvedPluginIds.length === 0
          ? await committed()
          : await withDeferredPluginConfigCompletion(
              {
                configPath: params.snapshot.path,
                expectedPending: pending,
                resolvedPluginIds,
                assertCurrent: params.assertCurrent,
              },
              committed,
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
