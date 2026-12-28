import path from "node:path";
import type { EngineConnection } from "openclaw/plugin-sdk/database-engine-worker-runtime";
import { mimeTypeFromFilePath } from "openclaw/plugin-sdk/media-mime";
import type { ResolvedMemorySearchConfig } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { classifyMemoryMultimodalPath } from "openclaw/plugin-sdk/memory-core-host-engine-fs";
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

type MemorySourceInspection = {
  source: MemorySource;
  dirty: boolean;
  eligible: number | null;
  issues: string[];
};

function mediaMimeHint(file: string) {
  return mimeTypeFromFilePath(`media-${path.basename(file).trimEnd()}`);
}

export async function resolveMemorySourceFileEntries(params: {
  workspaceDir: string;
  settings: Pick<ResolvedMemorySearchConfig, "extraPaths" | "multimodal" | "mediaMimeTypes"> & {
    excludePaths?: readonly string[];
  };
  concurrency: number;
  signal?: AbortSignal;
  mediaMimeTypes?: readonly string[];
  indexedPaths?: ReadonlyMap<string, MemorySourceFileStateRow>;
  onSkippedMediaHint?: (mimeType: string) => void;
  onSkippedSymlinkRoot?: (root: string) => void;
  files?: Pick<MemoryWorkspaceFiles, "listFiles" | "inspectFile">;
}): Promise<{ entries: MemoryFileEntry[]; skippedMedia: string[] }> {
  params.signal?.throwIfAborted();
  const files = await (params.files?.listFiles ?? listMemoryFiles)(
    params.workspaceDir,
    params.settings.extraPaths,
    params.settings.multimodal,
    params.onSkippedSymlinkRoot,
    params.settings.excludePaths,
  );
  const mediaMimeTypes = params.mediaMimeTypes ?? params.settings.mediaMimeTypes;
  const skippedMedia: string[] = [];
  const skipFormat = (file: string, mimeType?: string) => {
    skippedMedia.push(`Skipped ${file} (unsupported media format: ${mimeType ?? "unknown"}).`);
  };
  const candidates = mediaMimeTypes
    ? files.filter((file) => {
        if (!classifyMemoryMultimodalPath(file, params.settings.multimodal)) {
          return true;
        }
        const mimeType = mediaMimeHint(file);
        if (!mimeType || mediaMimeTypes.includes(mimeType)) {
          return true;
        }
        const relativePath = path.relative(params.workspaceDir, file).split(path.sep).join("/");
        if (params.indexedPaths?.has(relativePath)) {
          return true;
        }
        params.onSkippedMediaHint?.(mimeType);
        skipFormat(relativePath, mimeType);
        return false;
      })
    : files;
  const entries = await runWithConcurrency(
    candidates.map((file) => async () => {
      params.signal?.throwIfAborted();
      return await (params.files?.inspectFile ?? buildFileEntry)(
        file,
        params.workspaceDir,
        params.settings.multimodal,
      );
    }),
    params.concurrency,
  );
  params.signal?.throwIfAborted();
  const eligible = entries.filter((entry): entry is MemoryFileEntry => {
    if (
      entry?.kind === "multimodal" &&
      mediaMimeTypes &&
      !params.indexedPaths?.has(entry.path) &&
      (!entry.mimeType || !mediaMimeTypes.includes(entry.mimeType))
    ) {
      skipFormat(entry.path, entry.mimeType);
      return false;
    }
    return entry !== null;
  });
  return { entries: eligible, skippedMedia };
}

export async function inspectMemorySourceState(params: {
  readIndexedRows: () => Promise<MemorySourceFileStateRow[]>;
  mediaMimeTypes?: readonly string[];
  signal?: AbortSignal;
  workspaceDir: string;
  settings: Pick<ResolvedMemorySearchConfig, "extraPaths" | "multimodal" | "mediaMimeTypes"> & {
    excludePaths?: readonly string[];
  };
  concurrency: number;
  files?: Pick<MemoryWorkspaceFiles, "listFiles" | "inspectFile">;
}): Promise<MemorySourceInspection> {
  params.signal?.throwIfAborted();
  const indexedRows = await params.readIndexedRows();
  params.signal?.throwIfAborted();
  const indexedByPath = new Map(indexedRows.map((row) => [row.path, row]));
  const coldMedia = params.mediaMimeTypes === undefined && params.settings.multimodal.enabled;
  const indexedFormatHints = new Set<string>();
  if (coldMedia) {
    for (const row of indexedRows) {
      if (classifyMemoryMultimodalPath(row.path, params.settings.multimodal)) {
        const mime = mediaMimeHint(row.path);
        if (mime) {
          indexedFormatHints.add(mime);
        }
      }
    }
  }
  let dirty = false;
  const skippedRoots = new Set<string>();
  const { entries, skippedMedia } = await resolveMemorySourceFileEntries({
    ...params,
    indexedPaths: coldMedia ? indexedByPath : undefined,
    onSkippedMediaHint: (mimeType) => {
      dirty ||= indexedFormatHints.has(mimeType);
    },
    onSkippedSymlinkRoot: (root) => skippedRoots.add(root),
  });
  let unverifiedMedia = coldMedia && skippedMedia.length > 0;
  for (const entry of entries) {
    const row = indexedByPath.get(entry.path);
    if (!row && coldMedia && entry.kind === "multimodal") {
      unverifiedMedia = true;
      const hint = mediaMimeHint(entry.path);
      if (
        !entry.mimeType ||
        !indexedFormatHints.has(entry.mimeType) ||
        (hint && !indexedFormatHints.has(hint))
      ) {
        continue;
      }
    }
    dirty ||= row?.hash !== entry.hash;
    indexedByPath.delete(entry.path);
  }
  return {
    source: "memory",
    dirty: dirty || indexedByPath.size > 0,
    eligible: unverifiedMedia ? null : entries.length,
    issues: [
      ...(unverifiedMedia
        ? ["Run memory status --deep to verify which media formats the provider accepts."]
        : skippedMedia),
      ...(entries.length === 0 && !skippedMedia.length ? ["no eligible memory files found"] : []),
      ...Array.from(
        skippedRoots,
        (root) =>
          `extra path "${root}" is a symlink root; symlinked roots are not traversed, so configure its resolved absolute directory instead`,
      ),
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
