import type { BigIntStats, Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isPathInside } from "@openclaw/fs-safe/path";
import type { BackupResourcePlan } from "../commands/backup-resource-inventory.js";
import type { BackupAsset } from "../commands/backup-shared.js";
import {
  buildBackupArchivePath,
  resolvePortableArchivePathKey,
} from "./backup-archive-path-policy.js";
import {
  createBackupSourceAdmission,
  type BackupSourceEntryKind,
} from "./backup-source-admission.js";
import { stripSqliteSidecarSuffix } from "./backup-sqlite-discovery.js";
import { ignoreMissingPath } from "./errno.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";

type BackupPortablePathCollision = { first: string; second: string };
type EntryKind = BackupSourceEntryKind | "other";
type Visit = "omit" | "defer" | "entry" | "directory";

const TRAJECTORY_SUFFIX = ".trajectories";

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

function statKind(stat: { isDirectory(): boolean; isSymbolicLink(): boolean; isFile(): boolean }) {
  return stat.isDirectory()
    ? "directory"
    : stat.isSymbolicLink()
      ? "symlink"
      : stat.isFile()
        ? "file"
        : "other";
}

/**
 * Archive paths seen so far, keyed the way verification compares them. Rows live
 * in backup scratch so a large tree does not hold every name on the heap.
 */
export class BackupPortablePathIndex {
  readonly #database: DatabaseSync;
  readonly #find;
  readonly #insert;
  readonly #defer;
  readonly #deferred;

  constructor(location: string) {
    this.#database = openNodeSqliteDatabase(location);
    this.#database.exec(`
      PRAGMA journal_mode = OFF;
      PRAGMA synchronous = OFF;
      CREATE TABLE paths (key TEXT PRIMARY KEY NOT NULL, archive_path TEXT NOT NULL, source_path TEXT NOT NULL);
      CREATE TABLE deferred (id INTEGER PRIMARY KEY, source_path TEXT NOT NULL);
    `);
    this.#find = this.#database.prepare(
      "SELECT archive_path, source_path FROM paths WHERE key = ?",
    );
    this.#insert = this.#database.prepare(
      "INSERT INTO paths (key, archive_path, source_path) VALUES (?, ?, ?)",
    );
    this.#defer = this.#database.prepare("INSERT INTO deferred (source_path) VALUES (?)");
    this.#deferred = this.#database.prepare(
      "SELECT id, source_path FROM deferred WHERE id > ? ORDER BY id LIMIT 512",
    );
  }

  record(sourcePath: string, archivePath: string): BackupPortablePathCollision | undefined {
    const key = resolvePortableArchivePathKey(archivePath);
    const first = this.#find.get(key) as { archive_path: string; source_path: string } | undefined;
    if (!first) {
      this.#insert.run(key, archivePath, sourcePath);
      return undefined;
    }
    return first.archive_path === archivePath
      ? undefined
      : { first: first.source_path, second: sourcePath };
  }

  defer(sourcePath: string): void {
    this.#defer.run(sourcePath);
  }

  *deferredPaths(): Generator<string> {
    let after = 0;
    for (;;) {
      const rows = this.#deferred.all(after) as Array<{ id: number; source_path: string }>;
      if (!rows.length) {
        return;
      }
      for (const row of rows) {
        yield row.source_path;
      }
      after = rows.at(-1)!.id;
    }
  }

  [Symbol.dispose](): void {
    if (this.#database.isOpen) {
      this.#database.close();
    }
  }
}

async function findPortablePathCollision(params: {
  index: BackupPortablePathIndex;
  roots: Iterable<string>;
  archivePathFor: (sourcePath: string) => string;
  visit: (sourcePath: string, root: boolean, kind?: EntryKind) => Visit | Promise<Visit>;
  signal?: AbortSignal;
}): Promise<BackupPortablePathCollision | undefined> {
  const pending: Array<{ sourcePath: string; kind?: EntryKind; root: boolean }> = [];
  const roots = params.roots[Symbol.iterator]();
  for (;;) {
    params.signal?.throwIfAborted();
    let next = pending.pop();
    if (!next) {
      const root = roots.next();
      if (root.done) {
        return undefined;
      }
      next = { sourcePath: root.value, root: true };
    }
    const visit = await params.visit(next.sourcePath, next.root, next.kind);
    if (visit === "omit") {
      continue;
    }
    if (visit === "defer") {
      params.index.defer(next.sourcePath);
      continue;
    }
    const collision = params.index.record(next.sourcePath, params.archivePathFor(next.sourcePath));
    if (collision) {
      return collision;
    }
    if (visit !== "directory") {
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
}

function collisionError(
  collision: BackupPortablePathCollision,
  workspaceDirs: readonly string[],
): Error {
  const inWorkspace = (sourcePath: string) =>
    workspaceDirs.some((workspaceDir) => isPathInside(workspaceDir, sourcePath));
  const workspaceHint =
    inWorkspace(collision.first) && inWorkspace(collision.second)
      ? " or pass --no-include-workspace"
      : "";
  return new Error(
    `Backup sources contain paths that differ only by letter case or Unicode normalization and cannot be restored portably: ${collision.first} and ${collision.second}. Rename or move one of them${workspaceHint}, then retry. No archive was written.`,
  );
}

// SQLite capture decides whether these reach the archive, so their check waits
// for capture instead of guessing here.
async function isCaptureDecidedPath(resolved: string, kind: EntryKind): Promise<boolean> {
  if (kind === "directory") {
    if (!resolved.endsWith(TRAJECTORY_SUFFIX)) {
      return false;
    }
    const databasePath = resolved.slice(0, -TRAJECTORY_SUFFIX.length);
    return (await fs.lstat(databasePath).catch(ignoreMissingPath)) !== undefined;
  }
  return resolved.endsWith(".sqlite") || stripSqliteSidecarSuffix(resolved) !== resolved;
}

/**
 * Verification rejects case- or normalization-only path collisions. Check the
 * names whose archive membership is known before database capture, from names
 * and entry types only, and defer the rest to assertNoDeferredPortablePathCollision.
 */
export async function assertNoPortableSourcePathCollision(params: {
  plan: { resources: BackupResourcePlan; stateDir: string; workspaceDirs: readonly string[] };
  archiveRoot: string;
  assets: readonly BackupAsset[];
  index: BackupPortablePathIndex;
  signal?: AbortSignal;
}): Promise<void> {
  const { plan } = params;
  const admission = createBackupSourceAdmission({
    stateDir: plan.stateDir,
    policy: plan.resources,
    stateSourcePath: params.assets.find((asset) => asset.kind === "state")?.sourcePath,
  });
  const collision = await findPortablePathCollision({
    index: params.index,
    roots: new Set(params.assets.map((asset) => asset.sourcePath)),
    archivePathFor: (sourcePath) => buildBackupArchivePath(params.archiveRoot, sourcePath),
    signal: params.signal,
    visit: async (sourcePath, root, listedKind) => {
      if (!root && plan.resources.isVolatile(sourcePath)) {
        return "omit";
      }
      const resolved = path.resolve(sourcePath);
      const kind =
        listedKind ?? (await fs.lstat(sourcePath).then(statKind).catch(ignoreMissingPath));
      if (!kind || kind === "other" || !admission.admits(resolved, kind)) {
        return "omit";
      }
      if (admission.excludes(resolved)) {
        return "omit";
      }
      if (await isCaptureDecidedPath(resolved, kind)) {
        return "defer";
      }
      return kind === "directory" ? "directory" : "entry";
    },
  });
  if (collision) {
    throw collisionError(collision, plan.workspaceDirs);
  }
}

/**
 * Finish the check after database capture, before any archive bytes are written:
 * visit the deferred paths and the captured snapshots with the archive walk's own
 * skip and filter, against the names already recorded.
 */
export async function assertNoDeferredPortablePathCollision(params: {
  index: BackupPortablePathIndex;
  archiveRoot: string;
  workspaceDirs: readonly string[];
  sourcePathRemaps: ReadonlyMap<string, string>;
  skip: (sourcePath: string) => boolean;
  filter: (sourcePath: string, identity: BigIntStats) => boolean;
  signal?: AbortSignal;
}): Promise<void> {
  const index = params.index;
  const collision = await findPortablePathCollision({
    index,
    roots: (function* () {
      yield* params.sourcePathRemaps.keys();
      yield* index.deferredPaths();
    })(),
    archivePathFor: (sourcePath) =>
      buildBackupArchivePath(
        params.archiveRoot,
        params.sourcePathRemaps.get(sourcePath) ?? sourcePath,
      ),
    signal: params.signal,
    visit: async (sourcePath) => {
      if (params.skip(sourcePath)) {
        return "omit";
      }
      const identity = await fs.lstat(sourcePath, { bigint: true }).catch(ignoreMissingPath);
      if (!identity || !params.filter(sourcePath, identity)) {
        return "omit";
      }
      const kind = statKind(identity);
      return kind === "directory" ? "directory" : kind === "other" ? "omit" : "entry";
    },
  });
  if (collision) {
    throw collisionError(collision, params.workspaceDirs);
  }
}
