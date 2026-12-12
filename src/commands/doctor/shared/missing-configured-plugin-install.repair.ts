import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { assertDirectoryIdentitySync } from "@openclaw/fs-safe/advanced";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { normalizeTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { PLUGIN_CAPABILITY_CONSENT_REQUIRED } from "../../../../packages/gateway-protocol/src/capability-consent-error-details.js";
import { stripAnsi } from "../../../../packages/terminal-core/src/ansi.js";
import { formatCliCommand } from "../../../cli/command-format.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { PluginInstallRecord } from "../../../config/types.plugins.js";
import {
  capturePathRemovalGuard,
  isRemovalIoError,
  removePathWithinRoot,
} from "../../../infra/fs-safe-remove.js";
import { retainMutationAuthority } from "../../../infra/mutation-authority.js";
import type { PluginCapabilityConsentHandler } from "../../../plugins/capability-consent.js";
import {
  normalizePluginsConfig,
  resolveEffectiveEnableState,
} from "../../../plugins/config-state.js";
import {
  attachPluginInstallTransaction,
  copyPluginInstallTransactionRequest,
  resolvePluginInstallOwnerMigrations,
  resolvePluginInstallTransactionRequest,
  retainPluginInstallTransaction,
  withPluginInstallTransactions,
} from "../../../plugins/install-transaction.js";
import { PLUGIN_INSTALL_ERROR_CODE } from "../../../plugins/install-types.js";
import { hashStableJson } from "../../../plugins/installed-plugin-index-hash.js";
import { resolveInstalledPluginIndexPolicyHash } from "../../../plugins/installed-plugin-index-policy.js";
import { writePersistedInstalledPluginIndexInstallRecordsWithLease } from "../../../plugins/installed-plugin-index-records.js";
import { readPersistedInstalledPluginIndex } from "../../../plugins/installed-plugin-index-store.js";
import {
  clearRetainedManagedNpmInstallMarker,
  hasRetainedManagedNpmInstallMarker,
  markRetainedManagedNpmInstall,
} from "../../../plugins/managed-npm-retention.js";
import { resolveTrustedSourceLinkedOfficialClawHubInstall } from "../../../plugins/official-external-install-records.js";
import { VERSION_BOUND_RUNTIME_PLUGIN_IDS } from "../../../plugins/official-runtime-plugins.js";
import { isPayloadMissing } from "../../../plugins/payload-verification.js";
import {
  createPluginCache,
  withPluginCache,
  retirePluginCache,
} from "../../../plugins/plugin-cache.js";
import {
  withPluginLifecycleLeaseAsync,
  type PluginMetadataLeaseContext,
} from "../../../plugins/plugin-lifecycle-lease.js";
import {
  isClawHubTrustSkippedOutcome,
  updateNpmInstalledPlugins,
  type PluginUpdateOutcome,
} from "../../../plugins/update.js";
import { resolveUserPath } from "../../../utils.js";
import { resolveConfiguredPluginInstallContext } from "./missing-configured-plugin-install.candidates.js";
import {
  collectBlockedPluginIds,
  collectConfiguredChannelIds,
  collectConfiguredPluginIds,
} from "./missing-configured-plugin-install.ids.js";
import {
  installCandidate,
  isClawHubReviewNotice,
} from "./missing-configured-plugin-install.install.js";
import {
  forceNpmInstallRecordRepair,
  installPathsEqual,
  planBundledInstallRecordRepair,
  resolveSafeBrokenOfficialInstallRemovalPath,
} from "./missing-configured-plugin-install.records.js";
import {
  resolveConfiguredPluginCandidateRepair,
  resolveConfiguredPluginRepairVersions,
} from "./missing-configured-plugin-install.targets.js";

type PluginInstallRepairWarning = {
  message: string;
  pluginId?: string;
};

type RepairMissingPluginInstallsResult = {
  changes: string[];
  /** User-facing notices from successful repairs that still need operator review. */
  notices?: string[];
  warnings: string[];
  /** Unresolved consent errors, kept typed for update finalization. */
  outcomes?: PluginUpdateOutcome[];
  repairedPluginIds?: string[];
  /** Successful install-record or package repairs that invalidate retained metadata. */
  pluginInventoryChanged?: true;
  /** User-facing details for repairs explicitly deferred until post-core convergence. */
  deferredRepairDetails?: string[];
  /** Plugin ids whose install repair failed and should be preserved from cleanup passes. */
  failedPluginIds?: string[];
  /** Complete post-repair records, including baseline mutations. Subsequent
   * index writes must use this map instead of the caller's stale snapshot. */
  records: Record<string, PluginInstallRecord>;
};

type PluginInstallRepairOptions = {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  workTimeoutMs?: number | null;
  onCapabilityConsent?: PluginCapabilityConsentHandler;
  onWarning?: (warning: PluginInstallRepairWarning) => void;
  beforePersistentEffect?: () => void | Promise<void>;
  /** Earlier post-core sync/npm records replace the disk snapshot so their
   * pending changes survive this repair's merged index write. */
  baselineRecords?: Record<string, PluginInstallRecord>;
};

export async function repairMissingConfiguredPluginInstalls(
  params: PluginInstallRepairOptions & { repairVersionDrift?: boolean },
): Promise<RepairMissingPluginInstallsResult> {
  return repairMissingPluginInstalls(
    copyPluginInstallTransactionRequest(params, {
      ...params,
      pluginIds: collectConfiguredPluginIds(params.cfg, params.env),
      channelIds: collectConfiguredChannelIds(params.cfg, params.env),
      blockedPluginIds: collectBlockedPluginIds(params.cfg),
    }),
  );
}

export async function repairMissingPluginInstallsForIds(
  params: PluginInstallRepairOptions & {
    pluginIds: Iterable<string>;
    channelIds?: Iterable<string>;
    blockedPluginIds?: Iterable<string>;
  },
): Promise<RepairMissingPluginInstallsResult> {
  return repairMissingPluginInstalls(
    copyPluginInstallTransactionRequest(params, {
      ...params,
      pluginIds: new Set(normalizeTrimmedStringList([...params.pluginIds])),
      channelIds: new Set(normalizeTrimmedStringList([...(params.channelIds ?? [])])),
      blockedPluginIds: new Set(normalizeTrimmedStringList([...(params.blockedPluginIds ?? [])])),
    }),
  );
}

type MissingPluginInstallPlanParams = PluginInstallRepairOptions & {
  pluginIds: ReadonlySet<string>;
  channelIds: ReadonlySet<string>;
  blockedPluginIds?: ReadonlySet<string>;
  repairVersionDrift?: boolean;
};

/**
 * Read-only: the result `repairMissingPluginInstalls` returns without taking its lease when
 * there is no package or install-record repair, or undefined when it would take the lease.
 */
async function planMissingPluginInstallNoOp(
  params: MissingPluginInstallPlanParams,
): Promise<RepairMissingPluginInstallsResult | undefined> {
  const cache = createPluginCache();
  try {
    return await withPluginCache(cache, async () => {
      const env = params.env ?? process.env;
      const context = await resolveConfiguredPluginInstallContext({
        cfg: params.cfg,
        env,
        configuredPluginIds: params.pluginIds,
        configuredChannelIds: params.channelIds,
        blockedPluginIds: params.blockedPluginIds,
      });
      const { records, persistedRecords } = context;
      const recordPlan = planBundledInstallRecordRepair(context);
      let hasVersionWarning = false;
      const { driftedPluginIds } = resolveConfiguredPluginRepairVersions({
        cfg: params.cfg,
        env,
        context,
        repairVersionDrift: params.repairVersionDrift,
        onWarning: () => {
          hasVersionWarning = true;
        },
      });
      const deferred = context.collectDeferredRepairs(records);
      if (
        records === persistedRecords &&
        !hasVersionWarning &&
        context.stalePathInstallPluginIds.size === 0 &&
        recordPlan.nextRecords === records &&
        deferred.repairPluginIds.length === 0 &&
        context.collectRecordedRepairs(records, deferred.pluginIds, driftedPluginIds).length ===
          0 &&
        !context
          .collectInstallCandidates(records, deferred.pluginIds)
          .some((candidate) =>
            resolveConfiguredPluginCandidateRepair({ candidate, records, env, context }),
          )
      ) {
        return {
          changes: [],
          warnings: [],
          records,
          ...(recordPlan.notices.length ? { notices: recordPlan.notices } : {}),
          ...(recordPlan.sourceOutcomes.length ? { outcomes: recordPlan.sourceOutcomes } : {}),
        };
      }
      return undefined;
    });
  } finally {
    await retirePluginCache(cache);
  }
}

/** Read-only: whether repairing these configured ids would change any package or record. */
export async function isMissingPluginInstallRepairNoOpForIds(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  pluginIds: Iterable<string>;
  channelIds?: Iterable<string>;
  blockedPluginIds?: Iterable<string>;
}): Promise<boolean> {
  return (
    (await planMissingPluginInstallNoOp({
      cfg: params.cfg,
      env: params.env,
      pluginIds: new Set(normalizeTrimmedStringList([...params.pluginIds])),
      channelIds: new Set(normalizeTrimmedStringList([...(params.channelIds ?? [])])),
      blockedPluginIds: new Set(normalizeTrimmedStringList([...(params.blockedPluginIds ?? [])])),
    })) !== undefined
  );
}

async function repairMissingPluginInstalls(
  params: MissingPluginInstallPlanParams,
): Promise<RepairMissingPluginInstallsResult> {
  // Planning is read-only. A durable lease itself changes SQLite bytes even
  // when it is immediately released; healthy Doctor must not acquire one just
  // to discover there is no package or install-record repair to perform.
  if (!params.baselineRecords) {
    const noOp = await planMissingPluginInstallNoOp(params);
    if (noOp) {
      return noOp;
    }
  }
  // Rebuild the plan under the lease before any effect: pre-lease observations
  // authorize only returning without writes, never package or record publication.
  // Baseline, awaited review, package publication, and the index write share one generation.
  return await withPluginLifecycleLeaseAsync({ env: params.env }, (lease) =>
    withPluginInstallTransactions(params, lease, async (owned, assertCurrent, prepareEffect) => {
      const dependencyRepairMarkers = new Map<string, string>();
      let result: RepairMissingPluginInstallsResult | undefined;
      let failure: unknown;
      try {
        result = await repairMissingPluginInstallsWithLease(
          owned,
          lease,
          dependencyRepairMarkers,
          assertCurrent,
          prepareEffect,
        );
      } catch (error) {
        failure = error;
      }
      // Markers belong to this repair only; never remove pre-existing retention.
      const cleanupErrors: unknown[] = [];
      for (const [pluginId, packageDir] of dependencyRepairMarkers) {
        if (result?.repairedPluginIds?.includes(pluginId)) {
          continue;
        }
        try {
          await clearRetainedManagedNpmInstallMarker(packageDir, prepareEffect);
        } catch (error) {
          // Revoked authority preserves retention and remains the operation's failure.
          assertCurrent();
          cleanupErrors.push(error);
        }
      }
      if (!result) {
        if (cleanupErrors.length > 0) {
          throw new AggregateError(
            [failure, ...cleanupErrors],
            "Plugin dependency repair failed and its retention markers could not be cleared.",
          );
        }
        throw failure;
      }
      result.warnings.push(
        ...cleanupErrors.map(
          (error) => `Failed to clear dependency repair retention marker: ${String(error)}`,
        ),
      );
      return result;
    }),
  );
}

async function repairMissingPluginInstallsWithLease(
  params: Parameters<typeof repairMissingPluginInstalls>[0],
  lease: PluginMetadataLeaseContext,
  dependencyRepairMarkers: Map<string, string>,
  assertCurrent: () => void,
  prepareEffect: () => void | Promise<void>,
): Promise<RepairMissingPluginInstallsResult> {
  const env = params.env ?? process.env;
  const installContext = await resolveConfiguredPluginInstallContext({
    cfg: params.cfg,
    env,
    configuredPluginIds: params.pluginIds,
    configuredChannelIds: params.channelIds,
    blockedPluginIds: params.blockedPluginIds,
    baselineRecords: params.baselineRecords,
  });
  const {
    knownIds,
    configuredPluginIdsWithStaleDescriptors,
    stalePathInstallPluginIds,
    records,
    persistedRecords,
    updateChannel,
    installedPluginIdsWithRepairablePackageDiagnostics,
    installedPluginIdsWithStaleVersionBoundRuntimePackages,
    installedPluginMissingRequiredDependencies,
    sourceCheckoutReplacements,
  } = installContext;
  const {
    changes,
    notices,
    sourceOutcomes,
    nextRecords: plannedRecords,
  } = planBundledInstallRecordRepair(installContext);
  const warnings: string[] = [];
  const warn = (message: string, pluginId?: string) => {
    warnings.push(message);
    params.onWarning?.({ message, ...(pluginId ? { pluginId } : {}) });
  };
  const deferredRepairDetails: string[] = [];
  const failedPlugins = new Map<string, PluginUpdateOutcome | undefined>();
  const repairedPluginIds = new Set<string>();
  // Retired duplicate aliases committed by the updater in this same run, keyed
  // by alias id. Restoring their original missing records would undo the
  // updater's duplicate retirement (see #136025).
  const retiredDuplicateAliasMigrations = new Map<string, string>();
  const { coreVersion, cohortSpecs, newerRecordedPluginIds, driftedPluginIds } =
    resolveConfiguredPluginRepairVersions({
      cfg: params.cfg,
      env,
      context: installContext,
      repairVersionDrift: params.repairVersionDrift,
      onWarning: warn,
    });
  let nextRecords = plannedRecords;
  const normalizedPluginConfig = normalizePluginsConfig(params.cfg.plugins);
  const recordFailure = (pluginId: string, messages: string[], code?: string) => {
    // A later failed attempt does not resolve an earlier consent refusal.
    let outcome = failedPlugins.get(pluginId);
    const retainedEnabledInstall =
      !sourceCheckoutReplacements.has(pluginId) &&
      (code === PLUGIN_CAPABILITY_CONSENT_REQUIRED ||
        code === PLUGIN_INSTALL_ERROR_CODE.NPM_METADATA_FAILURE) &&
      knownIds.has(pluginId) &&
      !isPayloadMissing(env, records[pluginId]?.installPath) &&
      !installedPluginIdsWithRepairablePackageDiagnostics.has(pluginId) &&
      !installedPluginMissingRequiredDependencies.has(pluginId) &&
      !configuredPluginIdsWithStaleDescriptors.has(pluginId) &&
      resolveEffectiveEnableState({
        id: pluginId,
        origin: "global",
        config: normalizedPluginConfig,
        rootConfig: params.cfg,
      }).enabled;
    // Deferred replacements leave the installed artifact for the caller's payload smoke check.
    if (retainedEnabledInstall) {
      notices.push(
        `Kept installed plugin "${pluginId}"; replacement deferred. ${messages.join(" ")}`,
      );
    } else {
      for (const message of messages) {
        warn(message, pluginId);
      }
      if (code === PLUGIN_CAPABILITY_CONSENT_REQUIRED) {
        outcome = { pluginId, status: "error", code, message: messages.join(" ") };
      }
    }
    failedPlugins.set(pluginId, outcome);
  };

  for (const pluginId of stalePathInstallPluginIds) {
    changes.push(
      `Removed stale path-install record for plugin "${pluginId}" (loaded from a configured load path).`,
    );
  }

  const { pluginIds: deferredPluginIds, repairPluginIds } =
    installContext.collectDeferredRepairs(nextRecords);
  for (const pluginId of repairPluginIds) {
    const detail = `Skipped package-manager repair for configured plugin "${pluginId}" during package update; rerun "openclaw doctor --fix" after the update completes.`;
    changes.push(detail);
    deferredRepairDetails.push(detail);
  }

  const missingRecordedPlugins = installContext.collectRecordedRepairs(
    nextRecords,
    deferredPluginIds,
    driftedPluginIds,
  );
  const missingRecordedPluginIds = missingRecordedPlugins.map(([pluginId]) => pluginId);

  if (missingRecordedPluginIds.length > 0) {
    // Dropping resolved fields forces an installer attempt, not a record mutation.
    const repairRecords = { ...nextRecords };
    for (const [pluginId, record] of missingRecordedPlugins) {
      const missingDependencies = installedPluginMissingRequiredDependencies.get(pluginId);
      if (
        missingDependencies ||
        (!installedPluginIdsWithStaleVersionBoundRuntimePackages.has(pluginId) &&
          !driftedPluginIds.has(pluginId)) ||
        installedPluginIdsWithRepairablePackageDiagnostics.has(pluginId) ||
        configuredPluginIdsWithStaleDescriptors.has(pluginId) ||
        isPayloadMissing(env, record.installPath)
      ) {
        repairRecords[pluginId] = forceNpmInstallRecordRepair(record);
      }
      if (missingDependencies) {
        await params.beforePersistentEffect?.();
        assertCurrent();
        if (!hasRetainedManagedNpmInstallMarker(missingDependencies.rootDir)) {
          // Track before writing so partial marker writes are recovered by this owner.
          dependencyRepairMarkers.set(pluginId, missingDependencies.rootDir);
          await markRetainedManagedNpmInstall({
            packageDir: missingDependencies.rootDir,
            pluginId,
            reason: "doctor-missing-required-dependencies",
            assertCurrent: prepareEffect,
          });
        }
      }
    }
    const updateResult = await updateNpmInstalledPlugins(
      copyPluginInstallTransactionRequest(params, {
        config: {
          ...params.cfg,
          plugins: {
            ...params.cfg.plugins,
            installs: repairRecords,
          },
        },
        pluginIds: missingRecordedPluginIds,
        timeoutMs: params.timeoutMs,
        workTimeoutMs: params.workTimeoutMs,
        npmInstallSpecOverrides: Object.fromEntries(
          Object.entries(cohortSpecs).filter(
            ([pluginId]) => driftedPluginIds.has(pluginId) && !newerRecordedPluginIds.has(pluginId),
          ),
        ),
        versionBoundPluginIds: new Set(
          missingRecordedPlugins
            .filter(
              ([pluginId, record]) =>
                (updateChannel === "stable" || updateChannel === "extended-stable") &&
                params.pluginIds.has(pluginId) &&
                VERSION_BOUND_RUNTIME_PLUGIN_IDS.has(pluginId) &&
                ((record.source === "npm" && Boolean(cohortSpecs[pluginId])) ||
                  Boolean(
                    resolveTrustedSourceLinkedOfficialClawHubInstall({ pluginId, record }),
                  )) &&
                !newerRecordedPluginIds.has(pluginId) &&
                (installedPluginIdsWithStaleVersionBoundRuntimePackages.has(pluginId) ||
                  isPayloadMissing(env, record.installPath)),
            )
            .map(([pluginId]) => pluginId),
        ),
        retainOnUnavailable: true,
        skipDisabledPlugins: true,
        updateChannel,
        coreVersion,
        logger: {
          terminalLinks: false,
          warn: (message) => {
            if (isClawHubReviewNotice(message)) {
              notices.push(stripAnsi(message));
              return;
            }
            warn(message);
          },
          error: (message) => warn(message),
        },
        ...(params.onCapabilityConsent ? { onCapabilityConsent: params.onCapabilityConsent } : {}),
        beforePersistentEffect: params.beforePersistentEffect,
      }),
    );
    for (const outcome of updateResult.outcomes) {
      if (outcome.status === "unchanged" && outcome.code === "plugin-target-unavailable") {
        recordFailure(outcome.pluginId, [outcome.message], outcome.code);
        continue;
      }
      if (
        outcome.status === "unchanged" &&
        updateResult.config.plugins?.installs?.[outcome.pluginId] ===
          repairRecords[outcome.pluginId]
      ) {
        notices.push(outcome.message);
      } else if (outcome.status === "updated" || outcome.status === "unchanged") {
        repairedPluginIds.add(outcome.pluginId);
        failedPlugins.delete(outcome.pluginId);
        changes.push(
          installedPluginMissingRequiredDependencies.has(outcome.pluginId)
            ? `Repaired missing dependencies for installed plugin "${outcome.pluginId}".`
            : driftedPluginIds.has(outcome.pluginId)
              ? `Updated official plugin "${outcome.pluginId}" from ${outcome.currentVersion ?? records[outcome.pluginId]?.version} to ${outcome.nextVersion ?? coreVersion}.`
              : installedPluginIdsWithStaleVersionBoundRuntimePackages.has(outcome.pluginId)
                ? `Refreshed stale configured plugin "${outcome.pluginId}".`
                : installedPluginIdsWithRepairablePackageDiagnostics.has(outcome.pluginId)
                  ? `Repaired broken installed plugin "${outcome.pluginId}".`
                  : `Repaired missing configured plugin "${outcome.pluginId}".`,
        );
      } else if (
        outcome.status === "error" ||
        isClawHubTrustSkippedOutcome(outcome) ||
        (outcome.status === "skipped" &&
          installedPluginMissingRequiredDependencies.has(outcome.pluginId))
      ) {
        recordFailure(outcome.pluginId, [outcome.message], outcome.code);
      }
    }
    // The updater validates the canonical payload before recording an owner
    // migration. Only honor migrations whose canonical target was repaired in
    // this same result; anything else keeps the previous restore behavior.
    const committedOwnerMigrations = resolvePluginInstallOwnerMigrations(updateResult) ?? {};
    for (const [aliasPluginId, canonicalPluginId] of Object.entries(committedOwnerMigrations)) {
      if (repairedPluginIds.has(canonicalPluginId)) {
        retiredDuplicateAliasMigrations.set(aliasPluginId, canonicalPluginId);
      }
    }
    if (repairedPluginIds.size > 0) {
      nextRecords = { ...(updateResult.config.plugins?.installs ?? nextRecords) };
      for (const [pluginId, record] of missingRecordedPlugins) {
        if (!repairedPluginIds.has(pluginId) && !retiredDuplicateAliasMigrations.has(pluginId)) {
          nextRecords[pluginId] = record;
        }
      }
      for (const [aliasPluginId, canonicalPluginId] of retiredDuplicateAliasMigrations) {
        changes.push(
          `Kept retired duplicate "${aliasPluginId}" install record removed; "${canonicalPluginId}" is the canonical plugin id.`,
        );
      }
    }
  }

  for (const candidate of installContext.collectInstallCandidates(nextRecords, deferredPluginIds)) {
    // The updater retired this alias in favor of its canonical plugin; a
    // reinstall here would recreate the duplicate the migration just removed.
    if (retiredDuplicateAliasMigrations.has(candidate.pluginId)) {
      continue;
    }
    const repair = resolveConfiguredPluginCandidateRepair({
      candidate,
      records: nextRecords,
      env,
      context: installContext,
    });
    if (!repair) {
      continue;
    }
    const { shouldReplaceBrokenOfficialInstall, repairReason } = repair;
    const record = nextRecords[candidate.pluginId];
    const removalPath = shouldReplaceBrokenOfficialInstall
      ? resolveSafeBrokenOfficialInstallRemovalPath({
          pluginId: candidate.pluginId,
          candidate,
          record,
          env,
        })
      : null;
    // Capture the old payload before replacement planning yields. Its pathname
    // can be reused before the index commits; cleanup must never adopt that replacement.
    const assertRemovalPath = removalPath ? capturePathRemovalGuard(removalPath) : undefined;
    const removalParent = removalPath ? path.dirname(removalPath) : undefined;
    const assertRemovalParent =
      assertRemovalPath && removalParent ? capturePathRemovalGuard(removalParent) : undefined;
    const removalParentReal =
      assertRemovalParent && removalParent ? realpathSync(removalParent) : undefined;
    const removalParentIdentity = removalParentReal
      ? lstatSync(removalParentReal, { bigint: true })
      : undefined;
    const previousRecords = nextRecords;
    const installed = await installCandidate(
      copyPluginInstallTransactionRequest(params, {
        candidate,
        config: params.cfg,
        timeoutMs: params.timeoutMs,
        workTimeoutMs: params.workTimeoutMs,
        records: nextRecords,
        env,
        updateChannel,
        mode: shouldReplaceBrokenOfficialInstall ? "update" : "install",
        repairReason,
        ...(params.onCapabilityConsent ? { onCapabilityConsent: params.onCapabilityConsent } : {}),
        beforePersistentEffect: params.beforePersistentEffect,
      }),
    );
    if (shouldReplaceBrokenOfficialInstall) {
      const installedRecord = installed.records[candidate.pluginId];
      if (
        installed.records !== previousRecords &&
        removalPath &&
        assertRemovalPath &&
        removalParent &&
        assertRemovalParent &&
        removalParentReal &&
        removalParentIdentity &&
        (!installedRecord?.installPath ||
          !installPathsEqual(resolveUserPath(installedRecord.installPath, env), removalPath))
      ) {
        const assertRetirementOwned = retainMutationAuthority(() => {
          assertCurrent();
          // Operators may link the extensions root. Keep both that alias and
          // its canonical directory pinned so retirement cannot adopt a replacement.
          assertRemovalParent();
          if (realpathSync(removalParent) !== removalParentReal) {
            throw new FsSafeError("path-mismatch", "plugin retirement parent changed");
          }
          assertDirectoryIdentitySync(removalParentReal, {
            dev: removalParentIdentity.dev,
            ino: removalParentIdentity.ino,
            realPath: removalParentReal,
          });
          assertRemovalPath();
        });
        // The old path is outside the replacement transaction. Retire it only
        // after the index commits, so a failed write can roll back to the old payload.
        retainPluginInstallTransaction(
          params,
          attachPluginInstallTransaction(
            {},
            {
              commit: async () => {
                await params.beforePersistentEffect?.();
                // Planning may yield; authority refusal must not become a cleanup warning.
                assertRetirementOwned();
                try {
                  await removePathWithinRoot({
                    rootDir: removalParentReal,
                    relativePath: path.basename(removalPath),
                    recursive: true,
                    force: true,
                    symlinks: "unlink",
                    assertBeforeMutation: assertRetirementOwned,
                  });
                } catch (error) {
                  assertRetirementOwned();
                  if (!isRemovalIoError(error)) {
                    throw error;
                  }
                  warn(
                    `Failed to remove broken installed plugin "${candidate.pluginId}" at ${removalPath}: ${String(error)}`,
                  );
                }
              },
              rollback: async () => {},
            },
          ),
        );
      }
    }
    nextRecords = installed.records;
    changes.push(...installed.changes);
    notices.push(...installed.notices);
    if (
      !installed.failedPluginId &&
      installed.records !== previousRecords &&
      installed.records[candidate.pluginId]
    ) {
      repairedPluginIds.add(candidate.pluginId);
      failedPlugins.delete(candidate.pluginId);
    }
    const sourceCheckoutDir = sourceCheckoutReplacements.get(candidate.pluginId);
    if (installed.failedPluginId && sourceCheckoutDir) {
      recordFailure(
        installed.failedPluginId,
        [
          ...installed.warnings,
          `Plugin "${candidate.pluginId}" still uses the OpenClaw source-checkout copy at ${sourceCheckoutDir}. Run ${formatCliCommand(`openclaw plugins install ${candidate.npmSpec ?? candidate.clawhubSpec} --force`, env)} to replace it.`,
        ],
        installed.code,
      );
    } else if (installed.failedPluginId) {
      recordFailure(installed.failedPluginId, installed.warnings, installed.code);
    } else {
      for (const message of installed.warnings) {
        warn(message);
      }
    }
  }

  // An explicit baseline may include earlier unpersisted sync/npm changes;
  // ordinary Doctor commits it even when repair made no further changes. An
  // explicit updater request publishes its matching record/config plan through the outer owner.
  if (
    resolvePluginInstallTransactionRequest(params)?.cohort?.deferRecordPublication !== true &&
    (nextRecords !== persistedRecords || params.baselineRecords)
  ) {
    const persistedIndexOptions = { config: params.cfg, env, filePath: lease.databasePath, lease };
    if (params.beforePersistentEffect) {
      const persistedIndex = await readPersistedInstalledPluginIndex(persistedIndexOptions);
      // Republishing an unchanged baseline preserves the index contract without
      // starting a protected update or stopping a healthy Gateway.
      if (
        !persistedIndex ||
        hashStableJson(nextRecords) !== hashStableJson(persistedIndex.installRecords) ||
        persistedIndex.policyHash !== resolveInstalledPluginIndexPolicyHash(params.cfg, env)
      ) {
        await params.beforePersistentEffect();
      }
    }
    await lease.assertOwned();
    await writePersistedInstalledPluginIndexInstallRecordsWithLease(
      nextRecords,
      persistedIndexOptions,
    );
  }
  const pluginInventoryChanged = nextRecords !== persistedRecords || repairedPluginIds.size > 0;
  if ([...driftedPluginIds].some((pluginId) => repairedPluginIds.has(pluginId))) {
    changes.push(
      `If the Gateway is not restarted by Doctor, run ${formatCliCommand("openclaw gateway restart", env)} to load the updated plugins.`,
    );
  }
  const outcomes = [
    ...sourceOutcomes,
    ...[...failedPlugins.values()].filter((outcome) => outcome !== undefined),
  ];
  return {
    changes,
    warnings,
    ...(outcomes.length > 0 ? { outcomes } : {}),
    ...(notices.length > 0 ? { notices } : {}),
    ...(deferredRepairDetails.length > 0 ? { deferredRepairDetails } : {}),
    ...(repairedPluginIds.size > 0
      ? {
          repairedPluginIds: [...repairedPluginIds].toSorted((left, right) =>
            left.localeCompare(right),
          ),
        }
      : {}),
    ...(pluginInventoryChanged ? { pluginInventoryChanged: true as const } : {}),
    ...(failedPlugins.size > 0
      ? {
          failedPluginIds: [...failedPlugins.keys()].toSorted((left, right) =>
            left.localeCompare(right),
          ),
        }
      : {}),
    records: nextRecords,
  };
}
