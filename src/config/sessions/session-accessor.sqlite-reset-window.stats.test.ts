import { sql } from "kysely";
import { afterAll, describe, expect, it } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { executeSqliteQueryTakeFirstSync } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { persistSessionTranscriptTurn } from "./session-accessor.js";
import { withCurrentProjectionSnapshot } from "./session-accessor.sqlite-active-projection.js";
import {
  getActiveTranscriptKysely,
  selectActiveTranscriptMetadataRows,
  type CurrentTranscriptProjection,
} from "./session-accessor.sqlite-projection-read.js";
import { readVisibleTranscriptStats } from "./session-accessor.sqlite-reset-window.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { replaceSqliteTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { reconcileSessionTranscriptIndexInTransaction } from "./session-transcript-index.js";
import { transcriptPredicateSql } from "./transcript-payload.js";

type FixtureEvent = Record<string, unknown> & { type: string };

const TS = "2026-12-26T00:00:00.000Z";

function readLegacyVisibleStats(
  projection: CurrentTranscriptProjection,
  boundaryActivePosition: number,
  prefixEventCount: number,
  prefixSizeBytes: number,
) {
  const metadata = selectActiveTranscriptMetadataRows(projection.database)
    .where("active.session_id", "=", projection.resolved.sessionId)
    .where("active.context_eligible", "=", 1)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("transcript_events as event")
            .select("event.seq")
            .whereRef("event.session_id", "=", "active.session_id")
            .whereRef("event.seq", "=", "active.event_seq")
            .where(
              transcriptPredicateSql(projection.database.db, "navigation_type", "event"),
              "=",
              "custom",
            ),
        ),
      ),
    )
    .$if(boundaryActivePosition >= 0, (q) =>
      q.where("active.active_position", ">", boundaryActivePosition),
    );
  const row = executeSqliteQueryTakeFirstSync(
    projection.database.db,
    getActiveTranscriptKysely(projection.database)
      .selectFrom(metadata.as("metadata"))
      .select((eb) => [
        eb.fn.countAll<number>().as("event_count"),
        /* kysely-allow-raw: test oracle matches the legacy byte-accounting expression. */
        sql<number>`CAST(COALESCE(SUM(metadata.serialized_bytes), 0) AS BIGINT)`.as("size_bytes"),
      ]),
  );
  return {
    eventCount: (row?.event_count ?? 0) + prefixEventCount,
    sizeBytes: (row?.size_bytes ?? 0) + prefixSizeBytes,
    boundaryActivePosition,
  };
}

function createPrng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function makeHeader(sessionId: string): FixtureEvent {
  return { type: "session", version: 3, id: sessionId, timestamp: TS, cwd: "/tmp" };
}

function makeMessage(
  id: string,
  parentId: string | null,
  role: "user" | "assistant",
  text: string,
): FixtureEvent {
  return {
    type: "message",
    id,
    parentId,
    timestamp: TS,
    message: { role, content: [{ type: "text", text }] },
  };
}

function makeCustom(
  id: string,
  parentId: string | null,
  customType: string,
  data: Record<string, unknown> = {},
): FixtureEvent {
  return {
    type: "custom",
    customType,
    id,
    parentId,
    timestamp: TS,
    data,
  };
}

function makeReset(id: string, parentId: string | null, firstKeptEntryId?: string): FixtureEvent {
  return {
    type: "reset",
    id,
    parentId,
    timestamp: TS,
    reason: "reset",
    ...(firstKeptEntryId ? { firstKeptEntryId } : {}),
  };
}

describe("readVisibleTranscriptStats parity with legacy NOT EXISTS query", () => {
  const tempDirs = useSessionStoreTempDirs(afterAll, "openclaw-reset-window-stats-");

  function seedRawEvents(
    env: NodeJS.ProcessEnv,
    sessionId: string,
    events: readonly FixtureEvent[],
  ) {
    const scope = { agentId: "main", env, sessionId, sessionKey: `agent:main:${sessionId}` };
    const resolved = resolveSqliteTranscriptScope(scope);
    runOpenClawAgentWriteTransaction((database) => {
      replaceSqliteTranscriptEventsInTransaction(database, resolved, [
        makeHeader(sessionId),
        ...events,
      ]);
      reconcileSessionTranscriptIndexInTransaction(database.db, sessionId);
    }, toDatabaseOptions(resolved));
  }

  function assertMatchesLegacy(
    env: NodeJS.ProcessEnv,
    sessionId: string,
    options?: {
      hasRetainedPrefix?: boolean;
      mutate?: (db: EngineConnection) => void;
    },
  ) {
    const scope = { agentId: "main", env, sessionId, sessionKey: `agent:main:${sessionId}` };
    const resolved = resolveSqliteTranscriptScope(scope);
    const database = openOpenClawAgentDatabase(toDatabaseOptions(resolved));
    if (options?.mutate) {
      database.db.exec("BEGIN IMMEDIATE");
      try {
        reconcileSessionTranscriptIndexInTransaction(database.db, sessionId);
        options.mutate(database.db);
        // Advance transcript_updated_at so resetMessageWindowCache cannot return a pre-mutation entry.
        database.db
          .prepare(
            "UPDATE session_windows SET transcript_updated_at = transcript_updated_at + 1 WHERE session_id = ?",
          )
          .run(sessionId);
        database.db.exec("COMMIT");
      } catch (error) {
        database.db.exec("ROLLBACK");
        throw error;
      }
    }
    const actual = withCurrentProjectionSnapshot(scope, (projection) => {
      const stats = readVisibleTranscriptStats(projection);
      if (!options?.hasRetainedPrefix) {
        const legacy = readLegacyVisibleStats(projection, stats.boundaryActivePosition, 0, 0);
        expect(stats).toEqual(legacy);
      }
      return stats;
    });
    if (options?.hasRetainedPrefix) {
      // Deleting every post-boundary message/custom identity forces readVisibleTranscriptStats down
      // main's legacy NOT EXISTS path for all post-boundary rows while preserving the exact boundary.
      let fallback: ReturnType<typeof readVisibleTranscriptStats>;
      database.db.exec("BEGIN IMMEDIATE");
      try {
        database.db
          .prepare(
            `DELETE FROM transcript_event_identities
             WHERE session_id = ?
               AND event_type IN ('message', 'custom')
               AND seq IN (
                 SELECT event_seq
                 FROM session_transcript_active_events
                 WHERE session_id = ?
                   AND context_eligible = 1
                   AND active_position > ?
               )`,
          )
          .run(sessionId, sessionId, actual.boundaryActivePosition);
        database.db
          .prepare(
            "UPDATE session_transcript_index_state SET needs_rebuild = 0 WHERE session_id = ?",
          )
          .run(sessionId);
        fallback = withCurrentProjectionSnapshot(scope, (projection) =>
          readVisibleTranscriptStats(projection),
        );
      } finally {
        database.db.exec("ROLLBACK");
      }
      expect(actual).toEqual(fallback);
    }
    return actual;
  }

  it("matches legacy stats on empty, custom-only, reset boundaries, missing facts, missing identities, and post-cold-start writes", async () => {
    const dir = tempDirs.make();
    const env = { OPENCLAW_STATE_DIR: dir };

    // 1) Empty chat (only session header)
    seedRawEvents(env, "empty-chat", []);
    expect(assertMatchesLegacy(env, "empty-chat")).toMatchObject({ eventCount: 0, sizeBytes: 0 });

    // 2) Only custom entries (verify custom identities are genuinely indexed)
    seedRawEvents(env, "custom-only", [
      makeCustom("c1", null, "openclaw.cache-ttl", { ts: 1 }),
      makeCustom("c2", "c1", "openclaw.system-prompt", { text: "hello" }),
    ]);
    const customOnlyDb = openOpenClawAgentDatabase(
      toDatabaseOptions(
        resolveSqliteTranscriptScope({
          agentId: "main",
          env,
          sessionId: "custom-only",
          sessionKey: "agent:main:custom-only",
        }),
      ),
    );
    const customIdentCount =
      (
        customOnlyDb.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM transcript_event_identities WHERE session_id = ? AND event_type = 'custom'",
          )
          .get("custom-only") as { cnt?: number } | undefined
      )?.cnt ?? 0;
    expect(customIdentCount).toBe(2);
    expect(assertMatchesLegacy(env, "custom-only")).toMatchObject({ eventCount: 0, sizeBytes: 0 });

    // 3) Real reset boundary (clear + preserve-tail with firstKeptEntryId)
    const preMsg = makeMessage("m1", null, "user", "before reset");
    const preCustom = makeCustom("c1", "m1", "openclaw.cache-ttl", { ts: 2 });
    const keptMsg = makeMessage("m2", "c1", "assistant", "kept across reset");
    const resetClear = makeReset("r1", "m2");
    const postCustom = makeCustom("c2", "r1", "openclaw.cache-ttl", { ts: 3 });
    const postMsg = makeMessage("m3", "c2", "user", "after reset");
    seedRawEvents(env, "reset-clear", [
      preMsg,
      preCustom,
      keptMsg,
      resetClear,
      postCustom,
      postMsg,
    ]);
    const resetClearStats = assertMatchesLegacy(env, "reset-clear");
    expect(resetClearStats.boundaryActivePosition).toBeGreaterThanOrEqual(0);
    expect(resetClearStats.eventCount).toBe(1);
    expect(resetClearStats.sizeBytes).toBe(Buffer.byteLength(JSON.stringify(postMsg)) + 1);

    const resetKeep = makeReset("r2", "m2", "m2");
    const postMsgKeep = makeMessage("m4", "r2", "user", "after preserve-tail reset");
    seedRawEvents(env, "reset-keep", [preMsg, preCustom, keptMsg, resetKeep, postMsgKeep]);
    const resetKeepStats = assertMatchesLegacy(env, "reset-keep", { hasRetainedPrefix: true });
    expect(resetKeepStats.boundaryActivePosition).toBeGreaterThanOrEqual(0);
    expect(resetKeepStats.eventCount).toBe(2);
    expect(resetKeepStats.sizeBytes).toBe(
      Buffer.byteLength(JSON.stringify(keptMsg)) +
        1 +
        Buffer.byteLength(JSON.stringify(postMsgKeep)) +
        1,
    );

    // 4) Mixed chat with missing facts (both message and custom)
    seedRawEvents(env, "missing-facts", [
      makeMessage("m1", null, "user", "first message"),
      makeCustom("c1", "m1", "openclaw.cache-ttl", { ts: 2 }),
      makeMessage("m2", "c1", "assistant", "second message"),
    ]);
    const withFacts = assertMatchesLegacy(env, "missing-facts");
    expect(withFacts.eventCount).toBe(2);
    const withoutFacts = assertMatchesLegacy(env, "missing-facts", {
      mutate: (db) => {
        const deleted = db
          .prepare("DELETE FROM session_transcript_active_event_facts WHERE session_id = ?")
          .run("missing-facts");
        expect(Number(deleted.changes)).toBeGreaterThan(0);
      },
    });
    expect(withoutFacts).toEqual(withFacts);

    // 5) Missing identity rows (verify c1 actually exists and is deleted, forcing legacy fallback)
    seedRawEvents(env, "missing-ident", [
      makeMessage("m1", null, "user", "alpha"),
      makeCustom("c1", "m1", "openclaw.cache-ttl", { ts: 3 }),
      makeMessage("m2", "c1", "assistant", "beta"),
    ]);
    const beforeDeleteIdent = assertMatchesLegacy(env, "missing-ident");
    expect(beforeDeleteIdent.eventCount).toBe(2);
    const afterDeleteCustomIdent = assertMatchesLegacy(env, "missing-ident", {
      mutate: (db) => {
        const deleted = db
          .prepare("DELETE FROM transcript_event_identities WHERE session_id = ? AND event_id = ?")
          .run("missing-ident", "c1");
        expect(Number(deleted.changes)).toBe(1);
        db.prepare(
          "UPDATE session_transcript_index_state SET needs_rebuild = 0 WHERE session_id = ?",
        ).run("missing-ident");
      },
    });
    expect(afterDeleteCustomIdent).toEqual(beforeDeleteIdent);

    // 5b) Retained identity row with event_type = NULL (incomplete legacy metadata)
    seedRawEvents(env, "null-ident-type", [
      makeMessage("m1", null, "user", "gamma"),
      makeCustom("c1", "m1", "openclaw.cache-ttl", { ts: 4 }),
      makeMessage("m2", "c1", "assistant", "delta"),
    ]);
    const beforeNullType = assertMatchesLegacy(env, "null-ident-type");
    expect(beforeNullType.eventCount).toBe(2);
    const afterNullType = assertMatchesLegacy(env, "null-ident-type", {
      mutate: (db) => {
        const updated = db
          .prepare(
            "UPDATE transcript_event_identities SET event_type = NULL WHERE session_id = ? AND event_id = ?",
          )
          .run("null-ident-type", "c1");
        expect(Number(updated.changes)).toBe(1);
      },
    });
    expect(afterNullType).toEqual(beforeNullType);

    // 5c) Rewound chat with a missing identity in the hidden/displaced branch stays on the fast path
    seedRawEvents(env, "rewound-hidden-missing", [
      makeMessage("m1", null, "user", "keep-1"),
      makeCustom("c1", "m1", "openclaw.cache-ttl", { ts: 5 }),
      makeMessage("m2", "c1", "assistant", "keep-2"),
      makeMessage("m3", "m2", "user", "displaced-1"),
      makeMessage("m4", "m3", "assistant", "displaced-2"),
    ]);
    // Rewind active leaf to m2 while m3/m4 remain stored in the displaced branch, then delete m4's identity.
    const rewoundScope = {
      agentId: "main",
      env,
      sessionId: "rewound-hidden-missing",
      sessionKey: "agent:main:rewound-hidden-missing",
    };
    const rewoundDb = openOpenClawAgentDatabase(
      toDatabaseOptions(resolveSqliteTranscriptScope(rewoundScope)),
    );
    const rewoundTracker = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(rewoundDb.db),
      ["aggregate"],
      (querySql) =>
        querySql.includes('as "size_bytes"') && querySql.includes("SUM(") ? "aggregate" : null,
    );
    let rewoundStats: ReturnType<typeof readVisibleTranscriptStats>;
    try {
      rewoundStats = assertMatchesLegacy(env, "rewound-hidden-missing", {
        mutate: (db) => {
          const m2Row = db
            .prepare(
              "SELECT seq FROM transcript_event_identities WHERE session_id = ? AND event_id = ?",
            )
            .get("rewound-hidden-missing", "m2") as { seq: number } | undefined;
          expect(m2Row?.seq).toBeGreaterThan(0);
          db.prepare(
            "DELETE FROM session_transcript_active_events WHERE session_id = ? AND event_seq > ?",
          ).run("rewound-hidden-missing", m2Row!.seq);
          db.prepare(
            "DELETE FROM session_transcript_active_event_facts WHERE session_id = ? AND seq > ?",
          ).run("rewound-hidden-missing", m2Row!.seq);
          db.prepare(
            "UPDATE session_transcript_index_state SET leaf_event_id = ?, needs_rebuild = 0 WHERE session_id = ?",
          ).run("m2", "rewound-hidden-missing");
          const deleted = db
            .prepare(
              "DELETE FROM transcript_event_identities WHERE session_id = ? AND event_id = ?",
            )
            .run("rewound-hidden-missing", "m4");
          expect(Number(deleted.changes)).toBe(1);
        },
      });
    } finally {
      rewoundTracker.restore();
    }
    expect(rewoundStats.eventCount).toBe(2);
    // 1 fast-path aggregate from readVisibleTranscriptStats + 1 oracle aggregate from readLegacyVisibleStats = 2 total (no fallback).
    expect(rewoundTracker.counts.aggregate).toBe(2);

    // 5d) Rewound chat followed by a new message (max_seq - min_seq + 1 > 8 * event_count) skips counting the displaced range
    const displacedEvents: FixtureEvent[] = [
      makeMessage("r1", null, "user", "keep-1"),
      makeMessage("r2", "r1", "assistant", "keep-2"),
    ];
    let prevDisplaced = "r2";
    for (let i = 3; i <= 100; i += 1) {
      const id = `r${i}`;
      displacedEvents.push(
        makeMessage(id, prevDisplaced, i % 2 === 1 ? "user" : "assistant", `disp-${i}`),
      );
      prevDisplaced = id;
    }
    displacedEvents.push(makeMessage("r101", "r2", "user", "after-rewind"));
    seedRawEvents(env, "rewound-then-append", displacedEvents);
    const appendCapturedSql: string[] = [];
    const appendTracker = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(rewoundDb.db),
      ["aggregate"],
      (querySql) => {
        if (querySql.includes('as "size_bytes"') && querySql.includes("SUM(")) {
          appendCapturedSql.push(querySql);
          return "aggregate";
        }
        return null;
      },
    );
    let rewoundAppendStats: ReturnType<typeof readVisibleTranscriptStats>;
    try {
      rewoundAppendStats = assertMatchesLegacy(env, "rewound-then-append", {
        mutate: (db) => {
          const r2Seq = (
            db
              .prepare(
                "SELECT seq FROM transcript_event_identities WHERE session_id = ? AND event_id = ?",
              )
              .get("rewound-then-append", "r2") as { seq: number }
          ).seq;
          const r101Seq = (
            db
              .prepare(
                "SELECT seq FROM transcript_event_identities WHERE session_id = ? AND event_id = ?",
              )
              .get("rewound-then-append", "r101") as { seq: number }
          ).seq;
          db.prepare(
            "DELETE FROM session_transcript_active_events WHERE session_id = ? AND event_seq > ? AND event_seq < ?",
          ).run("rewound-then-append", r2Seq, r101Seq);
          db.prepare(
            "DELETE FROM session_transcript_active_event_facts WHERE session_id = ? AND seq > ? AND seq < ?",
          ).run("rewound-then-append", r2Seq, r101Seq);
        },
      });
    } finally {
      appendTracker.restore();
    }
    expect(rewoundAppendStats.eventCount).toBe(3);
    // 1 fast-path (span > 8 * event_count skips identity count -> ident_count = -1) + 1 legacy fallback + 1 oracle = 3.
    expect(appendTracker.counts.aggregate).toBe(3);
    // Confirm the executed SQL gates both identity subqueries behind the span guard so the hidden range is never scanned.
    expect(appendCapturedSql[0]).toMatch(
      /case when .*"stats"\."max_seq" - "stats"\."min_seq".*\+.*\?.*<=.*\? \* "stats"\."event_count".* then/i,
    );

    // 6) Write after cold start
    await persistSessionTranscriptTurn(
      { agentId: "main", env, sessionId: "missing-facts", sessionKey: "agent:main:missing-facts" },
      {
        messages: [
          { message: { role: "user", content: [{ type: "text", text: "after cold start" }] } },
        ],
        touchSessionEntry: false,
      },
    );
    const afterAppend = assertMatchesLegacy(env, "missing-facts");
    expect(afterAppend.eventCount).toBe(3);
    expect(afterAppend.sizeBytes).toBeGreaterThan(withFacts.sizeBytes);
  });

  it("matches legacy stats across 40 randomized chats with real resets, compactions, branches, custom entries, and missing rows", () => {
    const dir = tempDirs.make();
    const env = { OPENCLAW_STATE_DIR: dir };
    const rand = createPrng(0x5eed1234);
    let sawBoundary = 0;

    for (let chat = 0; chat < 40; chat += 1) {
      const sessionId = `rand-${chat}`;
      const len = 6 + Math.floor(rand() * 24);
      const events: FixtureEvent[] = [];
      const ids: string[] = [];
      let prevId: string | null = null;
      let hasRetainedPrefix = false;

      for (let i = 0; i < len; i += 1) {
        const id = `e-${chat}-${i}`;
        const roll = rand();
        if (roll < 0.22) {
          events.push(makeCustom(id, prevId, "openclaw.cache-ttl", { i }));
        } else if (roll < 0.29 && i > 1) {
          const keep = rand() < 0.5 && ids.length >= 2 ? ids[ids.length - 1] : undefined;
          if (keep) {
            hasRetainedPrefix = true;
          }
          events.push(makeReset(id, prevId, keep));
        } else if (roll < 0.36 && ids.length >= 2) {
          const keptId = ids[Math.max(0, ids.length - 2)]!;
          hasRetainedPrefix = true;
          events.push({
            type: "compaction",
            id,
            parentId: prevId,
            timestamp: TS,
            firstKeptEntryId: keptId,
            summary: `compact-${i}`,
          });
        } else if (roll < 0.42 && ids.length >= 2) {
          const branchParent = ids[Math.floor(rand() * (ids.length - 1))]!;
          events.push({
            type: "branch_summary",
            id,
            parentId: branchParent,
            fromId: prevId ?? branchParent,
            timestamp: TS,
            summary: `branch-${i}`,
          });
        } else {
          const role = i % 2 === 0 ? "user" : "assistant";
          events.push(
            makeMessage(
              id,
              prevId,
              role,
              `msg-${chat}-${i}-${"x".repeat(Math.floor(rand() * 40))}`,
            ),
          );
        }
        ids.push(id);
        prevId = id;
      }

      seedRawEvents(env, sessionId, events);
      const stats = assertMatchesLegacy(env, sessionId, {
        hasRetainedPrefix,
        mutate: (db) => {
          if (chat % 4 === 1) {
            db.prepare(
              "DELETE FROM session_transcript_active_event_facts WHERE session_id = ? AND seq % 2 = 0",
            ).run(sessionId);
          }
          if (chat % 5 === 2) {
            db.prepare(
              "DELETE FROM transcript_event_identities WHERE session_id = ? AND seq = (SELECT MAX(seq) FROM transcript_event_identities WHERE session_id = ?)",
            ).run(sessionId, sessionId);
            db.prepare(
              "UPDATE session_transcript_index_state SET needs_rebuild = 0 WHERE session_id = ?",
            ).run(sessionId);
          }
        },
      });
      if (stats.boundaryActivePosition >= 0) {
        sawBoundary += 1;
      }
    }
    expect(sawBoundary).toBeGreaterThan(0);
  });
});
