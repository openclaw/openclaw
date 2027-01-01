import path from "node:path";
import type { EngineConnection } from "openclaw/plugin-sdk/database-engine-worker-runtime";
import {
  isPathInside,
  type ResolvedMemorySearchConfig,
} from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  classifyMemoryMultimodalPath,
  matchesExtraMemoryPathEntry,
  normalizeExtraMemoryPathEntries,
  shouldSkipMemorySearchPath,
} from "openclaw/plugin-sdk/memory-core-host-engine-fs";
import {
  buildFileEntry,
  listMemoryFiles,
  runWithConcurrency,
  type MemoryFileEntry,
  type MemorySource,
  type MemoryWorkspaceFiles,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";

export type MemorySourceFileStateRow = {
  path: string;
  hash: string;
  mtime?: number;
  size?: number;
  fileQuarantine?: boolean;
};

type MemorySourceDatabase = {
  memory_index_sources: MemorySourceFileStateRow & { source: MemorySource };
  memory_index_chunks: { id: string; path: string; source: MemorySource };
  memory_index_chunk_provenance: {
    chunk_id: string;
    origin_class: string;
    session_kind: string;
    observed_at: number;
    supersedes_key: string | null;
  };
};

export type UnreadableMemoryDirectories = ReadonlyMap<string, string | undefined>;

type MemoryScopeSettings = Pick<ResolvedMemorySearchConfig, "extraPaths" | "multimodal"> & {
  excludePaths?: readonly string[];
};

function countParentSegments(relativePath: string): number {
  return relativePath.split("/").filter((segment) => segment === "..").length;
}

function findContainingDirectory(
  rowPath: string,
  unreadableDirectories: UnreadableMemoryDirectories,
): string | undefined {
  for (const directory of unreadableDirectories.keys()) {
    const depth = Math.max(countParentSegments(directory), countParentSegments(rowPath));
    const base = path.posix.join("/", ...Array.from({ length: depth }, (_, index) => `\0${index}`));
    const containing = path.posix.resolve(base, directory);
    const row = path.posix.resolve(base, rowPath);
    if (row === containing || row.startsWith(containing === "/" ? "/" : `${containing}/`)) {
      return directory;
    }
  }
  return undefined;
}

function isOutsideConfiguredMemoryScope(
  workspaceDir: string,
  settings: MemoryScopeSettings,
  rowPath: string,
): boolean {
  const absPath = path.resolve(workspaceDir, rowPath);
  if (shouldSkipMemorySearchPath({ workspaceDir, absPath, excludePaths: settings.excludePaths })) {
    return true;
  }
  let contained = false;
  if (isPathInside(path.join(workspaceDir, "memory"), absPath)) {
    contained = true;
    if (absPath.endsWith(".md")) {
      return false;
    }
  }
  const eligibleType =
    absPath.endsWith(".md") || classifyMemoryMultimodalPath(absPath, settings.multimodal) !== null;
  for (const entry of normalizeExtraMemoryPathEntries(workspaceDir, settings.extraPaths)) {
    if (absPath === entry.path) {
      return false;
    }
    if (isPathInside(entry.path, absPath)) {
      contained = true;
      if (eligibleType && matchesExtraMemoryPathEntry(entry, absPath)) {
        return false;
      }
    }
  }
  return contained;
}

export function createUnreadableMemoryRowRetention(params: {
  workspaceDir: string;
  settings: MemoryScopeSettings;
  unreadableDirectories: UnreadableMemoryDirectories;
  unreadableFiles?: ReadonlyMap<string, string>;
  listedPaths: ReadonlySet<string>;
}): (rowPath: string) => string | undefined {
  return (rowPath) => {
    if (params.listedPaths.has(rowPath)) {
      return undefined;
    }
    if (params.unreadableFiles?.has(rowPath)) {
      return rowPath;
    }
    const directory = findContainingDirectory(rowPath, params.unreadableDirectories);
    return directory !== undefined &&
      !isOutsideConfiguredMemoryScope(params.workspaceDir, params.settings, rowPath)
      ? directory
      : undefined;
  };
}

export function describeUnreadableMemoryDirectory(directory: string, code?: string): string {
  return `memory folder "${directory || "."}" cannot be read${code ? ` (${code})` : ""}; its notes stay as last indexed until it is readable again`;
}

export function describeUnreadableMemoryFile(file: string, code: string): string {
  return `memory file "${file}" cannot be read (${code}); any previously indexed content is kept. Make the file readable or exclude it from memory paths, then index again.`;
}

type MemorySourceInspection = {
  source: MemorySource;
  dirty: boolean;
  eligible: number | null;
  issues: string[];
};

export async function resolveMemorySourceFileEntries(params: {
  workspaceDir: string;
  settings: Pick<ResolvedMemorySearchConfig, "extraPaths" | "multimodal"> & {
    excludePaths?: readonly string[];
  };
  concurrency: number;
  signal?: AbortSignal;
  onSkippedSymlinkRoot?: (root: string) => void;
  onUnreadableDirectory?: (relativePath: string, code?: string) => void;
  onUnreadableFile?: (relativePath: string, code: string) => void;
  files?: Pick<MemoryWorkspaceFiles, "listFiles" | "inspectFile">;
}): Promise<MemoryFileEntry[]> {
  params.signal?.throwIfAborted();
  const files = await (params.files?.listFiles ?? listMemoryFiles)(
    params.workspaceDir,
    params.settings.extraPaths,
    params.settings.multimodal,
    params.onSkippedSymlinkRoot,
    params.settings.excludePaths,
    undefined,
    params.onUnreadableDirectory,
  );
  const entries = await runWithConcurrency(
    files.map((file) => async () => {
      params.signal?.throwIfAborted();
      try {
        return await (params.files?.inspectFile ?? buildFileEntry)(
          file,
          params.workspaceDir,
          params.settings.multimodal,
        );
      } catch (error) {
        if (
          !params.onUnreadableFile ||
          !error ||
          typeof error !== "object" ||
          !("code" in error) ||
          (error.code !== "EACCES" && error.code !== "EPERM")
        ) {
          throw error;
        }
        const memoryPath = params.files
          ? "memoryPath" in error && typeof error.memoryPath === "string"
            ? error.memoryPath
            : undefined
          : path.relative(params.workspaceDir, file).replace(/\\/g, "/");
        if (memoryPath === undefined) {
          throw error;
        }
        params.onUnreadableFile(memoryPath, error.code);
        return null;
      }
    }),
    params.concurrency,
  );
  params.signal?.throwIfAborted();
  return entries.filter((entry): entry is MemoryFileEntry => entry !== null);
}

export async function inspectMemorySourceState(params: {
  readIndexedRows: () => Promise<MemorySourceFileStateRow[]>;
  signal?: AbortSignal;
  workspaceDir: string;
  settings: Pick<ResolvedMemorySearchConfig, "extraPaths" | "multimodal"> & {
    excludePaths?: readonly string[];
  };
  concurrency: number;
  files?: Pick<MemoryWorkspaceFiles, "listFiles" | "inspectFile">;
}): Promise<MemorySourceInspection> {
  const skippedRoots = new Set<string>();
  const unreadableDirectories = new Map<string, string | undefined>();
  const unreadableFiles = new Map<string, string>();
  const entries = await resolveMemorySourceFileEntries({
    ...params,
    onSkippedSymlinkRoot: (root) => skippedRoots.add(root),
    onUnreadableDirectory: (directory, code) => unreadableDirectories.set(directory, code),
    onUnreadableFile: (file, code) => unreadableFiles.set(file, code),
  });
  params.signal?.throwIfAborted();
  const indexedRows = await params.readIndexedRows();
  params.signal?.throwIfAborted();
  const retainedBy = createUnreadableMemoryRowRetention({
    workspaceDir: params.workspaceDir,
    settings: params.settings,
    unreadableDirectories,
    unreadableFiles,
    listedPaths: new Set(entries.map((entry) => entry.path)),
  });
  const indexedByPath = new Map(
    indexedRows.filter((row) => retainedBy(row.path) === undefined).map((row) => [row.path, row]),
  );
  const eligible = entries.length + indexedRows.length - indexedByPath.size;
  return {
    source: "memory",
    dirty:
      indexedByPath.size !== entries.length ||
      entries.some((entry) => indexedByPath.get(entry.path)?.hash !== entry.hash),
    eligible,
    issues: [
      ...(eligible === 0 ? ["no eligible memory files found"] : []),
      ...Array.from(
        skippedRoots,
        (root) =>
          `extra path "${root}" is a symlink root; symlinked roots are not traversed, so configure its resolved absolute directory instead`,
      ),
      ...Array.from(unreadableDirectories, ([directory, code]) =>
        describeUnreadableMemoryDirectory(directory, code),
      ),
      ...Array.from(unreadableFiles, ([file, code]) => describeUnreadableMemoryFile(file, code)),
    ],
  };
}

export function loadMemorySourceFileState(params: {
  db: EngineConnection;
  source: MemorySource;
  paths?: readonly string[];
  includeFileQuarantine?: boolean;
}): MemorySourceFileStateRow[] {
  let query = getNodeSqliteKysely<MemorySourceDatabase>(params.db)
    .selectFrom("memory_index_sources")
    .select(["path", "hash", "mtime", "size"])
    .where("source", "=", params.source);
  if (params.paths) {
    query = query.where("path", "in", sqliteStringSet(params.paths));
  }
  const rows: MemorySourceFileStateRow[] = executeSqliteQuerySync(params.db, query).rows;
  if (!params.includeFileQuarantine || params.source !== "memory") {
    return rows;
  }
  const quarantined = new Set(
    executeSqliteQuerySync(
      params.db,
      getNodeSqliteKysely<MemorySourceDatabase>(params.db)
        .selectFrom("memory_index_chunks as chunk")
        .innerJoin("memory_index_chunk_provenance as provenance", "provenance.chunk_id", "chunk.id")
        .select("chunk.path")
        .distinct()
        .where("chunk.source", "=", "memory")
        .where("provenance.origin_class", "=", "untrusted")
        .where("provenance.session_kind", "=", "unknown")
        .where("provenance.supersedes_key", "is", null),
    ).rows.map((row) => row.path),
  );
  for (const row of rows) {
    row.fileQuarantine = quarantined.has(row.path);
  }
  return rows;
}

export function refreshMemorySourceState(
  db: EngineConnection,
  input: {
    path: string;
    source?: MemorySource;
    hash: string;
    mtime: number;
    size: number;
    expectedHash: string;
  },
): boolean {
  return (
    Number(
      executeSqliteQuerySync(
        db,
        getNodeSqliteKysely<MemorySourceDatabase>(db)
          .updateTable("memory_index_sources")
          .set({ hash: input.hash, mtime: input.mtime, size: input.size })
          .where("path", "=", input.path)
          .where("source", "=", input.source ?? "sessions")
          .where("hash", "=", input.expectedHash),
      ).numAffectedRows,
    ) === 1
  );
}

export function restoreMemoryFileProvenance(
  db: EngineConnection,
  input: { path: string; expectedHash: string; observedAt: number },
): boolean {
  const query = getNodeSqliteKysely<MemorySourceDatabase>(db);
  return (
    Number(
      executeSqliteQuerySync(
        db,
        query
          .updateTable("memory_index_chunk_provenance")
          .set({ origin_class: "agent" })
          .where("origin_class", "=", "untrusted")
          .where("session_kind", "=", "unknown")
          .where("observed_at", "=", input.observedAt)
          .where("supersedes_key", "is", null)
          .where(
            "chunk_id",
            "in",
            query
              .selectFrom("memory_index_chunks")
              .select("id")
              .where("path", "=", input.path)
              .where("source", "=", "memory"),
          )
          .where((eb) =>
            eb.not(
              eb.exists(
                query
                  .selectFrom("memory_index_chunks as chunk")
                  .leftJoin(
                    "memory_index_chunk_provenance as provenance",
                    "provenance.chunk_id",
                    "chunk.id",
                  )
                  .select("chunk.id")
                  .where("chunk.path", "=", input.path)
                  .where("chunk.source", "=", "memory")
                  .where((row) =>
                    row.or([
                      row("provenance.chunk_id", "is", null),
                      row("provenance.origin_class", "!=", "untrusted"),
                      row("provenance.session_kind", "!=", "unknown"),
                      row("provenance.observed_at", "!=", input.observedAt),
                      row("provenance.supersedes_key", "is not", null),
                    ]),
                  ),
              ),
            ),
          )
          .where((eb) =>
            eb.exists(
              query
                .selectFrom("memory_index_sources")
                .select("path")
                .where("path", "=", input.path)
                .where("source", "=", "memory")
                .where("hash", "=", input.expectedHash),
            ),
          ),
      ).numAffectedRows,
    ) > 0
  );
}
