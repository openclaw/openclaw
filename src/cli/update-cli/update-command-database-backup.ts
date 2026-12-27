import fs from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { resolveStateDir } from "../../config/paths.js";
import { resolveDatabaseFamilyEngines } from "../../infra/database-engine/registry.js";
import { collectErrorGraphCandidates, formatErrorMessage } from "../../infra/errors.js";
import { acquireGatewayLock } from "../../infra/gateway-lock.js";
import { findUnconfirmedStateOwnerError } from "../../infra/gateway-state-owner-errors.js";
import { hasActiveGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import type { PackageUpdateTransaction } from "../../infra/package-update-swap-contract.js";
import { isSqliteLockError } from "../../infra/sqlite-error-diagnostics.js";
import { createSqliteLifecycleAggregateError } from "../../infra/sqlite-lifecycle-errors.js";
import { readUpdateDatabaseGenerationsIsolated } from "../../infra/update-candidate-state.inspection.js";
import { findUpdateCaptureSpaceError } from "../../infra/update-capture-space.js";
import { formatUpdateDatabaseImageSkip } from "../../infra/update-database-backup-space.js";
import {
  createUpdateDatabaseBackup,
  type UpdateDatabaseBackup,
} from "../../infra/update-database-backup.js";
import { restoreUpdateDatabaseBackup } from "../../infra/update-database-restore.js";
import { formatUpdateDatabaseSnapshotReceipt } from "../../infra/update-database-snapshot-receipt.js";
import { UpdatePreMutationError } from "../../infra/update-pre-mutation-error.js";
import { loadPluginCohortRecovery } from "../../infra/update-run-recovery-store.js";
import { reportUpdateStepCompletion } from "../../infra/update-runner-command.js";
import type { UpdateRunResult } from "../../infra/update-runner-types.js";
import type { UpdateStepResult } from "../../infra/update-step-result.js";
import { hasCommandProcessCleanupError } from "../../process/exec-result.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  prepareOpenClawStateDatabaseRemoval,
} from "../../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import type { MutableUpdateExecutionParams } from "./update-command-execution.types.js";
import {
  readUpdateCandidateSource,
  type OwnedManagedUpdateContext,
} from "./update-command-managed-context.js";
import { UpdateCommandRecoveryPendingError } from "./update-command-recovery-error.js";
import type { PreManagedServiceStop } from "./update-command-service.js";

type Progress = MutableUpdateExecutionParams["progress"];

async function acquireUpdateCaptureOwnership(env: NodeJS.ProcessEnv | undefined) {
  let maintenance: Awaited<ReturnType<typeof acquireGatewayLock>> = null;
  let unavailable: string | undefined;
  let unconfirmedOwner = false;
  try {
    if (hasActiveGatewayStateOwner(resolveOpenClawStateSqlitePath(env))) {
      throw new Error("This process still owns a running Gateway");
    }
    maintenance = await acquireGatewayLock({
      env,
      role: "sqlite-maintenance",
      allowInTests: true,
      timeoutMs: 0,
    });
    if (!maintenance) {
      throw new Error("Exclusive state ownership is unavailable");
    }
  } catch (error) {
    unavailable = formatErrorMessage(error);
    unconfirmedOwner = findUnconfirmedStateOwnerError(error) !== undefined;
  }
  return { maintenance, unavailable, unconfirmedOwner };
}

export async function assertUpdatePostgresCaptureOwnership(params: {
  config: Parameters<typeof resolveDatabaseFamilyEngines>[0];
  env: NodeJS.ProcessEnv;
}): Promise<void> {
  if (!Object.values(resolveDatabaseFamilyEngines(params.config)).includes("postgres")) {
    return;
  }
  const { maintenance, unavailable, unconfirmedOwner } = await acquireUpdateCaptureOwnership(
    params.env,
  );
  await maintenance?.release();
  if (unavailable !== undefined) {
    throw new UpdatePreMutationError(
      "database-engine-preflight",
      `Update refused before changing the install: PostgreSQL database backup requires exclusive state ownership (${unavailable}). ${unconfirmedOwner ? "Then" : "Stop the Gateway through its service owner, then"} rerun openclaw update.`,
    );
  }
}

export async function assertUpdatePostgresOwnerReleasable(params: {
  config: Parameters<typeof resolveDatabaseFamilyEngines>[0];
  env: NodeJS.ProcessEnv;
  hasRun: boolean;
  parksBeforeActivation: boolean;
  service: Pick<PreManagedServiceStop, "running" | "serviceUpdateVerdict"> | undefined;
}): Promise<void> {
  const { hasRun, service } = params;
  const stopped =
    service?.running &&
    (service.serviceUpdateVerdict?.kind === "owned" ||
      service.serviceUpdateVerdict?.kind === "unresolved");
  if (!hasRun || params.parksBeforeActivation || stopped) {
    return;
  }
  await assertUpdatePostgresCaptureOwnership({ config: params.config, env: params.env });
}

async function skipUpdateDatabaseImageForSpace(
  error: unknown,
  directory: string | undefined,
  env: NodeJS.ProcessEnv,
  assertCurrent: () => void,
): Promise<{ step: UpdateStepResult; retained: boolean } | undefined> {
  const space = findUpdateCaptureSpaceError(error)?.capacity;
  if (
    !space ||
    collectErrorGraphCandidates(error, (current) => [current.cause]).some(
      (candidate) => candidate instanceof AggregateError,
    )
  ) {
    return undefined;
  }
  let retained = "";
  if (directory) {
    try {
      assertCurrent();
      await fs.rm(directory, { recursive: true, force: true });
    } catch (cleanupError) {
      retained = ` Its scratch files remain at ${directory} (${formatErrorMessage(cleanupError)}).`;
    }
  }
  return {
    retained: retained !== "",
    step: {
      name: "database snapshot",
      command: "snapshot databases before migrations",
      cwd: resolveStateDir(env),
      durationMs: 0,
      exitCode: 0,
      warnings: [
        `${formatUpdateDatabaseImageSkip(
          space.requiredBytes,
          space.availableBytes,
          directory ?? resolveStateDir(env),
        )}${retained} The update continues.`,
      ],
    },
  };
}

export async function captureUpdateDatabases(params: {
  transaction: PackageUpdateTransaction;
  execution: MutableUpdateExecutionParams;
  context: OwnedManagedUpdateContext | undefined;
  assertCurrent: () => void;
}) {
  const assertCurrent = params.assertCurrent;
  const startedAt = Date.now();
  const { execution, context, transaction } = params;
  const env = context?.env ?? execution.opts.run!.env;
  params.assertCurrent();
  const source = await readUpdateCandidateSource(env, execution.legacyConfigPlan);
  params.assertCurrent();
  const [{ captureRetainedNativeWorkerSource }, { retireIdleOpenClawStateReadWorkers }] =
    await Promise.all([
      import("../../infra/worker-native-lifecycle.js"),
      import("../../state/openclaw-state-read-worker.js"),
    ]);
  await retireIdleOpenClawStateReadWorkers(captureRetainedNativeWorkerSource());
  params.assertCurrent();
  const ownership = await acquireUpdateCaptureOwnership(env);
  const maintenance = ownership.maintenance;
  let unavailable = ownership.unavailable;
  let outcome: { value: UpdateDatabaseBackup } | { error: unknown };
  let backupDirectory: string | undefined;
  try {
    const capture = async () => {
      params.assertCurrent();
      if (maintenance) {
        if (process.platform === "win32") {
          try {
            const exclusion = await prepareOpenClawStateDatabaseRemoval(
              resolveOpenClawStateSqlitePath(env),
              params.assertCurrent,
            );
            exclusion.release();
          } catch (error) {
            if (
              !(error instanceof Error) ||
              error instanceof AggregateError ||
              !isSqliteLockError(error.cause)
            ) {
              throw error;
            }
            unavailable = "another SQLite connection is active";
          }
        } else {
          await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(env));
        }
        params.assertCurrent();
        maintenance.assertCurrent();
      }
      const backupRoot = transaction.databaseBackupRoot ?? transaction.backupRoot;
      backupDirectory = `${backupRoot}.databases`;
      const captured = await createUpdateDatabaseBackup({
        backupRoot,
        stateDir: resolveStateDir(env),
        config: source.config,
        env,
        preserveSourceArtifacts: maintenance !== null && unavailable === undefined,
        integrityCheck:
          maintenance !== null && unavailable === undefined
            ? undefined
            : execution.opts.fullIntegrityCheck
              ? "full"
              : "quick",
        timeoutMs: execution.updateStepTimeoutMs,
        nodeRunner: execution.packageUpdateNodeRunner,
        postgresOffline: maintenance !== null && unavailable === undefined,
        postgresSchemaCaptures: source.config.database?.postgres?.recoveryCaptures === "server",
      });
      params.assertCurrent();
      maintenance?.assertCurrent();
      return captured;
    };
    outcome = { value: await (maintenance ? maintenance.run(capture) : capture()) };
  } catch (error) {
    outcome = { error };
  }
  if ("error" in outcome && hasCommandProcessCleanupError(outcome.error)) {
    throw outcome.error;
  }
  try {
    await maintenance?.release();
  } catch (cleanupError) {
    if ("error" in outcome) {
      throw createSqliteLifecycleAggregateError(
        [outcome.error, cleanupError],
        "Database backup and ownership cleanup both failed",
        outcome.error,
      );
    }
    throw cleanupError;
  }
  if ("error" in outcome) {
    const skipped = await skipUpdateDatabaseImageForSpace(
      outcome.error,
      backupDirectory,
      env,
      assertCurrent,
    );
    if (!skipped) {
      throw outcome.error;
    }
    if (skipped.retained) {
      transaction.databaseBackupRoot = undefined;
    }
    const step = { ...skipped.step, durationMs: Date.now() - startedAt };
    await reportUpdateStepCompletion(execution.progress, { ...step, index: 0, total: 0 });
    assertCurrent();
    return { backup: undefined, step };
  }
  const backup = outcome.value;
  transaction.discardDatabaseCaptures = async () => {
    const { discardPostgresSchemaCaptures } = await import("../../snapshot/database-backup.js");
    await discardPostgresSchemaCaptures(
      source.config,
      backup.databases.flatMap((entry) => (entry.exportDirectory ? [entry.exportDirectory] : [])),
    );
  };
  params.assertCurrent();
  const restorable =
    maintenance !== null &&
    unavailable === undefined &&
    backup.databases.every((entry) => typeof backup.sourceGenerations[entry.path] === "string");
  if (!restorable) {
    transaction.databaseBackupRoot = undefined;
    backup.warnings.push(
      `Automatic database restoration is disabled because ${unavailable ? `the Gateway could not be confirmed stopped during capture: ${unavailable}` : "a source database changed or its write generation could not be captured"}. Snapshots remain available at ${backup.directory} even after successful activation; later writes must be preserved.`,
    );
  }
  const step: UpdateStepResult = {
    name: "database snapshot",
    command: "snapshot databases before migrations",
    cwd: resolveStateDir(env),
    durationMs: Date.now() - startedAt,
    exitCode: 0,
    diagnostics: [
      `${formatUpdateDatabaseSnapshotReceipt(backup.directory)} ${restorable ? "Verified successful activation removes these snapshots only if automatic restoration remains available; otherwise retain them with the update's recovery artifacts." : "These snapshots require manual recovery and remain available after successful activation."}`,
      ...backup.databases.map(
        (entry) =>
          `${entry.path} -> ${entry.snapshotPath}; schema ${entry.userVersion}; ${entry.sizeBytes} bytes; SHA-256 ${entry.sha256}`,
      ),
    ],
    warnings: backup.warnings,
  };
  await reportUpdateStepCompletion(execution.progress, { ...step, index: 0, total: 0 });
  assertCurrent();
  return { backup: restorable ? backup : undefined, step };
}

export async function adoptUpdateBootDatabaseWrites(
  backup: UpdateDatabaseBackup,
  env: NodeJS.ProcessEnv,
  boot: () => Promise<UpdateRunResult>,
): Promise<UpdateRunResult> {
  const paths = [
    ...new Set([...backup.databases.map((entry) => entry.path), ...backup.missingPaths]),
  ];
  const read = () =>
    readUpdateDatabaseGenerationsIsolated(paths, { env, pluginOwners: backup.pluginOwners }).catch(
      () => undefined,
    );
  const expected = backup.migration?.to ?? backup.sourceGenerations;
  const unchanged = isDeepStrictEqual(await read(), expected);
  const result = await boot();
  const booted = unchanged ? await read() : undefined;
  if (booted) {
    if (backup.migration) {
      backup.migration.to = booted;
    } else {
      backup.sourceGenerations = booted;
    }
  }
  return result;
}

export async function restoreFailedUpdateDatabases(params: {
  backup: UpdateDatabaseBackup;
  result: UpdateRunResult;
  runId: string;
  env: NodeJS.ProcessEnv;
  assertCurrent: () => void;
  assertRollbackSafe?: () => Promise<void>;
  progress?: Progress;
}): Promise<boolean> {
  const assertCurrent = params.assertCurrent;
  const startedAt = Date.now();
  const refuse = async (reason: string) => {
    params.backup.restoreRefusal ??= reason;
    params.result.reason = "state-migrated-no-rollback";
    if (params.result.recovery?.serviceRestartSafe !== false) {
      params.result.recovery = { serviceRestartSafe: false, reason: "state-migration-started" };
    }
    params.result.recovery.dataAtRisk ??= "state-migrated-no-rollback";
    params.result.rollbackOutcome = { status: "not-attempted", reason };
    const step: UpdateStepResult = {
      name: "database rollback",
      command: "preserve databases changed after snapshot capture",
      cwd: params.backup.directory,
      durationMs: Date.now() - startedAt,
      exitCode: 1,
      stderrTail: `${reason}. Current databases were preserved. Keep the retained snapshots at ${params.backup.directory}; run openclaw doctor from the candidate version to inspect recovery before downgrading.`,
    };
    params.result.steps.push(step);
    await reportUpdateStepCompletion(params.progress, { ...step, index: 0, total: 0 });
    assertCurrent();
    return false;
  };
  params.assertCurrent();
  try {
    await params.assertRollbackSafe?.();
  } catch (error) {
    params.assertCurrent();
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    if (params.result.recovery?.serviceRestartSafe === false) {
      params.result.recovery.reason = "source-rollback-failed";
    } else {
      params.result.recovery = { serviceRestartSafe: false, reason: "source-rollback-failed" };
    }
    return await refuse(formatErrorMessage(error));
  }
  params.assertCurrent();
  if (params.backup.restoreRefusal) {
    return await refuse(params.backup.restoreRefusal);
  }
  if (params.backup.migration && params.backup.migration.backup !== params.backup.directory) {
    return await refuse("Migration receipt belongs to a different database backup");
  }
  let liveMutationStarted = false;
  try {
    const pair = params.backup.pluginCohortRecovery
      ? undefined
      : loadPluginCohortRecovery(params.runId, { env: params.env });
    const journalReconciliationFailures: string[] = [];
    const migratedPaths = await restoreUpdateDatabaseBackup({
      ...params,
      pluginCohortRecovery:
        params.backup.pluginCohortRecovery ??
        (pair ? { runId: pair.cohort.runId, transactionId: pair.cohort.transactionId } : undefined),
      expectedGenerations: params.backup.migration?.to ?? params.backup.sourceGenerations,
      onLiveMutation: () => {
        liveMutationStarted = true;
      },
      onJournalReconciliationFailures: (failures) => {
        journalReconciliationFailures.push(...failures);
      },
    });
    if (migratedPaths === null) {
      return await refuse(
        params.backup.restoreRefusal ?? "databases changed after migration; the writer is unknown",
      );
    }
    params.assertCurrent();
    const step: UpdateStepResult = {
      name: "database rollback",
      command: "restore pre-migration databases",
      cwd: params.backup.directory,
      durationMs: Date.now() - startedAt,
      exitCode: 0,
      diagnostics: [
        `Restored pre-migration databases from ${params.backup.directory}.`,
        ...migratedPaths.map(
          (file) => `Migrated database file retained for manual recovery: ${file}`,
        ),
        ...journalReconciliationFailures.map(
          (failure) =>
            `Journal policy re-establishment failed (recoverable; while no process holds the files run PRAGMA journal_mode=WAL): ${failure}`,
        ),
      ],
    };
    params.result.steps.push(step);
    await reportUpdateStepCompletion(params.progress, { ...step, index: 0, total: 0 });
    assertCurrent();
    return true;
  } catch (cause) {
    const untouched = !liveMutationStarted && !hasCommandProcessCleanupError(cause);
    params.result.recovery = {
      serviceRestartSafe: false,
      reason: "state-migration-started",
      dataAtRisk: untouched ? "state-migrated-no-rollback" : "rollback-state-unverified",
    };
    throw new UpdateCommandRecoveryPendingError(
      untouched
        ? `Database rollback could not start and left the current databases unchanged: ${formatErrorMessage(cause)}. Keep the Gateway stopped and preserve ${params.backup.directory}. Run the compatible candidate's Doctor to inspect recovery before restarting.`
        : `Database rollback could not finish (data at risk: rollback-state-unverified); keep the Gateway stopped. Preserve ${params.backup.directory} and <database>.migrated-${params.runId}. Run the compatible candidate's Doctor to inspect recovery before restarting.`,
      { cause },
    );
  }
}
