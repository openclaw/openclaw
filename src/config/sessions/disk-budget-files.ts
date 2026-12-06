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

// A removed empty file is success; bytes alone cannot signal removal.
export type FileRemovalResult = Result<number, "not-removed">;

export async function removeFileIfExists(filePath: string): Promise<FileRemovalResult> {
  const stat = await fs.promises.stat(filePath).catch(() => null);
  if (!stat?.isFile()) {
    return err("not-removed");
  }
  getOpenClawDatabaseMaintenanceScope()?.assertAdmission();
  // Forced removal would count paths another cleanup already removed after stat.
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
  // Skip rollback archives before concurrent stats so retained bytes cannot evict live sessions.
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
    for (const filePath of [databasePath, `${databasePath}-wal`]) {
      const file = await readSessionFileStat(filePath);
      if (file) {
        files.push(file);
      }
    }
  }
  return files;
}

/** Doctor's pre-migration images of these databases; Doctor alone retains and retires them. */
function createDoctorRecoveryImageMatcher(databasePaths: readonly string[]) {
  // A linked database is backed up under its physical name.
  const owners = databasePaths
    .flatMap((databasePath) => [databasePath, canonicalizePathForComparison(databasePath)])
    .map((owner) => ({
      directory: canonicalizePathForComparison(path.dirname(owner)),
      name: path.basename(owner),
    }));
  return (file: SessionsDirFileStat) => {
    const directory = path.dirname(file.canonicalPath);
    return owners.some(
      (owner) =>
        owner.directory === directory && isDoctorMigrationBackupPath(owner.name, file.name),
    );
  };
}

/** Measures current physical session artifacts plus the agent SQLite main file and WAL. */
export async function readSessionPhysicalDiskUsage(
  storePath: string,
): Promise<SessionPhysicalDiskUsage> {
  const sessionsDir = resolveSessionArtifactDirectory(storePath);
  const sessionsDirFiles = await readSessionsDirFiles(sessionsDir);
  const coldArchiveFiles = await readSessionsDirFiles(path.join(sessionsDir, "cold"));
  const promptBlobFiles = await readSessionPromptBlobFiles(sessionsDir);
  const candidates = listSqliteTargetCandidatePathsForSessionStorePath(storePath);
  // Only sibling stores need database ownership inspection.
  const databasePaths =
    candidates.length === 1
      ? candidates
      : (
          await import("./session-sqlite-target.js")
        ).listDurableSqliteTargetPathsForSessionStorePath(storePath);
  const databaseFiles = await readSqliteDatabaseFiles(databasePaths);
  const databaseMetadataPaths = new Set(
    databasePaths.flatMap((databasePath) =>
      ["-shm", ".seal"].map((suffix) => canonicalizePathForComparison(`${databasePath}${suffix}`)),
    ),
  );
  const databaseWalPaths = new Set(
    databaseFiles.filter((file) => file.path.endsWith("-wal")).map((file) => file.canonicalPath),
  );
  // Session maintenance cannot reclaim Doctor's images, so their bytes are not its budget.
  const isDoctorRecoveryImage = createDoctorRecoveryImageMatcher(databasePaths);
  const uniqueFiles = new Map<string, SessionsDirFileStat>();
  for (const file of [
    ...sessionsDirFiles,
    ...coldArchiveFiles,
    ...promptBlobFiles,
    ...databaseFiles,
  ]) {
    if (!databaseMetadataPaths.has(file.canonicalPath) && !isDoctorRecoveryImage(file)) {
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
