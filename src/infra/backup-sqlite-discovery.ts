import { lstatSync, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isPathInside } from "@openclaw/fs-safe/path";
import { walkDirectory } from "@openclaw/fs-safe/walk";
import pLimit from "p-limit";
import type { BackupResourceInventory } from "../commands/backup-resource-inventory.js";
import { resolveGatewayLockDir } from "../config/paths.js";
import type { ReportBackupProgress } from "./backup-progress.js";
import { isTransientSqliteBackupPath } from "./backup-volatile-filter.js";
import { hasErrnoCode, ignoreMissingPath } from "./errno.js";
import { matchesDecodedDirent } from "./file-descriptor.js";
import { isAppleDoubleMetadataFile, SQLITE_SIDECAR_SUFFIXES } from "./sqlite-files.js";
import {
  probeSqliteDatabaseHeaders,
  SQLITE_HEADER_PROBE_BATCH_SIZE,
} from "./sqlite-header-probe.js";

export function stripSqliteSidecarSuffix(sourcePath: string): string {
  const suffix = SQLITE_SIDECAR_SUFFIXES.find((candidate) => sourcePath.endsWith(candidate));
  return suffix ? sourcePath.slice(0, -suffix.length) : sourcePath;
}

export function isInBackupSqliteScope(
  resolved: string,
  inventory: BackupResourceInventory,
  rawParent?: string,
): boolean {
  const owner = rawParent ?? resolved;
  return (
    (isPathInside(inventory.stateDir, owner) ||
      inventory.agentRoots.some(({ sourcePath }) => isPathInside(sourcePath, owner))) &&
    !inventory.isPackageContent(resolved, rawParent)
  );
}

export function classifyBackupSqliteSource(
  sourcePath: string,
  inventory: BackupResourceInventory,
  hasSqliteHeader: (databasePath: string) => boolean,
  raw?: { path: Buffer; parent: string; identity: BigIntStats },
): "excluded" | "sqlite" | "opaque" | "opaque-skip" | undefined {
  const resolved = path.resolve(sourcePath);
  if (!isInBackupSqliteScope(resolved, inventory, raw?.parent)) {
    return undefined;
  }
  const databasePath = stripSqliteSidecarSuffix(resolved);
  const nameTrusted = databasePath.endsWith(".sqlite");
  if (!inventory.isIncludedByOwner(raw?.parent ?? resolved)) {
    return nameTrusted ? "excluded" : undefined;
  }
  const transient = isTransientSqliteBackupPath(resolved);
  if (!transient && !nameTrusted && (raw || !hasSqliteHeader(databasePath))) {
    return undefined;
  }
  if (transient) {
    return "excluded";
  }
  if (!inventory.isIncluded(raw ?? resolved)) {
    return nameTrusted ? "excluded" : undefined;
  }
  if ((!raw || raw.identity.isFile()) && isAppleDoubleMetadataFile(resolved, raw)) {
    return "excluded";
  }
  if (raw && (databasePath !== resolved || !raw.identity.isSymbolicLink())) {
    return undefined;
  }
  const source = inventory.resolveSqliteSource(raw ?? databasePath);
  if (source?.role === "unresolvable-link") {
    return resolved === databasePath ? "opaque-skip" : "opaque";
  }
  return source ? "sqlite" : "opaque";
}

function fingerprint(stat: BigIntStats | undefined): string | null {
  return stat
    ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.birthtimeNs}:${stat.mtimeNs}:${stat.ctimeNs}`
    : null;
}

function prepareHeaderLookup(headerIndex: DatabaseSync) {
  const lookup = headerIndex.prepare("SELECT sqlite FROM headers WHERE path = ? AND identity = ?");
  return (sourcePath: string, identity: string | null) => {
    const row = lookup.get(sourcePath, identity);
    return row && row.sqlite === 1;
  };
}

export function prepareBackupSqliteHeaderLookup(headerIndex: DatabaseSync) {
  const lookup = prepareHeaderLookup(headerIndex);
  return (sourcePath: string, stat?: BigIntStats) => {
    if (stat) {
      return lookup(sourcePath, fingerprint(stat));
    }
    let current: BigIntStats | undefined;
    try {
      current = lstatSync(sourcePath, { bigint: true, throwIfNoEntry: false });
    } catch {
      return undefined;
    }
    return lookup(sourcePath, fingerprint(current));
  };
}

export function createBackupSqliteDiscovery(params: {
  resourceRoots?: readonly string[];
  headerIndex?: DatabaseSync;
  onProgress?: ReportBackupProgress;
}) {
  const visitedDirectories = new Set<string>();
  const prunedDirectories = new Set<string>();
  const sqliteCandidates = new Set<string>();
  const counters = { directories: 0, files: 0, probes: 0 };
  const report = (phase: "start" | "progress" | "done") =>
    params.onProgress?.({ stage: "sqlite-discovery", phase, discovery: { ...counters } });
  const batch: string[] = [];
  const headerIndex = params.headerIndex;
  const statLimit = pLimit(8);
  headerIndex?.exec(
    "CREATE TABLE headers (path TEXT PRIMARY KEY NOT NULL, identity TEXT, sqlite INTEGER NOT NULL)",
  );
  const insert = headerIndex?.prepare(
    "INSERT INTO headers (path, identity, sqlite) VALUES (?, ?, ?) " +
      "ON CONFLICT (path) DO UPDATE SET identity = excluded.identity, sqlite = excluded.sqlite",
  );
  const lookup = headerIndex && prepareHeaderLookup(headerIndex);
  const readHeaders = async (
    paths: Set<string>,
    onBatch: (count: number) => void,
    inventory?: BackupResourceInventory,
  ) => {
    const observed = new Map(
      headerIndex
        ? await statLimit.map(
            paths,
            async (file) =>
              [
                file,
                fingerprint(await fs.lstat(file, { bigint: true }).catch(() => undefined)),
              ] as const,
          )
        : [],
    );
    const cached = new Map<string, boolean>();
    for (const file of paths) {
      const answer = lookup?.(file, observed.get(file) ?? null);
      if (answer !== undefined) {
        cached.set(file, answer);
      } else if (inventory && !inventory.isIncluded(file)) {
        cached.set(file, false);
      }
    }
    const answers = probeSqliteDatabaseHeaders(
      [...paths].filter((file) => !cached.has(file)),
      onBatch,
    );
    if (answers.size && insert) {
      headerIndex?.exec("BEGIN");
      for (const [file, sqlite] of answers) {
        insert.run(file, observed.get(file) ?? null, Number(sqlite));
      }
      headerIndex?.exec("COMMIT");
    }
    return (file: string) => answers.get(file) ?? cached.get(file) ?? false;
  };
  const flush = async () => {
    if (batch.length === 0) {
      return;
    }
    const hasHeader = await readHeaders(new Set(batch.map(stripSqliteSidecarSuffix)), (count) => {
      counters.probes += count;
      report("progress");
    });
    for (const file of batch) {
      if (hasHeader(stripSqliteSidecarSuffix(file))) {
        sqliteCandidates.add(file);
      }
    }
    batch.length = 0;
  };
  const isSelectedPath = (file: string) =>
    !params.resourceRoots ||
    params.resourceRoots.some((root) => isPathInside(root, file) || isPathInside(file, root));
  const refreshHeaders = async (inventory: BackupResourceInventory, discoverSources = false) => {
    const select = headerIndex?.prepare(
      `SELECT path FROM headers WHERE path > ? ORDER BY path LIMIT ${SQLITE_HEADER_PROBE_BATCH_SIZE}`,
    );
    if (!select) {
      return;
    }
    const discovery = { directories: 0, files: 0, probes: 0 };
    const reportRefresh = (phase: "start" | "progress" | "done") =>
      params.onProgress?.({
        stage: "sqlite-header-revalidation",
        phase,
        discovery: { ...discovery },
      });
    reportRefresh("start");
    let cursor = "";
    while (true) {
      const rows = select.all(cursor);
      if (rows.length === 0) {
        break;
      }
      const paths = rows.map((row) => String(row.path));
      const hasHeader = await readHeaders(
        new Set(paths),
        (count) => {
          discovery.probes += count;
        },
        inventory,
      );
      if (discoverSources) {
        for (const file of paths) {
          if (hasHeader(file)) {
            sqliteCandidates.add(file);
          }
        }
      }
      discovery.files += paths.length;
      cursor = paths.at(-1)!;
      reportRefresh("progress");
    }
    reportRefresh("done");
  };

  return {
    async scan(inventory: BackupResourceInventory) {
      const reusingWalk = visitedDirectories.size > 0;
      if (reusingWalk) {
        await refreshHeaders(inventory, true);
      }
      report("start");
      const lockDir = resolveGatewayLockDir(inventory.stateDir);
      const isRetained = (file: string) =>
        !isPathInside(lockDir, file) && !inventory.isVolatile(file);
      const canDescend = (file: string) =>
        isSelectedPath(file) &&
        isRetained(file) &&
        inventory.isTraversable(file) &&
        !inventory.isPackageContent(file);
      for (const directory of [
        inventory.stateDir,
        ...inventory.agentRoots.map(({ sourcePath }) => sourcePath),
        ...[...prunedDirectories].filter(canDescend),
      ]) {
        const root = path.resolve(directory);
        if (visitedDirectories.has(root)) {
          continue;
        }
        visitedDirectories.add(root);
        counters.directories += 1;
        const { failedDirs } = await walkDirectory(root, {
          symlinks: "include",
          include: (entry) => {
            if (entry.kind === "file" || entry.kind === "symlink") {
              counters.files += 1;
              if (counters.files % 256 === 0) {
                report("progress");
              }
              if (
                isSelectedPath(entry.path) &&
                isRetained(entry.path) &&
                inventory.isIncludedByOwner(entry.path) &&
                matchesDecodedDirent(entry.path, entry.dirent)
              ) {
                const databasePath = stripSqliteSidecarSuffix(entry.path);
                if (databasePath.endsWith(".sqlite")) {
                  sqliteCandidates.add(entry.path);
                } else if (entry.kind === "file" || databasePath !== entry.path) {
                  batch.push(entry.path);
                  if (batch.length === SQLITE_HEADER_PROBE_BATCH_SIZE) {
                    return flush().then(() => false);
                  }
                }
              }
            }
            return false;
          },
          descend: (entry) => {
            if (
              visitedDirectories.has(entry.path) ||
              !matchesDecodedDirent(entry.path, entry.dirent)
            ) {
              return false;
            }
            if (!canDescend(entry.path)) {
              prunedDirectories.add(entry.path);
              return false;
            }
            visitedDirectories.add(entry.path);
            counters.directories += 1;
            if (counters.directories % 64 === 0) {
              report("progress");
            }
            return true;
          },
        });
        const failure = failedDirs.find(({ error }) => !hasErrnoCode(error, "ENOENT"));
        if (failure) {
          throw failure.error;
        }
      }
      await flush();
      const snapshotPaths = new Set<string>();
      const discoveredSourcePaths = new Set<string>();
      const lookupCurrent =
        reusingWalk && headerIndex && prepareBackupSqliteHeaderLookup(headerIndex);
      for (const file of sqliteCandidates) {
        if (reusingWalk) {
          const stat = await fs.lstat(file).catch(ignoreMissingPath);
          if (!stat || (!stat.isFile() && !stat.isSymbolicLink())) {
            continue;
          }
        }
        if (
          classifyBackupSqliteSource(file, inventory, (databasePath) =>
            lookupCurrent
              ? (lookupCurrent(databasePath) ??
                probeSqliteDatabaseHeaders([databasePath]).get(databasePath) === true)
              : true,
          ) === "sqlite"
        ) {
          discoveredSourcePaths.add(file);
          if (stripSqliteSidecarSuffix(file) === file) {
            snapshotPaths.add(file);
          }
        }
      }
      for (const file of inventory.coreDatabaseSourcePaths) {
        if (inventory.isIncluded(file)) {
          snapshotPaths.add(file);
          discoveredSourcePaths.add(file);
        }
      }
      report("done");
      return {
        snapshotPaths: [...snapshotPaths].toSorted((left, right) => left.localeCompare(right)),
        discoveredSourcePaths,
      };
    },
    refreshHeaders,
  };
}
