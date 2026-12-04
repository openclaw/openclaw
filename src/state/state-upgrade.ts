// Gateway startup owns admission; each store's existing migration owner writes in place.
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";
import {
  hasPendingSharedAuthCleanup,
  inspectSharedAuthLegacySourceFile,
} from "../agents/auth-profiles/shared-store-bootstrap.js";
import { normalizeHeartbeatRepairSource } from "../commands/doctor-automatic-heartbeat-repair.js";
import { tryProjectRetiredHeartbeatConfig } from "../commands/doctor-heartbeat-legacy.js";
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
import { resolveConfigIncludeWriteBoundary } from "../config/mutate.js";
import { resolveIsConfigReadOnly, resolveStateDir } from "../config/paths.js";
import { resolveDatabaseEngineSelection } from "../infra/database-engine/config.js";
import { withDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { formatErrorMessage } from "../infra/errors.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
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
import { writeConfigMachineState } from "./config-machine-state-write.js";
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
  stateUpgradeRefusal,
  type DatabaseTarget,
} from "./state-upgrade-databases.js";
import {
  planLegacyYieldRestartUpgrade,
  RELEASED_YIELD_RESTART_UPGRADE_FAILURE_GUIDANCE,
} from "./state-upgrade-restart-yields.js";
import {
  beginStateUpgradeRestore,
  captureStateUpgradeConvergenceRestore,
  pruneGenerations,
  publishStateUpgradeRestore,
  type StateUpgradeRestore,
} from "./state-upgrade-restore.js";

export type StateUpgradeResult =
  | { status: "current" | "upgraded" }
  | { status: "refused"; reason: string };

const CONVERGED_BUILD_KEY = "state.upgrade.convergedBuild";

/** The caller retains exclusive state ownership through migration and native close. */
export async function upgradeStateDirectory(params: {
  env: NodeJS.ProcessEnv;
  log: { info: (message: string) => void; warn: (message: string) => void };
}): Promise<StateUpgradeResult> {
  const { env, log } = params;
  const stateDir = path.resolve(resolveStateDir(env));
  if (!fs.existsSync(stateDir)) {
    return { status: "current" };
  }
  const selectedSnapshot = await readConfigSnapshotBeforeEngineSelection(env);
  const { snapshot, writeOptions } = await createConfigIO({
    env,
    configPath: selectedSnapshot.path,
    observe: false,
    pluginValidation: "core-only",
  }).readConfigFileSnapshotForWrite();
  const initialSelection = await resolveDatabaseEngineSelection(snapshot.config, env);
  const inventory = await withDatabaseEngineSelection(initialSelection, () =>
    discoverDatabases(stateDir, snapshot.config, env),
  );
  const buildId = resolveRuntimeServiceBuildId() ?? resolveRuntimeServiceCommit();
  let convergenceClean = true;
  const warnMigration = (id: string, error: unknown) => {
    convergenceClean = false;
    log.warn(`${id}: ${formatErrorMessage(error)} Run openclaw doctor --fix. Startup will retry.`);
  };
  let releasedYieldMigration: DoctorStartupMigration | undefined;
  try {
    releasedYieldMigration = await planLegacyYieldRestartUpgrade({
      cfg: snapshot.config,
      env,
      inventory,
    });
  } catch (error) {
    warnMigration("released requester-yield migration planning", error);
    log.warn(RELEASED_YIELD_RESTART_UPGRADE_FAILURE_GUIDANCE);
  }
  const planDataMigrations = async (cfg: typeof snapshot.config) => [
    ...(await planDoctorStartupMigrations({ cfg, env })),
    ...(releasedYieldMigration ? [releasedYieldMigration] : []),
  ];
  // This exact-build receipt is independent of update verification and cannot
  // treat a missing build ID as a match. Invalid config keeps its existing path.
  let convergedBuild: string | undefined;
  if (snapshot.valid && buildId) {
    try {
      convergedBuild = withDatabaseEngineSelection(initialSelection, () =>
        readConfigMachineState<string>(CONVERGED_BUILD_KEY, { env }),
      );
    } catch {
      // The ordinary schema/integrity admission below still owns refusal.
    }
  }
  const convergenceNeeded = !buildId || convergedBuild !== buildId;
  const heartbeatSource = normalizeHeartbeatRepairSource(snapshot);
  const projectedHeartbeat = tryProjectRetiredHeartbeatConfig(heartbeatSource.sourceConfig);
  const heartbeatMigration =
    projectedHeartbeat && !isDeepStrictEqual(projectedHeartbeat, heartbeatSource.sourceConfig)
      ? {
          config: projectedHeartbeat,
          changes: heartbeatSource.changes,
          pendingStateMigration: true as const,
        }
      : undefined;
  let configRepair: AutomaticConfigRepairPlan | null = null;
  if (convergenceNeeded || !snapshot.valid || heartbeatMigration) {
    try {
      configRepair = await planAutomaticConfigRepair(snapshot, heartbeatMigration, env, inventory);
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
      const plan = await withArtifactPreservingStateReads(async () =>
        planLegacyConfigWithPluginContracts(
          await readPluginDoctorContracts({
            config: snapshot.sourceConfig,
            env,
            surface: "configRepair",
          }),
          snapshot,
          writeOptions,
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
  const includeTarget =
    includeBoundary && writeOptions.includeFileTargetsForWrite?.[includeBoundary.includePath];
  let configWritePending =
    configRepair !== null && !isDeepStrictEqual(configRepair.config, snapshot.sourceConfig);
  if (snapshot.valid && (configWritePending || includeRepair)) {
    try {
      const readOnly = resolveIsConfigReadOnly(env);
      const rootTarget =
        process.platform === "linux" && !readOnly ? fs.realpathSync(snapshot.path) : undefined;
      const mounted =
        rootTarget !== undefined &&
        fs
          .readFileSync("/proc/self/mountinfo", "utf8")
          .split("\n")
          .some((line) => {
            const target = decodeMountInfoPath(line.split(" ")[4] ?? "");
            return target === rootTarget || target === includeTarget;
          });
      if (readOnly || mounted) {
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
      const protectedTargets = floorRaisingDatabases(inventory.targets);
      let dataMigrations: readonly DoctorStartupMigration[] = [];
      let dataPlanningFailed = false;
      if (convergenceNeeded || heartbeatMigration || releasedYieldMigration) {
        try {
          dataMigrations = await withArtifactPreservingStateReads(() => planDataMigrations(config));
        } catch (error) {
          dataPlanningFailed = true;
          if (outdated.length === 0) {
            warnMigration("automation migration planning", error);
          }
        }
      }
      const pendingDatabasePaths = new Set(
        dataMigrations
          .filter((owner) => owner.pending === "work")
          .flatMap((owner) => owner.databasePaths),
      );
      // Protect the receipt with real migration artifacts, not a metadata-only pass.
      if (convergenceNeeded && buildId && (configWritePending || includeRepair)) {
        pendingDatabasePaths.add(resolveOpenClawStateSqlitePath(env));
      }
      for (const target of inventory.targets) {
        if (
          (heartbeatMigration || pendingDatabasePaths.has(target.path)) &&
          !protectedTargets.some((protectedTarget) => protectedTarget.path === target.path)
        ) {
          protectedTargets.push(target);
        }
      }
      const hasDataWork = dataMigrations.some((owner) => owner.pending !== "none");
      let upgraded = outdated.length > 0;
      let legacySources = false;
      let bestEffortOnly = false;
      let restore: StateUpgradeRestore | undefined;
      try {
        restore = await beginStateUpgradeRestore(env);
        // Discovery used the original snapshot. A repaired mandatory config needs its own scan.
        legacySources =
          mandatoryConfig === snapshot.config && inventory.legacySources !== undefined
            ? inventory.legacySources
            : await hasLegacyStateSources(stateDir, mandatoryConfig, env, inventory.targets);
        if (legacySources || dataPlanningFailed) {
          // A legacy import can create jobs before the data list is refreshed.
          // Preserve its possible credential stores before any owner writes.
          for (const target of inventory.targets) {
            if (!protectedTargets.some((protectedTarget) => protectedTarget.path === target.path)) {
              protectedTargets.push(target);
            }
          }
        }
        bestEffortOnly = outdated.length === 0 && snapshot.valid && !legacySources;
        // Additive-only schema work has no historical content repair to run.
        // Reader-floor upgrades retain the full Doctor detector after convergence.
        if (
          outdated.length === 0 &&
          !configRepair &&
          !includeRepair &&
          !legacySources &&
          !hasDataWork &&
          (!convergenceNeeded ||
            !inventory.targets.some((target) => target.kind === "state" && target.version > 0))
        ) {
          (await publishStateUpgradeRestore(restore, { targets: [], config }))?.();
          return { status: "current" };
        }
        if (process.platform === "linux" && (configRepair || includeRepair) && !snapshot.valid) {
          const rootTarget = fs.realpathSync(snapshot.path);
          if (
            fs
              .readFileSync("/proc/self/mountinfo", "utf8")
              .split("\n")
              .some((line) => {
                const mounted = decodeMountInfoPath(line.split(" ")[4] ?? "");
                return mounted === rootTarget || mounted === includeTarget;
              })
          ) {
            return {
              status: "refused",
              reason:
                "Changed config is a single-file mount and cannot be safely restored. Run openclaw doctor --fix before retrying the update. Nothing live was changed.",
            };
          }
        }
        if (restore) {
          if (includeRepair && includeTarget && !isUpgradeRestorePath(stateDir, includeTarget)) {
            const reason = `The release trial cannot restore changed included config ${includeTarget}. Run openclaw doctor --fix before retrying the update. Nothing live was changed.`;
            if (bestEffortOnly) {
              warnMigration("included config migration", reason);
              return { status: "current" };
            }
            return { status: "refused", reason };
          }
          const refusal = stateUpgradeRefusal(inventory, stateDir);
          if (refusal) {
            if (bestEffortOnly) {
              warnMigration("startup migration", refusal);
              return { status: "current" };
            }
            return { status: "refused", reason: refusal };
          }
        }
        await closeOpenClawStateDatabaseAsync();
        if (restore) {
          const postgres = protectedTargets.filter((target) => target.engine === "postgres");
          if (postgres.length > 0) {
            await preflightPostgresUpgrade(
              postgres.map((target) => target.path),
              config,
            );
          }
        }
        const restoreTargets = () => [
          ...protectedTargets,
          ...dataMigrations.flatMap((owner) => owner.fileTargets ?? []),
          ...(configWritePending || includeRepair
            ? [{ path: snapshot.path, engine: "file" as const }]
            : []),
          ...(includeRepair && includeTarget
            ? [{ path: includeTarget, engine: "file" as const }]
            : []),
        ];
        const publishRestore = () =>
          publishStateUpgradeRestore(restore, { targets: restoreTargets(), config });
        const completeRestore = await publishRestore();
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
                      log.info(`Migrated ${target.path} in place from schema ${target.version}.`);
                    }
                  },
                );
              }
              if (
                floorRaisingDatabases(inventory.targets).length > 0 ||
                (!snapshot.valid && (configRepair || includeRepair)) ||
                heartbeatMigration ||
                legacySources
              ) {
                const legacySessionSurfaces = await prepareLegacySessionSurfaces({
                  config: mandatoryConfig,
                  env,
                });
                const legacyState = await detectLegacyStateMigrations({
                  cfg: mandatoryConfig,
                  env,
                  doctorOnlyStateMigrations: true,
                  legacySessionSurfaces,
                });
                const legacyWork = hasRealLegacyWork(legacyState, env, inventory.targets);
                upgraded ||= legacyWork;
                // File imports retain their existing Doctor owner, not a subprocess or copy.
                if (legacyWork) {
                  const legacy = await autoMigrateLegacyState({
                    reuseCleanCloseIntegrity: true,
                    cfg: mandatoryConfig,
                    env,
                    doctorOnlyStateMigrations: true,
                    configIncludedPaths: snapshot.includedPaths,
                    legacySessionSurfaces,
                  });
                  logStateMigrationResult(legacy, log);
                  throwIfDoctorStateMigrationRefused(legacy.stepReceipts);
                  const { noteSessionTranscriptHealth } =
                    await import("../commands/doctor-session-transcripts.js");
                  await noteSessionTranscriptHealth({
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
            let migrationName = "config migration";
            const applyConfigRepairs = async () => {
              migrationName = "config migration";
              if (configRepair && (configWritePending || heartbeatMigration)) {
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
                        );
                        if (!isDeepStrictEqual(retired, heartbeatMigration.config)) {
                          throw new Error(
                            "Heartbeat migration changed after validation; config was retained.",
                          );
                        }
                      }
                    : undefined,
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
            // Existing invalid-config repair is mandatory, not optional convergence.
            if (!snapshot.valid) {
              await applyConfigRepairs();
            }
            admitOpenClawMaintenanceLiveAuthorityReads(resolveOpenClawStateSqlitePath(env));
            if (upgraded || heartbeatMigration || dataPlanningFailed) {
              try {
                dataMigrations = await planDataMigrations(config);
              } catch (error) {
                warnMigration("automation migration planning", error);
              }
            }
            const beforeConvergence = upgraded;
            let rollback: (() => Promise<void>) | undefined;
            try {
              if (
                convergenceNeeded &&
                ((snapshot.valid && (configWritePending || includeRepair)) ||
                  dataMigrations.some((owner) => owner.pending === "work"))
              ) {
                migrationName = "startup convergence backup";
                await publishRestore();
                rollback = await captureStateUpgradeConvergenceRestore({
                  stateDir,
                  generation: buildId ?? VERSION,
                  targets: restoreTargets(),
                  config,
                });
              }
              if (snapshot.valid) {
                await applyConfigRepairs();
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
                const migrated = await owner.apply();
                logStateMigrationResult(migrated, log);
                upgraded ||= migrated.changes.length > 0;
              }
            } catch (error) {
              if (rollback) {
                try {
                  await rollback();
                } catch (restoreError) {
                  bestEffortOnly = false;
                  return { status: "refused", reason: formatErrorMessage(restoreError) };
                }
              }
              upgraded = beforeConvergence;
              warnMigration(migrationName, error);
              log.warn(
                "Startup convergence was rolled back, including earlier migration changes; the next start will retry.",
              );
            } finally {
              await closeOpenClawStateDatabaseAsync();
            }
            if (restore) {
              await pruneGenerations(
                stateDir,
                restore.generation,
                readPinnedVersions(path.join(stateDir, "state", "openclaw.sqlite")),
                new Set(
                  restore.existing?.files
                    .filter((file) => file.preimage !== null)
                    .map((file) => file.live),
                ),
                {
                  config,
                  activeAnchors: inventory.targets.map((target) => target.path),
                  warn: log.warn,
                },
              );
            }
            completeRestore?.();
            if (
              convergenceNeeded &&
              convergenceClean &&
              buildId &&
              inventory.targets.some((target) => target.kind === "state" && target.version > 0)
            ) {
              try {
                writeConfigMachineState(CONVERGED_BUILD_KEY, buildId, { env });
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
