import { randomBytes } from "node:crypto";
import fsSync, { constants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { ignoreMissingPath } from "./errno.js";
import { formatErrorMessage } from "./errors.js";
import {
  readGitDirectoryPointerTarget,
  readGitMetadataDirectories,
  readGitWorktreeBacklink,
} from "./git-root.js";
import { readPackageReleaseLeases, packageReleaseLeaseDir } from "./package-release-lease.js";
import {
  PACKAGE_RELEASES_DIR,
  packageReleaseGlobalRoot,
  readPackageReleaseSlotSync,
  type PackageReleaseSlot,
} from "./package-release-slot-path.js";
import { readPackageReleaseIdentity, type PackageReleaseIdentity } from "./package-release-slot.js";
import { isPathStrictlyInside } from "./path-guards.js";
import type { UpdateRunRecord } from "./update-run-record.js";

/** Covers a process that started from a release but has not taken its lease yet. */
export const PACKAGE_RELEASE_MIN_AGE_MS = 24 * 60 * 60 * 1000;

export type PackageReleaseEntry = PackageReleaseIdentity & {
  id: string;
  selected: boolean;
  leased: boolean;
};

const releasesDirOf = (prefix: string) => path.join(prefix, PACKAGE_RELEASES_DIR);

/**
 * Where a release keeps its package: at the link's path below the prefix, or at npm's
 * `lib/node_modules/<name>`, where Git releases lived before they moved out.
 */
function packageRootsIn(releasePrefix: string, selected: PackageReleaseSlot): string[] {
  return [
    ...new Set([
      path.join(releasePrefix, path.relative(selected.prefix, selected.slot)),
      path.join(packageReleaseGlobalRoot(releasePrefix), path.basename(selected.slot)),
      // Windows `npm install -g --prefix` puts the package under `<prefix>/node_modules`.
      path.join(releasePrefix, "node_modules", path.basename(selected.slot)),
    ]),
  ];
}

type GitReleaseAdministration = {
  gitDir: string;
  originalRoot: string;
  root: string;
  checkout: BigIntStats;
  gitfile: BigIntStats;
  directory: BigIntStats;
};

type GitReleaseLock = GitReleaseAdministration & {
  fd: number;
  marker: BigIntStats;
};

function assertReleasePathCurrent(target: string, expected: BigIntStats): void {
  const current = fsSync.lstatSync(target, { bigint: true });
  if (
    current.dev !== expected.dev ||
    current.ino !== expected.ino ||
    current.mtimeNs !== expected.mtimeNs ||
    current.ctimeNs !== expected.ctimeNs
  ) {
    throw new Error(`Release collection path changed: ${target}.`);
  }
}

function assertGitReleaseLockCurrent(lock: GitReleaseLock): void {
  const directory = fsSync.lstatSync(lock.gitDir, { bigint: true });
  if (directory.dev !== lock.directory.dev || directory.ino !== lock.directory.ino) {
    throw new Error(`Git release administration changed: ${lock.gitDir}.`);
  }
  assertGitReleaseMarkerCurrent(lock);
  const registeredRoot = readGitWorktreeBacklink(lock.gitDir);
  if (!registeredRoot || path.relative(registeredRoot, lock.originalRoot) !== "") {
    throw new Error(`Git registration no longer names release ${lock.originalRoot}.`);
  }
}

function assertGitReleaseRetiredCurrent(lock: GitReleaseLock): void {
  assertGitReleaseLockCurrent(lock);
  if (fsSync.lstatSync(lock.originalRoot, { throwIfNoEntry: false })) {
    const replacement = readGitMetadataDirectories(lock.originalRoot);
    if (!replacement || replacement.gitDir === lock.gitDir) {
      throw new Error(
        `Git registration may still belong to a live checkout: ${lock.originalRoot}.`,
      );
    }
  }
}

function assertGitReleaseMarkerCurrent(lock: GitReleaseLock): void {
  const marker = fsSync.lstatSync(path.join(lock.gitDir, "locked"), { bigint: true });
  if (marker.dev !== lock.marker.dev || marker.ino !== lock.marker.ino) {
    throw new Error(`Git release collection lock changed: ${lock.gitDir}.`);
  }
}

/** Quarantine keeps interrupted deletion out of the release inventory. */
async function removeReleaseContainer(
  releasePrefix: string,
  originalPrefix: string,
  doomed: string,
  selected: PackageReleaseSlot,
  container: BigIntStats,
): Promise<string[]> {
  const warnings: string[] = [];
  if (!container.isDirectory()) {
    throw new Error(`Release collection path is not a directory: ${releasePrefix}.`);
  }
  assertReleasePathCurrent(releasePrefix, container);
  const physicalPrefix = await fs.realpath(releasePrefix);
  const owner = (await fs.stat(selected.prefix)).uid;
  const worktrees = new Map<string, GitReleaseAdministration>();
  for (const root of packageRootsIn(releasePrefix, selected)) {
    const physicalRoot = await fs.realpath(root).catch(ignoreMissingPath);
    // Package aliases only own their link, never an outside checkout.
    if (!physicalRoot || !isPathStrictlyInside(physicalPrefix, physicalRoot)) {
      continue;
    }
    const marker = path.join(physicalRoot, ".git");
    const markerStat = await fs.lstat(marker, { bigint: true }).catch(ignoreMissingPath);
    if (!markerStat) {
      continue;
    }
    const checkout = fsSync.lstatSync(physicalRoot, { bigint: true });
    const metadata = readGitMetadataDirectories(physicalRoot);
    if (!metadata) {
      // A completed registration removal may precede an interrupted container deletion.
      if (markerStat.isFile()) {
        const admin = readGitDirectoryPointerTarget(marker, "gitdir: ", constants.O_NOFOLLOW ?? 0);
        if (
          (releasePrefix !== originalPrefix ||
            path.basename(path.dirname(admin)) === "worktrees") &&
          !(await fs.lstat(admin).catch(ignoreMissingPath))
        ) {
          continue;
        }
      }
      throw new Error(`Could not resolve Git metadata for release ${root}.`);
    }
    if (metadata.gitDir === metadata.commonDir) {
      if (path.basename(path.dirname(metadata.gitDir)) === "worktrees") {
        throw new Error(`Git worktree administration is incomplete for release ${root}.`);
      }
      continue;
    }
    const directory = fsSync.lstatSync(metadata.gitDir, { bigint: true });
    const originalRoot = path.join(originalPrefix, path.relative(releasePrefix, physicalRoot));
    const registeredRoot = readGitWorktreeBacklink(metadata.gitDir);
    if (
      path.dirname(metadata.gitDir) !== path.join(metadata.commonDir, "worktrees") ||
      !registeredRoot
    ) {
      throw new Error(`Git registration does not name release ${originalRoot}.`);
    }
    if (await fs.lstat(path.join(metadata.gitDir, "locked")).catch(ignoreMissingPath)) {
      throw new Error(
        `Git release worktree is locked: ${originalRoot}; inspect ${metadata.gitDir} before unlocking.`,
      );
    }
    if (path.relative(registeredRoot, originalRoot) !== "") {
      if (!(await fs.lstat(registeredRoot).catch(ignoreMissingPath))) {
        warnings.push(
          `Retained Git registration ${metadata.gitDir} pointing to missing checkout ${registeredRoot}; inspect it before removing it.`,
        );
        continue;
      }
      throw new Error(`Git registration does not name release ${originalRoot}.`);
    }
    for (const owned of [
      physicalPrefix,
      physicalRoot,
      marker,
      metadata.gitDir,
      metadata.commonDir,
    ]) {
      if ((await fs.lstat(owned)).uid !== owner) {
        throw new Error(`Git release ownership differs from its prefix: ${root}.`);
      }
    }
    if (!worktrees.has(metadata.gitDir)) {
      worktrees.set(metadata.gitDir, {
        gitDir: metadata.gitDir,
        originalRoot,
        root: physicalRoot,
        checkout,
        gitfile: markerStat,
        directory,
      });
    }
  }
  const locks = new Map<number, GitReleaseLock>();
  const failures: unknown[] = [];
  try {
    // Git's existing marker protects cooperating remove/move/prune operations.
    // Never adopt a surviving marker: interrupted retirement requires manual inspection.
    assertReleasePathCurrent(releasePrefix, container);
    for (const administration of worktrees.values()) {
      assertReleasePathCurrent(administration.gitDir, administration.directory);
      assertReleasePathCurrent(administration.root, administration.checkout);
      assertReleasePathCurrent(path.join(administration.root, ".git"), administration.gitfile);
      const fd = fsSync.openSync(path.join(administration.gitDir, "locked"), "wx", 0o600);
      try {
        const lock = { ...administration, fd, marker: fsSync.fstatSync(fd, { bigint: true }) };
        locks.set(fd, lock);
        assertGitReleaseLockCurrent(lock);
      } catch (error) {
        if (!locks.has(fd)) {
          fsSync.closeSync(fd);
        }
        throw error;
      }
    }
    assertReleasePathCurrent(releasePrefix, container);
    for (const lock of locks.values()) {
      assertGitReleaseLockCurrent(lock);
      assertReleasePathCurrent(lock.root, lock.checkout);
      assertReleasePathCurrent(path.join(lock.root, ".git"), lock.gitfile);
    }
    if (releasePrefix !== doomed) {
      await fs.rename(releasePrefix, doomed);
    }
    for (const lock of locks.values()) {
      assertGitReleaseRetiredCurrent(lock);
      // Only this registration is disposable. Never give Git a checkout pathname to delete.
      for (const child of await fs.readdir(lock.gitDir)) {
        if (child !== "locked" && child !== "gitdir") {
          assertGitReleaseRetiredCurrent(lock);
          // Retire only the small Git administration synchronously after admission.
          // Git repair ignores locked; concurrent external repair must be serialized by its caller.
          fsSync.rmSync(path.join(lock.gitDir, child), { recursive: true, force: true });
        }
      }
      assertGitReleaseRetiredCurrent(lock);
      // Keep the backlink available for every check after an awaited deletion.
      fsSync.unlinkSync(path.join(lock.gitDir, "gitdir"));
      fsSync.unlinkSync(path.join(lock.gitDir, "locked"));
      fsSync.closeSync(lock.fd);
      locks.delete(lock.fd);
      // Once protection is gone, a recursive operation could delete a new registration.
      fsSync.rmdirSync(lock.gitDir);
    }
  } catch (error) {
    failures.push(error);
  }
  for (const lock of locks.values()) {
    try {
      // This open descriptor proves which marker we created even if admission rejected the directory.
      assertGitReleaseMarkerCurrent(lock);
      fsSync.unlinkSync(path.join(lock.gitDir, "locked"));
    } catch (error) {
      failures.push(error);
    } finally {
      fsSync.closeSync(lock.fd);
    }
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(
      failures,
      "Git release collection failed; inspect the retained administration.",
    );
  }
  await fs.rm(doomed, { recursive: true, force: true });
  return warnings;
}

/** Releases under the prefix, newest first, with what keeps each one. */
export async function listPackageReleases(slot: string): Promise<PackageReleaseEntry[]> {
  const selected = readPackageReleaseSlotSync(slot);
  if (!selected) {
    return [];
  }
  const releasesDir = releasesDirOf(selected.prefix);
  const entries: (PackageReleaseEntry & { changedAt: number })[] = [];
  for (const id of await fs.readdir(releasesDir)) {
    if (id.startsWith(".")) {
      continue;
    }
    let identity: Awaited<ReturnType<typeof readPackageReleaseIdentity>> | null = null;
    for (const root of packageRootsIn(path.join(releasesDir, id), selected)) {
      identity ??= await readPackageReleaseIdentity(root).catch(() => null);
    }
    const stat = await fs.stat(path.join(releasesDir, id)).catch(() => null);
    if (!identity || !stat) {
      continue;
    }
    entries.push({
      ...identity,
      id,
      selected: id === selected.releaseId,
      leased: readPackageReleaseLeases(selected.prefix, id).live > 0,
      changedAt: stat.mtimeMs,
    });
  }
  return entries
    .toSorted((left, right) => right.changedAt - left.changedAt)
    .map(({ changedAt: _changedAt, ...entry }) => entry);
}

function namedBy(run: UpdateRunRecord): string[] {
  const release = run.origin.packageRelease;
  return release ? [release.from.path, release.to.path] : [];
}

/**
 * Remove a release only when the link does not name it, no lease holds it, no
 * open update run names it, and it was neither selected nor changed in the last
 * 24 hours. A switch stamps the release it deselects. Any doubt keeps the files.
 */
export async function collectPackageReleases(params: {
  slot: string;
  prefix: string;
  /** Releases this process still runs or recovers from. */
  keep?: readonly string[];
  readOpenRuns?: () => Promise<UpdateRunRecord[]>;
  now?: number;
}): Promise<{ removed: string[]; warnings: string[] }> {
  const warnings: string[] = [];
  const removed: string[] = [];
  const selected = readPackageReleaseSlotSync(params.slot);
  if (!selected || selected.prefix !== params.prefix) {
    return { removed, warnings };
  }
  const now = params.now ?? Date.now();
  let openRuns: UpdateRunRecord[];
  try {
    openRuns = await (
      params.readOpenRuns ??
      (async () => {
        const { listUpdateRunsAsync } = await import("./update-run-reader.js");
        return await listUpdateRunsAsync({ active: true });
      })
    )();
  } catch (error) {
    return {
      removed,
      warnings: [
        `Release collection skipped; open update runs are unreadable: ${formatErrorMessage(error)}`,
      ],
    };
  }
  const kept = new Set(
    [...(params.keep ?? []), ...openRuns.flatMap(namedBy)].map((root) => path.resolve(root)),
  );
  const releasesDir = releasesDirOf(selected.prefix);
  const ids = await fs.readdir(releasesDir);
  for (const leftover of ids.filter((id) => id.startsWith(".collecting-"))) {
    const releasePrefix = path.join(releasesDir, leftover);
    const id = /^\.collecting-(.+)-[a-f0-9]+$/u.exec(leftover)?.[1];
    try {
      if (!id || id.startsWith(".")) {
        throw new Error("Unrecognized interrupted release collection directory.");
      }
      warnings.push(
        ...(await removeReleaseContainer(
          releasePrefix,
          path.join(releasesDir, id),
          releasePrefix,
          selected,
          await fs.lstat(releasePrefix, { bigint: true }),
        )),
      );
    } catch (error) {
      warnings.push(`Could not remove release ${releasePrefix}: ${formatErrorMessage(error)}`);
    }
  }
  for (const id of ids) {
    if (id.startsWith(".") || id === selected.releaseId) {
      continue;
    }
    const releasePrefix = path.join(releasesDir, id);
    const stat = await fs.lstat(releasePrefix, { bigint: true }).catch(ignoreMissingPath);
    const leases = readPackageReleaseLeases(selected.prefix, id);
    if (
      !stat?.isDirectory() ||
      packageRootsIn(releasePrefix, selected).some((root) => kept.has(root)) ||
      leases.live > 0 ||
      now - Number(stat.mtimeNs) / 1_000_000 < PACKAGE_RELEASE_MIN_AGE_MS
    ) {
      continue;
    }
    // Move the remaining container out of the release namespace before deleting it.
    const doomed = path.join(releasesDir, `.collecting-${id}-${randomBytes(4).toString("hex")}`);
    try {
      warnings.push(
        ...(await removeReleaseContainer(releasePrefix, releasePrefix, doomed, selected, stat)),
      );
      for (const lease of leases.stale) {
        await fs.rm(lease, { force: true });
      }
      await fs.rm(packageReleaseLeaseDir(releasesDir, id), { recursive: true, force: true });
      removed.push(releasePrefix);
    } catch (error) {
      warnings.push(
        `Could not remove release ${releasePrefix} (collection path ${doomed}): ${formatErrorMessage(error)}`,
      );
    }
  }
  return { removed, warnings };
}
