import type { DatabaseSync } from "node:sqlite";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { readSessionColdChunks } from "./session-cold-storage-chunks.js";
import { readVerifiedSessionColdArchive } from "./session-cold-storage-codec.js";
import { clearRetainedSessionColdFiles } from "./session-cold-storage-reset-files.js";

type ColdSnapshotDatabase = Pick<
  DB,
  "session_transcript_cold_archives" | "session_transcript_cold_archive_chunks"
> & {
  sqlite_schema: { name: string | null; type: string };
};

const MAX_PENDING_ARCHIVE_UPDATES = 128;
const MAX_PENDING_ARCHIVE_BYTES = 8 * 1024 * 1024;

type PendingChunkWrite = {
  sessionId: string;
  chunkIndex: number;
  bytes: Buffer;
};

type PendingArchiveWrite = {
  sessionId: string;
  bytes: Buffer;
};

/** Embed cold files into a private snapshot before its integrity check and publication. */
export async function embedSessionColdArchivesInSnapshotInWorker(params: {
  database: DatabaseSync;
  sourceStorePath: string;
}): Promise<void> {
  const db = getNodeSqliteKysely<ColdSnapshotDatabase>(params.database);
  if (
    !executeSqliteQueryTakeFirstSync(
      params.database,
      db
        .selectFrom("sqlite_schema")
        .select("name")
        .where("type", "=", "table")
        .where("name", "=", "session_transcript_cold_archives"),
    )
  ) {
    return;
  }
  // A portable snapshot embeds live payloads; it does not own the source's retired files.
  if (tableExists(params.database, "cache_entries")) {
    clearRetainedSessionColdFiles({ db: params.database });
  }
  // Historical snapshots predate the chunk table and retain their single-file contract.
  const hasChunks = Boolean(
    executeSqliteQueryTakeFirstSync(
      params.database,
      db
        .selectFrom("sqlite_schema")
        .select("name")
        .where("type", "=", "table")
        .where("name", "=", "session_transcript_cold_archive_chunks"),
    ),
  );

  const pendingChunks: PendingChunkWrite[] = [];
  const pendingArchives: PendingArchiveWrite[] = [];
  let pendingBytes = 0;

  const flushPendingWrites = () => {
    if (pendingChunks.length === 0 && pendingArchives.length === 0) {
      return;
    }
    params.database.exec("BEGIN IMMEDIATE");
    try {
      for (const write of pendingChunks) {
        executeSqliteQuerySync(
          params.database,
          db
            .updateTable("session_transcript_cold_archive_chunks")
            .set({ archive_blob: write.bytes })
            .where("session_id", "=", write.sessionId)
            .where("chunk_index", "=", write.chunkIndex),
        );
      }
      for (const write of pendingArchives) {
        executeSqliteQuerySync(
          params.database,
          db
            .updateTable("session_transcript_cold_archives")
            .set({ storage: "sqlite", archive_blob: write.bytes })
            .where("session_id", "=", write.sessionId),
        );
      }
      params.database.exec("COMMIT");
    } catch (error) {
      params.database.exec("ROLLBACK");
      throw error;
    } finally {
      pendingChunks.length = 0;
      pendingArchives.length = 0;
      pendingBytes = 0;
    }
  };

  const flushIfBatchFull = () => {
    if (
      pendingChunks.length + pendingArchives.length >= MAX_PENDING_ARCHIVE_UPDATES ||
      pendingBytes >= MAX_PENDING_ARCHIVE_BYTES
    ) {
      flushPendingWrites();
    }
  };

  let previousSessionId: string | undefined;
  while (true) {
    let query = db
      .selectFrom("session_transcript_cold_archives")
      .selectAll()
      .orderBy("session_id")
      .limit(1);
    if (previousSessionId !== undefined) {
      query = query.where("session_id", ">", previousSessionId);
    }
    const archive = executeSqliteQueryTakeFirstSync(params.database, query);
    if (!archive) {
      flushPendingWrites();
      return;
    }
    // The copied row fixes the generation. Immutable source files survive
    // restoration, so a live restore cannot invalidate this snapshot's read.
    const chunks = hasChunks ? readSessionColdChunks(params.database, archive) : [];
    for (const chunk of chunks) {
      const embedded =
        archive.storage === "sqlite"
          ? executeSqliteQueryTakeFirstSync(
              params.database,
              db
                .selectFrom("session_transcript_cold_archive_chunks")
                .select("archive_blob")
                .where("session_id", "=", archive.session_id)
                .where("chunk_index", "=", chunk.chunk_index),
            )?.archive_blob
          : null;
      const bytes = await readVerifiedSessionColdArchive({
        storePath: params.sourceStorePath,
        archive: { ...chunk, storage: archive.storage, archive_blob: embedded ?? null },
      });
      if (archive.storage === "file") {
        pendingChunks.push({
          sessionId: archive.session_id,
          chunkIndex: chunk.chunk_index,
          bytes,
        });
        pendingBytes += bytes.byteLength;
        flushIfBatchFull();
      }
    }
    const bytes =
      chunks.length > 0
        ? Buffer.alloc(0)
        : await readVerifiedSessionColdArchive({ storePath: params.sourceStorePath, archive });
    if (archive.storage === "file") {
      pendingArchives.push({ sessionId: archive.session_id, bytes });
      pendingBytes += bytes.byteLength;
      flushIfBatchFull();
    }
    previousSessionId = archive.session_id;
  }
}
