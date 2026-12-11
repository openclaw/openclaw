// Gateway startup owns admission; each store's existing migration owner writes in place.
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  hasPendingSharedAuthCleanup,
  inspectSharedAuthLegacySourceFile,
} from "../agents/auth-profiles/shared-store-bootstrap.js";
import { measureGatewayBootstrapStep } from "../cli/startup-trace.js";
import { normalizeHeartbeatRepairSource } from "../commands/doctor-automatic-heartbeat-repair.js";
import { projectPendingHeartbeatRetirement } from "../commands/doctor-heartbeat-legacy.js";
import { retireHeartbeatWithDoctor } from "../commands/doctor-heartbeat-retirement.js";
import {
  backupDoctorMigrationDatabases,
  captureFreshDoctorMigrationTables,
} from "../commands/doctor-migration-backup.js";
import {
  planDoctorStartupMigrations,
  type DoctorStartupMigration,
} from "../commands/doctor-startup-migrations.js";
import {
  planLegacyConfigWithPluginContracts,
  repairLegacyConfigForUpdateChannel,
  type LegacyConfigUpdatePlan,
} from "../commands/doctor/legacy-config-repair.js";
import {
  commitAutomaticConfigRepair,
  planAutomaticConfigRepair,
  type AutomaticConfigRepairPlan,
} from "../commands/doctor/shared/automatic-config-repair.js";
import { createConfigIO, readConfigSnapshotBeforeEngineSelection } from "../config/io.factory.js";
import {
  configRepairMountRefusal,
  replaceConfigFile,
  resolveConfigIncludeWriteBoundary,
} from "../config/mutate.js";
import { resolveIsConfigReadOnly, resolveStateDir } from "../config/paths.js";
import { shouldWarnOnTouchedVersion } from "../config/version.js";
import { resolveDatabaseEngineSelection } from "../infra/database-engine/config.js";
import { withDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { formatErrorMessage } from "../infra/errors.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import {
  formatSchemaMigrationFailure,
  SCHEMA_RECOVERY,
} from "../infra/schema-migration-diagnostics.js";
import { sqliteErrorCode } from "../infra/sqlite-error-diagnostics.js";
import { runSqliteIntegrityOperationSync } from "../infra/sqlite-integrity.js";
import {
  autoMigrateLegacyState,
  detectLegacyStateMigrations,
} from "../infra/state-migrations.doctor.js";
import {
  logStateMigrationResult,
  throwIfDoctorStateMigrationRefused,
} from "../infra/state-migrations.messages.js";
import type { LegacyStateDetection } from "../infra/state-migrations.types.js";
import {
  recordDoctorMigrationFullBackup,
  runWithDoctorMigrationBackup,
} from "../infra/update-doctor-migration-attribution.js";
import { readPluginDoctorContracts } from "../plugins/doctor-contract-registry.js";
import { prepareLegacySessionSurfaces } from "../plugins/legacy-session-surfaces.js";
import { preflightPostgresUpgrade } from "../snapshot/database-backup.js";
import { resolveRuntimeServiceBuildId, resolveRuntimeServiceCommit, VERSION } from "../version.js";
import { withArtifactPreservingStateReads } from "./artifact-preserving-state-reads.js";
import { writeConfigMachineStateAsync } from "./config-machine-state-async.js";
import { readConfigMachineState } from "./config-machine-state.js";
import { openAgentEngineStore } from "./openclaw-agent-db-engine.js";
import { withAgentDatabaseMaintenanceLease } from "./openclaw-agent-db-maintenance-lease.js";
import { ensureOpenClawAgentDatabaseSchemaSteps } from "./openclaw-agent-db-schema.js";
import { closeOpenClawStateDatabaseAsync } from "./openclaw-state-db-cache.js";
import { CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION } from "./openclaw-state-db-contract.js";
import {
  openOpenClawStateDatabaseForDoctor,
  prepareOpenClawStateDatabaseSchema,
} from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import { admitOpenClawMaintenanceLiveAuthorityReads } from "./openclaw-state-maintenance-context.js";
import {
  discoverDatabases,
  expectedVersion,
  floorRaisingDatabases,
  hasLegacyStateSources,
  isUpgradeRestorePath,
  outdatedDatabases,
  planStateUpgradeRecovery,
  type DatabaseTarget,
} from "./state-upgrade-databases.js";
import {
  beginStateUpgradeRestore,
  pruneGenerations,
  publishStateUpgradeRestore,
  type StateUpgradeRecoveryCleanup,
  type StateUpgradeRestore,
} from "./state-upgrade-restore.js";

export type StateUpgradeResult =
  | { status: "current" | "upgraded" }
  | { status: "refused"; reason: string };

const CONVERGED_BUILD_KEY = "state.upgrade.convergedBuild";

export function measureStateUpgradeStep<T, Args extends unknown[]>(
  name: string,
  run: (...args: Args) => T | Promise<T>,
  ...args: Args
): Promise<T> {
  return measureGatewayBootstrapStep(`cli.bootstrap.state-upgrade.${name}`, () => run(...args));
}

/** The caller retains exclusive state ownership through migration and native close. */
export async function upgradeStateDirectory(params: {
  env: NodeJS.ProcessEnv;
  log: { info: (message: string) => void; warn: (message: string) => void };
  deferRecoveryCleanup?: (cleanup: StateUpgradeRecoveryCleanup) => boolean;
}): Promise<StateUpgradeResult> {
  const { env, log } = params;
  const stateDir = path.resolve(resolveStateDir(env));
  if (!fs.existsSync(stateDir)) {
    return { status: "current" };
  }
  const { configIO, snapshot, writeOptions } = await measureStateUpgradeStep(
    "config-read",
    async () => {
      const selectedSnapshot = await readConfigSnapshotBeforeEngineSelection(env);
      const io = createConfigIO({
        env,
        configPath: selectedSnapshot.path,
        observe: false,
        pluginValidation: "core-only",
      });
      return { configIO: io, ...(await io.readConfigFileSnapshotForWrite()) };
    },
  );
  const heartbeatSource = normalizeHeartbeatRepairSource(snapshot);
  const projectedHeartbeat = projectPendingHeartbeatRetirement(heartbeatSource.sourceConfig);
  const heartbeatMigration = projectedHeartbeat
    ? {
        config: projectedHeartbeat,
        changes: heartbeatSource.changes,
        pendingStateMigration: true as const,
      }
    : undefined;
  let heartbeatRestore: StateUpgradeRestore | undefined;
  if (heartbeatMigration) {
    try {
      heartbeatRestore = await measureStateUpgradeStep(
        "recovery-read",
        beginStateUpgradeRestore,
        env,
      );
    } catch (error) {
      return { status: "refused", reason: formatErrorMessage(error) };
    }
  }
  const initialSelection = await resolveDatabaseEngineSelection(snapshot.config, env);
  const inventory = await measureStateUpgradeStep("database-inventory", () =>
    withDatabaseEngineSelection(initialSelection, () =>
      discoverDatabases(stateDir, snapshot.config, env, {
        retireLegacyHeartbeat: heartbeatRestore !== undefined,
        heartbeatSourceConfig: heartbeatSource.sourceConfig,
      }),
    ),
  );
  const buildId = resolveRuntimeServiceBuildId() ?? resolveRuntimeServiceCommit();
  let convergenceClean = true;
  const warnMigration = (id: string, error: unknown) => {
    convergenceClean = false;
    log.warn(`${id}: ${formatErrorMessage(error)} Run openclaw doctor --fix. Startup will retry.`);
  };
  // This exact-build receipt is independent of update verification and cannot
  // treat a missing build ID as a match. Invalid config keeps its existing path.
  let convergedBuild: string | undefined;
  if (snapshot.valid && buildId) {
    try {
      convergedBuild = await measureStateUpgradeStep("receipt-read", () =>
        withDatabaseEngineSelection(initialSelection, () =>
          readConfigMachineState<string>(CONVERGED_BUILD_KEY, { env }),
        ),
      );
    } catch {
      // The ordinary schema/integrity admission below still owns refusal.
    }
  }
  const convergenceNeeded = !buildId || convergedBuild !== buildId;
  let configRepair: AutomaticConfigRepairPlan | null = null;
  if (convergenceNeeded || !snapshot.valid || heartbeatMigration) {
    try {
      configRepair = await measureStateUpgradeStep("config-plan", () =>
        planAutomaticConfigRepair(snapshot, heartbeatMigration, env, inventory),
      );
    } catch (error) {
      if (!snapshot.valid) {
        throw error;
      }
      warnMigration("config migration", error);
    }
  }
  // Stateful retirement remains with the automatic Doctor owner; include-only
  // repairs use the existing update-channel planner and its captured identities.
  let includeRepair: LegacyConfigUpdatePlan | undefined;
  if (
    (convergenceNeeded || !snapshot.valid) &&
    !configRepair &&
    !heartbeatMigration &&
    snapshot.includedPaths?.length
  ) {
    try {
      const plan = await measureStateUpgradeStep("included-config-plan", () =>
        withArtifactPreservingStateReads(async () =>
          planLegacyConfigWithPluginContracts(
            await readPluginDoctorContracts({
              config: snapshot.sourceConfig,
              env,
              surface: "configRepair",
            }),
            snapshot,
            writeOptions,
          ),
        ),
      );
      includeRepair = plan?.changes.length ? plan : undefined;
    } catch (error) {
      if (!snapshot.valid) {
        throw error;
      }
      warnMigration("included config migration", error);
    }
  }
  if (configRepair) {
    const warnings = configRepair.snapshot.warnings.filter(
      (warning) =>
        !snapshot.warnings.some(
          (existing) => existing.path === warning.path && existing.message === warning.message,
        ),
    );
    if (warnings.length > 0) {
      for (const warning of warnings) {
        log.warn(`config migration: ${warning.message} Run openclaw doctor --fix.`);
      }
    }
  }
  const includeBoundary = includeRepair
    ? resolveConfigIncludeWriteBoundary({ snapshot, nextConfig: includeRepair.nextConfig })
    : null;
  const includeTarget = includeBoundary
    ? writeOptions.includeFileTargetsForWrite?.[includeBoundary.includePath]
    : undefined;
  let configWritePending =
    configRepair !== null && !isDeepStrictEqual(configRepair.config, snapshot.sourceConfig);
  if (snapshot.valid && (configWritePending || includeRepair)) {
    try {
      const readOnly = resolveIsConfigReadOnly(env);
      if (readOnly || configRepairMountRefusal(snapshot.path, includeTarget)) {
        log.warn(
          `config migration: The valid config is ${readOnly ? "read-only" : "a single-file mount"}; its write was skipped. Pending changes: ${(configRepair?.changes ?? includeRepair?.changes ?? []).join("; ")} Run openclaw doctor --fix after making it writable.`,
        );
        configRepair = null;
        includeRepair = undefined;
        configWritePending = false;
      }
    } catch (error) {
      warnMigration("config migration", error);
      configRepair = null;
      includeRepair = undefined;
      configWritePending = false;
    }
  }
  if (snapshot.exists && !snapshot.valid && !configRepair && !includeRepair) {
    return {
      status: "refused",
      reason: `The config is invalid (${snapshot.issues
        .slice(0, 3)
        .map((issue) => `${issue.path}: ${issue.message}`)
        .join("; ")}). Run openclaw config validate before retrying the update.`,
    };
  }
  const config = configRepair?.config ?? includeRepair?.config ?? snapshot.config;
  const mandatoryConfig = snapshot.valid ? snapshot.config : config;
  const selection = await resolveDatabaseEngineSelection(config, env);
  const result = await withDatabaseEngineSelection(
    selection,
    async (): Promise<StateUpgradeResult> => {
      const outdated = outdatedDatabases(inventory.targets);
      let dataMigrations: readonly DoctorStartupMigration[] = [];
      let dataPlanningFailed = false;
      if (convergenceNeeded || heartbeatMigration) {
        try {
          dataMigrations = await measureStateUpgradeStep("automation-plan", () =>
            withArtifactPreservingStateReads(() =>
              planDoctorStartupMigrations({ cfg: config, env }),
            ),
          );
        } catch (error) {
          dataPlanningFailed = true;
          if (outdated.length === 0) {
            warnMigration("automation migration planning", error);
          }
        }
      }
      const hasDataWork = dataMigrations.some((owner) => owner.pending !== "none");
      let upgraded = outdated.length > 0;
      let legacySources = false;
      let bestEffortOnly = false;
      let restore: StateUpgradeRestore | undefined;
      try {
        restore = heartbeatMigration
          ? heartbeatRestore
          : await measureStateUpgradeStep("recovery-read", beginStateUpgradeRestore, env);
        const futureConfig = Boolean(
          restore &&
          snapshot.valid &&
          shouldWarnOnTouchedVersion(VERSION, snapshot.sourceConfig.meta?.lastTouchedVersion),
        );
        const restampConfig =
          futureConfig && !configWritePending && !includeRepair && !heartbeatMigration;
        // Discovery used the original snapshot. A repaired mandatory config needs its own scan.
        legacySources =
          mandatoryConfig === snapshot.config && inventory.legacySources !== undefined
            ? inventory.legacySources
            : await measureStateUpgradeStep("legacy-sources", () =>
                hasLegacyStateSources(stateDir, mandatoryConfig, env, inventory),
              );
        const trialHeartbeatRetirement = Boolean(restore && heartbeatMigration && configRepair);
        bestEffortOnly =
          outdated.length === 0 &&
          snapshot.valid &&
          !legacySources &&
          !futureConfig &&
          !trialHeartbeatRetirement;
        // Additive-only schema work has no historical content repair to run.
        // Reader-floor upgrades retain the full Doctor detector after convergence.
        const skipMigration =
          outdated.length === 0 &&
          !configRepair &&
          !includeRepair &&
          !restampConfig &&
          !legacySources &&
          !hasDataWork &&
          (!convergenceNeeded ||
            !inventory.targets.some((target) => target.kind === "state" && target.version > 0));
        if (((configRepair || includeRepair) && !snapshot.valid) || restampConfig) {
          const reason = configRepairMountRefusal(snapshot.path, includeTarget);
          if (reason) {
            return { status: "refused", reason };
          }
        }
        let protectedTargets = floorRaisingDatabases(inventory.targets);
        if (restore && !skipMigration) {
          if (includeRepair && includeTarget && !isUpgradeRestorePath(stateDir, includeTarget)) {
            const reason = `The release trial cannot restore changed included config ${includeTarget}. Run openclaw doctor --fix before retrying the update. Nothing live was changed.`;
            if (bestEffortOnly) {
              warnMigration("included config migration", reason);
              return { status: "current" };
            }
            return { status: "refused", reason };
          }
          const recovery = planStateUpgradeRecovery(inventory, stateDir, config, {
            retireLegacyHeartbeat: trialHeartbeatRetirement,
          });
          if (recovery.refusal) {
            if (bestEffortOnly) {
              warnMigration("startup migration", recovery.refusal);
              return { status: "current" };
            }
            return { status: "refused", reason: recovery.refusal };
          }
          protectedTargets = recovery.protectedTargets;
        }
        if (!skipMigration) {
          await closeOpenClawStateDatabaseAsync();
        }
        const restoreTargets = skipMigration
          ? []
          : [
              ...protectedTargets,
              ...dataMigrations.flatMap((owner) => owner.fileTargets ?? []),
              ...(configWritePending || includeRepair || restampConfig
                ? [{ path: snapshot.path, engine: "file" as const }]
                : []),
              ...(includeRepair && includeTarget
                ? [{ path: includeTarget, engine: "file" as const }]
                : []),
            ];
        const defer =
          outdated.length === 0 && (!restore || restoreTargets.length === 0)
            ? params.deferRecoveryCleanup
            : undefined;
        // A previous serving process may have stopped before its deferred unlink.
        // Reclaim space inline only on the existing maintenance path.
        if (!skipMigration || defer) {
          await measureStateUpgradeStep(
            "recovery-prune",
            pruneGenerations,
            stateDir,
            restore?.generation ?? buildId ?? VERSION,
            () => [
              ...readPinnedVersions(path.join(stateDir, "state", "openclaw.sqlite")),
              ...(restore?.existing?.files.flatMap(({ preimage }) =>
                preimage ? [preimage] : [],
              ) ?? []),
            ],
            new Set([
              ...inventory.targets.map((target) => target.path),
              snapshot.path,
              ...(restore?.existing?.files.map((file) => file.live) ?? []),
            ]),
            {
              config,
              activeAnchors: inventory.targets
                .filter((target) => target.engine === "postgres")
                .map((target) => target.path),
              warn: log.warn,
              defer,
              deferOnly: skipMigration,
            },
          );
        }
        if (restore && !skipMigration) {
          const postgres = protectedTargets.filter((target) => target.engine === "postgres");
          if (postgres.length > 0) {
            await preflightPostgresUpgrade(
              postgres.map((target) => target.path),
              config,
            );
          }
        }
        const completeRestore = await measureStateUpgradeStep(
          "recovery-publish",
          publishStateUpgradeRestore,
          restore,
          { targets: restoreTargets, config },
        );
        if (skipMigration) {
          completeRestore?.();
          return { status: "current" };
        }
        const migrationResult = await runWithDoctorMigrationBackup(
          captureFreshDoctorMigrationTables,
          async (): Promise<StateUpgradeResult> => {
            for (const file of restore?.existing?.files ?? []) {
              if (file.preimage !== null) {
                recordDoctorMigrationFullBackup(file.live, { path: file.preimage });
              }
            }
            // Outside a launcher trial, the same Doctor owner backs up this one
            // credential-bearing database before the cutover can retire its rows.
            const credentialMigrations = outdated.filter(
              (target) =>
                target.kind === "state" &&
                target.engine === "sqlite" &&
                target.version < CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION,
            );
            if (!restore && credentialMigrations.length > 0) {
              const paths = credentialMigrations.map((target) => target.path);
              const backup = await backupDoctorMigrationDatabases({
                env,
                databasePaths: paths,
                pendingDatabasePaths: paths,
                pendingMigrations: credentialMigrations.map((target) => ({
                  kind: target.kind,
                  path: target.path,
                  foundVersion: target.version,
                  supportedVersion: expectedVersion(target),
                })),
              });
              logStateMigrationResult(backup, log);
              if (backup.warnings.length > 0) {
                throw new Error(backup.warnings.join("\n"));
              }
            }
            try {
              for (const target of outdated.filter((entry) => entry.kind === "state")) {
                if (target.engine === "sqlite") {
                  const prepared = await prepareOpenClawStateDatabaseSchema(
                    { path: target.path, env },
                    "doctor-preparation",
                  );
                  logStateMigrationResult(prepared, log);
                  if (prepared.warnings.length > 0) {
                    throw new Error(prepared.warnings.join("\n"));
                  }
                }
                await openOpenClawStateDatabaseForDoctor({
                  path: target.path,
                  env,
                  ...(target.version < CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION
                    ? { clientCredentialMigrationFromVersion: target.version }
                    : {}),
                });
                log.info(`Migrated ${target.path} in place from schema ${target.version}.`);
              }
              const agents = outdated.filter((target) => target.kind === "agent");
              if (agents.length > 0) {
                await withAgentDatabaseMaintenanceLease(
                  { env, processBound: true, schemaPolicy: "existing" },
                  async (lease) => {
                    for (const target of agents) {
                      lease.assertOwned();
                      try {
                        using database = openNodeSqliteDatabase(target.path);
                        if (target.engine === "postgres") {
                          const engine = openAgentEngineStore(
                            database,
                            target.agentId!,
                            target.path,
                            true,
                          );
                          if (engine !== database) {
                            engine.close();
                          }
                        } else {
                          runSqliteIntegrityOperationSync(
                            ensureOpenClawAgentDatabaseSchemaSteps(database, {
                              agentId: target.agentId!,
                              path: target.path,
                              env,
                              register: true,
                              versionMigrationOnly: true,
                              onMigrationWarning: (warning) => log.warn(warning),
                            }),
                          );
                        }
                      } catch (error) {
                        if (sqliteErrorCode(error) === undefined) {
                          throw error;
                        }
                        throw new Error(
                          `${formatSchemaMigrationFailure("Failed migrating agent database schema", target.path, error)} ${SCHEMA_RECOVERY}`,
                          { cause: error },
                        );
                      }
                      log.info(`Migrated ${target.path} in place from schema ${target.version}.`);
                    }
                  },
                );
              }
              // The recovery image and credential backup are published; later readers use the live source.
              admitOpenClawMaintenanceLiveAuthorityReads(resolveOpenClawStateSqlitePath(env));
              if (
                protectedTargets.length > 0 ||
                (!snapshot.valid && (configRepair || includeRepair)) ||
                heartbeatMigration ||
                legacySources
              ) {
                const legacySessionSurfaces = await measureStateUpgradeStep(
                  "legacy-session-surfaces",
                  prepareLegacySessionSurfaces,
                  {
                    config: mandatoryConfig,
                    env,
                  },
                );
                const legacyState = await measureStateUpgradeStep(
                  "legacy-plan",
                  detectLegacyStateMigrations,
                  {
                    cfg: mandatoryConfig,
                    env,
                    doctorOnlyStateMigrations: true,
                    legacySessionSurfaces,
                  },
                );
                const legacyWork = hasRealLegacyWork(legacyState, env, inventory.targets);
                upgraded ||= legacyWork;
                // File imports retain their existing Doctor owner, not a subprocess or copy.
                if (legacyWork) {
                  const legacy = await measureStateUpgradeStep(
                    "legacy-apply",
                    autoMigrateLegacyState,
                    {
                      reuseCleanCloseIntegrity: true,
                      cfg: mandatoryConfig,
                      env,
                      doctorOnlyStateMigrations: true,
                      configIncludedPaths: snapshot.includedPaths,
                      legacySessionSurfaces,
                    },
                  );
                  logStateMigrationResult(legacy, log);
                  throwIfDoctorStateMigrationRefused(legacy.stepReceipts);
                  const { noteSessionTranscriptHealth } =
                    await import("../commands/doctor-session-transcripts.js");
                  await measureStateUpgradeStep("transcripts-apply", noteSessionTranscriptHealth, {
                    cfg: mandatoryConfig,
                    env,
                    shouldRepair: true,
                    ...(legacy.postSessionPluginMigration
                      ? { postSessionPluginMigration: legacy.postSessionPluginMigration }
                      : {}),
                    postSessionPluginMigrationPlanBound: true,
                    onStepReceipt: (receipt) => throwIfDoctorStateMigrationRefused([receipt]),
                    onWarnings: (warnings) => {
                      for (const warning of warnings) {
                        log.warn(warning);
                      }
                    },
                  });
                }
              }
            } finally {
              await closeOpenClawStateDatabaseAsync();
            }
            if (restampConfig) {
              await replaceConfigFile({
                sourceConfig: snapshot.sourceConfig,
                snapshot,
                io: configIO,
                afterWrite: { mode: "none", reason: "automatic migration" },
                writeOptions: {
                  ...writeOptions,
                  lastTouchedVersionOverride: VERSION,
                  skipOutputLogs: true,
                  skipRuntimeSnapshotRefresh: true,
                },
              });
              upgraded = true;
            }
            let migrationName = "config migration";
            const applyConfigRepairs = async () => {
              migrationName = "config migration";
              if (configRepair && (configWritePending || heartbeatMigration)) {
                let assertRetainedScratchSource: (() => void) | undefined;
                await commitAutomaticConfigRepair(
                  configRepair,
                  snapshot,
                  heartbeatMigration
                    ? async (current) => {
                        const source = normalizeHeartbeatRepairSource(current);
                        const retired = await retireHeartbeatWithDoctor(
                          source.sourceConfig,
                          env,
                          (warnings) => log.warn(warnings.join("\n")),
                          {
                            releaseTrial: trialHeartbeatRetirement,
                            onAssertRetainedScratchSource(assertCurrent) {
                              assertRetainedScratchSource = assertCurrent;
                            },
                          },
                        );
                        if (!isDeepStrictEqual(retired, heartbeatMigration.config)) {
                          throw new Error(
                            "Heartbeat migration changed after validation; config was retained.",
                          );
                        }
                      }
                    : undefined,
                  trialHeartbeatRetirement ? () => assertRetainedScratchSource?.() : undefined,
                );
                log.info(`Migrated config: ${configRepair.changes.join("; ")}`);
                upgraded ||= configWritePending;
              }
              if (includeRepair) {
                migrationName = "included config migration";
                const repaired = await repairLegacyConfigForUpdateChannel({
                  configSnapshot: snapshot,
                  plan: includeRepair,
                  jsonMode: true,
                });
                upgraded ||= repaired.repaired;
                for (const warning of repaired.warnings ?? []) {
                  log.warn(warning);
                }
              }
            };
            // Invalid config and a trial's writer reconciliation must finish before startup.
            const repairBeforeLiveReads = !snapshot.valid || futureConfig;
            if (repairBeforeLiveReads) {
              await measureStateUpgradeStep("config-apply", applyConfigRepairs);
            }
            if (upgraded || heartbeatMigration || dataPlanningFailed) {
              try {
                dataMigrations = await measureStateUpgradeStep("automation-plan", () =>
                  planDoctorStartupMigrations({ cfg: config, env }),
                );
              } catch (error) {
                warnMigration("automation migration planning", error);
              }
            }
            if (!repairBeforeLiveReads && trialHeartbeatRetirement) {
              // A failed heartbeat cutover must refuse the trial so the launcher restores its state.
              await measureStateUpgradeStep("config-apply", applyConfigRepairs);
            }
            try {
              if (!repairBeforeLiveReads && !trialHeartbeatRetirement) {
                await measureStateUpgradeStep("config-apply", applyConfigRepairs);
              }
              for (const owner of dataMigrations) {
                if (owner.pending === "none") {
                  continue;
                }
                migrationName = owner.id;
                if (owner.pending === "undecidable") {
                  log.warn(`${owner.id}: migration needs your choice. Run openclaw doctor.`);
                  continue;
                }
                const migrated = await measureStateUpgradeStep("automation-apply", owner.apply);
                logStateMigrationResult(migrated, log);
                upgraded ||= migrated.changes.length > 0;
              }
            } catch (error) {
              warnMigration(migrationName, error);
              log.warn(
                "Startup convergence stopped; earlier migration changes remain committed. The next start will retry.",
              );
            } finally {
              await closeOpenClawStateDatabaseAsync();
            }
            completeRestore?.();
            // A trial can restore config or another store without restoring this record.
            if (
              convergenceNeeded &&
              convergenceClean &&
              !restore &&
              buildId &&
              inventory.targets.some((target) => target.kind === "state" && target.version > 0)
            ) {
              try {
                await measureStateUpgradeStep("receipt-write", () =>
                  writeConfigMachineStateAsync(CONVERGED_BUILD_KEY, buildId, { env }),
                );
              } catch (error) {
                warnMigration("converged build record", error);
              } finally {
                await closeOpenClawStateDatabaseAsync();
              }
            }
            return { status: upgraded ? "upgraded" : "current" };
          },
        );
        return migrationResult;
      } catch (error) {
        if (bestEffortOnly) {
          warnMigration("startup migration", error);
          return { status: upgraded ? "upgraded" : "current" };
        }
        return { status: "refused", reason: formatErrorMessage(error) };
      }
    },
  );
  return result;
}

/** Pins written by released generic rebuilds remain an operator recovery contract. */
function readPinnedVersions(statePath: string): Set<string> {
  try {
    using db = openNodeSqliteDatabase(statePath, { readOnly: true });
    return new Set(
      (
        db
          .prepare("SELECT event_key FROM diagnostic_events WHERE scope = ?")
          // SAFETY: the statement fixes the column names and types of each row.
          .all("upgrade.pin") as Array<{ event_key: string }>
      ).map((row) => row.event_key),
    );
  } catch {
    return new Set();
  }
}

/** Never claim earlier committed database steps were undone after an I/O failure. */
export function explainMachineFailure(error: unknown, stateDir: string): unknown {
  // SAFETY: node:fs and node:sqlite report optional code/message fields on errors.
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  // SAFETY: only the optional Error message is read.
  const message = (error as Error | undefined)?.message ?? "";
  return code === "ENOSPC" ||
    code === "EIO" ||
    code === "EDQUOT" ||
    code === "EROFS" ||
    /SQLITE_FULL|database or disk is full|disk I\/O error/iu.test(message)
    ? new Error(
        `State migration to ${resolveRuntimeServiceBuildId() ?? VERSION} stopped: ${message}. Free disk space, keep the recovery files in ${stateDir}, and start the Gateway again.`,
        { cause: error },
      )
    : error;
}

/** Fresh auth ownership is Doctor bootstrap, not a legacy payload to import at boot. */
function hasRealLegacyWork(
  detected: LegacyStateDetection,
  env: NodeJS.ProcessEnv,
  targets: readonly DatabaseTarget[],
): boolean {
  for (const [kind, source] of Object.entries(detected)) {
    if (
      kind !== "sharedAuthStore" &&
      (kind !== "stateSchema" ||
        targets.some((target) => target.kind === "state" && target.version > 0)) &&
      source !== null &&
      typeof source === "object" &&
      "hasLegacy" in source &&
      source.hasLegacy
    ) {
      return true;
    }
  }
  if (detected.worktrees.pathRewrites.length > 0 || detected.deviceIdentity.hasInvalidCanonical) {
    return true;
  }
  const auth = detected.sharedAuthStore;
  if (!auth.hasLegacy) {
    return false;
  }
  if (auth.held || auth.conflictingSourcePath) {
    return true;
  }
  const file = inspectSharedAuthLegacySourceFile(auth.sourcePath);
  return (
    (file.status === "present" && file.size > 0) ||
    hasPendingSharedAuthCleanup(env, auth.sourcePath, { artifactPreservingReadOnly: true })
  );
}
