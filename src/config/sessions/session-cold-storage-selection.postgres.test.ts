import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import { withEngineStoreAdmission as admit } from "../../infra/database-engine/admission-scope.js";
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
import { resolveSessionColdArchiveDirectory } from "./paths.js";
import { readSessionStateDeleteSnapshot } from "./session-accessor.sqlite-delete-snapshot.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { decodeSessionColdRecords } from "./session-cold-storage-codec.js";
import { prepareSessionColdBatchInWorker } from "./session-cold-storage-prepare.js";
import { readSessionColdStorageInventoryInWorker } from "./session-cold-storage-read.worker.js";
import { selectSessionColdBatch } from "./session-cold-storage-selection.js";
import { transcriptEventJsonSql } from "./transcript-payload.js";

describe.skipIf(!mixedAgentConnection)("PostgreSQL cold transcript selection", () => {
  useMixedAgentPair("postgres", "postgres");

  it("preserves incoming references and bounds protection and cleanup reads", () => {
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
    const protectionRead = expect.objectContaining({
      engine: "postgres",
      outcome: "ok",
      sql: expect.stringMatching(
        /select .*"last_activity_at".*"last_interaction_at".*from "session_nodes"/,
      ),
    });
    for (const { maxTranscripts, beforeMs, needsProtection } of [
      { maxTranscripts: 1, beforeMs: 100, needsProtection: false },
      { maxTranscripts: 2, beforeMs: 1, needsProtection: false },
      { maxTranscripts: 2, beforeMs: 100, needsProtection: true },
    ]) {
      using observation = observeStatementEvents();
      const checkProtection = vi.fn();
      const selected = admit(() =>
        selectSessionColdBatch({ ...input, maxTranscripts, beforeMs }, checkProtection),
      );
      expect(checkProtection).toHaveBeenCalledTimes(needsProtection ? 2 : 0);
      assert(selected.found);
      expect(selected.value.externalizations.map((archive) => archive.session_id)).toEqual([
        coldId,
      ]);
      expect(selected.value.plans).toEqual([]);
      if (!needsProtection) {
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
    const selected = admit(() =>
      selectSessionColdBatch({ ...input, maxTranscripts: 2, liveSessionKeys: [referenceKey] }),
    );
    assert(selected.found);
    expect(selected.value.plans).toEqual([
      { databaseOptions: input.databaseOptions, sessionId: hotId, snapshot },
    ]);

    admit(() =>
      runOpenClawAgentWriteTransaction((writer) => {
        const db = getNodeSqliteKysely<DB>(writer.db);
        executeSqliteQuerySync(
          writer.db,
          db
            .updateTable("session_transcript_cold_archives")
            .set({ storage: "file", archive_blob: null })
            .where("session_id", "=", coldId),
        );
        // Keep only the file-backed window below the selection cutoff.
        executeSqliteQuerySync(
          writer.db,
          db
            .updateTable("session_windows")
            .set({ updated_at: input.beforeMs })
            .where("session_id", "!=", coldId),
        );
        const header = JSON.stringify({ type: "session", id: coldId, version: 3 });
        executeSqliteQuerySync(
          writer.db,
          db.insertInto("transcript_events").values({
            session_id: coldId,
            seq: 0,
            event_json: header,
            event_utf8_bytes: Buffer.byteLength(header),
            created_at: 1,
          }),
        );
      }, options),
    );
    using observation = observeStatementEvents();
    const cleanup = admit(() => selectSessionColdBatch({ ...input, beforeMs: 0 }));
    assert(cleanup.found);
    expect(cleanup.value).toMatchObject({
      cleanupSessionIds: [],
      cleanupMarkVerdicts: [],
      installCleanupMarks: false,
    });
    expect(
      observation.events.some(
        (event) =>
          isRecord(event) &&
          typeof event.sql === "string" &&
          event.sql.includes("session_transcript_cold_cleanup_marks"),
      ),
    ).toBe(false);
    const eventReads = observation.events.flatMap((event) => {
      if (
        !isRecord(event) ||
        event.engine !== "postgres" ||
        typeof event.sql !== "string" ||
        !event.sql.includes('from "transcript_events"')
      ) {
        return [];
      }
      expect(event.outcome).toBe("ok");
      return [event.sql];
    });
    // Cleanup gets one bounded payload page, even when selection checks event membership first.
    const cleanupPage = eventReads.pop();
    expect(cleanupPage).toContain('"event_json", "event_zstd", "event_utf8_bytes"');
    expect(cleanupPage).toMatch(
      /from "transcript_events" where "session_id" = \$\d+ and "seq" > \$\d+ order by "seq" limit \$\d+$/,
    );
    expect(eventReads.length).toBeLessThanOrEqual(1);
    for (const probe of eventReads) {
      expect(probe).toMatch(/^select "window"\."session_id" from "session_windows" /);
      expect(probe).toContain('exists (select "event"."seq" from "transcript_events" as "event"');
      expect(probe).toMatch(/where "event"\."session_id" = "window"\."session_id"\) limit \$\d+$/);
      expect(probe).not.toMatch(/"event_(?:json|zstd|utf8_bytes)"|\b(?:count|max)\(/);
    }

    const beforeOldWindow = observation.events.length;
    const oldArchive = admit(() => selectSessionColdBatch(input));
    assert(oldArchive.found);
    expect(oldArchive.value).toMatchObject({
      plans: [],
      externalizations: [],
      cleanupSessionIds: [],
      freePages: 0,
    });
    expect(observation.events.slice(beforeOldWindow)).not.toContainEqual(protectionRead);
  });

  it("archives a long chat when its entry list exceeds query memory", async () => {
    const options = { agentId: "main" };
    const sessionId = "long-window";
    const sessionKey = "agent:main:long";
    const count = 12_000;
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
        return writer;
      }, options),
    );
    const { preparation } = admit(() => {
      const { db } = openOpenClawAgentDatabase(options);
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
    const bytes = readFileSync(
      join(resolveSessionColdArchiveDirectory(path), archive.archive_name),
    );
    const searchable = [...decodeSessionColdRecords(bytes, archive)].flatMap((record) =>
      record.kind === "fts" ? [record.row.message_id] : [],
    );
    expect(searchable).toHaveLength(count);
    expect(searchable).toContain("m5");
  });
});
