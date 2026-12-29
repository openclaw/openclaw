import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { SessionStoreTarget } from "../config/sessions/targets.js";
import { hasDeferredPluginSessionImport } from "../infra/deferred-plugin-session-sources.js";
import { readErrorName } from "../infra/errors.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import {
  readMigrationArtifactIdentity,
  sameMigrationArtifact,
} from "../infra/session-sqlite-migration-artifact.js";
import type { DoctorSessionSqliteIssue } from "../infra/session-sqlite-migration-issues.js";
import {
  assertSafeSessionSqliteMigrationDirectory,
  findLatestFailedSessionSqliteMigrationManifest,
  resolveSessionSqliteMigrationRunsDir,
  writeSessionSqliteMigrationManifest,
  type SessionSqliteMigrationTargetInput,
} from "../infra/session-sqlite-migration-manifest.js";
import {
  resolveTargetSqliteOptions,
  resolveTargetSqlitePath,
} from "../infra/session-sqlite-migration-readers.js";
import { isSqliteCorruptionError } from "../infra/sqlite-error-diagnostics.js";
import { repairSqliteIndexCorruption } from "../infra/sqlite-index-schema.js";
import {
  assertSqliteIntegrity,
  classifySqliteFtsIntegrityFindings,
  SqliteIntegrityError,
} from "../infra/sqlite-integrity.js";
import {
  inspectSqliteRecoveryFiles,
  moveSqliteFilesAside,
} from "../infra/sqlite-recovery-files.js";
import { getCanonicalSqliteNamedIndexContracts } from "../infra/sqlite-schema-contract.js";
import { SqliteSchemaMismatchError } from "../infra/sqlite-schema-issues.js";
import { withAgentDatabaseMaintenanceLease } from "../state/openclaw-agent-db-maintenance-lease.js";
import {
  assertOpenClawAgentDatabaseOwner,
  isMaintainableAgentSchemaVersion,
  migrateOpenClawAgentDatabaseForMaintenance,
} from "../state/openclaw-agent-db-maintenance.js";
import { assertSupportedAgentSchemaVersion } from "../state/openclaw-agent-db-schema-read.js";
import {
  clearOpenClawAgentDatabaseOpenFailure,
  resolveOpenClawAgentSqlitePath,
  type OpenClawAgentDatabaseOptions,
} from "../state/openclaw-agent-db.js";
import { AGENT_FTS_SCHEMAS } from "../state/openclaw-agent-fts-schema.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "../state/openclaw-agent-schema.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "../state/openclaw-state-db.js";
import type { OpenClawStateLeaseContext } from "../state/openclaw-state-lease.js";
import {
  readActiveSqliteTranscriptFiles,
  summarizeDoctorSessionSqliteReport,
} from "./doctor-session-sqlite-diagnostics.js";
import { readLegacySessionRecords } from "./doctor-session-sqlite-discovery.js";
import {
  createSessionSqliteMigrationFailureIssue,
  writeSessionSqliteMigrationFailureReports,
} from "./doctor-session-sqlite-failure.js";
import type { collectRecoveryInventory } from "./doctor-session-sqlite-recovery-inventory.js";
import { restoreSessionSqliteMigrationRun } from "./doctor-session-sqlite-restore.js";
import {
  createDoctorSessionSqliteTargetReport,
  type DoctorSessionSqliteReport,
  type DoctorSessionSqliteTargetReport,
} from "./doctor-session-sqlite-types.js";

type SessionSqliteRecoverTargetValidator = (
  target: SessionSqliteMigrationTargetInput,
) => Promise<DoctorSessionSqliteTargetReport>;

const CANONICAL_AGENT_INDEX_NAMES = getCanonicalSqliteNamedIndexContracts(
  OPENCLAW_AGENT_SCHEMA_SQL,
).map((index) => index.name);

type IndexRebuildTrial =
  | { outcome: "rebuilt" }
  | { outcome: "corrupt" }
  | { outcome: "refused"; error: unknown };

type SqliteRecoveryInspection =
  | { ok: true }
  | { error: unknown; ok: false; ftsOnly: boolean; trial?: IndexRebuildTrial };

export async function recoverDoctorSessionSqliteTargets(params: {
  env: NodeJS.ProcessEnv;
  targets: readonly SessionStoreTarget[];
  historicalArchiveStores?: ReadonlySet<string>;
  recoveryInventory?: ReturnType<typeof collectRecoveryInventory>;
  prepareTarget?: (target: SessionSqliteMigrationTargetInput) => Promise<{ repaired: number }>;
  validateTarget: SessionSqliteRecoverTargetValidator;
}): Promise<DoctorSessionSqliteReport> {
  const trustedTargets = params.targets.map((target) => ({
    ...target,
    sqlitePath: resolveTargetSqlitePath(target, params.env),
  }));
  const { failedRun, recoveredCorruptTargets } = await withAgentDatabaseMaintenanceLease(
    { env: params.env },
    async (maintenance) => {
      rebindRestoredLegacyRegistries(params.recoveryInventory, trustedTargets, maintenance);
      const latestFailed = findLatestFailedSessionSqliteMigrationManifest(
        params.env,
        trustedTargets,
      );
      return {
        failedRun: latestFailed,
        recoveredCorruptTargets: latestFailed
          ? []
          : await recoverCorruptSqliteTargets(params.targets, params.env, maintenance),
      };
    },
  );
  if (!failedRun) {
    const retainedReports: DoctorSessionSqliteTargetReport[] = [...recoveredCorruptTargets];
    for (const target of trustedTargets) {
      const recovered = recoveredCorruptTargets.find(
        (report) => report.sqlitePath === target.sqlitePath,
      );
      if (recovered && recovered.issues.length > 0) {
        continue;
      }
      try {
        const preparation = await params.prepareTarget?.(target);
        if (recovered) {
          continue;
        }
        if (
          hasDeferredPluginSessionImport({
            target,
            sqlitePath: target.sqlitePath,
            env: params.env,
          }) ||
          readActiveSqliteTranscriptFiles(target).length > 0 ||
          params.historicalArchiveStores?.has(target.storePath)
        ) {
          retainedReports.push(await params.validateTarget(target));
        } else if (preparation?.repaired) {
          retainedReports.push(createEmptyRecoverTargetReport(target, target.sqlitePath));
        }
      } catch (error) {
        retainedReports.push(
          createRecoverInspectionFailureTargetReport(target, target.sqlitePath, error),
        );
      }
    }
    if (
      retainedReports.length > 0 ||
      (params.recoveryInventory &&
        !params.recoveryInventory.report.artifacts.some(
          (artifact) =>
            artifact.outcome === "blocked" || artifact.reason === "unsupported-target-ownership",
        ))
    ) {
      return summarizeDoctorSessionSqliteReport("recover", retainedReports);
    }
    return summarizeDoctorSessionSqliteReport("recover", [
      createSyntheticRecoverTargetReport(
        params.env,
        "No failed session SQLite migration manifest found.",
      ),
    ]);
  }
  const restore = await restoreSessionSqliteMigrationRun({
    env: params.env,
    manifestPath: failedRun.manifestPath,
    trustedTargets,
  });
  const targetReports: DoctorSessionSqliteTargetReport[] = [];
  const recoveryTargets = trustedTargets.filter(
    (target) =>
      failedRun.targets.some(
        (failed) => failed.agentId === target.agentId && failed.storePath === target.storePath,
      ) || params.historicalArchiveStores?.has(target.storePath),
  );
  for (const manifestTarget of recoveryTargets) {
    try {
      await params.prepareTarget?.(manifestTarget);
      targetReports.push(
        await params.validateTarget({
          agentId: manifestTarget.agentId,
          sqlitePath: manifestTarget.sqlitePath,
          storePath: manifestTarget.storePath,
        }),
      );
    } catch (error) {
      targetReports.push(
        createRecoverInspectionFailureTargetReport(
          manifestTarget,
          manifestTarget.sqlitePath,
          error,
        ),
      );
    }
  }
  const reportTarget =
    targetReports[0] ?? createSyntheticRecoverTargetReport(params.env, failedRun.manifestPath);
  reportTarget.restore = restore;
  for (const conflict of restore.conflicts) {
    reportTarget.issues.push({
      code: "restore_conflict",
      message: `${conflict.sourcePath}: ${conflict.reason}`,
    });
  }
  const report = summarizeDoctorSessionSqliteReport(
    "recover",
    targetReports.length > 0 ? targetReports : [reportTarget],
  );
  if (report.totals.issues === 0) {
    report.migrationRun = {
      manifestPath: failedRun.manifestPath,
      runId: failedRun.manifest.runId,
    };
    return report;
  }
  const failureReports = writeSessionSqliteMigrationFailureReports(failedRun.manifestPath, {
    reason: "doctor recover completed with remaining issues",
    recoveryTargets: report.targets,
    trustedTargets,
  });
  report.migrationRun = {
    failureReportJsonPath: failureReports.jsonPath,
    failureReportMarkdownPath: failureReports.markdownPath,
    manifestPath: failedRun.manifestPath,
    runId: failedRun.manifest.runId,
  };
  report.supportIssue = createSessionSqliteMigrationFailureIssue(
    failedRun.manifestPath,
    trustedTargets,
  );
  return report;
}

function rebindRestoredLegacyRegistries(
  inventory: ReturnType<typeof collectRecoveryInventory> | undefined,
  targets: readonly SessionSqliteMigrationTargetInput[],
  maintenance: OpenClawStateLeaseContext,
): void {
  for (const [archivePath, refs] of inventory?.references ?? []) {
    const first = refs[0]!;
    if (first.move.kind !== "legacy-store") {
      continue;
    }
    const target = targets.find(
      (candidate) =>
        candidate.agentId === first.target.agentId &&
        candidate.storePath === first.target.storePath &&
        candidate.sqlitePath === first.target.sqlitePath,
    );
    if (
      !target ||
      refs.some(
        (ref) =>
          !ref.trusted ||
          ref.consumedByRestore ||
          !ref.run.manifest.completedAt ||
          ref.run.manifest.failedAt ||
          ref.target.validationBeforeArchive !== "passed" ||
          ref.target.agentId !== target.agentId ||
          ref.target.storePath !== target.storePath ||
          ref.target.sqlitePath !== target.sqlitePath ||
          ref.move.kind !== "legacy-store" ||
          !ref.target.completedMoves.some((move) => move.archivePath === archivePath),
      )
    ) {
      continue;
    }
    const moves = refs.flatMap((ref) =>
      [...ref.target.plannedMoves, ...ref.target.completedMoves].filter(
        (move) => move.archivePath === archivePath,
      ),
    );
    let identity: ReturnType<typeof readMigrationArtifactIdentity>;
    try {
      assertSafeSessionSqliteMigrationDirectory(path.dirname(archivePath));
      identity = readMigrationArtifactIdentity(archivePath);
      if (
        moves.every(
          (move) => move.artifact && sameMigrationArtifact(move.artifact.identity, identity),
        ) ||
        !moves.every(
          (move) =>
            move.kind === "legacy-store" &&
            move.artifact?.disposal.state === "retained" &&
            (["dev", "mtimeNs", "size", "sha256"] as const).every(
              (key) => move.artifact!.identity[key] === identity[key],
            ),
        )
      ) {
        continue;
      }
      const issues: DoctorSessionSqliteIssue[] = [];
      readLegacySessionRecords(target, issues, { sourcePath: archivePath });
      if (
        issues.length ||
        !sameMigrationArtifact(readMigrationArtifactIdentity(archivePath), identity)
      ) {
        continue;
      }
    } catch {
      continue;
    }
    for (const run of new Set(refs.map((ref) => ref.run))) {
      maintenance.assertOwned();
      for (const ref of refs.filter((candidate) => candidate.run === run)) {
        for (const move of [...ref.target.plannedMoves, ...ref.target.completedMoves]) {
          if (move.archivePath === archivePath) {
            move.artifact!.identity = identity;
          }
        }
      }
      writeSessionSqliteMigrationManifest(run);
    }
  }
}

async function recoverCorruptSqliteTargets(
  targets: readonly SessionStoreTarget[],
  env: NodeJS.ProcessEnv,
  maintenance: OpenClawStateLeaseContext,
): Promise<DoctorSessionSqliteTargetReport[]> {
  const reports: DoctorSessionSqliteTargetReport[] = [];
  for (const target of targets) {
    maintenance.assertOwned();
    const databaseOptions = resolveTargetSqliteOptions(target, env);
    const sqlitePath = resolveOpenClawAgentSqlitePath(databaseOptions);
    let recoveryFiles: ReturnType<typeof inspectSqliteRecoveryFiles>;
    try {
      recoveryFiles = inspectSqliteRecoveryFiles(sqlitePath);
    } catch (error) {
      reports.push(createRecoverInspectionFailureTargetReport(target, sqlitePath, error));
      continue;
    }
    if (recoveryFiles.existing.length === 0) {
      continue;
    }
    const hasDatabase = recoveryFiles.existing.includes(sqlitePath);
    const inspection = hasDatabase
      ? inspectSqliteForRecovery(sqlitePath, recoveryFiles.existing, databaseOptions.agentId)
      : {
          ok: false,
          ftsOnly: false,
          trial: undefined,
          error: new Error(`SQLite sidecars exist without their main database: ${sqlitePath}`),
        };
    if (inspection.ok) {
      continue;
    }
    if (
      hasDatabase &&
      !isSqliteCorruptionError(inspection.error) &&
      !["SqliteIntegrityError", "SqliteRepairableForeignKeyError"].includes(
        readErrorName(inspection.error),
      )
    ) {
      reports.push(
        createRecoverInspectionFailureTargetReport(target, sqlitePath, inspection.error),
      );
      continue;
    }
    if (inspection.trial?.outcome === "refused") {
      reports.push(
        createRecoverInspectionFailureTargetReport(target, sqlitePath, inspection.trial.error),
      );
      continue;
    }
    if (
      !hasDatabase ||
      inspection.trial?.outcome === "corrupt" ||
      (!inspection.ftsOnly && !isCanonicalAgentIndexCorruptionError(inspection.error))
    ) {
      reports.push(
        recoverCorruptSqliteTarget(target, sqlitePath, inspection.error, () =>
          maintenance.assertOwned(),
        ),
      );
      continue;
    }
    const repair = await repairCanonicalIndexesForRecovery(
      databaseOptions,
      sqlitePath,
      maintenance,
      inspection.trial?.outcome === "rebuilt",
    );
    reports.push(
      repair.ok
        ? createEmptyRecoverTargetReport(target, sqlitePath)
        : createRecoverInspectionFailureTargetReport(target, sqlitePath, repair.error),
    );
  }
  return reports;
}

async function repairCanonicalIndexesForRecovery(
  databaseOptions: OpenClawAgentDatabaseOptions,
  sqlitePath: string,
  maintenance: OpenClawStateLeaseContext,
  rebuildAllIndexes: boolean,
): Promise<{ ok: true } | { error: unknown; ok: false }> {
  try {
    // Index drift (rows missing from an index) is only found and repaired by a full integrity check.
    await migrateOpenClawAgentDatabaseForMaintenance(
      {
        agentId: databaseOptions.agentId,
        pathname: sqlitePath,
        integrityCheck: "full",
        rebuildAllIndexes,
      },
      maintenance,
    );
    maintenance.assertOwned();
    const sourcePaths = inspectSqliteRecoveryFiles(sqlitePath).existing;
    const inspection = inspectSqliteForRecovery(sqlitePath, sourcePaths, databaseOptions.agentId);
    if (!inspection.ok) {
      return inspection;
    }
    if (!clearOpenClawAgentDatabaseOpenFailure(sqlitePath, { env: databaseOptions.env })) {
      throw new Error(
        `Repaired SQLite indexes, but could not clear the quarantine for ${sqlitePath}.`,
      );
    }
    return { ok: true };
  } catch (error) {
    return { error, ok: false };
  }
}

function inspectSqliteForRecovery(
  sqlitePath: string,
  sourcePaths: readonly string[],
  agentId: string,
): SqliteRecoveryInspection {
  let inspectionDir: string | undefined;
  let database: DatabaseSync | undefined;
  let inspectionError: unknown;
  let ftsOnly = false;
  let trial: IndexRebuildTrial | undefined;
  try {
    inspectionDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-sqlite-recovery-"));
    const inspectionPath = path.join(inspectionDir, path.basename(sqlitePath));
    for (const sourcePath of sourcePaths) {
      const suffix = sourcePath.slice(sqlitePath.length);
      const inspectionFilePath = `${inspectionPath}${suffix}`;
      fs.copyFileSync(sourcePath, inspectionFilePath, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(inspectionFilePath, 0o600);
    }
    database = openNodeSqliteDatabase(inspectionPath);
    database.exec(`PRAGMA busy_timeout = ${OPENCLAW_SQLITE_BUSY_TIMEOUT_MS};`);
    database.exec("PRAGMA trusted_schema = OFF;");
    assertSqliteIntegrity(database, inspectionPath, { allFindings: true });
  } catch (error) {
    inspectionError = error;
    if (database && error instanceof SqliteIntegrityError && error.findings) {
      try {
        ftsOnly = Boolean(
          classifySqliteFtsIntegrityFindings(database, error.findings, AGENT_FTS_SCHEMAS),
        );
      } catch {}
      if (isCanonicalAgentIndexCorruptionError(error) && isPhysicalSqliteDamage(error)) {
        trial = tryIndexRebuild(database, sqlitePath, agentId);
      }
    }
  }
  try {
    database?.close();
  } catch (error) {
    inspectionError ??= error;
  }
  try {
    if (inspectionDir) {
      fs.rmSync(inspectionDir, { force: true, recursive: true });
    }
  } catch (error) {
    inspectionError ??= error;
  }
  return inspectionError === undefined
    ? { ok: true }
    : { error: inspectionError, ok: false, ftsOnly, trial };
}

function tryIndexRebuild(
  database: DatabaseSync,
  sqlitePath: string,
  agentId: string,
): IndexRebuildTrial {
  try {
    const metadata = assertOpenClawAgentDatabaseOwner(database, { agentId, pathname: sqlitePath });
    const userVersion = assertSupportedAgentSchemaVersion(database, sqlitePath);
    if (!isMaintainableAgentSchemaVersion(userVersion, metadata.schemaVersion)) {
      throw new SqliteSchemaMismatchError(
        `OpenClaw agent database ${sqlitePath} has unsupported schema version ${userVersion} with metadata version ${metadata.schemaVersion ?? "invalid"}.`,
      );
    }
  } catch (error) {
    return { outcome: "refused", error };
  }
  try {
    repairSqliteIndexCorruption(database, sqlitePath, {
      rebuildAllIndexes: true,
      assertCurrent: () => {},
      backup: () => {},
    });
    return { outcome: "rebuilt" };
  } catch (error) {
    return isPhysicalSqliteDamage(error) ? { outcome: "corrupt" } : { outcome: "refused", error };
  }
}

function isPhysicalSqliteDamage(error: unknown): boolean {
  return (
    isSqliteCorruptionError(error) ||
    (error instanceof SqliteIntegrityError &&
      error.findings?.some((finding) => String(finding).startsWith("*** in database ")) === true)
  );
}

function recoverCorruptSqliteTarget(
  target: SessionStoreTarget,
  sqlitePath: string,
  error: unknown,
  assertCurrent: () => void,
): DoctorSessionSqliteTargetReport {
  const report = createEmptyRecoverTargetReport(target, sqlitePath);
  try {
    report.corruptRecovery = moveSqliteFilesAside(sqlitePath, assertCurrent);
  } catch (moveError) {
    report.issues.push({
      code: "sqlite_corrupt_recovery_failed",
      message: `${sqlitePath}: ${String(moveError)}; original error: ${String(error)}`,
    });
  }
  return report;
}

function createRecoverInspectionFailureTargetReport(
  target: SessionStoreTarget,
  sqlitePath: string,
  error: unknown,
): DoctorSessionSqliteTargetReport {
  const report = createEmptyRecoverTargetReport(target, sqlitePath);
  report.issues.push({
    code: "sqlite_recovery_inspect_failed",
    message: `${sqlitePath}: ${String(error)}`,
  });
  return report;
}

function isCanonicalAgentIndexCorruptionError(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== "SqliteIntegrityError") {
    return false;
  }
  return CANONICAL_AGENT_INDEX_NAMES.some((indexName) => error.message.includes(indexName));
}

function createSyntheticRecoverTargetReport(
  env: NodeJS.ProcessEnv,
  message: string,
): DoctorSessionSqliteTargetReport {
  return createDoctorSessionSqliteTargetReport({
    agentId: "recover",
    issues: [{ code: "recover_manifest_missing", message }],
    sqlitePath: "",
    storePath: resolveSessionSqliteMigrationRunsDir(env),
  });
}

function createEmptyRecoverTargetReport(
  target: SessionStoreTarget,
  sqlitePath: string,
): DoctorSessionSqliteTargetReport {
  return createDoctorSessionSqliteTargetReport({
    agentId: target.agentId,
    sqlitePath,
    storePath: target.storePath,
  });
}
