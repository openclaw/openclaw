import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { resolveSqliteTranscriptScope } from "../config/sessions/session-accessor.sqlite-scope.js";
import { appendTranscriptEventsInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import { createTranscriptEventInserter } from "../config/sessions/transcript-payload.js";
import { CURRENT_SESSION_VERSION } from "../config/sessions/version.js";
import { OpenClawAgentDatabaseReadOnlyScope } from "../state/openclaw-agent-db-readonly-scope.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createUsageTranscriptEntry } from "./session-cost-usage-fixtures.test-support.js";
import { createUsageCostCollectionAccess } from "./session-cost-usage-refresh-inputs.worker.js";

function createStatsFixture() {
  const agentId = "main";
  const sessionId = "usage-stats-agg-cache";
  const database = openOpenClawAgentDatabase({ agentId });
  const scope = resolveSqliteTranscriptScope({
    agentId,
    sessionId,
    sessionKey: `agent:${agentId}:${sessionId}`,
    storePath: database.path,
  });

  const initialEvents = [
    { type: "session", version: CURRENT_SESSION_VERSION, id: sessionId },
    ...Array.from({ length: 300 }, (_, index) => ({
      ...createUsageTranscriptEntry(index + 1),
      id: `msg-${index + 1}`,
      parentId: index === 0 ? null : `msg-${index}`,
    })),
  ];

  runOpenClawAgentWriteTransaction(
    (owner) => {
      writeSessionEntry(owner, scope.sessionKey, { sessionId, updatedAt: 1_000 });
      appendTranscriptEventsInTransaction(owner, scope, initialEvents, {
        scheduleProjectionReconcile: false,
      });
      owner.db
        .prepare("UPDATE session_windows SET transcript_updated_at = ? WHERE session_id = ?")
        .run(1_000, sessionId);
    },
    { agentId, path: database.path },
  );

  const expectedBytes = () => {
    const rows = database.db
      .prepare(
        "SELECT COALESCE(event_utf8_bytes, octet_length(event_json)) AS bytes FROM transcript_events WHERE session_id = ? ORDER BY seq ASC",
      )
      .all(sessionId) as Array<{ bytes: number }>;
    return rows.reduce((sum, row) => sum + row.bytes, 0) + Math.max(0, rows.length - 1);
  };

  const readOnlyScope = new OpenClawAgentDatabaseReadOnlyScope();
  const targetDatabase = { agentId, path: database.path };
  const marker = { agentId, sessionId, storePath: database.path };
  const afterPage = vi.fn<() => void>();
  const collection = createUsageCostCollectionAccess({
    input: {
      kind: "usage-cost",
      databases: [targetDatabase],
      stores: [{ agentId, storePath: database.path, database: targetDatabase }],
      archiveStorePaths: [database.path],
      location: {
        agentId,
        databasePath: database.path,
        storePath: database.path,
        env: process.env,
      },
      operation: { kind: "refresh", pricingFingerprint: "test" },
    },
    target: () => targetDatabase,
    readStore: async (_agentId, _storePath, read) => readOnlyScope.run(targetDatabase, read),
    yieldRead: async () => afterPage(),
  });

  return {
    agentId,
    sessionId,
    database,
    targetDatabase,
    marker,
    collection,
    afterPage,
    expectedBytes,
    readOnlyScope,
  };
}

describe("createUsageCostCollectionAccess readSqliteStats", () => {
  it.each(["truncate", "rewrite", "continuous", "generation only", "timestamp only"])(
    "restarts only the invalidated scan when pages change (%s)",
    async (change) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        const {
          sessionId,
          targetDatabase,
          marker,
          collection,
          afterPage,
          expectedBytes,
          readOnlyScope,
        } = createStatsFixture();
        let generation = 0;
        const rewrite = () => {
          generation++;
          runOpenClawAgentWriteTransaction(({ db }) => {
            if (change === "truncate") {
              db.prepare("DELETE FROM transcript_events WHERE session_id = ? AND seq > 10").run(
                sessionId,
              );
            }
            const json = JSON.stringify(
              createUsageTranscriptEntry(1, { content: "replaced during scan" }),
            );
            db.prepare(
              "UPDATE transcript_events SET event_json = ?, event_zstd = NULL, event_utf8_bytes = ? WHERE session_id = ? AND seq = 1",
            ).run(json, Buffer.byteLength(json), sessionId);
            db.prepare(
              "INSERT INTO transcript_rewrite_watermarks (session_id, generation, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET generation = excluded.generation, updated_at = excluded.updated_at",
            ).run(sessionId, `rewrite-${generation}`, 2_000 + generation);
            db.prepare(
              "UPDATE session_windows SET transcript_updated_at = ? WHERE session_id = ?",
            ).run(2_000 + generation, sessionId);
          }, targetDatabase);
        };
        try {
          if (change === "continuous") {
            afterPage.mockImplementation(rewrite);
            await expect(collection.access.readSqliteStats([marker])).rejects.toThrow(
              "Chat history changed while reading usage statistics",
            );
            expect(afterPage).toHaveBeenCalledTimes(6);
            afterPage.mockReset();
            const [recovered] = await collection.access.readSqliteStats([marker]);
            expect(recovered?.sizeBytes).toBe(expectedBytes());
            expect(afterPage).toHaveBeenCalledTimes(3);
            return;
          }
          if (change === "generation only" || change === "timestamp only") {
            runOpenClawAgentWriteTransaction(({ db }) => {
              db.prepare(
                "INSERT OR REPLACE INTO transcript_rewrite_watermarks (session_id, generation, updated_at) VALUES (?, ?, ?)",
              ).run(
                sessionId,
                change === "timestamp only" ? "rewrite-1" : "original",
                change === "generation only" ? 2_001 : 2_000,
              );
            }, targetDatabase);
          }
          afterPage.mockImplementationOnce(rewrite);
          const result = await collection.access.readSqliteStats([marker, marker]);
          expect(result[0]).toMatchObject({
            eventCount: change === "truncate" ? 11 : 301,
            maxSeq: change === "truncate" ? 10 : 300,
            sizeBytes: expectedBytes(),
            lastMutationAtMs: 2_001,
            generation: "rewrite-1",
          });
          expect(result[1]).toEqual(result[0]);
          expect(await collection.access.readSqliteStats([marker])).toEqual([result[0]]);
          expect(afterPage).toHaveBeenCalledTimes(change === "truncate" ? 2 : 6);
        } finally {
          readOnlyScope.close();
        }
      });
    },
  );

  it("aggregates in bounded 128-row SQL pages, caches unchanged scans, and recomputes after generation-preserving or generation-rotating rewrites", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const {
        agentId,
        sessionId,
        database,
        targetDatabase,
        marker,
        collection,
        expectedBytes,
        readOnlyScope,
      } = createStatsFixture();
      const rangeCalls: Array<{ afterSeq: unknown; maxSeq: unknown }> = [];
      // oxlint-disable-next-line typescript/unbound-method -- Preserves the native DatabaseSync receiver.
      const originalPrepare = DatabaseSync.prototype.prepare;
      const prepareSpy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
        this: DatabaseSync,
        sql: string,
      ) {
        const stmt = originalPrepare.call(this, sql);
        if (
          /\bfrom\s+["`]?transcript_events["`]?/i.test(sql) &&
          /"seq"\s*>\s*\?/i.test(sql) &&
          /"seq"\s*<=\s*\?/i.test(sql)
        ) {
          const origGet = stmt.get.bind(stmt);
          stmt.get = new Proxy(origGet, {
            apply(target, thisArg, args: unknown[]) {
              rangeCalls.push({ afterSeq: args[1], maxSeq: args[2] });
              return Reflect.apply(target, thisArg, args);
            },
          });
        }
        return stmt;
      });

      try {
        // 1. Initial scan of 301 events aggregates in bounded 128-row SQL pages.
        rangeCalls.length = 0;
        const first = await collection.access.readSqliteStats([marker]);
        expect(rangeCalls).toEqual([
          { afterSeq: -1, maxSeq: 300 },
          { afterSeq: 127, maxSeq: 300 },
          { afterSeq: 255, maxSeq: 300 },
        ]);
        expect(first[0]).toMatchObject({
          eventCount: 301,
          maxSeq: 300,
          sizeBytes: expectedBytes(),
          lastMutationAtMs: 1_000,
          cold: false,
        });
        const initialGeneration = first[0]?.generation ?? null;

        // 2. Subsequent scan without a persisted checkpoint hits the in-worker stats cache (0 range queries).
        rangeCalls.length = 0;
        const second = await collection.access.readSqliteStats([marker]);
        expect(rangeCalls).toEqual([]);
        expect(second[0]).toEqual(first[0]);

        // 3. A generation-preserving in-place rewrite changes bytes and bumps mtime without rotating generation.
        runOpenClawAgentWriteTransaction(
          (owner) => {
            const rewritten = JSON.stringify({
              ...createUsageTranscriptEntry(999, { content: "rewritten-payload-with-extra-bytes" }),
              id: "msg-1",
              parentId: null,
              steerTargetRunId: "run-12345",
            });
            owner.db
              .prepare(
                "UPDATE transcript_events SET event_json = ?, event_zstd = NULL, event_utf8_bytes = ? WHERE session_id = ? AND seq = 1",
              )
              .run(rewritten, Buffer.byteLength(rewritten, "utf8"), sessionId);
            owner.db
              .prepare("UPDATE session_windows SET transcript_updated_at = ? WHERE session_id = ?")
              .run(2_000, sessionId);
          },
          { agentId, path: database.path },
        );

        rangeCalls.length = 0;
        const third = await collection.access.readSqliteStats([marker]);
        expect(rangeCalls).toEqual([
          { afterSeq: -1, maxSeq: 300 },
          { afterSeq: 127, maxSeq: 300 },
          { afterSeq: 255, maxSeq: 300 },
        ]);
        expect(third[0]).toMatchObject({
          eventCount: 301,
          maxSeq: 300,
          sizeBytes: expectedBytes(),
          lastMutationAtMs: 2_000,
          generation: initialGeneration,
          cold: false,
        });
        expect(third[0]?.sizeBytes).not.toBe(first[0]?.sizeBytes);

        // 3b. With a persisted checkpoint, readSqliteStats skips pageSummary recounting and
        //     returns header freshness facts (mtimeMs/maxSeq/generation/rewriteUpdatedAtMs) while
        //     carrying checkpoint size/eventCount estimates for ordering and budgets.
        let activeCheckpoint:
          | {
              eventCount: number;
              maxSeq: number;
              size: number;
              mtimeMs: number;
              generation: string | null;
            }
          | undefined = {
          eventCount: 301,
          maxSeq: 300,
          size: first[0]!.sizeBytes,
          mtimeMs: 1_000,
          generation: initialGeneration,
        };
        const checkpointCollection = createUsageCostCollectionAccess({
          input: {
            kind: "usage-cost",
            databases: [targetDatabase],
            stores: [{ agentId, storePath: database.path, database: targetDatabase }],
            archiveStorePaths: [database.path],
            location: {
              agentId,
              databasePath: database.path,
              storePath: database.path,
              env: process.env,
            },
            operation: { kind: "refresh", pricingFingerprint: "test" },
          },
          target: () => targetDatabase,
          readStore: async (_agentId, _storePath, read) => readOnlyScope.run(targetDatabase, read),
          yieldRead: async () => {},
          readCheckpoints: async () => [activeCheckpoint],
        });
        runOpenClawAgentWriteTransaction(
          (owner) => {
            const rewrittenAgain = JSON.stringify({
              ...createUsageTranscriptEntry(1000, {
                content: "rewritten-again-even-longer-payload-for-checkpoint-test",
              }),
              id: "msg-1",
              parentId: null,
              steerTargetRunId: "run-67890",
            });
            owner.db
              .prepare(
                "UPDATE transcript_events SET event_json = ?, event_zstd = NULL, event_utf8_bytes = ? WHERE session_id = ? AND seq = 1",
              )
              .run(rewrittenAgain, Buffer.byteLength(rewrittenAgain, "utf8"), sessionId);
            owner.db
              .prepare("UPDATE session_windows SET transcript_updated_at = ? WHERE session_id = ?")
              .run(2_500, sessionId);
          },
          { agentId, path: database.path },
        );
        rangeCalls.length = 0;
        const withStaleCheckpoint = await checkpointCollection.access.readSqliteStats([marker]);
        expect(rangeCalls).toEqual([]);
        expect(withStaleCheckpoint[0]).toMatchObject({
          eventCount: 301,
          maxSeq: 300,
          sizeBytes: first[0]!.sizeBytes,
          lastMutationAtMs: 2_500,
          generation: initialGeneration,
          cold: false,
        });
        activeCheckpoint = undefined;
        rangeCalls.length = 0;
        const uncheckpointedAfterRewrite = await checkpointCollection.access.readSqliteStats([
          marker,
        ]);
        expect(rangeCalls).toEqual([
          { afterSeq: -1, maxSeq: 300 },
          { afterSeq: 127, maxSeq: 300 },
          { afterSeq: 255, maxSeq: 300 },
        ]);
        expect(uncheckpointedAfterRewrite[0]?.sizeBytes).toBe(expectedBytes());

        // 4. Rewriting/bumping generation invalidates cached prefix and recomputes from scratch.
        runOpenClawAgentWriteTransaction(
          (owner) => {
            owner.db
              .prepare("DELETE FROM transcript_events WHERE session_id = ? AND seq > 10")
              .run(sessionId);
            owner.db
              .prepare(
                "INSERT INTO transcript_rewrite_watermarks (session_id, generation, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET generation = excluded.generation, updated_at = excluded.updated_at",
              )
              .run(sessionId, "gen-rewrite-1", 3_000);
            owner.db
              .prepare("UPDATE session_windows SET transcript_updated_at = ? WHERE session_id = ?")
              .run(3_000, sessionId);
          },
          { agentId, path: database.path },
        );

        rangeCalls.length = 0;
        const fourth = await collection.access.readSqliteStats([marker]);
        expect(rangeCalls).toEqual([{ afterSeq: -1, maxSeq: 10 }]);
        expect(fourth[0]).toMatchObject({
          eventCount: 11,
          maxSeq: 10,
          sizeBytes: expectedBytes(),
          lastMutationAtMs: 3_000,
          generation: "gen-rewrite-1",
          cold: false,
        });

        // 5. Appending a sparse tail reuses the cached 11-event prefix, scanning only the new rows.
        runOpenClawAgentWriteTransaction(
          (owner) => {
            const insert = createTranscriptEventInserter(owner.db, sessionId);
            for (let index = 0; index < 129; index++) {
              insert({
                seq: 4_000_000 + index,
                createdAt: 4_000,
                eventJson: JSON.stringify({
                  ...createUsageTranscriptEntry(11 + index),
                  id: `msg-${11 + index}`,
                  parentId: `msg-${10 + index}`,
                }),
              });
            }
            owner.db
              .prepare("UPDATE session_windows SET transcript_updated_at = ? WHERE session_id = ?")
              .run(4_000, sessionId);
          },
          { agentId, path: database.path },
        );

        rangeCalls.length = 0;
        const [sparse] = await collection.access.readSqliteStats([marker]);
        expect(rangeCalls).toEqual([
          { afterSeq: 10, maxSeq: 4_000_128 },
          { afterSeq: 4_000_127, maxSeq: 4_000_128 },
        ]);
        expect(sparse).toMatchObject({
          eventCount: 140,
          maxSeq: 4_000_128,
          sizeBytes: expectedBytes(),
          lastMutationAtMs: 4_000,
        });

        // 6. With a persisted checkpoint, both appends and rewrites skip pageSummary recounting
        //    and report fresh header maxSeq/mtimeMs/rewriteUpdatedAtMs so the rollup scanner
        //    decides append vs full replay and computes exact counts from the rows it reads.
        const laggingCheckpoint = {
          eventCount: 11,
          maxSeq: 10,
          size: fourth[0]!.sizeBytes,
          mtimeMs: 3_000,
          generation: "gen-rewrite-1",
          rewriteUpdatedAtMs: 3_000,
        };
        const appendCollection = createUsageCostCollectionAccess({
          input: {
            kind: "usage-cost",
            databases: [targetDatabase],
            stores: [{ agentId, storePath: database.path, database: targetDatabase }],
            archiveStorePaths: [database.path],
            location: {
              agentId,
              databasePath: database.path,
              storePath: database.path,
              env: process.env,
            },
            operation: { kind: "refresh", pricingFingerprint: "test" },
          },
          target: () => targetDatabase,
          readStore: async (_agentId, _storePath, read) => readOnlyScope.run(targetDatabase, read),
          yieldRead: async () => {},
          readCheckpoints: async () => [laggingCheckpoint],
        });
        runOpenClawAgentWriteTransaction(
          (owner) => {
            const insert = createTranscriptEventInserter(owner.db, sessionId);
            insert({
              seq: 4_000_129,
              createdAt: 5_000,
              eventJson: JSON.stringify({
                ...createUsageTranscriptEntry(140),
                id: "msg-140",
                parentId: "msg-139",
              }),
            });
            owner.db
              .prepare("UPDATE session_windows SET transcript_updated_at = ? WHERE session_id = ?")
              .run(5_000, sessionId);
          },
          { agentId, path: database.path },
        );
        rangeCalls.length = 0;
        const [appended] = await appendCollection.access.readSqliteStats([marker]);
        expect(rangeCalls).toEqual([]);
        expect(appended).toMatchObject({
          eventCount: 11,
          maxSeq: 4_000_129,
          sizeBytes: fourth[0]!.sizeBytes,
          lastMutationAtMs: 5_000,
          generation: "gen-rewrite-1",
          rewriteUpdatedAtMs: 3_000,
        });

        runOpenClawAgentWriteTransaction(
          (owner) => {
            const insert = createTranscriptEventInserter(owner.db, sessionId);
            insert({
              seq: 4_000_130,
              createdAt: 6_000,
              eventJson: JSON.stringify({
                ...createUsageTranscriptEntry(141),
                id: "msg-141",
                parentId: "msg-140",
              }),
            });
            owner.db
              .prepare(
                "UPDATE transcript_rewrite_watermarks SET updated_at = ? WHERE session_id = ?",
              )
              .run(6_000, sessionId);
            owner.db
              .prepare("UPDATE session_windows SET transcript_updated_at = ? WHERE session_id = ?")
              .run(6_000, sessionId);
          },
          { agentId, path: database.path },
        );
        rangeCalls.length = 0;
        const [rewrittenAndAppended] = await appendCollection.access.readSqliteStats([marker]);
        expect(rangeCalls).toEqual([]);
        expect(rewrittenAndAppended).toMatchObject({
          eventCount: 11,
          maxSeq: 4_000_130,
          sizeBytes: fourth[0]!.sizeBytes,
          lastMutationAtMs: 6_000,
          generation: "gen-rewrite-1",
          rewriteUpdatedAtMs: 6_000,
        });
      } finally {
        prepareSpy.mockRestore();
        readOnlyScope.close();
      }
    });
  }, 30_000);

  it("reads plain-JSON transcript page byte sizes from record headers without walking overflow pages", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const agentId = "main";
      const sessionId = "usage-stats-header-bytes";
      const database = openOpenClawAgentDatabase({ agentId });
      const scope = resolveSqliteTranscriptScope({
        agentId,
        sessionId,
        sessionKey: `agent:${agentId}:${sessionId}`,
        storePath: database.path,
      });
      const events = [
        { type: "session", version: CURRENT_SESSION_VERSION, id: sessionId },
        {
          ...createUsageTranscriptEntry(1),
          id: "msg-1",
          parentId: null,
          padding: "x".repeat(64 * 1024),
        },
      ];
      runOpenClawAgentWriteTransaction(
        (owner) => {
          writeSessionEntry(owner, scope.sessionKey, { sessionId, updatedAt: 2_000 });
          const insert = owner.db.prepare(
            "INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_utf8_bytes) VALUES (?, ?, ?, ?, ?)",
          );
          for (const [seq, event] of events.entries()) {
            const eventJson = JSON.stringify(event);
            insert.run(sessionId, seq, eventJson, 2_000, Buffer.byteLength(eventJson, "utf8"));
          }
          owner.db
            .prepare("UPDATE session_windows SET transcript_updated_at = ? WHERE session_id = ?")
            .run(2_000, sessionId);
        },
        { agentId, path: database.path },
      );

      const expected = database.db
        .prepare(
          "SELECT SUM(octet_length(event_json)) AS bytes FROM transcript_events WHERE session_id = ?",
        )
        .get(sessionId) as { bytes: number };
      const expectedSizeBytes = expected.bytes + events.length - 1;

      const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-usage-stats-bytes-"));
      const copy = path.join(copyDir, "agent.sqlite");
      const readOnlyScope = new OpenClawAgentDatabaseReadOnlyScope();
      try {
        database.db.prepare("VACUUM INTO ?").run(copy);
        const rebuild = new DatabaseSync(copy);
        rebuild.exec("PRAGMA auto_vacuum = NONE; VACUUM;");
        rebuild.close();
        const inspect = new DatabaseSync(copy, { readOnly: true });
        const pageSize = Number(inspect.prepare("PRAGMA page_size").get()?.page_size);
        const overflowPages = inspect
          .prepare(
            "SELECT pageno FROM dbstat WHERE name = 'transcript_events' AND pagetype = 'overflow'",
          )
          .all()
          .map(({ pageno }) => Number(pageno));
        inspect.close();
        expect(overflowPages.length).toBeGreaterThan(0);
        const handle = fs.openSync(copy, "r+");
        try {
          for (const page of overflowPages) {
            fs.writeSync(handle, Buffer.alloc(pageSize), 0, pageSize, (page - 1) * pageSize);
          }
        } finally {
          fs.closeSync(handle);
        }

        const damaged = new DatabaseSync(copy, { readOnly: true });
        try {
          expect(() =>
            damaged
              .prepare(
                "SELECT event_utf8_bytes FROM transcript_events WHERE session_id = ? AND event_json IS NOT NULL ORDER BY octet_length(event_json) DESC LIMIT 1",
              )
              .get(sessionId),
          ).toThrow(/malformed/u);
        } finally {
          damaged.close();
        }

        const targetDatabase = { agentId, path: copy };
        const collection = createUsageCostCollectionAccess({
          input: {
            kind: "usage-cost",
            databases: [targetDatabase],
            stores: [{ agentId, storePath: copy, database: targetDatabase }],
            archiveStorePaths: [copy],
            location: {
              agentId,
              databasePath: copy,
              storePath: copy,
              env: process.env,
            },
            operation: { kind: "refresh", pricingFingerprint: "test" },
          },
          target: () => targetDatabase,
          readStore: async (_agentId, _storePath, read) => readOnlyScope.run(targetDatabase, read),
          yieldRead: async () => {},
        });
        const [stats] = await collection.access.readSqliteStats([
          { agentId, sessionId, storePath: copy },
        ]);
        expect(stats).toMatchObject({
          eventCount: events.length,
          maxSeq: events.length - 1,
          sizeBytes: expectedSizeBytes,
          lastMutationAtMs: 2_000,
          cold: false,
        });
      } finally {
        readOnlyScope.close();
        fs.rmSync(copyDir, { recursive: true, force: true });
      }
    });
  }, 30_000);
});
