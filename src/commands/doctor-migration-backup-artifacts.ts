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
): void {
  const runId = `startup-migration-${backupId}`;
  const manifestPath = path.join(resolveSessionSqliteMigrationRunsDir(env), `${runId}.json`);
  if (hasSymbolicLinkInDirectoryPath(path.dirname(manifestPath))) {
    throw new Error("Migration backup manifest directory is aliased");
  }
  if (fs.existsSync(manifestPath)) {
    if (!readSessionSqliteMigrationManifest(manifestPath)) {
      throw new Error(`Cannot read migration backup manifest: ${manifestPath}`);
    }
    return;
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
          reason: versionPhase ? "pre-version-migration-backup" : "pre-startup-migration-backup",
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
  if (candidateRunId && UPDATE_RUN_ID_PATTERN.test(candidateRunId)) {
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
    }
    manifest.completedAt = new Date().toISOString();
    writeSessionSqliteMigrationManifest({ manifest, manifestPath });
  }
}

export function completeDoctorMigrationRepairBackup(
  env: NodeJS.ProcessEnv,
  archivePath: string,
): boolean {
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  if (!maintenance?.ownsSchemaMaintenance || !archivePath.includes(".pre-startup-migration-")) {
    return false;
  }
  const canonicalArchivePath = canonicalMigrationFilePath(archivePath);
  const sharedDatabasePath = canonicalMigrationFilePath(resolveOpenClawStateSqlitePath(env));
  const referencing: {
    manifest: NonNullable<ReturnType<typeof readSessionSqliteMigrationManifest>>;
    manifestPath: string;
  }[] = [];
  for (const manifestPath of listSessionSqliteMigrationManifestPaths(env)) {
    const manifest = readSessionSqliteMigrationManifest(manifestPath);
    if (
      manifest?.targets.some((target) =>
        [...target.plannedMoves, ...target.completedMoves].some(
          (move) => canonicalMigrationFilePath(move.archivePath) === canonicalArchivePath,
        ),
      )
    ) {
      referencing.push({ manifest, manifestPath });
    }
  }
  const incomplete = referencing.filter(({ manifest }) => !manifest.completedAt);
  if (incomplete.length === 0) {
    return false;
  }
  const completable = incomplete.every(({ manifest }) => {
    if (manifest.targets.length !== 1) {
      return false;
    }
    const target = manifest.targets[0]!;
    if (
      target.issues.length > 0 ||
      canonicalMigrationFilePath(target.sqlitePath) !== sharedDatabasePath ||
      !target.databaseIdentity ||
      target.plannedMoves.length !== 1 ||
      target.completedMoves.length !== 1
    ) {
      return false;
    }
    const move = target.completedMoves[0]!;
    if (
      canonicalMigrationFilePath(target.plannedMoves[0]!.archivePath) !== canonicalArchivePath ||
      canonicalMigrationFilePath(move.archivePath) !== canonicalArchivePath ||
      move.kind !== "database-backup" ||
      move.artifact?.classification !== "repair-original" ||
      move.artifact.reason !== "pre-startup-migration-backup" ||
      move.artifact.disposal.state !== "retained"
    ) {
      return false;
    }
    const current = fs.lstatSync(target.sqlitePath, { bigint: true, throwIfNoEntry: false });
    return (
      current?.isFile() === true &&
      current.nlink === 1n &&
      String(current.dev) === target.databaseIdentity.dev &&
      String(current.ino) === target.databaseIdentity.ino
    );
  });
  if (!completable) {
    return false;
  }
  for (const { manifest, manifestPath } of incomplete) {
    maintenance.assertAdmission();
    manifest.targets[0]!.validationBeforeArchive = "passed";
    manifest.completedAt = new Date().toISOString();
    writeSessionSqliteMigrationManifest({ manifest, manifestPath });
  }
  return true;
}
