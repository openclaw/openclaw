import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { withEngineStoreAdmission as admit } from "../../infra/database-engine/admission-scope.js";
import {
  getDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../../infra/database-engine/context.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { observeStatementEvents } from "../../infra/postgres-sync/sql.test-support.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { readSessionStateDeleteSnapshot } from "./session-accessor.sqlite-delete-snapshot.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import {
  decodeSessionColdRecords,
  resolveSessionColdArchivePath,
} from "./session-cold-storage-codec.js";
import { prepareSessionColdBatchInWorker } from "./session-cold-storage-prepare.js";
import { readSessionColdStorageInventoryInWorker } from "./session-cold-storage-read.worker.js";
import { selectSessionColdBatch } from "./session-cold-storage-selection.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import { runSessionColdStorageMaintenance } from "./session-cold-storage.js";
import { maintenanceConfig } from "./session-cold-storage.test-support.js";
import { transcriptEventJsonSql } from "./transcript-payload.js";

describe.skipIf(!mixedAgentConnection)("PostgreSQL cold transcript selection", () => {
  useMixedAgentPair("postgres", "postgres");

  it("skips protection reads only for full externalization batches and preserves incoming references", () => {
    const options = { agentId: "main" };
    const database = admit(() => openOpenClawAgentDatabase(options));
    expect(isPostgresSqlConnection(database.db)).toBe(true);
    const hotId = "hot-window";
    const coldId = "embedded-window";
    const referenceKey = "agent:main:reference";
    const { snapshot, archiveBytes } = admit(() =>
      runOpenClawAgentWriteTransaction((writer) => {
        const db = getNodeSqliteKysely<DB>(writer.db);
        for (const sessionId of [hotId, coldId]) {
          const sessionKey = `agent:main:${sessionId}`;
          writeSessionEntry(writer, sessionKey, { sessionId, updatedAt: 1 });
          appendTranscriptEventsInTransaction(writer, { ...options, sessionKey, sessionId }, [
            { type: "metadata", timestamp: new Date(1).toISOString(), content: sessionId },
          ]);
        }
        writeSessionEntry(writer, referenceKey, {
          sessionId: "reference-window",
          updatedAt: 1,
          previousSessionId: hotId,
        });
        executeSqliteQuerySync(
          writer.db,
          db.updateTable("session_windows").set({ updated_at: 1, transcript_updated_at: 1 }),
        );
        const coldSnapshot = readSessionStateDeleteSnapshot(writer.db, coldId);
        assert(coldSnapshot.generation && coldSnapshot.lastSeq !== null);
        const rows = executeSqliteQuerySync(
          writer.db,
          db
            .selectFrom("transcript_events")
            .select(["seq", "created_at", transcriptEventJsonSql(writer.db).as("event_json")])
            .where("session_id", "=", coldId)
            .orderBy("seq"),
        ).rows;
        assert(rows.length > 0);
        const content =
          [
            { kind: "header", version: 1, sessionId: coldId, generation: coldSnapshot.generation },
            ...rows.map((row) => ({ kind: "event", row })),
          ]
            .map((row) => JSON.stringify(row))
            .join("\n") + "\n";
        const bytes = zstdCompressSync(Buffer.from(content));
        const hash = createHash("sha256").update(bytes).digest("hex");
        const archive = {
          session_id: coldId,
          generation: coldSnapshot.generation,
          archive_name: `${hash}.jsonl.zst`,
          archive_sha256: hash,
          event_count: rows.length,
          raw_bytes: rows.reduce((total, row) => total + Buffer.byteLength(row.event_json) + 1, -1),
          archive_bytes: bytes.length,
          last_seq: coldSnapshot.lastSeq,
          archived_at: 1,
          storage: "sqlite" as const,
          archive_blob: bytes,
        };
        // Keep a valid embedded archive and the generation that owns it, as real archival does.
        expect([...decodeSessionColdRecords(bytes, archive)]).toHaveLength(rows.length + 1);
        executeSqliteQuerySync(
          writer.db,
          db.insertInto("session_transcript_cold_archives").values(archive),
        );
        executeSqliteQuerySync(
          writer.db,
          db.deleteFrom("transcript_events").where("session_id", "=", coldId),
        );
        executeSqliteQuerySync(
          writer.db,
          db.deleteFrom("session_transcript_index_state").where("session_id", "=", coldId),
        );
        return {
          snapshot: readSessionStateDeleteSnapshot(writer.db, hotId),
          archiveBytes: bytes.length,
        };
      }, options),
    );
    expect(admit(() => readSessionColdStorageInventoryInWorker(options))).toEqual({
      hotTranscripts: 1,
      coldTranscripts: 1,
      embeddedArchiveBytes: archiveBytes,
    });
    const input = {
      databaseOptions: { ...options, path: database.path },
      admissionIdentities: [],
      liveSessionKeys: [],
      cooledSessionIds: [],
      beforeMs: 100,
      maxTranscripts: 1,
      maxBytes: 64 * 1024 * 1024,
    };
    for (const maxTranscripts of [1, 2]) {
      using observation = observeStatementEvents();
      const selected = admit(() => selectSessionColdBatch({ ...input, maxTranscripts }));
      assert(selected.found);
      expect(selected.value.externalizations.map((archive) => archive.session_id)).toEqual([
        coldId,
      ]);
      expect(selected.value.plans).toEqual([]);
      const protectionRead = expect.objectContaining({
        engine: "postgres",
        outcome: "ok",
        sql: expect.stringMatching(
          /select .*"last_activity_at".*"last_interaction_at".*from "session_nodes"/,
        ),
      });
      if (maxTranscripts === 1) {
        expect(observation.events).not.toEqual(expect.arrayContaining([protectionRead]));
      } else {
        expect(observation.events).toEqual(expect.arrayContaining([protectionRead]));
      }
    }
    admit(() =>
      runOpenClawAgentWriteTransaction((writer) => {
        writeSessionEntry(writer, referenceKey, { sessionId: "reference-window", updatedAt: 1 });
      }, options),
    );
    const selected = admit(() => selectSessionColdBatch({ ...input, maxTranscripts: 2 }));
    assert(selected.found);
    expect(selected.value.plans).toEqual([
      { databaseOptions: input.databaseOptions, sessionId: hotId, snapshot },
    ]);
  });
});

describe.skipIf(!mixedAgentConnection)("PostgreSQL cold transcript maintenance", () => {
  useMixedAgentPair("postgres", "postgres");

  it("archives a long chat beyond query memory and advances on the next pass", async () => {
    const selection = getDatabaseEngineSelection();
    assert(selection?.postgres);
    // Maintenance opens its own connections. SET on the preparation handle alone cannot cover them.
    const url = new URL(selection.postgres.connection);
    const options = url.searchParams.get("options") ?? "";
    url.searchParams.set("options", `${options} -c work_mem=64kB -c jit=off`.trim());
    await withDatabaseEngineSelection(
      { ...selection, postgres: { ...selection.postgres, connection: url.href } },
      exerciseIdlePasses,
    );
  });

  async function exerciseIdlePasses() {
    const options = { agentId: "main" };
    const sessionId = "long-window";
    const sessionKey = "agent:main:long";
    const count = 12_000;
    // The real maintenance pass takes 128 windows in transcript activity order.
    const passSize = 128;
    const laterId = `idle-${passSize}`;
    const { path } = admit(() =>
      runOpenClawAgentWriteTransaction((writer) => {
        const db = getNodeSqliteKysely<DB>(writer.db);
        writeSessionEntry(writer, sessionKey, { sessionId, updatedAt: 1 });
        appendTranscriptEventsInTransaction(writer, { ...options, sessionKey, sessionId }, [
          { type: "session", version: 3, id: sessionId, cwd: "/synthetic" },
          ...Array.from({ length: count }, (_, index) => ({
            type: "message",
            id: `m${index}`,
            parentId: index === 0 ? null : `m${index - 1}`,
            message: { role: "user", content: `line ${index}`, timestamp: 1 },
          })),
        ]);
        executeSqliteQuerySync(
          writer.db,
          db
            .deleteFrom("transcript_event_identities")
            .where("session_id", "=", sessionId)
            .where("event_id", "=", "m5"),
        );
        executeSqliteQuerySync(
          writer.db,
          db
            .updateTable("session_windows")
            .set({ updated_at: 0, transcript_updated_at: 0 })
            .where("session_id", "=", sessionId),
        );
        for (let index = 1; index <= passSize; index++) {
          const id = `idle-${index}`;
          const key = `agent:main:${id}`;
          writeSessionEntry(writer, key, { sessionId: id, updatedAt: 1 });
          appendTranscriptEventsInTransaction(
            writer,
            { ...options, sessionKey: key, sessionId: id },
            [
              {
                type: "message",
                id: `user-${index}`,
                parentId: null,
                message: { role: "user", content: id, timestamp: 1 },
              },
            ],
          );
          executeSqliteQuerySync(
            writer.db,
            db
              .updateTable("session_windows")
              .set({ updated_at: index, transcript_updated_at: index })
              .where("session_id", "=", id),
          );
        }
        return writer;
      }, options),
    );
    const { preparation } = admit(() => {
      const { db } = openOpenClawAgentDatabase(options);
      assert(isPostgresSqlConnection(db));
      expect(db.query("SHOW work_mem").rows).toEqual([{ work_mem: "64kB" }]);
      db.exec("ANALYZE session_transcript_fts_rows");
      db.exec("ANALYZE transcript_event_identities");
      db.exec("SET jit = off");
      db.exec("SET work_mem = '64kB'");
      db.exec("SET statement_timeout = '1s'");
      return {
        preparation: prepareSessionColdBatchInWorker({
          databaseOptions: { ...options, path },
          admissionIdentities: [],
          liveSessionKeys: [],
          cooledSessionIds: [],
          beforeMs: 100,
          maxTranscripts: 1,
          maxBytes: 64 * 1024 * 1024,
        }),
      };
    });
    const batch = await preparation;
    const prepared = batch.prepared[0];
    assert(prepared?.plan.sessionId === sessionId);
    const { archive } = prepared;
    const bytes = readFileSync(resolveSessionColdArchivePath(path, archive.archive_name));
    const searchable = [...decodeSessionColdRecords(bytes, archive)].flatMap((record) =>
      record.kind === "fts" ? [record.row.message_id] : [],
    );
    expect(searchable).toHaveLength(count);
    expect(searchable).toContain("m5");

    const config = maintenanceConfig(path);
    const cold = (id: string) =>
      admit(() => readSessionColdTranscript(openOpenClawAgentDatabase(options).db, id));
    expect(cold(sessionId)).toBeUndefined();
    expect(cold(laterId)).toBeUndefined();
    expect(await runSessionColdStorageMaintenance({ config })).toEqual({
      archivedTranscripts: passSize,
      externalizedTranscripts: 0,
    });
    expect(cold(sessionId)).toMatchObject({
      storage: "file",
      generation: archive.generation,
      event_count: archive.event_count,
    });
    expect(cold(laterId)).toBeUndefined();
    expect(await runSessionColdStorageMaintenance({ config })).toEqual({
      archivedTranscripts: 1,
      externalizedTranscripts: 0,
    });
    expect(cold(laterId)).toMatchObject({ storage: "file", session_id: laterId });
  }
});
