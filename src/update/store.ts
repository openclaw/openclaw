import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { acquireFileLock } from "@openclaw/fs-safe/file-lock";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveStateDir, resolveConfigPath } from "../config/paths.js";
import { syncDirectoryIfSupported } from "../infra/directory-durability.js";
import { visitDirectoryTreeStrictSync } from "../infra/directory-walk.js";
import { hasErrnoCode, ignoreMissingPath } from "../infra/errno.js";
import { servingGitReleaseSlot } from "../infra/git-release-paths.js";
import { collectPackageReleases } from "../infra/package-release-retention.js";
import { readPackageReleaseSlotSync } from "../infra/package-release-slot-path.js";
import {
  capturePackageReleaseSlot,
  switchPackageReleaseLink,
} from "../infra/package-release-slot.js";
import { isPathInside } from "../infra/path-guards.js";
import { isLockOwnerDefinitelyStale } from "../infra/stale-lock-file.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getFileLockProcessStartTime } from "../shared/pid-alive.js";

const log = createSubsystemLogger("update/store");

export type Trial = {
  v: 2;
  runId: string;
  phase: "pending" | "trial" | "restoring" | "committed" | "rolled-back";
  target: string;
  previous: string;
  buildId?: string;
  version: string;
  createdAt: number;
  attempts: number;
  config?: string;
  acceptCapabilities?: boolean;
  restoring?: Array<{ suffix: string; files: string[] }>;
  outcome?: {
    status: "succeeded" | "rolled-back";
    buildId?: string;
    reason?: string;
    stderrTail?: string;
    downtimeMs?: number;
    at: number;
  };
  reported?: boolean;
};
export type Staging = { id: string; path: string; releaseRoot: string };
export type UpdateLock = {
  runId: string;
  pid: number;
  startedAt: number;
  deadlineMs: number;
  starttime?: number | null;
};

export function resolvePrefix(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateDir(env), "git-install");
}

export async function hasReleaseUpdateOwner(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const prefix = resolvePrefix(env);
  return Boolean(
    readPackageReleaseSlotSync(servingGitReleaseSlot(prefix)) || (await readTrial(prefix))?.v === 2,
  );
}

export async function allocateStaging(
  { id = randomUUID() }: { id?: string } = {},
  prefix = resolvePrefix(),
): Promise<Staging> {
  const staging = path.join(prefix, "releases", `.staging-${id}`);
  await fs.mkdir(path.dirname(staging), { recursive: true });
  await fs.mkdir(staging);
  return { id, path: staging, releaseRoot: path.join(staging, "openclaw") };
}

export async function publishStaging(staging: Staging): Promise<string> {
  const destination = path.join(path.dirname(staging.path), staging.id);
  const links = await stagingLinks(staging);
  await fs.rename(staging.path, destination);
  const moved = (file: string) => path.join(destination, path.relative(staging.path, file));
  for (const link of links) {
    await fs.unlink(moved(link.path));
    await fs.symlink(moved(link.target), moved(link.path), link.type);
  }
  await syncDirectoryIfSupported(path.dirname(destination));
  return moved(staging.releaseRoot);
}

async function stagingLinks(staging: Staging) {
  const found: string[] = [];
  visitDirectoryTreeStrictSync(
    staging.releaseRoot,
    ({ relativePath, dirent }) => {
      if (dirent.isSymbolicLink()) {
        found.push(path.join(staging.releaseRoot, relativePath));
      }
    },
    { maxEntries: Number.MAX_SAFE_INTEGER },
  );
  const links: Array<{ path: string; target: string; type: "junction" | "file" }> = [];
  for (const link of found) {
    const target = await fs.readlink(link);
    if (!path.isAbsolute(target) || !isPathInside(staging.path, target)) {
      continue;
    }
    const stat = await fs.stat(target).catch(() => undefined);
    if (stat) {
      links.push({ path: link, target, type: stat.isDirectory() ? "junction" : "file" });
    }
  }
  return links;
}

async function readJson<T>(file: string): Promise<T | null> {
  const raw = await fs.readFile(file, "utf8").catch(ignoreMissingPath);
  // SAFETY: these files are written only by this module's own writers for the same type.
  return raw === undefined ? null : (JSON.parse(raw) as T);
}

export async function atomicWrite(file: string, data: string, mode = 0o600): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}-${randomUUID()}`;
  const handle = await fs.open(temporary, "wx", mode);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temporary, file);
  await syncDirectoryIfSupported(path.dirname(file));
}

export function readTrial(prefix = resolvePrefix()): Promise<Trial | null> {
  return readJson<Trial>(path.join(prefix, "releases", ".trial"));
}

export function writeTrial(trial: Trial, prefix = resolvePrefix()): Promise<void> {
  return atomicWrite(path.join(prefix, "releases", ".trial"), JSON.stringify(trial));
}

export async function removeTrial(prefix = resolvePrefix()): Promise<void> {
  await fs.rm(path.join(prefix, "releases", ".trial"), { force: true });
  await syncDirectoryIfSupported(path.join(prefix, "releases"));
}

export async function createTrialPending(
  input: Pick<
    Trial,
    "runId" | "target" | "previous" | "version" | "buildId" | "acceptCapabilities"
  >,
  prefix = resolvePrefix(),
): Promise<Trial> {
  const previous = await readTrial(prefix);
  if (previous?.phase === "trial" || previous?.phase === "restoring") {
    throw new Error(`An update trial is already ${previous.phase} (${previous.runId}).`);
  }
  const trial: Trial = {
    ...input,
    v: 2,
    phase: "pending",
    createdAt: 0,
    attempts: 0,
    config: resolveConfigPath(process.env),
  };
  await writeTrial(trial, prefix);
  return trial;
}

function ownerDead(lock: Record<string, unknown>): boolean {
  return (
    isLockOwnerDefinitelyStale({ payload: lock }) ||
    (lock.starttime === undefined &&
      typeof lock.pid === "number" &&
      Number.isSafeInteger(lock.pid) &&
      lock.pid > 0 &&
      typeof lock.startedAt === "number" &&
      typeof lock.deadlineMs === "number" &&
      Date.now() - lock.startedAt > lock.deadlineMs)
  );
}

export async function readUpdateLock(
  prefix = resolvePrefix(),
): Promise<(UpdateLock & { dead: boolean }) | null> {
  const lock = await readJson<UpdateLock>(path.join(prefix, "releases", ".update.lock"));
  return lock ? { ...lock, dead: ownerDead(lock) } : null;
}

export async function acquireUpdateLock(
  input: Pick<UpdateLock, "runId" | "deadlineMs">,
  prefix = resolvePrefix(),
): Promise<UpdateLockAcquisition> {
  const acquired = await takeUpdateLock(input, prefix);
  if (acquired.acquired && acquired.reclaimedRunId) {
    // The previous owner is dead and we now hold the lock, so any staging tree
    // it left behind (`.staging-<id>`, up to hundreds of MB) can never publish.
    await removeOrphanedStagingDirs(prefix);
  }
  return acquired;
}

type UpdateLockAcquisition =
  | { acquired: true; lock: UpdateLock; release: () => Promise<void>; reclaimedRunId?: string }
  | { acquired: false; lock: UpdateLock };

async function takeUpdateLock(
  input: Pick<UpdateLock, "runId" | "deadlineMs">,
  prefix: string,
  expected?: UpdateLock,
): Promise<UpdateLockAcquisition> {
  const file = path.join(prefix, "releases", ".update.lock");
  await fs.mkdir(path.dirname(file), { recursive: true });
  const lock: UpdateLock = {
    ...input,
    pid: process.pid,
    startedAt: Date.now(),
    starttime: getFileLockProcessStartTime(process.pid),
  };
  let reclaimedRunId: string | undefined;
  const reclaimableLock = (payload: unknown) => {
    const incumbent = asNullableRecord(payload);
    return incumbent &&
      typeof incumbent.pid === "number" &&
      (!expected || Object.entries(expected).every(([key, value]) => incumbent[key] === value)) &&
      ownerDead(incumbent)
      ? incumbent
      : null;
  };
  try {
    const held = await acquireFileLock(file, {
      managerKey: "openclaw.update.prepare",
      lockPath: file,
      payload: () => lock,
      retry: { retries: 0 },
      staleRecovery: "remove-if-unchanged",
      shouldReclaim: ({ payload }) => Boolean(reclaimableLock(payload)),
      shouldRemoveStaleLock: ({ payload }) => {
        const incumbent = reclaimableLock(payload);
        if (incumbent && typeof incumbent.runId === "string") {
          reclaimedRunId = incumbent.runId;
        }
        return Boolean(incumbent);
      },
      retainOnExit: true,
    });
    return { acquired: true, lock, release: () => held.release(), reclaimedRunId };
  } catch (error) {
    if (hasErrnoCode(error, "file_lock_timeout") || hasErrnoCode(error, "file_lock_stale")) {
      const incumbent = await readUpdateLock(prefix);
      if (incumbent) {
        return { acquired: false, lock: incumbent };
      }
    }
    throw error;
  }
}

export async function retireDeadUpdateLock(
  { runId, pid, startedAt, deadlineMs, starttime }: UpdateLock,
  prefix = resolvePrefix(),
) {
  const expected = { runId, pid, startedAt, deadlineMs, starttime };
  const held = await takeUpdateLock({ runId, deadlineMs: 0 }, prefix, expected);
  if (held.acquired) {
    try {
      // While holding the lock no other updater can be staging, so leftovers
      // from the dead run (or earlier interrupted runs) are safe to remove.
      await removeOrphanedStagingDirs(prefix);
    } finally {
      await held.release();
    }
  }
}

async function removeOrphanedStagingDirs(prefix: string): Promise<void> {
  const releasesDir = path.join(prefix, "releases");
  const entries = await fs.readdir(releasesDir).catch(ignoreMissingPath);
  for (const name of entries ?? []) {
    if (!name.startsWith(".staging-")) {
      continue;
    }
    const dir = path.join(releasesDir, name);
    try {
      await fs.rm(dir, { recursive: true, force: true });
    } catch (error) {
      log.warn(`Could not remove interrupted staging directory ${dir}: ${String(error)}`);
    }
  }
}

export async function switchLink(target: string, prefix = resolvePrefix()): Promise<void> {
  const slot = path.join(prefix, "openclaw");
  const current = await fs.lstat(slot).catch(ignoreMissingPath);
  if (!current) {
    const temporary = path.join(prefix, `.openclaw.release-link-${process.pid}-${randomUUID()}`);
    await fs.symlink(path.resolve(prefix, target), temporary, "junction");
    await fs.rename(temporary, slot);
    await syncDirectoryIfSupported(prefix);
    return;
  }
  const capture = await capturePackageReleaseSlot(slot);
  if (capture.kind !== "link") {
    throw new Error(`${slot} is not a release link.`);
  }
  await switchPackageReleaseLink({
    slot,
    target: process.platform === "win32" ? path.resolve(prefix, target) : target,
    expected: capture,
    assertCurrent: () => {},
  });
}

export async function collectReleases(prefix = resolvePrefix()) {
  const trial = await readTrial(prefix);
  return collectPackageReleases({
    prefix,
    slot: path.join(prefix, "openclaw"),
    keep: trial ? [trial.target, trial.previous].map((target) => path.resolve(prefix, target)) : [],
  });
}
