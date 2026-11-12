import { sql } from "kysely";
import type { EngineConnection } from "openclaw/plugin-sdk/database-engine-worker-runtime";
import { hashText, type MemorySource } from "openclaw/plugin-sdk/memory-core-host-engine-indexing";
import { MEMORY_INDEX_CJK_FTS_TABLE } from "openclaw/plugin-sdk/memory-core-host-engine-schema";
import { isPostgresSqlConnection } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  runSqliteImmediateTransactionSync,
  tableExists,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import {
  writeMemoryChunks,
  type IndexedMemoryChunk,
  type MemoryChunkWrite,
} from "./manager-chunk-writer.js";
import { admitMemoryVectorIndex } from "./manager-search-knn.js";
import {
  markMemoryVectorRebuildRequired,
  resolveMemoryVectorIndexState,
  VECTOR_REBUILD_META_KEY,
} from "./manager-vector-rebuild-state.js";

const SOURCE_WRITE_BATCH_SIZE = 128;
const SOURCE_HEADER_BATCH_BYTES = 64 * 1024;
const MAX_VECTOR_POINT_DELETES = 32;

export type MemorySourceIndexReplacement = {
  entry: { path: string; hash: string; mtimeMs: number; size: number };
  /** Final file metadata when an atomic save superseded the discovery snapshot. */
  verifiedFile?: { mtimeMs: number; size: number };
  chunks: IndexedMemoryChunk[];
  embeddings: number[][];
  model: string;
  now: number;
  vectorReady: boolean;
  /** Retained chunks whose recall metadata or provenance changed. */
  retained?: IndexedMemoryChunk[];
  /** Present for a delta; computed with retained rows in the owner's planning read. */
  removedIds?: string[];
} & ({ source: "memory" } | { source: "sessions"; agentId: string; sessionId: string });

export type MemorySourceIndexHeader = Omit<
  MemorySourceIndexReplacement,
  "chunks" | "embeddings" | "retained" | "removedIds"
> & { delta?: boolean } & (
    | { source: "memory" }
    | { source: "sessions"; agentId: string; sessionId: string }
  );
/** A retained row refreshes metadata without replacing indexed text or embeddings. */
export type MemorySourceIndexRow =
  | { removedId: string }
  | {
      chunk: IndexedMemoryChunk;
      embedding: number[];
      retained?: boolean;
    };
type SourceIndexDatabase = {
  memory_index_meta: { key: string; value: string };
  memory_index_sources: {
    path: string;
    source: MemorySource;
    hash: string;
    mtime: number;
    size: number;
  };
  memory_index_chunks: {
    id: string;
    path: string;
    source: MemorySource;
    embedding: Uint8Array;
  };
  memory_index_chunks_cjk_fts: {
    rowid: number;
    id: string;
    path: string;
    source: string;
  };
  memory_index_chunk_recall_metadata: {
    chunk_id: string;
    importance: number | null;
    triggers: string | null;
    project_key: string | null;
  };
  memory_index_chunk_provenance: {
    chunk_id: string;
    origin_class: string;
    session_kind: string;
    observed_at: number;
    supersedes_key: string | null;
  };
};

type SourceIndexState = {
  vector: { enabled: boolean; available: boolean | null };
  fts: { enabled: boolean; available: boolean };
  hasVectorTable?: boolean;
};

export function memoryChunkRowId(
  source: MemorySource,
  pathname: string,
  chunk: Pick<IndexedMemoryChunk, "startLine" | "endLine" | "hash">,
  model: string,
): string {
  return hashText(
    `${source}:${pathname}:${chunk.startLine}:${chunk.endLine}:${chunk.hash}:${model}`,
  );
}

/** Indexed row ids of one source and whether each row stores an embedding. */
export function readMemorySourceChunks(db: EngineConnection, source: MemorySource, path: string) {
  return executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<SourceIndexDatabase>(db)
      .selectFrom("memory_index_chunks")
      .leftJoin(
        "memory_index_chunk_recall_metadata as recall",
        "recall.chunk_id",
        "memory_index_chunks.id",
      )
      .leftJoin(
        "memory_index_chunk_provenance as provenance",
        "provenance.chunk_id",
        "memory_index_chunks.id",
      )
      .select((eb) => [
        "id",
        eb(eb.fn<number>("length", ["embedding"]), ">", 0).as("embedded"),
        "recall.importance",
        "recall.triggers",
        "recall.project_key as projectKey",
        "provenance.origin_class as originClass",
        "provenance.session_kind as sessionKind",
        "provenance.observed_at as observedAt",
        "provenance.supersedes_key as supersedesKey",
      ])
      .where("path", "=", path)
      .where("source", "=", source),
  ).rows.map((row) => Object.assign(row, { embedded: Boolean(row.embedded) }));
}

export function readMemorySourceHash(
  db: EngineConnection,
  source: MemorySource,
  path: string,
): string | undefined {
  return executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<SourceIndexDatabase>(db)
      .selectFrom("memory_index_sources")
      .select("hash")
      .where("path", "=", path)
      .where("source", "=", source),
  )?.hash;
}

// The caller retains transaction admission and repeats file validation before
// each BEGIN attempt. This kernel runs only inside that admitted native transaction.
export class MemorySourceIndexKernel {
  private readonly search: ReturnType<typeof admitMemoryVectorIndex> | undefined;
  constructor(
    private readonly database: EngineConnection,
    private readonly state: SourceIndexState,
  ) {
    // PostgreSQL admission installs projections on the canonical source rows.
    // Only SQLite needs explicit vector writes and cleanup beside those rows.
    this.search = isPostgresSqlConnection(database) ? undefined : admitMemoryVectorIndex(database);
  }

  replaceRows(params: MemorySourceIndexHeader, rows: Iterable<MemorySourceIndexRow>): void {
    this.replaceGroup([{ header: params, rows }]);
  }

  replaceGroup(
    sources: Iterable<{ header: MemorySourceIndexHeader; rows: Iterable<MemorySourceIndexRow> }>,
  ): void {
    let pending: MemoryChunkWrite[] = [];
    const headers = new Map<string, SourceIndexDatabase["memory_index_sources"]>();
    let headerBytes = 0;
    const sizeOfHeader = (row: SourceIndexDatabase["memory_index_sources"]) =>
      Buffer.byteLength(row.path) + Buffer.byteLength(row.hash) + 64;
    const flushHeaders = () => {
      if (headers.size === 0) {
        return;
      }
      executeSqliteQuerySync(
        this.database,
        getNodeSqliteKysely<SourceIndexDatabase>(this.database)
          .insertInto("memory_index_sources")
          .values([...headers.values()])
          .onConflict((conflict) =>
            conflict.columns(["path", "source"]).doUpdateSet((eb) => ({
              hash: eb.ref("excluded.hash"),
              mtime: eb.ref("excluded.mtime"),
              size: eb.ref("excluded.size"),
            })),
          ),
      );
      headers.clear();
      headerBytes = 0;
    };
    const pendingSources = new Set<string>();
    const flush = () => {
      writeMemoryChunks(this.database, pending);
      pending = [];
      pendingSources.clear();
    };
    const writeRows = (rows: MemoryChunkWrite[], defer: boolean) => {
      // Only final tails can wait; later rows must observe intermediate writes.
      if (!defer) {
        flush();
        writeMemoryChunks(this.database, rows);
        return;
      }
      for (const row of rows) {
        pending.push(row);
        pendingSources.add(`${row.context.source}:${row.context.path}`);
        if (pending.length === SOURCE_WRITE_BATCH_SIZE) {
          flush();
        }
      }
    };
    for (const { header, rows } of sources) {
      // A repeated source must observe its earlier replacement in this group.
      if (pendingSources.has(`${header.source}:${header.entry.path}`)) {
        flush();
      }
      this.replaceSourceRows(header, rows, writeRows);
      const { entry, source, verifiedFile } = header;
      if (verifiedFile && verifiedFile.mtimeMs !== entry.mtimeMs) {
        // A delta may omit unchanged chunks completely. Apply the file observation
        // after pending inserts, to every surviving chunk in this same transaction.
        flush();
        const db = getNodeSqliteKysely<SourceIndexDatabase>(this.database);
        const observedAt = Math.max(0, Math.floor(verifiedFile.mtimeMs));
        executeSqliteQuerySync(
          this.database,
          db
            .updateTable("memory_index_chunk_provenance")
            .set({ observed_at: observedAt })
            .where("observed_at", "!=", observedAt)
            .where(
              "chunk_id",
              "in",
              db
                .selectFrom("memory_index_chunks")
                .select("id")
                .where("source", "=", source)
                .where("path", "=", entry.path),
            ),
        );
      }
      const key = `${source}:${entry.path}`;
      const row = {
        path: entry.path,
        source,
        hash: entry.hash,
        mtime: verifiedFile?.mtimeMs ?? entry.mtimeMs,
        size: verifiedFile?.size ?? entry.size,
      };
      const bytes = sizeOfHeader(row);
      const previous = headers.get(key);
      const replacedBytes = previous ? sizeOfHeader(previous) : 0;
      if (headerBytes - replacedBytes + bytes > SOURCE_HEADER_BATCH_BYTES) {
        flushHeaders();
      } else {
        headerBytes -= replacedBytes;
      }
      // PostgreSQL cannot update one conflict key twice in a statement.
      headers.set(key, row);
      headerBytes += bytes;
      if (headers.size === SOURCE_WRITE_BATCH_SIZE || headerBytes >= SOURCE_HEADER_BATCH_BYTES) {
        flushHeaders();
      }
    }
    flush();
    flushHeaders();
  }

  private replaceSourceRows(
    params: MemorySourceIndexHeader,
    rows: Iterable<MemorySourceIndexRow>,
    writeRows: (rows: MemoryChunkWrite[], defer: boolean) => void,
  ): void {
    const { entry, source, model, now, vectorReady } = params;
    const context = { path: entry.path, source, model, now };
    const db = getNodeSqliteKysely<SourceIndexDatabase>(this.database);
    const { delta } = params;
    // Re-read mutable rebuild debt in this transaction; table presence is an
    // admitted fact. Only a clean index relates stored embeddings to vectors.
    const reuse =
      !delta &&
      vectorReady &&
      resolveMemoryVectorIndexState({
        marker: executeSqliteQueryTakeFirstSync(
          this.database,
          db
            .selectFrom("memory_index_meta")
            .select("value")
            .where("key", "=", VECTOR_REBUILD_META_KEY),
        )?.value,
        hasVectorTable: this.state.hasVectorTable ?? this.state.vector.available === true,
        hasSemanticChunks: true,
      }).state === "complete";
    const previous = reuse
      ? new Set(
          executeSqliteQuerySync(
            this.database,
            db
              .selectFrom("memory_index_chunks")
              .select("id")
              .where("path", "=", entry.path)
              .where("source", "=", source),
          ).rows.map((row) => row.id),
        )
      : undefined;
    if (!delta && !reuse) {
      this.clear(entry.path, source);
    }
    let batch: MemoryChunkWrite[] = [];
    let removedIds: string[] = [];
    let hasEmbeddings = false;
    const flush = (defer = false) => {
      this.deleteIds(entry.path, source, removedIds);
      removedIds = [];
      writeRows(batch, defer);
      if (vectorReady && this.search) {
        // Explicit embeddings are authoritative; PostgreSQL owns its projection.
        const vectors = [
          ...new Map(
            batch.flatMap((row) =>
              row.embedding === undefined
                ? []
                : [[row.id, { id: row.id, embedding: row.embedding }] as const],
            ),
          ).values(),
        ];
        if (reuse) {
          this.deleteVectors(
            entry.path,
            source,
            vectors.filter((row) => row.embedding.length === 0).map((row) => row.id),
          );
        }
        this.search.capability.write(
          this.search.index,
          vectors.filter((row) => row.embedding.length > 0),
        );
      }
      batch = [];
    };
    for (const row of rows) {
      if ("removedId" in row) {
        removedIds.push(row.removedId);
        if (removedIds.length === SOURCE_WRITE_BATCH_SIZE) {
          flush();
        }
        continue;
      }
      const { chunk, embedding, retained: keep } = row;
      const id = memoryChunkRowId(source, entry.path, chunk, model);
      previous?.delete(id);
      hasEmbeddings ||= !keep && embedding.length > 0;
      batch.push({ id, chunk, context, ...(keep ? {} : { embedding }) });
      if (batch.length === SOURCE_WRITE_BATCH_SIZE) {
        flush();
      }
    }
    flush(true);
    if (previous?.size) {
      this.deleteIds(entry.path, source, [...previous], "complete-replacement");
    }
    if (!vectorReady && hasEmbeddings) {
      markMemoryVectorRebuildRequired(this.database);
    }
  }

  deleteIfCurrent(params: {
    path: string;
    source: MemorySource;
    expectedHash: string | undefined;
  }): boolean {
    if (readMemorySourceHash(this.database, params.source, params.path) !== params.expectedHash) {
      return false;
    }
    this.clear(params.path, params.source);
    executeSqliteQuerySync(
      this.database,
      getNodeSqliteKysely<SourceIndexDatabase>(this.database)
        .deleteFrom("memory_index_sources")
        .where("path", "=", params.path)
        .where("source", "=", params.source),
    );
    return true;
  }

  private deleteIds(
    pathname: string,
    source: MemorySource,
    ids: string[],
    cleanup: "session-delta" | "complete-replacement" = "session-delta",
  ): void {
    if (ids.length === 0) {
      return;
    }
    this.deleteVectors(pathname, source, ids, cleanup);
    // Recall metadata and provenance cascade; the body FTS trigger follows rowids.
    for (let offset = 0; offset < ids.length; offset += SOURCE_WRITE_BATCH_SIZE) {
      const batch = ids.slice(offset, offset + SOURCE_WRITE_BATCH_SIZE);
      // The companion Han-bigram rows key on the canonical chunk rowid, so
      // they have to go before the canonical rows disappear.
      this.deleteCjkBigramRows(batch);
      executeSqliteQuerySync(
        this.database,
        getNodeSqliteKysely<SourceIndexDatabase>(this.database)
          .deleteFrom("memory_index_chunks")
          .where("id", "in", batch),
      );
    }
  }

  /** Remove the companion rows that belong to the given canonical chunk ids. */
  private deleteCjkBigramRows(ids: readonly string[]): void {
    if (
      ids.length === 0 ||
      isPostgresSqlConnection(this.database) ||
      !tableExists(this.database, MEMORY_INDEX_CJK_FTS_TABLE)
    ) {
      return;
    }
    executeSqliteQuerySync(
      this.database,
      getNodeSqliteKysely<SourceIndexDatabase>(this.database)
        .deleteFrom("memory_index_chunks_cjk_fts")
        .where("id", "in", ids),
    );
  }

  private deleteVectors(
    pathname: string,
    source: MemorySource,
    ids?: readonly string[],
    cleanup: "session-delta" | "complete-replacement" = "session-delta",
  ): void {
    const search = this.search;
    if (!search || ids?.length === 0) {
      return;
    }
    if (!(this.state.hasVectorTable ?? this.state.vector.available === true)) {
      return;
    }
    if (!this.state.vector.enabled || this.state.vector.available !== true) {
      markMemoryVectorRebuildRequired(this.database);
      return;
    }
    // Planning-read failures belong to the outer transaction, not best-effort cleanup.
    const sparse =
      ids ??
      executeSqliteQuerySync(
        this.database,
        getNodeSqliteKysely<SourceIndexDatabase>(this.database)
          .selectFrom("memory_index_chunks")
          .select("id")
          .where("path", "=", pathname)
          .where("source", "=", source)
          .limit(MAX_VECTOR_POINT_DELETES + 1),
      ).rows.map((row) => row.id);
    if (sparse.length === 0) {
      return;
    }
    try {
      // Keep cleanup atomic before recording rebuild debt on a caught failure.
      runSqliteImmediateTransactionSync(this.database, () => {
        if (
          (ids === undefined || cleanup === "complete-replacement") &&
          sparse.length > MAX_VECTOR_POINT_DELETES
        ) {
          // Dense complete replacements may scan once, restricted to stale IDs:
          // retained and newly written rows are already present in this source.
          // Session deltas always keep indexed scalar deletes, at every size.
          search.capability.remove(
            search.index,
            ids === undefined
              ? sql`SELECT id FROM memory_index_chunks WHERE path = ${pathname} AND source = ${source}`
              : sql`SELECT id FROM memory_index_chunks WHERE path = ${pathname} AND source = ${source} AND id IN (${search.capability.idSet(search.index, ids)})`,
          );
          return;
        }
        search.capability.remove(search.index, sparse);
      });
    } catch {
      markMemoryVectorRebuildRequired(this.database);
    }
  }

  private clear(pathname: string, source: MemorySource): void {
    this.deleteVectors(pathname, source);
    // The companion Han-bigram rows key on the canonical chunk rowid, so they
    // have to go before the canonical rows disappear.
    if (
      !isPostgresSqlConnection(this.database) &&
      tableExists(this.database, MEMORY_INDEX_CJK_FTS_TABLE)
    ) {
      executeSqliteQuerySync(
        this.database,
        getNodeSqliteKysely<SourceIndexDatabase>(this.database)
          .deleteFrom("memory_index_chunks_cjk_fts")
          .where("path", "=", pathname)
          .where("source", "=", source),
      );
    }
    executeSqliteQuerySync(
      this.database,
      getNodeSqliteKysely<SourceIndexDatabase>(this.database)
        .deleteFrom("memory_index_chunks")
        .where("path", "=", pathname)
        .where("source", "=", source),
    );
  }
}
