import fs, { existsSync } from "node:fs";
import {
  hasDeferredPluginMigrationConfig,
  resolveDeferredPluginMigrationConfigPaths,
} from "../config/deferred-plugin-migration-config.js";
import { cloneEnvWithPlatformSemantics } from "../config/env-vars.js";
import { createConfigIO } from "../config/io.factory.js";
import type { ConfigSnapshotReadMeasure } from "../config/io.js";
import { assertBaseSnapshotStillCurrent } from "../config/io.write-safety.js";
import { ConfigMutationConflictError } from "../config/mutation-conflict.js";
import { resolveConfigPath } from "../config/paths.js";
import { describeConfigSnapshotInputChange } from "../config/snapshot-inputs.js";
import type { ConfigFileSnapshot } from "../config/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { validateConfigObjectRawWithPlugins } from "../config/validation.js";
import { withConfigSourceLocks } from "../config/write-lock.js";
import {
  DeferredPluginMigrationConflictError,
  formatDeferredPluginMigration,
  mergeDeferredPluginMigration,
  readDeferredPluginMigrations,
  recordDeferredPluginMigrations,
  type DeferredPluginMigration,
  type DeferredPluginMigrationRecordInput,
} from "../infra/deferred-plugin-migrations.js";
import type {
  LegacyStateMigrationStepReceipt,
  MigrationMessages,
} from "../infra/state-migrations.types.js";
import { resolveUpdateRehearsalRoot } from "../infra/update-rehearsal-paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizePackEntryConfig } from "../plugins/config-state.js";
import type { PluginMetadataSnapshotScopeRunner } from "../plugins/current-plugin-metadata-snapshot.js";
import { passesManifestOwnerBasePolicy } from "../plugins/manifest-owner-policy.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { normalizePluginPolicyId } from "../plugins/plugin-policy-id.js";
import {
  withArtifactPreservingStateReads,
  withOpenClawStateDatabaseReadSnapshot,
} from "../state/openclaw-state-db-readonly.js";
import type { DoctorMaintenancePending } from "./doctor-maintenance-pending.js";
import {
  inspectPluginMigrationAvailability,
  type PluginMigrationInspection,
} from "./doctor/shared/plugin-migration-availability.js";
import { shouldDeferConfiguredPluginInstallRepair } from "./doctor/shared/update-phase.js";

// An update rehearsal or a deferring updater still owns package installation.
const shouldDeferInstallation = (env: NodeJS.ProcessEnv) =>
  Boolean(resolveUpdateRehearsalRoot(env)) || shouldDeferConfiguredPluginInstallRepair(env);

/**
 * Read-only: whether {@link createDoctorPluginMigrationPreparation} would write the obligation
 * ledger. `converged()` reopens every recorded obligation, pending or deferred, and
 * `complete()` settles it again; an unavailable configured plugin becomes a new one.
 * Decided from the ledger and the configured plugin set: no registry, no lifecycle lease.
 */
export async function checkDeferredPluginObligationsPending(params: {
  cfg: OpenClawConfig | undefined;
  env: NodeJS.ProcessEnv;
}): Promise<DoctorMaintenancePending> {
  const recorded = readDeferredPluginMigrations({
    env: params.env,
    includeDeferred: true,
    artifactPreservingReadOnly: false,
  });
  if (recorded.length > 0) {
    return "work";
  }
  if (!params.cfg) {
    return "none";
  }
  // `pending` is exactly what `converged()` records; a policy-refused owner records nothing.
  const { pending } = await inspectPluginMigrationAvailability({
    cfg: params.cfg,
    env: params.env,
    deferInstallation: shouldDeferInstallation(params.env),
  });
  return pending.length > 0 ? "work" : "none";
}

/** One preflight retains unavailable owners until their migration reports completion. */
export function createDoctorPluginMigrationPreparation(params: {
  enabled: boolean;
  env: () => NodeJS.ProcessEnv;
  report: (result: MigrationMessages) => void;
  recordReceipt: (receipt: LegacyStateMigrationStepReceipt) => void;
  measure: ConfigSnapshotReadMeasure;
  runWithPluginMetadataSnapshot: PluginMetadataSnapshotScopeRunner;
  doctorOnlyStateMigrations: boolean;
  integrityCheck?: "quick" | "full";
}) {
  const previousById = new Map<string, DeferredPluginMigration>();
  let resolvePackEntryId: PluginMigrationInspection["resolvePackEntryId"];
  const ownerKey = (id: string) => normalizePluginPolicyId(resolvePackEntryId?.(id) ?? id);
  const matchesOwner = (left: string, right: string) => ownerKey(left) === ownerKey(right);
  const hasOwner = (ids: ReadonlySet<string>, pluginId: string) =>
    [...ids].some((id) => matchesOwner(id, pluginId));
  const previousOwner = (pluginId: string) =>
    [...previousById.values()].find((pending) => matchesOwner(pending.pluginId, pluginId));
  let deferred: readonly DeferredPluginMigration[] = [];
  let expectedPending: readonly DeferredPluginMigration[] = [];
  let refreshSnapshot = false;
  let previousLoaded = false;
  const loadPrevious = async (snapshot?: ConfigFileSnapshot) => {
    if (previousLoaded) {
      return;
    }
    const env = cloneEnvWithPlatformSemantics(params.env());
    if (!(snapshot?.exists ?? existsSync(resolveConfigPath(env)))) {
      return;
    }
    deferred = await withArtifactPreservingStateReads(() =>
      withOpenClawStateDatabaseReadSnapshot(
        async () => {
          expectedPending = structuredClone(readDeferredPluginMigrations({ env }));
          return readDeferredPluginMigrations({ env, includeDeferred: true });
        },
        {
          env,
        },
      ),
    );
    remember();
    previousLoaded = true;
  };
  let prepared = false;
  const completedIds = new Set<string>();
  const reported = new Map<string, LegacyStateMigrationStepReceipt>();
  let statelessPlugins = new Map<string, string | undefined>();
  let runtimePluginAliases = new Set<string>();
  let unavailablePluginIds = new Set<string>();
  let discoveryBlockedPluginIds = new Set<string>();
  let inactivePluginIds = new Set<string>();
  let replacementPluginIds: Readonly<Record<string, string>> = {};
  let sourceSnapshot: ConfigFileSnapshot | undefined;
  const inspectedStatelessPluginIds = new Set<string>();
  const requirePlugins = (
    pluginIds: readonly string[],
    requirement: "requiresStateMigration" | "requiresDoctorInspection",
  ) => {
    for (const pluginId of pluginIds) {
      const pending = previousOwner(pluginId);
      if (pending) {
        previousById.set(pending.pluginId, { ...pending, [requirement]: true });
      }
    }
  };
  const learn = (inspection: PluginMigrationInspection | undefined) => {
    if (!inspection) {
      return;
    }
    resolvePackEntryId = inspection.resolvePackEntryId;
    statelessPlugins = new Map(inspection.statelessPlugins.map(({ id, version }) => [id, version]));
    runtimePluginAliases = new Set(inspection.runtimePluginAliases);
    unavailablePluginIds = new Set(inspection.unavailablePluginIds);
    discoveryBlockedPluginIds = new Set(inspection.discoveryBlockedPluginIds);
    inactivePluginIds = new Set(inspection.inactivePluginIds);
    replacementPluginIds = inspection.replacementPluginIds ?? {};
    requirePlugins(inspection.requiredPluginIds, "requiresStateMigration");
    requirePlugins(inspection.inspectionRequiredPluginIds, "requiresDoctorInspection");
  };
  const retain = (pending: DeferredPluginMigration) => {
    const previous = previousOwner(pending.pluginId);
    return mergeDeferredPluginMigration(
      previous,
      previous ? { ...pending, pluginId: previous.pluginId } : pending,
    );
  };
  const remember = () => {
    for (const pending of deferred) {
      previousById.set(pending.pluginId, pending);
    }
  };
  const prepare = async (snapshot: ConfigFileSnapshot) => {
    sourceSnapshot = snapshot;
    await loadPrevious(snapshot);
    if (!snapshot.exists) {
      return [...previousById.values()];
    }
    if (!prepared && params.enabled) {
      const availability = await inspectPluginMigrationAvailability({
        cfg: snapshot.sourceConfig,
        env: params.env(),
        retainedPluginIds: [...previousById.keys()],
        deferInstallation: shouldDeferInstallation(params.env()),
      });
      learn(availability);
      deferred = availability.pending.map(retain);
      remember();
      prepared = true;
    }
    return [...previousById.values()];
  };
  const reportPending = (plugin: DeferredPluginMigration) => {
    const warning = formatDeferredPluginMigration(plugin, params.env());
    const previous = reported.get(plugin.pluginId);
    if (previous?.warnings[0] === warning) {
      return;
    }
    params.report({
      changes: [],
      warnings: [warning],
      warningDisposition: "recoverable",
      outcome: "deferred",
    });
    if (previous) {
      previous.warnings = [warning];
      return;
    }
    const receipt: LegacyStateMigrationStepReceipt = {
      id: `plugin:${plugin.pluginId}`,
      phase: "final",
      source: [{ kind: "owner", id: plugin.pluginId }],
      target: [{ kind: "owner", id: plugin.pluginId }],
      requiredness: "conditional",
      reversibility: "checkpoint-required",
      outcome: "deferred",
      changes: [],
      warnings: [warning],
    };
    reported.set(plugin.pluginId, receipt);
    params.recordReceipt(receipt);
  };
  const persistPending = async (
    pending: readonly DeferredPluginMigration[],
    resolvedPluginIds?: readonly string[],
    settlements?: DeferredPluginMigrationRecordInput["settlements"],
  ) => {
    try {
      const committed = await recordDeferredPluginMigrations({
        env: params.env(),
        pending,
        ...(resolvedPluginIds ? { resolvedPluginIds } : {}),
        ...(settlements ? { settlements } : {}),
        expectedPending,
      });
      if (committed) {
        expectedPending = structuredClone(committed);
      }
      return true;
    } catch (error) {
      if (!(error instanceof DeferredPluginMigrationConflictError)) {
        throw error;
      }
      expectedPending = structuredClone(error.pending);
      previousById.clear();
      deferred = error.pending;
      completedIds.clear();
      statelessPlugins.clear();
      runtimePluginAliases.clear();
      unavailablePluginIds.clear();
      discoveryBlockedPluginIds.clear();
      inactivePluginIds.clear();
      replacementPluginIds = {};
      inspectedStatelessPluginIds.clear();
      refreshSnapshot = true;
      for (const plugin of deferred) {
        previousById.set(plugin.pluginId, plugin);
        reportPending(plugin);
      }
      return false;
    }
  };

  return {
    deferred: () => deferred,
    retainedPluginIds: () => [...previousById.keys()],
    prepare,
    snapshotOptions: async () => {
      // Existing pending inputs must reach the first config read before backup selection.
      await loadPrevious();
      return {
        preparePluginMigrations: !prepared && params.enabled ? prepare : undefined,
        deferredPluginMigrations: [...previousById.values()],
      };
    },
    async migrate(config: OpenClawConfig) {
      const { autoMigrateLegacyPluginDoctorState } =
        await import("../infra/state-migrations.plugin-doctor.js");
      params.report(
        await params.measure("plugin-doctor-migrations", () =>
          params.runWithPluginMetadataSnapshot({ config }, () =>
            autoMigrateLegacyPluginDoctorState({
              config,
              env: params.env(),
              integrityCheck: params.integrityCheck,
              ...(params.doctorOnlyStateMigrations ? { doctorOnlyStateMigrations: true } : {}),
            }),
          ),
        ),
      );
    },
    async converged(
      pending: readonly DeferredPluginMigration[],
      snapshot: ConfigFileSnapshot,
      metadata: PluginMetadataSnapshot | undefined,
      inspection?: PluginMigrationInspection,
    ) {
      sourceSnapshot = snapshot;
      learn(inspection);
      deferred = pending.map((plugin) =>
        retain(
          Object.assign(
            resolveDeferredPluginMigrationConfigPaths({
              config: snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig,
              pluginId: plugin.pluginId,
              resolvePackEntryId,
              compatibilityMigrationPaths: metadata?.plugins.find((record) =>
                matchesOwner(record.id, plugin.pluginId),
              )?.configContracts?.compatibilityMigrationPaths,
            }),
            plugin,
          ),
        ),
      );
      remember();
      if (!(await persistPending([...previousById.values()]))) {
        return;
      }
      for (const plugin of deferred) {
        reportPending(plugin);
      }
    },
    observe(result: MigrationMessages, metadata?: PluginMetadataSnapshot) {
      for (const failure of result.deferredPluginMigrations ?? []) {
        const pending = retain({
          ...failure,
          ...resolveDeferredPluginMigrationConfigPaths({
            config: sourceSnapshot?.sourceConfigBeforeMigrations ?? sourceSnapshot?.sourceConfig,
            pluginId: failure.pluginId,
            resolvePackEntryId,
            compatibilityMigrationPaths: metadata?.plugins.find((record) =>
              matchesOwner(record.id, failure.pluginId),
            )?.configContracts?.compatibilityMigrationPaths,
          }),
        });
        previousById.set(pending.pluginId, pending);
        deferred = [...deferred.filter((entry) => entry.pluginId !== pending.pluginId), pending];
        refreshSnapshot = true;
      }
      requirePlugins(result.requiredPluginIds ?? [], "requiresStateMigration");
      for (const pluginId of result.statelessPluginIds ?? []) {
        inspectedStatelessPluginIds.add(pluginId);
      }
      for (const pluginId of result.completedPluginIds ?? []) {
        completedIds.add(pluginId);
      }
    },
    async complete() {
      if (!params.enabled) {
        return false;
      }
      const unavailableIds = new Set(deferred.map((plugin) => plugin.pluginId));
      const installationDeferred = shouldDeferInstallation(params.env());
      const sourceConfig =
        sourceSnapshot?.sourceConfigBeforeMigrations ?? sourceSnapshot?.sourceConfig;
      const settlements: NonNullable<DeferredPluginMigrationRecordInput["settlements"]>[number][] =
        [];
      const warnings: string[] = [];
      const inactiveReady = new Set<string>();
      const inspectPluginIds = [...previousById.values()]
        .filter(
          (plugin) =>
            hasOwner(inactivePluginIds, plugin.pluginId) &&
            !hasOwner(discoveryBlockedPluginIds, plugin.pluginId) &&
            (plugin.requiresStateMigration ||
              hasDeferredPluginMigrationConfig(sourceConfig, plugin, resolvePackEntryId)),
        )
        .map((plugin) => plugin.pluginId);
      if (
        sourceSnapshot?.valid &&
        sourceConfig &&
        !installationDeferred &&
        inspectPluginIds.length
      ) {
        const { runPostSessionPluginDoctorStateRepairs } =
          await import("../infra/state-migrations.plugin-doctor.js");
        const inspected = await params.runWithPluginMetadataSnapshot({ config: sourceConfig }, () =>
          runPostSessionPluginDoctorStateRepairs({
            config: sourceConfig,
            env: params.env(),
            inspectPluginIds,
            inspectDisabled: true,
          }),
        );
        for (const pluginId of inspected.completedPluginIds ?? []) {
          // The source settings must validate without their exclusion before we release them.
          const validation = validateConfigObjectRawWithPlugins(sourceConfig, {
            env: params.env(),
            deferredPluginMigrations: expectedPending.filter(
              (plugin) => !matchesOwner(plugin.pluginId, pluginId),
            ),
          });
          if (validation.ok) {
            inactiveReady.add(pluginId);
          }
        }
      }
      const resolvedPluginIds = [...previousById.values()]
        .filter((plugin) => {
          if (hasOwner(inactiveReady, plugin.pluginId)) {
            const reason = `Plugin "${plugin.pluginId}" is inactive and its migration detectors found no remaining work. Retained settings have been validated and kept; no runtime or tools were registered.`;
            settlements.push({ pluginId: plugin.pluginId, status: "completed", reason });
            warnings.push(reason);
            return true;
          }
          if (hasOwner(completedIds, plugin.pluginId)) {
            return true;
          }
          if (
            hasOwner(unavailablePluginIds, plugin.pluginId) &&
            sourceSnapshot?.valid &&
            sourceConfig &&
            !installationDeferred &&
            !hasDeferredPluginMigrationConfig(sourceConfig, plugin, resolvePackEntryId)
          ) {
            const successor = Object.entries(replacementPluginIds).find(([id]) =>
              matchesOwner(id, plugin.pluginId),
            )?.[1];
            if (successor && hasOwner(completedIds, successor)) {
              settlements.push({
                pluginId: plugin.pluginId,
                status: "superseded",
                reason: `Superseded by plugin "${successor}", which completed its migration. Existing state has been kept.`,
              });
              return true;
            }
            // Empty settings do not fulfill an explicit request to install or repair a plugin.
            const explicitlyEnabled =
              Object.entries(sourceConfig.plugins?.entries ?? {}).some(
                ([id, entry]) => matchesOwner(id, plugin.pluginId) && entry.enabled === true,
              ) &&
              passesManifestOwnerBasePolicy({
                plugin: { id: resolvePackEntryId?.(plugin.pluginId) ?? plugin.pluginId },
                normalizedConfig: normalizePackEntryConfig(
                  sourceConfig.plugins,
                  resolvePackEntryId,
                ),
              });
            if (
              !explicitlyEnabled &&
              ((!plugin.requiresStateMigration && !plugin.requiresDoctorInspection) ||
                (!successor && hasOwner(inactivePluginIds, plugin.pluginId)))
            ) {
              const deferredUntilActive =
                plugin.requiresStateMigration || plugin.requiresDoctorInspection;
              settlements.push({
                pluginId: plugin.pluginId,
                status: deferredUntilActive ? "deferred" : "completed",
                reason: `${deferredUntilActive ? "Deferred until active" : "Not applicable"}: the plugin owner is unavailable and there is no protected config to migrate. Existing state has been kept.`,
              });
              return true;
            }
          }
          if (plugin.requiresStateMigration || hasOwner(unavailableIds, plugin.pluginId)) {
            return false;
          }
          if (hasOwner(inspectedStatelessPluginIds, plugin.pluginId)) {
            return true;
          }
          const stateless = [...statelessPlugins].find(([id]) => matchesOwner(id, plugin.pluginId));
          if (stateless) {
            const reason = `Plugin "${plugin.pluginId}" version "${stateless[1] ?? "unknown"}": no plugin migration contract. No migration ran; existing data and settings have been kept.`;
            settlements.push({ pluginId: plugin.pluginId, status: "completed", reason });
            warnings.push(reason);
            return true;
          }
          if (plugin.requiresDoctorInspection) {
            return false;
          }
          // A runtime name has no plugin-owned inputs; the old collector could retain the
          // shared session locator even when no plugin migration existed for that name.
          return (
            runtimePluginAliases.has(plugin.pluginId) &&
            !plugin.validationExcludedPaths?.length &&
            (plugin.configPaths ?? []).every(
              (segments) =>
                segments.length === 2 && segments[0] === "session" && segments[1] === "store",
            )
          );
        })
        .map((plugin) => plugin.pluginId);
      const resolvedIds = new Set(resolvedPluginIds);
      const pending = [...previousById.values()]
        .filter((plugin) => !resolvedIds.has(plugin.pluginId))
        .map((plugin) =>
          hasOwner(unavailablePluginIds, plugin.pluginId) &&
          !hasOwner(discoveryBlockedPluginIds, plugin.pluginId) &&
          !installationDeferred
            ? Object.assign(plugin, {
                reason: `The migration owner is unavailable. Install or enable plugin "${plugin.pluginId}" to migrate its retained data and settings. For a retired plugin, ask its maintainer for a supported migration or recovery path.`,
              })
            : hasOwner(unavailableIds, plugin.pluginId)
              ? plugin
              : Object.assign(plugin, {
                  reason:
                    "The installed plugin has not confirmed that its saved data and settings are ready for this version. If Doctor cannot finish the upgrade, report this warning to the plugin maintainer.",
                  command: "openclaw doctor --fix",
                }),
        );
      if (resolvedPluginIds.length === 0 && pending.length === 0) {
        return refreshSnapshot;
      }
      const persist = () => persistPending(pending, resolvedPluginIds, settlements);
      let committed: boolean;
      if (settlements.length > 0 && sourceSnapshot) {
        const env = cloneEnvWithPlatformSemantics(params.env());
        const { snapshot, writeOptions } = await createConfigIO({
          env,
          observe: false,
          pluginValidation: "core-only",
          deferredPluginMigrations: expectedPending,
          shellEnvFallback: "defer",
        }).readConfigFileSnapshotForWrite();
        // Legacy keys can remain invalid until the following Doctor config repair.
        if (
          snapshot.readError ||
          describeConfigSnapshotInputChange(sourceSnapshot, snapshot, {
            compareResolvedConfig: false,
          })
        ) {
          throw new ConfigMutationConflictError(
            "Plugin migration source config changed or could not be read; rerun Doctor.",
          );
        }
        const includeGraph = {
          hashes: writeOptions.includeFileHashesForWrite ?? {},
          targets: writeOptions.includeFileTargetsForWrite ?? {},
        };
        const assertCurrent = () =>
          assertBaseSnapshotStillCurrent(snapshot, resolveConfigPath(env), fs, includeGraph);
        // The existing source and lifecycle owners fence config edits and package replacement
        // through the worker's lease grants; the ledger also compares its pending generation.
        committed = await withPluginLifecycleLease({ env, assertCurrent }, () =>
          withConfigSourceLocks(
            [snapshot.path, ...Object.entries(includeGraph.targets).flat()],
            persist,
            env,
            assertCurrent,
          ),
        );
      } else {
        committed = await persist();
      }
      if (!committed) {
        return true;
      }
      for (const warning of warnings) {
        createSubsystemLogger("state-migrations").warn(warning);
      }
      for (const pluginId of resolvedPluginIds) {
        previousById.delete(pluginId);
        const receipt = reported.get(pluginId);
        if (receipt) {
          receipt.outcome = settlements.some(
            (entry) => entry.pluginId === pluginId && entry.status === "deferred",
          )
            ? "skipped"
            : "completed";
          receipt.warnings = [];
        }
      }
      deferred = deferred.filter((plugin) => !resolvedIds.has(plugin.pluginId));
      if (settlements.length > 0) {
        params.report({
          changes: [],
          warnings,
          warningDisposition: "recoverable",
          notices: settlements
            .filter(
              (entry) =>
                ![...statelessPlugins.keys()].some((id) => matchesOwner(id, entry.pluginId)),
            )
            .map((entry) => `Plugin "${entry.pluginId}": ${entry.reason}`),
        });
      }
      for (const plugin of pending) {
        previousById.set(plugin.pluginId, plugin);
        reportPending(plugin);
      }
      return refreshSnapshot || resolvedPluginIds.length > 0;
    },
  };
}
