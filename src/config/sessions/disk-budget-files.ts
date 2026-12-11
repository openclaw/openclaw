import fs from "node:fs";
import path from "node:path";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import pMap from "p-map";
import { isDoctorMigrationBackupPath } from "../../commands/doctor-migration-backup-names.js";
import { resolveRealpathOrAbsolute as canonicalizePathForComparison } from "../../infra/boundary-path.js";
import { getOpenClawDatabaseMaintenanceScope } from "../../state/openclaw-state-db-async-lifecycle.js";
import { isMigrationArchiveArtifactName } from "./artifacts.js";
import { resolveSessionArtifactDirectory } from "./paths.js";
import { listSqliteTargetCandidatePathsForSessionStorePath } from "./session-sqlite-target-paths.js";

export type SessionPhysicalDiskUsage = {
  databaseWalBytes: number;
  trajectoryDatabases?: { path: string; agentId: string }[];
  totalBytes: number;
};

export type SessionsDirFileStat = {
  path: string;
  canonicalPath: string;
  name: string;
  size: number;
  mtimeMs: number;
};

const SESSIONS_DIR_STAT_CONCURRENCY = 8;

export type FileRemovalResult = Result<number, "not-removed">;

export async function removeFileIfExists(filePath: string): Promise<FileRemovalResult> {
  const stat = await fs.promises.stat(filePath).catch(() => null);
  if (!stat?.isFile()) {
    return err("not-removed");
  }
  getOpenClawDatabaseMaintenanceScope()?.assertAdmission();
  return fs.promises.rm(filePath).then(
    () => ok(stat.size),
    () => err("not-removed"),
  );
}

function readSessionFileStat(filePath: string): Promise<SessionsDirFileStat | null> {
  return fs.promises.stat(filePath).then(
    (stat) =>
      stat.isFile()
        ? {
            path: filePath,
            canonicalPath: canonicalizePathForComparison(filePath),
            name: path.basename(filePath),
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          }
        : null,
    () => null,
  );
}

export async function readSessionsDirFiles(sessionsDir: string): Promise<SessionsDirFileStat[]> {
  const dirEntries = await fs.promises
    .readdir(sessionsDir, { withFileTypes: true })
    .catch(() => []);
  const results = await pMap(
    dirEntries.filter((dirent) => dirent.isFile() && !isMigrationArchiveArtifactName(dirent.name)),
    (dirent) => readSessionFileStat(path.join(sessionsDir, dirent.name)),
    { concurrency: SESSIONS_DIR_STAT_CONCURRENCY },
  );
  return results.filter((file): file is SessionsDirFileStat => Boolean(file));
}

async function readSqliteDatabaseFiles(
  databasePaths: readonly string[],
): Promise<SessionsDirFileStat[]> {
  const files: SessionsDirFileStat[] = [];
  for (const databasePath of databasePaths) {
    for (const log of await readSessionsDirFiles(
      canonicalizePathForComparison(databasePath) + ".trajectories",
    )) {
      files.push(log);
    }
    for (const filePath of [databasePath, `${databasePath}-wal`]) {
      const file = await readSessionFileStat(filePath);
      if (file) {
        files.push(file);
      }
    }
  }
  return files;
}

export async function excludeDoctorMigrationBackups(
  storePath: string,
  files: readonly SessionsDirFileStat[],
): Promise<SessionsDirFileStat[]> {
  const candidates = listSqliteTargetCandidatePathsForSessionStorePath(storePath);
  const databasePaths =
    candidates.length > 1
      ? [
          candidates[0]!,
          ...(await import("./session-sqlite-target.js"))
            .listOwnedSqliteTargets(candidates)
            .map((target) => target.path),
        ]
      : candidates;
  const backupSources = new Set<string>();
  for (const databasePath of databasePaths) {
    backupSources.add(databasePath);
    backupSources.add(canonicalizePathForComparison(databasePath));
  }
  return files.filter(
    (file) =>
      ![...backupSources].some((databasePath) =>
        isDoctorMigrationBackupPath(databasePath, file.path),
      ),
  );
}

export async function readSessionPhysicalDiskUsage(
  storePath: string,
): Promise<SessionPhysicalDiskUsage> {
  const sessionsDir = resolveSessionArtifactDirectory(storePath);
  const sessionsDirFiles = await excludeDoctorMigrationBackups(
    storePath,
    await readSessionsDirFiles(sessionsDir),
  );
  const coldArchiveFiles = await readSessionsDirFiles(path.join(sessionsDir, "cold"));
  const promptBlobFiles = await readSessionPromptBlobFiles(sessionsDir);
  const candidates = listSqliteTargetCandidatePathsForSessionStorePath(storePath);
  const trajectoryDatabases =
    candidates.length > 1
      ? (await import("./session-sqlite-target.js")).listOwnedSqliteTargets(candidates)
      : undefined;
  const databasePaths = trajectoryDatabases
    ? [...new Set([candidates[0]!, ...trajectoryDatabases.map((target) => target.path)])]
    : candidates;
  const databaseFiles = await readSqliteDatabaseFiles(databasePaths);
  const databaseMetadataPaths = new Set(
    databasePaths.flatMap((databasePath) =>
      ["-shm", ".seal"].map((suffix) => canonicalizePathForComparison(`${databasePath}${suffix}`)),
    ),
  );
  const databaseWalPaths = new Set(
    databaseFiles.filter((file) => file.path.endsWith("-wal")).map((file) => file.canonicalPath),
  );
  const uniqueFiles = new Map<string, SessionsDirFileStat>();
  for (const file of [
    ...sessionsDirFiles,
    ...coldArchiveFiles,
    ...promptBlobFiles,
    ...databaseFiles,
  ]) {
    if (!databaseMetadataPaths.has(file.canonicalPath)) {
      uniqueFiles.set(file.canonicalPath, file);
    }
  }
  const databaseWalBytes = [...databaseWalPaths].reduce(
    (sum, databasePath) => sum + (uniqueFiles.get(databasePath)?.size ?? 0),
    0,
  );
  const totalBytes = [...uniqueFiles.values()].reduce((sum, file) => sum + file.size, 0);
  return {
    databaseWalBytes,
    totalBytes,
    ...(trajectoryDatabases && { trajectoryDatabases }),
  };
}

export async function readSessionPromptBlobFiles(
  sessionsDir: string,
): Promise<SessionsDirFileStat[]> {
  const root = path.join(sessionsDir, "skills-prompts", "sha256");
  const prefixEntries = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => []);
  const files: SessionsDirFileStat[] = [];
  for (const prefixEntry of prefixEntries) {
    if (!prefixEntry.isDirectory() || !/^[a-f0-9]{2}$/u.test(prefixEntry.name)) {
      continue;
    }
    const prefixDir = path.join(root, prefixEntry.name);
    const blobEntries = await fs.promises
      .readdir(prefixDir, { withFileTypes: true })
      .catch(() => []);
    for (const blobEntry of blobEntries) {
      if (
        !blobEntry.isFile() ||
        (!/^[a-f0-9]{64}\.txt$/u.test(blobEntry.name) &&
          !isSessionPromptBlobTempArtifactName(blobEntry.name))
      ) {
        continue;
      }
      const file = await readSessionFileStat(path.join(prefixDir, blobEntry.name));
      if (file) {
        files.push(file);
      }
    }
  }
  return files;
}

export function isSessionPromptBlobTempArtifactName(name: string): boolean {
  return /^[a-f0-9]{64}\.txt\.(?:\d+\.)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/u.test(
    name,
  );
}
