import fs from "node:fs";
import path from "node:path";
import {
  readMigrationArtifactIdentity,
  type MigrationArtifactVerification,
} from "../infra/session-sqlite-migration-artifact.js";
import {
  canonicalMigrationFilePath,
  hasSymbolicLinkInDirectoryPath,
  listSessionSqliteMigrationManifestPaths,
  readSessionSqliteMigrationManifest,
  resolveSessionSqliteMigrationRunsDir,
  writeSessionSqliteMigrationManifest,
  type SessionSqliteMigrationTargetManifest,
} from "../infra/session-sqlite-migration-manifest.js";
import { UPDATE_RUN_ID_PATTERN } from "../infra/update-displaced-database-receipt.js";
import { getUpdateRun } from "../infra/update-run-reader.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { VERSION } from "../version.js";
import type { DoctorMaintenancePending } from "./doctor-maintenance-pending.js";

export function recordDoctorMigrationBackups(
  env: NodeJS.ProcessEnv,
  backupId: string,
  inventory: readonly { path: string; identity: fs.BigIntStats; archivePath: string }[],
  versionPhase = false,
  verification?: MigrationArtifactVerification,
  reason?: string,
): string {
  const runId = `startup-migration-${backupId}`;
  const manifestPath = path.join(resolveSessionSqliteMigrationRunsDir(env), `${runId}.json`);
  if (hasSymbolicLinkInDirectoryPath(path.dirname(manifestPath))) {
    throw new Error("Migration backup manifest directory is aliased");
  }
  if (fs.existsSync(manifestPath)) {
    if (!readSessionSqliteMigrationManifest(manifestPath)) {
      throw new Error(`Cannot read migration backup manifest: ${manifestPath}`);
    }
    return manifestPath;
  }
  const targets: SessionSqliteMigrationTargetManifest[] = inventory.map(
    ({ path: source, identity, archivePath }) => {
      const move = {
        kind: "database-backup" as const,
        sourcePath: source,
        archivePath,
        artifact: {
          identity: readMigrationArtifactIdentity(archivePath, 1n, undefined, verification),
          classification: "repair-original" as const,
          reason:
            reason ??
            (versionPhase ? "pre-version-migration-backup" : "pre-startup-migration-backup"),
          dependencies: [],
          disposal: { state: "retained" as const },
        },
      };
      return {
        agentId: "startup-migration",
        storePath: source,
        sqlitePath: source,
        databaseIdentity: { dev: String(identity.dev), ino: String(identity.ino) },
        plannedMoves: [move],
        completedMoves: [move],
        issues: [],
        validationBeforeArchive: "not_run",
      };
    },
  );
  const candidateRunId = env.OPENCLAW_UPDATE_RUN_ID?.trim();
  let updateRunId: string | undefined;
  if (
    reason !== "pre-cron-repair-backup" &&
    candidateRunId &&
    UPDATE_RUN_ID_PATTERN.test(candidateRunId)
  ) {
    try {
      const run = getUpdateRun(candidateRunId, { env });
      updateRunId =
        run?.status === "running" && run.finishedAtMs === null ? candidateRunId : undefined;
    } catch {
      updateRunId = undefined;
    }
  }
  getOpenClawDatabaseMaintenanceScope()?.assertAdmission();
  writeSessionSqliteMigrationManifest({
    manifestPath,
    manifest: {
      manifestVersion: 3,
      runId,
      openClawVersion: VERSION,
      startedAt: new Date().toISOString(),
      targets,
      ...(updateRunId ? { updateRunId } : {}),
    },
  });
  return manifestPath;
}

function* listCompletableDoctorMigrationBackups(
  env: NodeJS.ProcessEnv,
  verifiedDatabasePaths: readonly string[],
  versionPhaseOnly: boolean,
) {
  const verified = new Set(
    [...verifiedDatabasePaths, resolveOpenClawStateSqlitePath(env)].map(canonicalMigrationFilePath),
  );
  for (const manifestPath of listSessionSqliteMigrationManifestPaths(env)) {
    const manifest = readSessionSqliteMigrationManifest(manifestPath);
    if (
      !manifest ||
      manifest.completedAt ||
      !manifest.targets.length ||
      (versionPhaseOnly &&
        !manifest.targets.every((target) =>
          target.completedMoves.every(
            (move) => move.artifact?.reason === "pre-version-migration-backup",
          ),
        )) ||
      !manifest.targets.every(({ databaseIdentity, sqlitePath }) => {
        if (!databaseIdentity || !verified.has(sqlitePath)) {
          return false;
        }
        const current = fs.lstatSync(sqlitePath, { bigint: true, throwIfNoEntry: false });
        return (
          current?.isFile() &&
          current.nlink === 1n &&
          String(current.dev) === databaseIdentity.dev &&
          String(current.ino) === databaseIdentity.ino
        );
      })
    ) {
      continue;
    }
    yield { manifest, manifestPath };
  }
}

export function checkDoctorMigrationBackupsPending(
  env: NodeJS.ProcessEnv,
  databasePaths: readonly string[],
): DoctorMaintenancePending {
  if (!getOpenClawDatabaseMaintenanceScope()?.ownsSchemaMaintenance) {
    return "none";
  }
  return listCompletableDoctorMigrationBackups(env, databasePaths, false).next().done
    ? "none"
    : "work";
}

export function completeDoctorMigrationBackups(
  env: NodeJS.ProcessEnv,
  verifiedDatabasePaths: readonly string[],
  versionPhaseOnly = false,
): void {
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  if (!maintenance?.ownsSchemaMaintenance) {
    return;
  }
  for (const { manifest, manifestPath } of listCompletableDoctorMigrationBackups(
    env,
    verifiedDatabasePaths,
    versionPhaseOnly,
  )) {
    maintenance.assertAdmission();
    for (const target of manifest.targets) {
      target.validationBeforeArchive = "passed";
      if (!manifest.updateRunId) {
        for (const move of [...target.plannedMoves, ...target.completedMoves]) {
          if (move.artifact?.reason === "pre-cron-repair-backup") {
            move.artifact.classification = "protected";
          }
        }
      }
    }
    manifest.completedAt = new Date().toISOString();
    writeSessionSqliteMigrationManifest({ manifest, manifestPath });
  }
}

function resolveCronRepairUpdateRunId(
  env: NodeJS.ProcessEnv,
  admittedRunId?: string,
): string | undefined {
  try {
    const candidateRunId = env.OPENCLAW_UPDATE_RUN_ID?.trim() || admittedRunId?.trim();
    if (candidateRunId && UPDATE_RUN_ID_PATTERN.test(candidateRunId)) {
      const run = getUpdateRun(candidateRunId, { env });
      return run?.status === "running" && run.finishedAtMs === null ? candidateRunId : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function completeDoctorMigrationRepairBackup(
  env: NodeJS.ProcessEnv,
  registration: { manifestPath: string; archivePath: string; admittedUpdateRunId?: string },
): boolean {
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  if (!maintenance?.ownsSchemaMaintenance) {
    return false;
  }
  const manifestPath = canonicalMigrationFilePath(registration.manifestPath);
  if (
    path.dirname(manifestPath) !==
      canonicalMigrationFilePath(resolveSessionSqliteMigrationRunsDir(env)) ||
    !/^startup-migration-[a-f0-9-]{36}\.json$/.test(path.basename(manifestPath))
  ) {
    throw new Error(`Unexpected migration backup manifest: ${registration.manifestPath}`);
  }
  const manifest = readSessionSqliteMigrationManifest(manifestPath);
  if (!manifest) {
    throw new Error(`Cannot read migration backup manifest: ${manifestPath}`);
  }
  if (manifest.targets.length !== 1) {
    throw new Error(`Migration backup manifest is not a single repair record: ${manifestPath}`);
  }
  const target = manifest.targets[0]!;
  const archivePath = canonicalMigrationFilePath(registration.archivePath);
  if (
    target.issues.length > 0 ||
    canonicalMigrationFilePath(target.sqlitePath) !==
      canonicalMigrationFilePath(resolveOpenClawStateSqlitePath(env)) ||
    !target.databaseIdentity ||
    target.plannedMoves.length !== 1 ||
    target.completedMoves.length !== 1
  ) {
    throw new Error(`Migration backup manifest does not match the repair: ${manifestPath}`);
  }
  const move = target.completedMoves[0]!;
  if (
    canonicalMigrationFilePath(target.plannedMoves[0]!.archivePath) !== archivePath ||
    canonicalMigrationFilePath(move.archivePath) !== archivePath ||
    move.kind !== "database-backup" ||
    (move.artifact?.classification !== "repair-original" &&
      !(
        move.artifact?.classification === "protected" &&
        move.artifact.reason === "pre-cron-repair-backup"
      )) ||
    (move.artifact.reason !== "pre-startup-migration-backup" &&
      move.artifact.reason !== "pre-cron-repair-backup") ||
    move.artifact.disposal.state !== "retained"
  ) {
    throw new Error(`Migration backup manifest does not match the repair: ${manifestPath}`);
  }
  if (manifest.completedAt) {
    if (target.validationBeforeArchive !== "passed") {
      throw new Error(`Migration backup manifest completed without validation: ${manifestPath}`);
    }
    return true;
  }
  const current = fs.lstatSync(target.sqlitePath, { bigint: true, throwIfNoEntry: false });
  if (
    current?.isFile() !== true ||
    current.nlink !== 1n ||
    String(current.dev) !== target.databaseIdentity.dev ||
    String(current.ino) !== target.databaseIdentity.ino
  ) {
    throw new Error(`Live database changed before backup completion: ${target.sqlitePath}`);
  }
  maintenance.assertAdmission();
  const ownerRunId =
    manifest.updateRunId ?? resolveCronRepairUpdateRunId(env, registration.admittedUpdateRunId);
  if (ownerRunId) {
    manifest.updateRunId = ownerRunId;
  } else if (move.artifact) {
    // Standalone hold in a form shipped cleanup readers already honor;
    // the candidate reader releases it after a later successful update.
    move.artifact.classification = "protected";
    const plannedArtifact = target.plannedMoves[0]?.artifact;
    if (plannedArtifact) {
      plannedArtifact.classification = "protected";
    }
  }
  target.validationBeforeArchive = "passed";
  manifest.completedAt = new Date().toISOString();
  writeSessionSqliteMigrationManifest({ manifest, manifestPath });
  return true;
}
