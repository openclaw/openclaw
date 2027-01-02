import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { getChildLogger } from "../logging/logger.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { backupScratchName, listBackupScratch } from "./backup-scratch-listing.js";
import { listDirectoryTreeStrict } from "./directory-walk.js";
import { ignoreMissingPath, isMissingPathError } from "./errno.js";
import { formatErrorMessage } from "./errors.js";
import { root as createRoot, type Root } from "./fs-safe.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerEnv,
  resolveRuntimeWorkerUrl,
} from "./runtime-worker-url.js";
import { retireSqliteDatabaseAdmissionForPath } from "./sqlite-database-admission.js";
import { isSqliteLockError } from "./sqlite-error-diagnostics.js";
import { createPrivateSqliteTempDirectory } from "./sqlite-private-directory.js";
import {
  isSqliteSnapshotStagingName,
  isSqliteSnapshotTemporaryPayload,
  SQLITE_SNAPSHOT_PREFIX,
} from "./sqlite-snapshot-retirement.js";
import {
  acquireSqliteStagingToken,
  SQLITE_STAGING_TOKEN_FILES,
  SqliteStagingRetiredError,
  type SqliteStagingToken,
} from "./sqlite-staging-token.js";

const ownedPrefix = "openclaw-backup-owned-";
const retiredPrefix = "openclaw-backup-retired-";

export type BackupScratch = { directory: string; release: SqliteStagingToken; boundary: Root };

export type BackupScratchReport = {
  reclaimed: string[];
  alreadyReclaimed: string[];
  active: string[];
  unchecked: string[];
  warnings: string[];
};

export async function createBackupScratchDirectory(root: string): Promise<BackupScratch> {
  let claim = await claimBackupScratchDirectory(root);
  if ("lost" in claim) {
    claim = await claimBackupScratchDirectory(root);
  }
  if ("lost" in claim) {
    throw new Error(
      "Couldn't create a temporary folder for the backup because another backup or Doctor was cleaning up. Wait for it to finish, then try again.",
      { cause: claim.lost },
    );
  }
  return claim;
}

async function claimBackupScratchDirectory(
  root: string,
): Promise<BackupScratch | { lost: unknown }> {
  const directory = await createPrivateSqliteTempDirectory(root, ownedPrefix);
  let boundary: Root | undefined;
  try {
    boundary = await createRoot(directory);
    const observed = await fs.lstat(directory, { bigint: true });
    const admitted = await boundary.stat(".");
    if (
      !observed.isDirectory() ||
      !admitted.exactIdentity ||
      !sameFileIdentity(observed, admitted.exactIdentity)
    ) {
      throw new Error("Backup scratch directory identity changed");
    }
    return {
      directory,
      boundary,
      release: acquireSqliteStagingToken(directory, "create", { exclusiveCreate: true }),
    };
  } catch (error) {
    if (
      isSqliteLockError(error) ||
      error instanceof SqliteStagingRetiredError ||
      (await wasScratchReclaimed(directory))
    ) {
      return { lost: error };
    }
    await cleanupBackupScratchDirectory(directory, boundary);
    throw error;
  }
}

function reportScratchMessage(
  message: string,
  log?: (message: string) => void,
  level: "warn" | "info" = "warn",
): void {
  try {
    if (log) {
      log(message);
      return;
    }
  } catch {}
  try {
    getChildLogger({ subsystem: "infra/backup" })[level](message);
  } catch {}
}

async function wasScratchReclaimed(directory: string): Promise<boolean> {
  try {
    await fs.lstat(directory);
    return false;
  } catch (inspectionError) {
    return isMissingPathError(inspectionError);
  }
}

type ScratchLayout =
  | "root"
  | "snapshot"
  | "verification"
  | "sqlite"
  | "payload"
  | "readonly"
  | "trajectory"
  | "logs";

function scratchChild(layout: ScratchLayout, name: string): ScratchLayout | undefined {
  if (layout === "payload" || (layout === "root" && name === "payload")) {
    return "payload";
  }
  if (layout === "root" && /^state-snapshot-(?:no-legacy|attempt-[1-3])$/u.test(name)) {
    return "snapshot";
  }
  if (layout === "snapshot" && name === "legacy-verification") {
    return "verification";
  }
  if (layout === "trajectory" && name === "logs") {
    return "logs";
  }
  if (layout === "root" || layout === "snapshot") {
    if (/^\.trajectory-backup-[A-Za-z0-9]{6}$/u.test(name)) {
      return "trajectory";
    }
    if (name.startsWith(SQLITE_SNAPSHOT_PREFIX) && isSqliteSnapshotStagingName(name)) {
      return "readonly";
    }
    if (
      /^\.sqlite-publish-(?:[A-Za-z0-9]{6}|[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/u.test(
        name,
      )
    ) {
      return "sqlite";
    }
  }
  if (
    (layout === "root" || layout === "snapshot" || layout === "verification") &&
    /^\.sqlite-(?:snapshot-|publish-[\da-f-]{36}-)(?:[A-Za-z0-9]{6}|[\da-f-]{36})$/u.test(name)
  ) {
    return "sqlite";
  }
  return undefined;
}

function isScratchFile(layout: ScratchLayout, name: string): boolean {
  switch (layout) {
    case "payload":
      return true;
    case "trajectory":
      return false;
    case "logs":
      return /^[a-f0-9]{64}\.log$/u.test(name);
    case "readonly":
      return (
        isSqliteSnapshotTemporaryPayload(name) ||
        SQLITE_STAGING_TOKEN_FILES.some((control) => control === name) ||
        /^database\.sqlite(?:\.partial)?(?:-wal|-shm|-journal)?$/u.test(name)
      );
    case "sqlite":
      return /^database\.sqlite(?:-wal|-shm|-journal)?$/u.test(name);
    default:
      return (
        (layout === "root" &&
          (SQLITE_STAGING_TOKEN_FILES.some((control) => control === name) ||
            /^config-\d+$/u.test(name) ||
            /^candidate-\d+$/u.test(name) ||
            name === "archive.tar.gz")) ||
        ((layout === "root" || layout === "snapshot") &&
          (name === "sqlite-header-index" || name === "sqlite-header-index-journal")) ||
        /^(?:openclaw-state-db-\d+\.sqlite(?:-wal|-shm|-journal)?|legacy-audit-raw-\d+\.jsonl)$/u.test(
          name,
        )
      );
  }
}

type ScratchCopy = { directory: string; empty: boolean };

async function inspectScratchPayload(
  directory: string,
  layout: ScratchLayout = "root",
  copies?: ScratchCopy[],
): Promise<void> {
  const names = await fs.readdir(directory);
  if (layout === "readonly") {
    copies?.push({ directory, empty: names.length === 0 });
  }
  for (const name of names) {
    const location = path.join(directory, name);
    const item = await fs.lstat(location);
    if (process.getuid && item.uid !== process.getuid()) {
      throw new Error(`Scratch file ownership is unknown: ${location}`);
    }
    if (item.isDirectory()) {
      const nested = scratchChild(layout, name);
      if (nested) {
        await inspectScratchPayload(location, nested, copies);
        continue;
      }
    } else if (item.isFile() && isScratchFile(layout, name)) {
      continue;
    }
    throw new Error(`Unrecognized backup scratch content: ${location}`);
  }
}

async function retireScratchCopies(
  boundary: Root,
  copies: ScratchCopy[],
  scratchLocked: boolean,
): Promise<void> {
  if (!copies.length) {
    return;
  }
  const held = new Set<string>();
  using cleanup = new DisposableStack();
  const tokens = copies.map(({ directory, empty }) => {
    // A crash can leave an empty directory between mkdir and owner token creation.
    const token = acquireSqliteStagingToken(directory, "reclaim", {
      allowMissing: scratchLocked && empty,
    });
    cleanup.defer(token);
    const relative = path.relative(boundary.rootReal, directory);
    held.add(relative);
    held.add(path.dirname(relative));
    return token;
  });
  // SQLite may need a page or journal to mark retirement on a full volume.
  // Free payload first, keeping all copies locked and their owner files in place.
  await removeBackupScratchPayload(boundary, held);
  for (const token of tokens) {
    token(true);
  }
}

async function retireBackupScratchDatabaseAdmissions(directory: string): Promise<void> {
  const limit = Number.MAX_SAFE_INTEGER;
  for (const { relativePath, dirent } of await listDirectoryTreeStrict(directory, {
    maxDepth: limit,
    maxEntries: limit,
  })) {
    if (
      dirent.isFile() &&
      !SQLITE_STAGING_TOKEN_FILES.some((control) => control === relativePath)
    ) {
      retireSqliteDatabaseAdmissionForPath(path.join(directory, relativePath));
    }
  }
}

async function removeBackupScratchPayload(
  boundary: Root,
  held?: ReadonlySet<string>,
  directory = ".",
): Promise<void> {
  for await (const entry of boundary.entries(directory)) {
    const relative = path.join(directory, entry.name);
    if (held?.has(relative)) {
      await removeBackupScratchPayload(boundary, held, relative);
    } else if (!SQLITE_STAGING_TOKEN_FILES.some((control) => control === entry.name)) {
      await boundary.remove(relative, {
        recursive: true,
        force: true,
        mutationSymlinks: "reject",
        maxEntries: Infinity,
        maxDepth: Infinity,
      });
    }
  }
}

async function cleanupBackupScratchDirectory(
  initialDirectory: string,
  initialBoundary: Root | undefined,
  log?: (message: string) => void,
): Promise<
  | { status: "reclaimed" }
  | { status: "already-reclaimed"; directory: string }
  | { status: "failed"; warning: string }
> {
  let directory = initialDirectory;
  let boundary = initialBoundary;
  try {
    if (boundary && !path.basename(directory).startsWith(retiredPrefix)) {
      const expected = (await boundary.stat(".")).exactIdentity;
      if (!expected) {
        throw new Error("Backup scratch directory identity unavailable");
      }
      const parent = await createRoot(path.dirname(directory));
      const retiredPath =
        process.platform === "win32"
          ? path.join(parent.rootReal, `${retiredPrefix}${crypto.randomUUID()}`)
          : await createPrivateSqliteTempDirectory(parent.rootReal, retiredPrefix);
      const reservation =
        process.platform === "win32" ? undefined : await fs.lstat(retiredPath, { bigint: true });
      await parent.move(path.basename(directory), path.basename(retiredPath), {
        overwrite: reservation !== undefined,
        mutationSymlinks: "reject",
        assertBeforeMutation: () => {
          const current = fsSync.lstatSync(directory, { bigint: true });
          const destination = reservation && fsSync.lstatSync(retiredPath, { bigint: true });
          if (
            !current.isDirectory() ||
            !sameFileIdentity(expected, current) ||
            (reservation &&
              (!destination?.isDirectory() || !sameFileIdentity(reservation, destination)))
          ) {
            throw new Error("Backup scratch directory identity changed");
          }
        },
      });
      directory = retiredPath;
      boundary = await createRoot(directory);
      const retired = await boundary.stat(".");
      if (!retired.exactIdentity || !sameFileIdentity(expected, retired.exactIdentity)) {
        throw new Error("Retired backup scratch directory identity changed");
      }
    }
    if (boundary) {
      for (const control of SQLITE_STAGING_TOKEN_FILES) {
        await boundary.remove(control, { force: true, mutationSymlinks: "reject" });
      }
      await boundary.stat(".");
    }
    await fs.rmdir(directory);
    return { status: "reclaimed" };
  } catch (error) {
    if (await wasScratchReclaimed(directory)) {
      return { status: "already-reclaimed", directory };
    }
    const warning = `Backup scratch cleanup failed at ${directory}: ${formatErrorMessage(error)}. Run \`openclaw doctor --fix\` to retry cleanup.`;
    reportScratchMessage(warning, log);
    return { status: "failed", warning };
  }
}

export async function finishBackupScratch(
  scratch: BackupScratch,
  log?: (message: string) => void,
): Promise<string | undefined> {
  let retirementFailure: unknown;
  try {
    scratch.release = scratch.release.beginRetirement();
    await retireBackupScratchDatabaseAdmissions(scratch.directory);
    await removeBackupScratchPayload(scratch.boundary);
    scratch.release(true);
  } catch (error) {
    retirementFailure = error;
  }
  try {
    scratch.release();
  } catch (error) {
    retirementFailure ??= error;
  }
  if (retirementFailure) {
    const warning = `Backup scratch retirement failed at ${scratch.directory}: ${formatErrorMessage(retirementFailure)}. Scratch was preserved.`;
    reportScratchMessage(warning, log);
    return warning;
  }
  const cleanup = await cleanupBackupScratchDirectory(scratch.directory, scratch.boundary, log);
  if (cleanup.status === "already-reclaimed") {
    reportScratchMessage(`Backup scratch already reclaimed: ${cleanup.directory}`, log, "info");
  }
  return cleanup.status === "failed" ? cleanup.warning : undefined;
}

async function readScratchRoot(folder: string, timeoutMs?: number) {
  if (timeoutMs === undefined || folder === os.tmpdir()) {
    return listBackupScratch(folder);
  }
  const worker = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.backupScratchProbe);
  const result = await runCommandWithTimeout(
    [process.execPath, ...resolveRuntimeWorkerArgv(worker), folder],
    { timeoutMs, killSignal: "SIGKILL", baseEnv: resolveRuntimeWorkerEnv(worker, process.env) },
  );
  if (result.termination === "timeout") {
    throw new Error("The folder took too long to open. Check that OpenClaw can read it.");
  }
  if (result.stdoutTruncatedBytes || result.outputLimitExceeded || result.outputErrorStream) {
    throw new Error("The folder listing was incomplete. Doctor skipped this folder.");
  }
  if (result.code !== 0) {
    if (result.stdout === "ENOTDIR") {
      throw new Error("This path no longer points to a folder.");
    }
    if (result.stdout === "EACCES" || result.stdout === "EPERM") {
      throw new Error("Access denied. Check that OpenClaw can read this folder.");
    }
    throw new Error("Couldn’t read the backup folder.");
  }
  if (!result.stdout) {
    return undefined;
  }
  const [root, ...names] = result.stdout.split("\0");
  if (!root || !path.isAbsolute(root) || names.some((name) => !backupScratchName.test(name))) {
    throw new Error("Couldn’t verify the backup folder listing.");
  }
  return { root, names };
}

export async function maintainBackupScratch(params: {
  roots?: readonly string[];
  probeTimeoutMs?: number;
  repair: boolean;
  log?: (message: string) => void;
}): Promise<BackupScratchReport> {
  const report: BackupScratchReport = {
    reclaimed: [],
    alreadyReclaimed: [],
    active: [],
    unchecked: [],
    warnings: [],
  };
  const roots = new Set<string>();
  for (const folder of params.roots ?? [os.tmpdir()]) {
    try {
      const listing = await readScratchRoot(folder, params.probeTimeoutMs);
      if (!listing || roots.has(listing.root)) {
        continue;
      }
      const { root, names } = listing;
      roots.add(root);
      for (const name of names) {
        const directory = path.join(root, name);
        let release: SqliteStagingToken | undefined;
        try {
          const before = await fs.lstat(directory, { bigint: true });
          if (!before.isDirectory()) {
            report.warnings.push(
              `Backup scratch entry preserved at ${directory}: not a directory. Inspect it before manual cleanup.`,
            );
            continue;
          }
          if (process.getuid && before.uid !== BigInt(process.getuid())) {
            continue;
          }
          const token = await fs
            .lstat(path.join(directory, SQLITE_STAGING_TOKEN_FILES[0]))
            .catch(ignoreMissingPath);
          const owned = name.startsWith(ownedPrefix);
          if (!params.repair || (!token && !owned)) {
            await inspectScratchPayload(directory);
          }
          if (!token && !owned && !name.startsWith(retiredPrefix)) {
            report.warnings.push(
              `Legacy backup scratch at ${directory} has no lifetime token. Confirm older backup processes have stopped before removing it.`,
            );
            continue;
          }
          if (!params.repair) {
            report.unchecked.push(directory);
            continue;
          }
          if (token || owned) {
            release = acquireSqliteStagingToken(directory, "reclaim", { allowMissing: owned });
          }
          const boundary = await createRoot(directory);
          const current = await fs.lstat(directory, { bigint: true });
          const admitted = await boundary.stat(".");
          if (
            !current.isDirectory() ||
            !sameFileIdentity(before, current) ||
            !admitted.exactIdentity ||
            !sameFileIdentity(before, admitted.exactIdentity)
          ) {
            throw new Error("Scratch directory identity changed");
          }
          const copies: ScratchCopy[] = [];
          await inspectScratchPayload(directory, "root", copies);
          await retireScratchCopies(boundary, copies, release !== undefined);
          await removeBackupScratchPayload(boundary);
          release?.(true);
          const cleanup = await cleanupBackupScratchDirectory(directory, boundary, () => {});
          if (cleanup.status === "failed") {
            report.warnings.push(cleanup.warning);
          } else if (cleanup.status === "already-reclaimed") {
            report.alreadyReclaimed.push(cleanup.directory);
          } else {
            report.reclaimed.push(directory);
          }
        } catch (error) {
          if (isSqliteLockError(error)) {
            report.active.push(directory);
          } else if (await wasScratchReclaimed(directory)) {
            report.alreadyReclaimed.push(directory);
          } else {
            report.warnings.push(
              `Backup scratch preserved at ${directory}: ${formatErrorMessage(error)}`,
            );
          }
        } finally {
          try {
            release?.();
          } catch (error) {
            report.warnings.push(
              `Backup scratch token release failed at ${directory}: ${formatErrorMessage(error)}`,
            );
          }
        }
      }
    } catch (error) {
      report.warnings.push(
        `Cannot inspect backup scratch in ${folder}: ${formatErrorMessage(error)}`,
      );
    }
  }
  for (const warning of report.warnings) {
    reportScratchMessage(warning, params.log);
  }
  for (const directory of report.alreadyReclaimed) {
    reportScratchMessage(`Backup scratch already reclaimed: ${directory}`, params.log, "info");
  }
  return report;
}
