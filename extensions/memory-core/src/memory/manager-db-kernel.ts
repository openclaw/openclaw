import type { DatabaseSync } from "node:sqlite";
import {
  dropMemoryChunkFtsTriggers,
  dropMemoryPathFtsTriggers,
  ensureMemoryChunkFtsTriggers,
  ensureMemoryPathFtsTriggers,
  MEMORY_INDEX_CHUNK_RECALL_METADATA_TABLE,
  MEMORY_INDEX_PATHS_FTS_TABLE,
  MEMORY_INDEX_FTS_TABLE,
  rebuildMemoryChunkFts,
  stageMemoryIndexSchemaExtension,
} from "openclaw/plugin-sdk/memory-core-host-engine-schema";
import { decodeMemoryEmbedding } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  runSqliteImmediateTransactionSync,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { advanceMemoryIndexRevision } from "../memory-index-revision.worker.js";
import type { MemoryPublicationSchema } from "./manager-publication-task.js";
import { admitMemoryVectorIndex } from "./manager-search-knn.js";
import { markMemoryVectorIndexClean } from "./manager-vector-rebuild-state.js";

const MEMORY_REINDEX_SCHEMA = "memory_reindex";
export const MEMORY_INDEX_STATE_ID = 1;

export function readMemoryDatabaseRevision(db: DatabaseSync): number {
  const row = db
    .prepare("SELECT revision FROM memory_index_state WHERE id = ?")
    .get(MEMORY_INDEX_STATE_ID);
  if (typeof row?.revision !== "number" || !Number.isSafeInteger(row.revision)) {
    throw new Error("Memory index revision is missing or invalid");
  }
  return row.revision;
}

export class MemoryIndexRevisionConflictError extends Error {
  override name = "MemoryIndexRevisionConflictError";
}

function replaceMemoryVectorTable(db: DatabaseSync, createSql: string | null): void {
  const tableName = "memory_index_chunks_vec";
  if (!createSql) {
    try {
      db.exec(`DROP TABLE IF EXISTS main.${tableName}`);
    } catch {}
    return;
  }
  db.exec(`DROP TABLE IF EXISTS main.${tableName}`);
  db.exec(createSql);
  db.exec(
    `INSERT INTO main.${tableName} (id, embedding) ` +
      `SELECT id, embedding FROM ${MEMORY_REINDEX_SCHEMA}.${tableName}`,
  );
}

function restoreSessionVectors(db: DatabaseSync) {
  const { capability, index } = admitMemoryVectorIndex(db);
  const chunks = getNodeSqliteKysely<{
    memory_index_chunks: { id: string; source: string; embedding: Uint8Array };
  }>(db)
    .selectFrom("memory_index_chunks")
    .select(["id", "embedding"])
    .where("source", "=", "sessions");
  const batch: { id: string; embedding: number[] }[] = [];
  for (const row of iterateSqliteQuerySync(db, chunks)) {
    const embedding = decodeMemoryEmbedding(row.embedding);
    if (embedding.length) {
      batch.push({ id: row.id, embedding });
    }
    if (batch.length === 128) {
      capability.write(index, batch);
      batch.length = 0;
    }
  }
  capability.write(index, batch);
}

type MemoryDatabasePublication = {
  targetDb: DatabaseSync;
  sourcePath: string;
  sourceSchema: MemoryPublicationSchema;
  metaKey: string;
  expectedRevision: number;
  onBegin?: () => void;
  withCommit?: (commit: () => void) => void;
  vectorIndexComplete?: boolean;
  preserveSessions?: boolean;
};

export function publishMemoryDatabaseTables(params: MemoryDatabasePublication): void {
  params.targetDb.prepare(`ATTACH DATABASE ? AS ${MEMORY_REINDEX_SCHEMA}`).run(params.sourcePath);
  try {
    runSqliteImmediateTransactionSync(
      params.targetDb,
      () => {
        params.onBegin?.();
        const liveRevision = readMemoryDatabaseRevision(params.targetDb);
        if (liveRevision !== params.expectedRevision) {
          throw new MemoryIndexRevisionConflictError(
            `Memory index changed while full reindex was building ` +
              `(expected revision ${params.expectedRevision}, found ${liveRevision}); retry the full reindex.`,
          );
        }
        const ftsSchemas = [
          [MEMORY_INDEX_FTS_TABLE, params.sourceSchema.fts],
          [MEMORY_INDEX_PATHS_FTS_TABLE, params.sourceSchema.paths],
        ] as const;
        stageMemoryIndexSchemaExtension(params.targetDb, {
          ftsAvailable: Boolean(params.sourceSchema.fts && params.sourceSchema.paths),
        });
        dropMemoryPathFtsTriggers(params.targetDb);
        dropMemoryChunkFtsTriggers(params.targetDb);
        params.targetDb
          .prepare("DELETE FROM main.memory_index_meta WHERE key = ?")
          .run(params.metaKey);
        params.targetDb
          .prepare(
            `INSERT INTO main.memory_index_meta (key, value)
           SELECT key, value FROM ${MEMORY_REINDEX_SCHEMA}.memory_index_meta WHERE key = ?`,
          )
          .run(params.metaKey);

        const keep = params.preserveSessions;
        const filter = keep ? " WHERE source = 'memory'" : "";
        params.targetDb.exec(
          `DELETE FROM main.memory_index_chunks${filter}; DELETE FROM main.memory_index_sources${filter};`,
        );
        params.targetDb.exec(
          Object.entries({
            memory_index_sources: `${keep ? "" : "id, "}path, source, hash, mtime, size`,
            memory_index_chunks: `${keep ? "" : "chunk_rowid, "}id, path, source, start_line, end_line, hash, model, text, embedding, updated_at`,
            [MEMORY_INDEX_CHUNK_RECALL_METADATA_TABLE]:
              "chunk_id, importance, triggers, project_key",
            memory_index_chunk_provenance:
              "chunk_id, origin_class, session_kind, observed_at, supersedes_key",
          })
            .map(
              ([table, columns]) =>
                `INSERT INTO main.${table} (${columns})\n` +
                `SELECT ${columns} FROM ${MEMORY_REINDEX_SCHEMA}.${table};`,
            )
            .join("\n"),
        );

        for (const [table, createSql] of ftsSchemas) {
          params.targetDb.exec(`DROP TABLE IF EXISTS main.${table}`);
          if (!createSql) {
            continue;
          }
          params.targetDb.exec(createSql);
          if (table === MEMORY_INDEX_FTS_TABLE) {
            rebuildMemoryChunkFts(params.targetDb, table, { fresh: true });
            ensureMemoryChunkFtsTriggers(params.targetDb);
          } else {
            params.targetDb.exec(
              `INSERT INTO main.${MEMORY_INDEX_PATHS_FTS_TABLE} (rowid, path, source) ` +
                `SELECT id, path, source FROM main.memory_index_sources`,
            );
          }
        }
        if (params.sourceSchema.paths) {
          ensureMemoryPathFtsTriggers(params.targetDb);
        }
        replaceMemoryVectorTable(params.targetDb, params.sourceSchema.vector);
        if (keep && params.sourceSchema.vector) {
          restoreSessionVectors(params.targetDb);
        }
        if (params.vectorIndexComplete) {
          markMemoryVectorIndexClean(params.targetDb);
        }
        advanceMemoryIndexRevision(params.targetDb);
      },
      { withCommit: params.withCommit },
    );
  } finally {
    params.targetDb.exec(`DETACH DATABASE ${MEMORY_REINDEX_SCHEMA}`);
  }
}
