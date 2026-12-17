import { randomBytes } from "node:crypto";
import fsSync, { constants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { tryReadJson } from "@openclaw/fs-safe/json";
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
import { realpathOrResolve } from "./path-existence.js";
import { isPathStrictlyInside } from "./path-guards.js";
import type { UpdateRunRecord } from "./update-run-record.js";

export const PACKAGE_RELEASE_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const OPEN_RUN_LIMIT = 100;
class ReleaseInUse extends Error {}
type CollectionSlot = Pick<PackageReleaseSlot, "slot" | "prefix"> & { releaseId: string | null };

export type PackageReleaseEntry = PackageReleaseIdentity & {
  id: string;
  selected: boolean;
  leased: boolean;
};

const isInternalEntry = (id: string) => id.startsWith(".") && !id.startsWith(".staging-");
const releasesDirOf = (prefix: string) => path.join(prefix, PACKAGE_RELEASES_DIR);

function packageRootsIn(releasePrefix: string, selected: CollectionSlot): string[] {
  return [
    ...new Set([
      path.join(releasePrefix, path.relative(selected.prefix, selected.slot)),
      path.join(packageReleaseGlobalRoot(releasePrefix), path.basename(selected.slot)),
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

async function removeReleaseContainer(
  releasePrefix: string,
  originalPrefix: string,
  doomed: string,
  selected: CollectionSlot,
  container: BigIntStats,
): Promise<string[]> {
  const warnings: string[] = [];
  if (!container.isDirectory()) {
    throw new Error(`Release collection path is not a directory: ${releasePrefix}.`);
  }
  assertReleasePathCurrent(releasePrefix, container);
  for (const parent of new Set([
    releasePrefix,
    ...packageRootsIn(releasePrefix, selected).map((root) => path.dirname(root)),
  ])) {
    if (await fs.lstat(path.join(parent, ".postgres-recovery")).catch(ignoreMissingPath)) {
      throw new Error(
        "Release retains prepared PostgreSQL recovery; retire its images before collection.",
      );
    }
  }
  const physicalPrefix = await fs.realpath(releasePrefix);
  const owner = (await fs.stat(selected.prefix)).uid;
  const worktrees = new Map<string, GitReleaseAdministration>();
  for (const root of packageRootsIn(releasePrefix, selected)) {
    const physicalRoot = await fs.realpath(root).catch(ignoreMissingPath);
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
      const id = path.basename(releasePrefix);
      if (
        readPackageReleaseSlotSync(selected.slot)?.releaseId === id ||
        readPackageReleaseLeases(selected.prefix, id).live > 0
      ) {
        throw new ReleaseInUse();
      }
      await fs.rename(releasePrefix, doomed);
    }
    for (const lock of locks.values()) {
      assertGitReleaseRetiredCurrent(lock);
      for (const child of await fs.readdir(lock.gitDir)) {
        if (child !== "locked" && child !== "gitdir") {
          assertGitReleaseRetiredCurrent(lock);
          fsSync.rmSync(path.join(lock.gitDir, child), { recursive: true, force: true });
        }
      }
      assertGitReleaseRetiredCurrent(lock);
      fsSync.unlinkSync(path.join(lock.gitDir, "gitdir"));
      fsSync.unlinkSync(path.join(lock.gitDir, "locked"));
      fsSync.closeSync(lock.fd);
      locks.delete(lock.fd);
      fsSync.rmdirSync(lock.gitDir);
    }
  } catch (error) {
    failures.push(error);
  }
  for (const lock of locks.values()) {
    try {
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
  const { packageRelease, packageStage, updateRecoveryCapture } = run.origin;
  const forward = updateRecoveryCapture?.forwardResolution;
  return [
    packageRelease?.from.path,
    packageRelease?.to.path,
    packageStage?.packageRoot,
    updateRecoveryCapture?.retirement?.installRoot,
    forward?.binding.installRoot,
    forward?.repair.root,
  ].filter((root) => root !== undefined);
}

async function declaresReleaseLeases(prefix: string, roots: string[]): Promise<boolean> {
  const physicalPrefix = await fs.realpath(prefix);
  for (const root of roots) {
    const physicalRoot = await fs.realpath(root).catch(ignoreMissingPath);
    if (!physicalRoot || !isPathStrictlyInside(physicalPrefix, physicalRoot)) {
      continue;
    }
    const manifest = path.join(physicalRoot, "package.json");
    if (
      (await fs.lstat(manifest).catch(ignoreMissingPath))?.isFile() &&
      (await tryReadJson<{ name?: unknown; openclaw?: { releaseLeaseProtocol?: unknown } }>(
        manifest,
      ).then((pkg) => pkg?.name === "openclaw" && pkg.openclaw?.releaseLeaseProtocol === 1))
    ) {
      return true;
    }
  }
  return false;
}

async function externalFallbackSlot(slot: string, prefix: string): Promise<CollectionSlot | null> {
  const canonicalSlot = path.join(await fs.realpath(path.dirname(slot)), path.basename(slot));
  if (canonicalSlot !== path.join(prefix, "openclaw")) {
    return null;
  }
  const owner = (await fs.stat(prefix)).uid;
  const link = await fs.lstat(canonicalSlot).catch(ignoreMissingPath);
  const releasesDir = releasesDirOf(prefix);
  const releases = await fs.lstat(releasesDir).catch(ignoreMissingPath);
  if (
    !link?.isSymbolicLink() ||
    link.uid !== owner ||
    !releases?.isDirectory() ||
    releases.uid !== owner
  ) {
    return null;
  }
  const target = await fs.realpath(canonicalSlot).catch(ignoreMissingPath);
  return target && target !== releasesDir && !isPathStrictlyInside(releasesDir, target)
    ? { slot: canonicalSlot, prefix, releaseId: null }
    : null;
}

export async function collectPackageReleases(params: {
  slot: string;
  prefix: string;
  env?: NodeJS.ProcessEnv;
  reclaimSurplus?: boolean;
  keep?: readonly string[];
  readOpenRuns?: () => Promise<UpdateRunRecord[]>;
  now?: number;
}): Promise<{ removed: string[]; warnings: string[] }> {
  const warnings: string[] = [];
  const removed: string[] = [];
  const resolvedPrefix = await fs.realpath(params.prefix).catch(ignoreMissingPath);
  const selected =
    readPackageReleaseSlotSync(params.slot) ??
    (params.reclaimSurplus && resolvedPrefix
      ? await externalFallbackSlot(params.slot, resolvedPrefix)
      : null);
  if (!selected || selected.prefix !== resolvedPrefix) {
    return { removed, warnings };
  }
  const now = params.now ?? Date.now();
  let openRuns: UpdateRunRecord[];
  try {
    if (params.readOpenRuns) {
      openRuns = await params.readOpenRuns();
    } else {
      const { listUpdateRunsAsync } = await import("./update-run-reader.js");
      openRuns = await listUpdateRunsAsync(
        { active: true, limit: OPEN_RUN_LIMIT },
        { env: params.env },
        { current: true },
      );
    }
    if (openRuns.length >= OPEN_RUN_LIMIT) {
      return {
        removed,
        warnings: [
          `Release collection skipped; active runs reached the ${OPEN_RUN_LIMIT} run limit.`,
        ],
      };
    }
  } catch (error) {
    return {
      removed,
      warnings: [
        `Release collection skipped; open update runs are unreadable: ${formatErrorMessage(error)}`,
      ],
    };
  }
  const kept = await Promise.all(
    [...(params.keep ?? []), ...openRuns.flatMap(namedBy)].flatMap((root) => [
      realpathOrResolve(root),
      realpathOrResolve(path.dirname(root)).then((dir) => path.join(dir, path.basename(root))),
    ]),
  );
  const protects = (prefix: string) =>
    kept.some((root) => root === prefix || isPathStrictlyInside(prefix, root));
  const releasesDir = releasesDirOf(selected.prefix);
  const ids = await fs.readdir(releasesDir);
  for (const leftover of ids.filter((id) => id.startsWith(".collecting-"))) {
    const releasePrefix = path.join(releasesDir, leftover);
    if (protects(releasePrefix)) {
      continue;
    }
    const id = /^\.collecting-(.+)-[a-f0-9]+$/u.exec(leftover)?.[1];
    try {
      if (!id || isInternalEntry(id)) {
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
    if (isInternalEntry(id) || id === selected.releaseId) {
      continue;
    }
    const releasePrefix = path.join(releasesDir, id);
    const stat = await fs.lstat(releasePrefix, { bigint: true }).catch(ignoreMissingPath);
    const leases = readPackageReleaseLeases(selected.prefix, id);
    if (!stat?.isDirectory() || protects(releasePrefix) || leases.live > 0) {
      continue;
    }
    const age = now - Number(stat.mtimeNs) / 1_000_000;
    const young = age < PACKAGE_RELEASE_MIN_AGE_MS;
    if (young && (!params.reclaimSurplus || id.startsWith("."))) {
      continue;
    }
    const doomed = path.join(releasesDir, `.collecting-${id}-${randomBytes(4).toString("hex")}`);
    try {
      if (
        young &&
        !(await declaresReleaseLeases(releasePrefix, packageRootsIn(releasePrefix, selected)))
      ) {
        continue;
      }
      warnings.push(
        ...(await removeReleaseContainer(releasePrefix, releasePrefix, doomed, selected, stat)),
      );
      for (const lease of leases.stale) {
        await fs.rm(lease, { force: true });
      }
      await fs.rm(packageReleaseLeaseDir(releasesDir, id), { recursive: true, force: true });
      removed.push(releasePrefix);
    } catch (error) {
      if (error instanceof ReleaseInUse) {
        continue;
      }
      warnings.push(
        `Could not remove release ${releasePrefix} (collection path ${doomed}): ${formatErrorMessage(error)}`,
      );
    }
  }
  return { removed, warnings };
}
