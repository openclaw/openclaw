import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isPathInside } from "@openclaw/fs-safe/path";
import {
  sealBackupResourceInventory,
  type BackupResourcePlan,
} from "../commands/backup-resource-inventory.js";
import type { BackupAsset } from "../commands/backup-shared.js";
import { resolveGatewayLockDir } from "../config/paths.js";
import { inspectOpenClawRegisteredAgentDatabases } from "../state/openclaw-agent-db-registry-listing.js";
import {
  buildBackupArchivePath,
  resolvePortableArchivePathKey,
} from "./backup-archive-path-policy.js";
import { isLegacyAuditMigrationBackupPath } from "./backup-audit-paths.js";
import { isExcludedBackupSqliteSourceName } from "./backup-sqlite-classified-path.js";
import { classifyBackupSqliteSource } from "./backup-sqlite-discovery.js";
import {
  listBackupAgentDatabasePaths,
  resolveBackupAgentTrajectoryDirectory,
} from "./backup-sqlite-snapshot.js";
import { ignoreMissingPath } from "./errno.js";
import { isUpdateCapturePath } from "./update-capture-paths.js";

export type BackupPortablePathCollision = { first: string; second: string };

type EntryKind = "directory" | "symlink" | "file" | "other";

function direntKind(entry: Dirent): EntryKind | undefined {
  if (entry.isDirectory()) {
    return "directory";
  }
  if (entry.isSymbolicLink()) {
    return "symlink";
  }
  if (entry.isFile()) {
    return "file";
  }
  // Some filesystems do not report entry types from readdir.
  return entry.isBlockDevice() || entry.isCharacterDevice() || entry.isFIFO() || entry.isSocket()
    ? "other"
    : undefined;
}

async function lstatKind(sourcePath: string): Promise<EntryKind | undefined> {
  const stat = await fs.lstat(sourcePath).catch(ignoreMissingPath);
  if (!stat) {
    return undefined;
  }
  return stat.isDirectory()
    ? "directory"
    : stat.isSymbolicLink()
      ? "symlink"
      : stat.isFile()
        ? "file"
        : "other";
}

/**
 * Find source paths the archive verifier would reject as portable path collisions,
 * using names only so the check runs before snapshots, reads, or compression.
 */
async function findBackupSourcePortablePathCollision(params: {
  archiveRoot: string;
  sourcePaths: readonly string[];
  signal?: AbortSignal;
  skip: (sourcePath: string, root: boolean) => boolean;
  include: (sourcePath: string, kind: "directory" | "symlink" | "file") => boolean;
}): Promise<BackupPortablePathCollision | undefined> {
  const seen = new Map<string, { sourcePath: string; archivePath: string }>();
  const record = (sourcePath: string): BackupPortablePathCollision | undefined => {
    const archivePath = buildBackupArchivePath(params.archiveRoot, sourcePath);
    const key = resolvePortableArchivePathKey(archivePath);
    const first = seen.get(key);
    if (first && first.archivePath !== archivePath) {
      return { first: first.sourcePath, second: sourcePath };
    }
    seen.set(key, { sourcePath, archivePath });
    return undefined;
  };
  const pending: Array<{ sourcePath: string; kind?: EntryKind; root: boolean }> = params.sourcePaths
    .map((sourcePath) => ({ sourcePath, root: true }))
    .toReversed();
  while (pending.length) {
    params.signal?.throwIfAborted();
    const next = pending.pop();
    if (!next || params.skip(next.sourcePath, next.root)) {
      continue;
    }
    const kind = next.kind ?? (await lstatKind(next.sourcePath));
    if (!kind || kind === "other" || !params.include(next.sourcePath, kind)) {
      continue;
    }
    const collision = record(next.sourcePath);
    if (collision) {
      return collision;
    }
    if (kind !== "directory") {
      continue;
    }
    const entries = await fs
      .readdir(next.sourcePath, { withFileTypes: true })
      .catch(ignoreMissingPath);
    for (const entry of (entries ?? []).toReversed()) {
      pending.push({
        sourcePath: path.join(next.sourcePath, entry.name),
        kind: direntKind(entry),
        root: false,
      });
    }
  }
  return undefined;
}

// Capture skips the raw trajectory directory of each agent database it snapshots,
// under both the database path and its resolved source. Skipping a directory the
// archive would still hold (a PostgreSQL-anchored agent) only defers its check to
// verification, so no backup the archive accepts is refused here.
async function resolveOmittedAgentTrajectoryDirectories(
  resources: BackupResourcePlan,
): Promise<Set<string>> {
  // Capture reads registered agents from its global snapshot; an unreadable
  // registry fails there with a better message than preflight could give.
  const registered = await inspectOpenClawRegisteredAgentDatabases({
    env: { ...process.env, OPENCLAW_STATE_DIR: resources.stateDir },
    includeIncompatibleSchemaVersions: true,
  }).catch(() => []);
  const directories = new Set<string>();
  for (const sourcePath of [
    ...registered.map((entry) => entry.path),
    ...(await listBackupAgentDatabasePaths(resources)),
  ]) {
    const stat = await fs.stat(sourcePath).catch(ignoreMissingPath);
    if (!stat?.isFile()) {
      continue;
    }
    directories.add(resolveBackupAgentTrajectoryDirectory(sourcePath));
    directories.add(resolveBackupAgentTrajectoryDirectory(await fs.realpath(sourcePath)));
  }
  return directories;
}

// Verification rejects case- or normalization-only path collisions; find them
// before database capture and compression rather than after a full archive write.
export async function assertNoPortableSourcePathCollision(
  plan: { resources: BackupResourcePlan; stateDir: string; workspaceDirs: readonly string[] },
  archiveRoot: string,
  assets: readonly BackupAsset[],
  signal?: AbortSignal,
): Promise<void> {
  const stateAsset = assets.find((asset) => asset.kind === "state");
  const gatewayLockDir = resolveGatewayLockDir(plan.stateDir);
  // Mirrors the archive filter: the resource plan owns privacy admission unless
  // a linked state root has a distinct configured capture sibling.
  const checkConfiguredCaptureRoot = plan.stateDir !== plan.resources.stateDir;
  // The archive filter omits unmanaged SQLite links that loop (opaque-skip) with a
  // warning, so they cannot collide. No core owners exist before capture; a
  // canonical loop still fails during capture, and declared plugin loops stay opaque.
  const ownerlessInventory = sealBackupResourceInventory(plan.resources, []);
  const isOmittedSqliteLinkLoop = (resolved: string) =>
    resolved.endsWith(".sqlite") &&
    // Trusted .sqlite names never consult the header lookup.
    classifyBackupSqliteSource(resolved, ownerlessInventory, () => false) === "opaque-skip";
  const omittedTrajectoryDirectories = await resolveOmittedAgentTrajectoryDirectories(
    plan.resources,
  );
  const collision = await findBackupSourcePortablePathCollision({
    archiveRoot,
    sourcePaths: [...new Set(assets.map((asset) => asset.sourcePath))],
    signal,
    skip: (sourcePath, root) =>
      (!root && plan.resources.isVolatile(sourcePath)) ||
      omittedTrajectoryDirectories.has(path.resolve(sourcePath)),
    include: (sourcePath, kind) => {
      const resolved = path.resolve(sourcePath);
      return (
        !(checkConfiguredCaptureRoot && isUpdateCapturePath(resolved, plan.stateDir)) &&
        (kind === "file"
          ? plan.resources.isIncluded(resolved)
          : plan.resources.isTraversable(resolved)) &&
        !isPathInside(gatewayLockDir, resolved) &&
        !(stateAsset && isLegacyAuditMigrationBackupPath(resolved, stateAsset.sourcePath)) &&
        !isExcludedBackupSqliteSourceName(resolved, plan.resources) &&
        !(kind === "symlink" && isOmittedSqliteLinkLoop(resolved))
      );
    },
  });
  if (!collision) {
    return;
  }
  const inWorkspace = (sourcePath: string) =>
    plan.workspaceDirs.some((workspaceDir) => isPathInside(workspaceDir, sourcePath));
  const workspaceHint =
    inWorkspace(collision.first) && inWorkspace(collision.second)
      ? " or pass --no-include-workspace"
      : "";
  throw new Error(
    `Backup sources contain paths that differ only by letter case or Unicode normalization and cannot be restored portably: ${collision.first} and ${collision.second}. Rename or move one of them${workspaceHint}, then retry. No archive was written.`,
  );
}
