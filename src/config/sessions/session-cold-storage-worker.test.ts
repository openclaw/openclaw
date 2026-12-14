import assert from "node:assert/strict";
import { constants, DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { SqliteQueryCompiler } from "kysely";
import { afterEach, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { compareValidSemver } from "../../infra/semver.js";
import * as snapshots from "../../infra/sqlite-transaction.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { createAgentWorkerTestLoaders } from "../../state/openclaw-agent-execution-operations.test-support.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import type { SessionColdCleanupCursor } from "./session-accessor.sqlite-archive-types.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { retainSessionColdNavigationInTransaction } from "./session-cold-storage-navigation.js";
import { prepareSessionColdBatchInWorker } from "./session-cold-storage-prepare.js";
import { selectSessionColdBatch } from "./session-cold-storage-selection.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import {
  mutateSessionColdTranscriptInWorker,
  prepareColdSweepNavigation,
} from "./session-cold-storage-worker.js";
import {
  createSessionColdStorageFixture,
  currentId,
  historicalId,
} from "./session-cold-storage.test-support.js";
import { TRANSCRIPT_PAYLOAD_SLICE_BYTES } from "./session-transcript-read-bytes.js";
import { waitForSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";
import * as payloads from "./transcript-payload.js";

vi.mock("./session-cold-storage-codec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-cold-storage-codec.js")>()),
  MAX_COLD_ARCHIVE_BYTES: 4096,
}));

type Fixture = Awaited<ReturnType<typeof createSessionColdStorageFixture>>;
afterEach(() => vi.restoreAllMocks());

const withFixture = (run: (fixture: Fixture) => Promise<void>, utf16 = false) =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const path = state.statePath("oversized.sqlite");
    if (utf16) {
      using seed = new DatabaseSync(path);
      seed.exec(
        "PRAGMA encoding='UTF-16le'; CREATE TABLE encoding_probe(value TEXT); DROP TABLE encoding_probe;",
      );
    }
    const fixture = await createSessionColdStorageFixture(path);
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    await run(fixture);
  });

function prepare(options: Fixture["options"]) {
  return prepareSessionColdBatchInWorker({
    databaseOptions: options,
    admissionIdentities: [],
    liveSessionKeys: [],
    cooledSessionIds: [],
    beforeMs: 100,
    maxTranscripts: 128,
    maxBytes: 4096,
  });
}

function largestEventBytes(events: Fixture["original"]["events"]) {
  return events
    .filter((event) => event.session_id === historicalId)
    .reduce((bytes, event) => {
      assert(event.event_json !== null);
      return Math.max(bytes, Buffer.byteLength(event.event_json));
    }, 0);
}

it("bounds cleanup discovery across 10,000 clean archives and eventually sweeps a late leftover", () =>
  withFixture(async (fixture) => {
    const benchmark = process.env.OPENCLAW_COLD_SELECTION_BENCH === "1";
    const escaped = JSON.stringify({
      type: "message",
      message: { role: "user", content: "\u001b[0m" + "x".repeat(benchmark ? 128 * 1024 : 4096) },
    });
    const ordinary = JSON.stringify({
      type: "message",
      message: { role: "user", content: "x".repeat(benchmark ? 128 * 1024 : 128) },
    });
    const lateEscape = JSON.stringify({
      type: "custom",
      data: "x".repeat(ordinary.length) + "\u001b",
    });
    const leftover = '{"type":"message","message":{"role":"user","content":"leftover"}}';
    const expectedIds: string[] = [];
    let extraBytes = 0;
    const lastId = "discovery-09999";
    const boundaryId = "discovery-00000";
    const header = '{"type":"session","id":"synthetic","version":3}';
    runOpenClawAgentWriteTransaction(({ db }) => {
      const window = db.prepare(
        "INSERT INTO session_windows(session_id,session_key,created_at,updated_at) VALUES(?,?,1,1)",
      );
      const cold = db.prepare(
        "INSERT INTO session_transcript_cold_archives(session_id,generation,archive_name,archive_sha256,event_count,raw_bytes,archive_bytes,last_seq,archived_at,storage) VALUES(?,'generation',?,?,1,1,1,0,1,'file')",
      );
      const event = db.prepare(
        "INSERT INTO transcript_events(session_id,seq,event_json,event_utf8_bytes,navigation_json,created_at) VALUES(?,?,?,?,?,1)",
      );
      expect(payloads.prepareColdTranscriptPayload(db, escaped).navigation_json).toBeNull();
      const navigation = payloads.prepareColdTranscriptPayload(db, leftover).navigation_json;
      assert(navigation);
      for (let index = 0; index < 10_000; index++) {
        const id = `discovery-${String(index).padStart(5, "0")}`;
        window.run(id, fixture.scope.sessionKey);
        const hash = index.toString(16).padStart(64, "0");
        cold.run(id, `${hash}.jsonl.zst`, hash);
        event.run(id, 0, header, Buffer.byteLength(header), null);
        if (index < (benchmark ? 128 : 1)) {
          for (let seq = 1; seq <= 4; seq++) {
            event.run(id, seq, escaped, Buffer.byteLength(escaped), null);
          }
        } else if (benchmark && index >= 256 && index < 384) {
          event.run(id, 1, ordinary, Buffer.byteLength(ordinary), null);
          expectedIds.push(id);
          extraBytes += Buffer.byteLength(ordinary);
        } else if (benchmark && index >= 384 && index < 512) {
          event.run(id, 1, lateEscape, Buffer.byteLength(lateEscape), null);
        } else if (benchmark && index >= 512 && index < 9984) {
          for (let seq = 1; seq <= 8; seq++) {
            event.run(id, seq, null, 80, navigation);
          }
          if (index % 40 === 0) {
            event.run(id, 9, escaped, Buffer.byteLength(escaped), null);
          }
          if (index % 257 === 0) {
            event.run(id, 10, leftover, Buffer.byteLength(leftover), null);
            expectedIds.push(id);
            extraBytes += Buffer.byteLength(leftover);
          }
        }
      }
      const oversized = JSON.stringify({
        type: "custom",
        data: "🦞".repeat(payloads.MAX_COMPRESSED_EVENT_BYTES / 4),
      });
      event.run(lastId, 1, oversized, null, null);
      event.run(
        boundaryId,
        5,
        leftover.padEnd(payloads.MAX_COMPRESSED_EVENT_BYTES),
        payloads.MAX_COMPRESSED_EVENT_BYTES + 1,
        null,
      );
      for (let seq = 1; seq < 65_537; seq++) {
        event.run(lastId, seq * 2, null, 80, navigation);
      }
      db.prepare(
        "INSERT INTO transcript_events(session_id,seq,event_zstd,event_utf8_bytes,navigation_json,created_at) VALUES(?,?,?,?,?,1)",
      ).run(
        lastId,
        65_537 * 2,
        zstdCompressSync(leftover),
        Buffer.byteLength(leftover),
        navigation,
      );
    }, fixture.options);
    const fixtureDb = fixture.database();
    const version = fixtureDb.prepare("SELECT sqlite_version() AS version").get()!.version;
    assert(typeof version === "string");
    const streamsFilteredPages = (compareValidSemver(version, "3.47.0") ?? -1) >= 0;
    let oversizedByteCountReads = 0;
    if (streamsFilteredPages) {
      fixtureDb.function("observe_cold_byte_count", (sessionId, seq, bytes) => {
        if (sessionId === lastId && seq === 1) {
          oversizedByteCountReads++;
        }
        return bytes;
      });
      fixtureDb.exec(`CREATE TEMP VIEW transcript_events AS
        SELECT session_id, seq, created_at, event_json, event_zstd, navigation_json,
          observe_cold_byte_count(session_id, seq, event_utf8_bytes) AS event_utf8_bytes
        FROM main.transcript_events`);
    }
    const decode = vi.spyOn(payloads, "readTranscriptPayload");
    const counts: { archives: number; events: number; textBytes: number; blobBytes: number }[] = [];
    const snapshot = snapshots.runSqliteReadSnapshotSync;
    vi.spyOn(snapshots, "runSqliteReadSnapshotSync").mockImplementation(
      (database, run, options) => {
        if (options?.operationLabel !== "cold transcript selection") {
          return snapshot(database, run, options);
        }
        using compile = vi.spyOn(SqliteQueryCompiler.prototype, "compileQuery");
        const work = trackSqliteStatementExecutions(
          requireNativeSqliteDatabase(database),
          ["archives", "events"],
          (sql) =>
            sql.includes('as "hasCleanup"')
              ? "archives"
              : sql.includes('from "transcript_events"') && sql.includes('"event_json"')
                ? "events"
                : null,
        );
        try {
          return snapshot(database, run, options);
        } finally {
          counts.push({
            ...work.rowCounts,
            textBytes: work.textBytes.events,
            blobBytes: work.blobBytes.events,
          });
          work.restore();
          const spans = compile.mock.results.flatMap((result) =>
            result.type === "return" && result.value.sql.includes('as "scanned"')
              ? [result.value.sql]
              : [],
          );
          if (streamsFilteredPages && counts.length === 1) {
            expect(spans).toHaveLength(2);
          }
          expect(spans.length).toBe(new Set(spans).size);
        }
      },
    );
    let cleanupCursor: SessionColdCleanupCursor | undefined;
    let continuedAfterSeq: number | undefined;
    const discovered: string[] = [];
    let passes = 0;
    const eventLimits: number[] = [];
    let elapsed = 0;
    let mixedMs = 0;
    let mixedBytes = 0;
    const cpu = process.cpuUsage();
    do {
      decode.mockClear();
      const start = performance.now();
      const batch = selectSessionColdBatch({
        databaseOptions: fixture.options,
        admissionIdentities: [],
        liveSessionKeys: [],
        cooledSessionIds: [],
        beforeMs: 0,
        maxTranscripts: 128,
        maxBytes: 4096,
        cleanupCursor,
      });
      assert(batch.found);
      if (benchmark) {
        const ms = performance.now() - start;
        elapsed += ms;
        if (passes < 4) {
          console.log("COLD_SELECTION", passes, ms, counts.at(-1)!.textBytes);
        } else if (passes < 78) {
          mixedMs += ms;
          mixedBytes += counts.at(-1)!.textBytes;
        }
      }
      const pass = counts.at(-1)!;
      expect(pass.archives).toBeLessThanOrEqual(128);
      const eventLimit = streamsFilteredPages
        ? pass.archives + batch.value.cleanupSessionIds.length
        : 65_536;
      eventLimits.push(eventLimit);
      expect(decode.mock.calls.length).toBeLessThanOrEqual(65_536);
      discovered.push(...batch.value.cleanupSessionIds);
      cleanupCursor = batch.value.cleanupCursor;
      if (cleanupCursor?.sessionId === lastId && cleanupCursor.afterSeq !== undefined) {
        continuedAfterSeq = cleanupCursor.afterSeq;
      }
      expect(++passes).toBeLessThan(100);
    } while (cleanupCursor);
    expect(continuedAfterSeq).toBe((65_536 - 15 - 2) * 2);
    expect(discovered).toEqual([boundaryId, ...expectedIds, lastId]);
    const textBytes = counts.reduce((bytes, pass) => bytes + pass.textBytes, 0);
    if (benchmark) {
      const { user, system } = process.cpuUsage(cpu);
      console.log("COLD_SELECTION", "mix", mixedMs, mixedBytes);
      console.log("COLD_SWEEP", elapsed, textBytes, user + system, process.resourceUsage().maxRSS);
    }

    for (const [index, pass] of counts.entries()) {
      expect(pass.events).toBeLessThanOrEqual(eventLimits[index]!);
    }
    if (streamsFilteredPages) {
      fixtureDb.exec("DROP VIEW temp.transcript_events");
      expect(oversizedByteCountReads).toBe(0);
      expect(textBytes).toBeLessThanOrEqual(
        10_000 * Buffer.byteLength(header) + payloads.MAX_COMPRESSED_EVENT_BYTES + extraBytes,
      );
      expect(counts.every((pass) => pass.blobBytes === 0)).toBe(true);
    }
    for (let afterSeq = -1; ;) {
      const result = mutateSessionColdTranscriptInWorker(
        {
          kind: "cold-sweep",
          databaseOptions: fixture.options,
          sessionId: lastId,
          afterSeq,
          maxRows: 256,
        },
        undefined,
        () => {},
      ).sweep!;
      if (result.rows === 0) {
        break;
      }
      afterSeq = result.afterSeq!;
    }
    expect(
      fixture
        .database()
        .prepare("SELECT event_zstd FROM transcript_events WHERE session_id = ? AND seq = ?")
        .get(lastId, 65_537 * 2)!.event_zstd,
    ).toBeNull();
  }));

it("bounds navigation cleanup while preserving every untouched event", () =>
  withFixture(async (fixture) => {
    await replaceTranscriptEvents(
      fixture.scope,
      Array.from({ length: 8 }, (_, index) => ({
        type: "message",
        id: `large-${index}`,
        parentId: index ? `large-${index - 1}` : null,
        message: {
          role: "user",
          content:
            index === 3
              ? "x".repeat(TRANSCRIPT_PAYLOAD_SLICE_BYTES)
              : "synthetic repeated payload ".repeat(100),
        },
      })),
    );
    await waitForSessionTranscriptIndexReconcile(fixture.options);
    const database = fixture.database();
    const read = () =>
      database
        .prepare("SELECT * FROM transcript_events WHERE session_id = ? ORDER BY seq")
        .all(historicalId);
    const before = read();
    expect(before).toHaveLength(8);
    expect(before.every((row) => row.navigation_json !== null)).toBe(true);
    const work = trackSqliteStatementExecutions(database, ["update"], (sql) =>
      sql.startsWith('update "transcript_events"') ? "update" : null,
    );
    try {
      const sweep = (afterSeq: number, maxRows: number) =>
        runOpenClawAgentWriteTransaction(
          (current) =>
            retainSessionColdNavigationInTransaction(current, historicalId, afterSeq, maxRows),
          fixture.options,
        );
      const first = sweep(-1, 3);
      expect(first).toEqual({ rows: 3, afterSeq: before[2]!.seq });
      expect(work.counts.update).toBe(1);
      expect(read()).toEqual(
        before.map((row, index) =>
          index < 3 ? Object.assign({}, row, { event_json: null, event_zstd: null }) : row,
        ),
      );
      const large = sweep(first.afterSeq, 256);
      expect(large).toEqual({ rows: 1, afterSeq: before[3]!.seq });
      expect(read().slice(4)).toEqual(before.slice(4));
      expect(sweep(large.afterSeq, 256)).toEqual({ rows: 4, afterSeq: before[7]!.seq });
      expect(read().every((row) => row.event_json === null && row.event_zstd === null)).toBe(true);
      const updatesBeforeRepeat = work.counts.update;
      const repeatFirst = sweep(-1, 256);
      expect(repeatFirst).toEqual({ rows: 4, afterSeq: before[3]!.seq });
      expect(sweep(repeatFirst.afterSeq, 256)).toEqual({ rows: 4, afterSeq: before[7]!.seq });
      expect(work.counts.update).toBe(updatesBeforeRepeat);
    } finally {
      work.restore();
    }
  }));

it("precomputes cold navigation outside the write transaction and falls back on concurrent mutation", () =>
  withFixture(async (fixture) => {
    const database = fixture.database();
    const message0 = JSON.stringify({
      type: "message",
      id: "pre-0",
      parentId: null,
      message: { role: "user", content: "legacy uncompressed message 0" },
    });
    const message1 = JSON.stringify({
      type: "message",
      id: "pre-1",
      parentId: "pre-0",
      message: { role: "assistant", content: "legacy uncompressed message 1" },
    });
    const message2 = JSON.stringify({
      type: "message",
      id: "pre-2",
      parentId: "pre-1",
      message: { role: "user", content: "already navigated message 2" },
    });
    const nav2 = payloads.prepareColdTranscriptPayload(database, message2).navigation_json;
    assert(nav2);
    runOpenClawAgentWriteTransaction(({ db }) => {
      db.prepare("DELETE FROM transcript_events WHERE session_id = ?").run(historicalId);
      const insert = db.prepare(
        "INSERT INTO transcript_events(session_id,seq,event_json,event_utf8_bytes,navigation_json,created_at) VALUES(?,?,?,?,?,1)",
      );
      insert.run(historicalId, 0, message0, Buffer.byteLength(message0), null);
      insert.run(historicalId, 1, message1, Buffer.byteLength(message1), null);
      insert.run(historicalId, 2, message2, Buffer.byteLength(message2), nav2);
      const hash = "a".repeat(64);
      db.prepare(
        "INSERT INTO session_transcript_cold_archives(session_id,generation,archive_name,archive_sha256,event_count,raw_bytes,archive_bytes,last_seq,archived_at,storage) VALUES(?,'gen-1',?,?,3,100,100,2,1,'file')",
      ).run(historicalId, `${hash}.jsonl.zst`, hash);
    }, fixture.options);

    const agentDatabase = openOpenClawAgentDatabase(fixture.options);
    const workerContext = {
      open: () => agentDatabase,
      options: fixture.options,
      admit: () => {},
    };
    const sweepHandler = (
      await createAgentWorkerTestLoaders(workerContext)["session.cold.sweep"]()
    )["session.cold.sweep"];
    let writeCounts: Record<"withCte" | "eventSelect" | "bulkUpdate" | "rowUpdate", number> | null =
      null;
    const swept = sweepHandler(
      { sessionId: historicalId, afterSeq: -1, maxRows: 256 },
      {
        ...workerContext,
        writeTransaction: (_label, _owner, write) =>
          runOpenClawAgentWriteTransaction((current) => {
            const work = trackSqliteStatementExecutions(
              requireNativeSqliteDatabase(current.db),
              ["withCte", "eventSelect", "bulkUpdate", "rowUpdate"],
              (sql) => {
                if (/\bwith\b/i.test(sql)) {
                  return "withCte";
                }
                if (sql.startsWith('update "transcript_events"')) {
                  return sql.includes('"navigation_json" is not null') ? "bulkUpdate" : "rowUpdate";
                }
                if (sql.includes('from "transcript_events"')) {
                  return "eventSelect";
                }
                return null;
              },
            );
            try {
              return write(current);
            } finally {
              writeCounts = { ...work.counts };
              work.restore();
            }
          }, fixture.options),
      },
    );
    expect(swept).toMatchObject({ rows: 3, afterSeq: 2 });
    expect(writeCounts).toEqual({
      withCte: 0,
      eventSelect: 0,
      bulkUpdate: 1,
      rowUpdate: 2,
    });
    const rows = database
      .prepare(
        "SELECT seq, event_json, event_zstd, navigation_json FROM transcript_events WHERE session_id = ? ORDER BY seq",
      )
      .all(historicalId);
    expect(rows).toHaveLength(3);
    expect(
      rows.every(
        (row) => row.event_json === null && row.event_zstd === null && row.navigation_json !== null,
      ),
    ).toBe(true);

    // Mutate the session after preparing a sweep slice so the scoped write token changes.
    const stalePlan = {
      kind: "cold-sweep" as const,
      databaseOptions: fixture.options,
      sessionId: historicalId,
      afterSeq: 2,
      maxRows: 256,
    };
    const stalePrepared = prepareColdSweepNavigation(stalePlan);
    assert(stalePrepared);
    const message3 = JSON.stringify({
      type: "message",
      id: "pre-3",
      parentId: "pre-2",
      message: { role: "user", content: "concurrently added message 3" },
    });
    runOpenClawAgentWriteTransaction(({ db }) => {
      db.prepare(
        "INSERT INTO transcript_events(session_id,seq,event_json,event_utf8_bytes,navigation_json,created_at) VALUES(?,?,?,?,NULL,1)",
      ).run(historicalId, 3, message3, Buffer.byteLength(message3));
    }, fixture.options);
    const fallback = mutateSessionColdTranscriptInWorker(
      stalePlan,
      undefined,
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      stalePrepared,
    ).sweep!;
    expect(fallback).toMatchObject({ rows: 1, afterSeq: 3 });
    const added = database
      .prepare(
        "SELECT event_json, event_zstd, navigation_json FROM transcript_events WHERE session_id = ? AND seq = 3",
      )
      .get(historicalId);
    expect(added).toEqual({
      event_json: null,
      event_zstd: null,
      navigation_json: expect.any(String),
    });
  }));

it("defers event size reads until preparation and rejects oversized bytes before snapshotting", () =>
  withFixture(async (fixture) => {
    fixture
      .database()
      .prepare("UPDATE transcript_events SET event_utf8_bytes = NULL WHERE seq = 0")
      .run();
    const payloadReads: string[] = [];
    const read = snapshots.runSqliteReadSnapshotSync;
    const snapshot = vi
      .spyOn(snapshots, "runSqliteReadSnapshotSync")
      .mockImplementation((database, run, options) => {
        if (options?.operationLabel !== "cold transcript selection") {
          return read(database, run, options);
        }
        const native = requireNativeSqliteDatabase(database);
        native.setAuthorizer((action, table, column) => {
          if (
            action === constants.SQLITE_READ &&
            table === "transcript_events" &&
            (column === "event_json" || column === "event_utf8_bytes")
          ) {
            payloadReads.push(column);
          }
          return constants.SQLITE_OK;
        });
        try {
          return read(database, run, options);
        } finally {
          native.setAuthorizer(null);
        }
      });
    const batch = await prepare(fixture.options);
    expect(payloadReads).toEqual([]);
    expect(
      snapshot.mock.calls.filter((call) => call[2]?.operationLabel === "cold transcript snapshot"),
    ).toHaveLength(0);
    expect({ oversized: batch.oversizedTranscripts, bytes: batch.envelopeBytes }).toEqual({
      oversized: [
        { sessionId: historicalId, lowerBoundBytes: largestEventBytes(fixture.original.events) },
      ],
      bytes: 0,
    });
  }));

it("bounds UTF-16 stores by UTF-8 bytes instead of stored UTF-16 bytes", () =>
  withFixture(async (fixture) => {
    const batch = await prepare(fixture.options);
    const [oversized] = batch.oversizedTranscripts;
    expect(oversized?.sessionId).toBe(historicalId);
    expect(oversized?.lowerBoundBytes).toBeLessThanOrEqual(
      largestEventBytes(fixture.original.events),
    );
  }, true));

it("archives the next eligible window in the same pass after an oversized window", () =>
  withFixture(async (fixture) => {
    fixture
      .database()
      .prepare(
        "UPDATE session_windows SET updated_at = 2, transcript_updated_at = 2 WHERE session_id = ?",
      )
      .run(currentId);
    const batch = await prepare(fixture.options);
    const result = mutateSessionColdTranscriptInWorker(
      {
        kind: "cold-batch",
        databaseOptions: fixture.options,
        prepared: batch.prepared,
        externalizations: batch.externalizations,
        protectionKeys: batch.protectionKeys,
        beforeMs: 100,
        liveSessionKeys: [],
      },
      undefined,
      () => {},
    );
    expect(result.archivedTranscripts).toBe(1);
    expect(readSessionColdTranscript(fixture.database(), currentId)?.event_count).toBe(1);
    expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeUndefined();
  }));
