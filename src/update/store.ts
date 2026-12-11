import { randomUUID } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { acquireFileLock } from "@openclaw/fs-safe/file-lock";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveStateDir, resolveConfigPath } from "../config/paths.js";
import { syncDirectoryIfSupported } from "../infra/directory-durability.js";
import { hasErrnoCode } from "../infra/errno.js";
import { servingGitReleaseSlot } from "../infra/git-release-paths.js";
import { collectPackageReleases } from "../infra/package-release-retention.js";
import { readPackageReleaseSlotSync } from "../infra/package-release-slot-path.js";
import {
  capturePackageReleaseSlot,
  switchPackageReleaseLink,
} from "../infra/package-release-slot.js";
import { isPathInside } from "../infra/path-guards.js";
import { isLockOwnerDefinitelyStale } from "../infra/stale-lock-file.js";
import { getFileLockProcessStartTime } from "../shared/pid-alive.js";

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
    /** Launcher-measured monotonic ms from the old Gateway's exit to the new one's ready. */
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
  /** Absent for older writers; null means this writer could not observe its birth identity. */
  starttime?: number | null;
};

export function resolvePrefix(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateDir(env), "git-install");
}

/** A published release or trial keeps the resident owner, including before first activation. */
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
  await fs.rename(staging.path, destination);
  const releaseRoot = path.join(destination, path.relative(staging.path, staging.releaseRoot));
  // Windows junctions record absolute staging paths that the rename retires, both in
  // dist and inside the pnpm store's own dependency links; rebase every link in the
  // release so bundled plugin deps stay resolvable through the whole chain.
  await rebaseStagingLinks(releaseRoot, staging.releaseRoot, releaseRoot);
  await syncDirectoryIfSupported(path.dirname(destination));
  return releaseRoot;
}

type StagingLink = { path: string; recorded: string; type: "junction" | "file" };

/**
 * Rewrites release links pointing into the retired staging tree; other links are left as-is.
 *
 * Links are collected before any rewrite because a link's target may itself be a link that
 * still resolves into staging: rewriting a chain in place would make outer links undecidable
 * once their inner hop moves, and deciding them by traversal order misses valid chains.
 */
async function rebaseStagingLinks(root: string, oldRoot: string, newRoot: string): Promise<void> {
  const links = await collectStagingLinks(root, oldRoot, newRoot);
  for (const link of links) {
    await fs.unlink(link.path);
    await fs.symlink(
      path.join(newRoot, path.relative(oldRoot, link.recorded)),
      link.path,
      link.type,
    );
  }
}

async function collectStagingLinks(
  root: string,
  oldRoot: string,
  newRoot: string,
): Promise<StagingLink[]> {
  const links: StagingLink[] = [];
  const seen = new Set<string>();
  async function walk(dir: string): Promise<void> {
    // Junctions can revisit a directory; walk each real path once.
    const real = await fs.realpath(dir);
    if (seen.has(real)) {
      return;
    }
    seen.add(real);
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        return;
      }
      throw error;
    }
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(entryPath);
        continue;
      }
      if (!entry.isSymbolicLink()) {
        continue;
      }
      const recorded = path.resolve(path.dirname(entryPath), await fs.readlink(entryPath));
      if (!isPathInside(oldRoot, recorded)) {
        continue;
      }
      // The target's own link type, not its current existence: the staging tree is retired.
      let target: Stats;
      try {
        target = await fs.lstat(path.join(newRoot, path.relative(oldRoot, recorded)));
      } catch (error) {
        // The staging target was already absent before publish; keep the link verbatim.
        if (hasErrnoCode(error, "ENOENT")) {
          continue;
        }
        throw error;
      }
      links.push({ path: entryPath, recorded, type: target.isDirectory() ? "junction" : "file" });
    }
  }
  await walk(root);
  return links;
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    // SAFETY: these files are written only by this module's own writers for the same type.
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return null;
    }
    throw error;
  }
}

async function atomicJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}-${randomUUID()}`;
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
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
  return atomicJson(path.join(prefix, "releases", ".trial"), trial);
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
  // v2026.12.1-beta.2 wrote no birth identity. Preserve those locks' existing expiry
  // until retired; new writers include starttime even when identity is unknown.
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
  return takeUpdateLock(input, prefix);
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
    // Birth identity protects live owners; the provider serializes reclamation
    // and binds release to this acquisition, preserving any successor.
    const held = await acquireFileLock(file, {
      managerKey: "openclaw.update.prepare",
      lockPath: file,
      payload: () => lock,
      retry: { retries: 0 },
      staleRecovery: "remove-if-unchanged",
      shouldReclaim: ({ payload }) => Boolean(reclaimableLock(payload)),
      shouldRemoveStaleLock: ({ payload }) => {
        const incumbent = reclaimableLock(payload);
        // Capture under the reclaim guard; an earlier snapshot can miss an exiting owner.
        if (incumbent && typeof incumbent.runId === "string") {
          reclaimedRunId = incumbent.runId;
        }
        return Boolean(incumbent);
      },
      // Gateway readiness must still find an interrupted preparer's run after exit.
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

/** A stale readiness observation may retire only that dead owner, never its successor. */
export async function retireDeadUpdateLock(
  { runId, pid, startedAt, deadlineMs, starttime }: UpdateLock,
  prefix = resolvePrefix(),
) {
  // Observations also carry a derived dead flag; compare only canonical custody metadata.
  const expected = { runId, pid, startedAt, deadlineMs, starttime };
  const held = await takeUpdateLock({ runId, deadlineMs: 0 }, prefix, expected);
  if (held.acquired) {
    await held.release();
  }
}

export async function switchLink(target: string, prefix = resolvePrefix()): Promise<void> {
  const slot = path.join(prefix, "openclaw");
  const current = await fs.lstat(slot).catch((error: unknown) => {
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
    return null;
  });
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
