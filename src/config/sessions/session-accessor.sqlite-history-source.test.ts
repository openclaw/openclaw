import assert from "node:assert/strict";
import { expect, it } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { appendTranscriptEvent } from "./session-accessor.js";
import {
  readActiveMessageCandidates,
  readSessionTranscriptSourcePageFromProjection,
} from "./session-accessor.sqlite-history-source.js";
import { importSqliteSessionRowsBatch } from "./session-accessor.sqlite-import.js";
import { readCurrentProjectionSnapshot } from "./session-accessor.sqlite-projection-read.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { timedMessageEvent } from "./transcript-message.test-support.js";

const timestamp = "2026-01-01T00:00:00.000Z";
const header = { type: "session", version: 3, timestamp, cwd: "/synthetic" };

function messageEvent(id: string, parentId: string | null, text: string) {
  return timedMessageEvent(id, parentId, timestamp, { role: "user", content: text });
}

it("bounds headerless source lookups and preserves their snapshot after a header is appended", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "headerless-source",
      sessionKey: "agent:main:headerless-source",
      env: state.env,
    };
    const resolved = resolveSqliteTranscriptScope(scope);
    const options = toDatabaseOptions(resolved);
    await importSqliteSessionRowsBatch([
      {
        ...scope,
        entry: { sessionId: scope.sessionId, updatedAt: 1 },
        transcriptMtimeMs: 1,
        readTranscriptEvents(append) {
          for (let index = 0; index < 300; index++) {
            append(
              messageEvent(`msg-${index}`, index ? `msg-${index - 1}` : null, `message ${index}`),
            );
          }
        },
      },
    ]);
    const readPage = (
      pageOptions: Parameters<typeof readSessionTranscriptSourcePageFromProjection>[1],
    ) => {
      const result = withOpenClawAgentDatabaseReadOnly((database) => {
        const snapshot = readCurrentProjectionSnapshot(database, resolved, (projection) => {
          const tracker = trackSqliteStatementExecutions(
            requireNativeSqliteDatabase(database.db),
            ["headerScan"],
            (sql) =>
              sql.slice(sql.indexOf(" where ")).includes('"navigation_last_type"')
                ? "headerScan"
                : null,
          );
          try {
            return {
              page: readSessionTranscriptSourcePageFromProjection(projection, pageOptions),
              scans: tracker.counts.headerScan,
            };
          } finally {
            tracker.restore();
          }
        });
        assert(snapshot.kind === "value");
        return snapshot.value;
      }, options);
      assert(result.found);
      return result.value;
    };
    const lookup = readPage({ mode: "page", messageIds: ["msg-42"] });
    expect(lookup.page.events.map(({ eventSeq }) => eventSeq)).toEqual([42]);
    expect.soft(lookup.scans).toBe(0);
    const first = readPage({ mode: "page" }).page;
    assert(first.nextCursor);
    await appendTranscriptEvent(scope, {
      ...header,
      id: scope.sessionId,
      inheritedThrough: ["msg-299"],
    });
    const resumed = readPage({ mode: "page", cursor: first.nextCursor }).page;
    expect(resumed.events.length).toBeGreaterThan(0);
    expect(resumed.events.every(({ displayPosition }) => !displayPosition?.inherited)).toBe(true);
    const current = readPage({ mode: "page", messageIds: ["msg-42"] }).page;
    expect(current.events[0]?.displayPosition?.inherited).toBe(true);
  });
});

it("uses indexed identity lookups for messageIds and falls back when identities are incomplete", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "source-message-ids",
      sessionKey: "agent:main:source-message-ids",
      env: state.env,
    };
    const resolved = resolveSqliteTranscriptScope(scope);
    const options = toDatabaseOptions(resolved);
    await importSqliteSessionRowsBatch([
      {
        ...scope,
        entry: { sessionId: scope.sessionId, updatedAt: 1 },
        transcriptMtimeMs: 1,
        readTranscriptEvents(append) {
          append({ ...header, id: scope.sessionId });
          let parentId: string | null = null;
          for (let index = 0; index < 140; index++) {
            const id = `msg-${index}`;
            append(messageEvent(id, parentId, `active message ${index}`));
            parentId = id;
          }
          // Off-path branch sibling off msg-10, followed by active continuation off msg-139.
          append(messageEvent("off-path-msg", "msg-10", "off-path branch message"));
          append(messageEvent("msg-140", parentId, "active tip message"));
        },
      },
    ]);

    const readPage = (
      messageIds: string[],
      cursor?: Parameters<typeof readSessionTranscriptSourcePageFromProjection>[1]["cursor"],
    ) => {
      const result = withOpenClawAgentDatabaseReadOnly((database) => {
        const snapshot = readCurrentProjectionSnapshot(database, resolved, (projection) => {
          const tracker = trackSqliteStatementExecutions(
            requireNativeSqliteDatabase(database.db),
            ["coverageProbe", "fallbackScan", "activeLookup", "activeRangeProbe"],
            (sql) => {
              if (sql.includes('as "event_count"') && sql.includes('as "identity_count"')) {
                return "coverageProbe";
              }
              if (sql.includes('not exists (select "identity"."seq"')) {
                return "fallbackScan";
              }
              if (sql.includes('with "matched_active" as materialized')) {
                return "activeLookup";
              }
              if (
                sql.includes('from "session_transcript_active_events"') &&
                (sql.includes("min(") || sql.includes("max("))
              ) {
                return "activeRangeProbe";
              }
              return null;
            },
          );
          try {
            const page = readSessionTranscriptSourcePageFromProjection(projection, {
              mode: "page",
              includeOffPathMessages: true,
              messageIds,
              ...(cursor ? { cursor } : {}),
            });
            return { page, counts: { ...tracker.counts } };
          } finally {
            tracker.restore();
          }
        });
        assert(snapshot.kind === "value");
        return {
          ids: snapshot.value.page.events.map((entry) => (entry.event as { id?: string }).id),
          nextCursor: snapshot.value.page.nextCursor,
          snapshot: snapshot.value.page.snapshot,
          counts: snapshot.value.counts,
        };
      }, options);
      assert(result.found);
      return result.value;
    };

    const probe = (ids: string[], target = resolved) => {
      const result = withOpenClawAgentDatabaseReadOnly((database) => {
        const snapshot = readCurrentProjectionSnapshot(database, target, (projection) => {
          const tracker = trackSqliteStatementExecutions(
            requireNativeSqliteDatabase(database.db),
            ["count", "payload", "resetWindow"],
            (sql) => {
              if (sql.includes('as "event_count"')) {
                return "count";
              }
              if (sql.includes('"post_boundary_message_position"')) {
                return "resetWindow";
              }
              return sql.includes('"event"."event_zstd"') ? "payload" : null;
            },
          );
          try {
            const events = readActiveMessageCandidates(projection, ids);
            return {
              ids: events.map(({ event }) => (event as { id?: string }).id),
              counts: { ...tracker.counts },
            };
          } finally {
            tracker.restore();
          }
        });
        assert(snapshot.kind === "value");
        return snapshot.value;
      }, options);
      assert(result.found);
      return result.value;
    };

    expect(probe(["msg-42"])).toEqual({
      ids: ["msg-42"],
      counts: { count: 0, payload: 1, resetWindow: 0 },
    });
    for (const ids of [
      ["msg-42", "absent-id"],
      ["off-path-msg"],
      Array.from({ length: 129 }, () => "msg-42"),
    ]) {
      expect(probe(ids)).toEqual({ ids: [], counts: { count: 0, payload: 0, resetWindow: 0 } });
    }

    const resetScope = {
      ...scope,
      sessionId: "source-reset",
      sessionKey: "agent:main:source-reset",
    };
    await importSqliteSessionRowsBatch([
      {
        ...resetScope,
        entry: { sessionId: resetScope.sessionId, updatedAt: 1 },
        transcriptMtimeMs: 1,
        readTranscriptEvents(append) {
          append({ ...header, id: resetScope.sessionId });
          append(messageEvent("kept", null, "before reset"));
          append({
            type: "reset",
            id: "reset",
            parentId: "kept",
            timestamp,
            reason: "new",
            firstKeptEntryId: "kept",
          });
          append(messageEvent("current", "reset", "after reset"));
        },
      },
    ]);
    expect(probe(["current"], resolveSqliteTranscriptScope(resetScope))).toEqual({
      ids: [],
      counts: { count: 0, payload: 0, resetWindow: 0 },
    });

    const matched = readPage(["msg-42", "off-path-msg", "absent-id"]);
    expect(matched.ids).toEqual(["msg-42", "off-path-msg"]);
    expect(matched.counts.coverageProbe).toBe(1);
    expect(matched.counts.fallbackScan).toBe(0);
    expect(matched.counts.activeLookup).toBe(1);
    expect(matched.counts.activeRangeProbe).toBe(0);

    const missing = readPage(["absent-id"]);
    expect(missing.ids).toEqual([]);
    expect(missing.nextCursor).toBeUndefined();
    expect(missing.counts.coverageProbe).toBe(1);
    expect(missing.counts.fallbackScan).toBe(0);
    expect(missing.counts.activeLookup).toBe(0);

    // Exhausting a full 128-ID batch before trailing active + off-path events ends pagination
    // immediately without emitting a continuation cursor into the fallback scanner.
    const fullBatchIds = Array.from({ length: 128 }, (_, index) => `msg-${index}`);
    const fullBatch = readPage(fullBatchIds);
    expect(fullBatch.ids).toEqual(fullBatchIds);
    expect(fullBatch.nextCursor).toBeUndefined();
    expect(fullBatch.counts.coverageProbe).toBe(1);
    expect(fullBatch.counts.fallbackScan).toBe(0);
    expect(fullBatch.counts.activeLookup).toBe(1);

    // Removing one identity row forces the fallback path so unindexed events remain visible,
    // and continuation pages do not repeat the whole-transcript coverage count.
    runOpenClawAgentWriteTransaction(({ db }) => {
      db.prepare(
        "DELETE FROM transcript_event_identities WHERE session_id = ? AND event_id = ?",
      ).run(scope.sessionId, "msg-15");
    }, options);

    expect(probe(["msg-15"]).ids).toEqual([]);
    const withUnindexed = readPage(["msg-42"]);
    expect(withUnindexed.ids).toEqual(["msg-15", "msg-42"]);
    expect(withUnindexed.counts.coverageProbe).toBe(1);
    expect(withUnindexed.counts.fallbackScan).toBeGreaterThan(0);

    const continuation = readPage(["msg-42"], {
      kind: "active",
      position: 20,
      messageSeq: 1,
      snapshot: withUnindexed.snapshot,
    });
    expect(continuation.ids).toEqual(["msg-42"]);
    expect(continuation.counts.coverageProbe).toBe(0);
    expect(continuation.counts.fallbackScan).toBeGreaterThan(0);
  });
});

it("skips NOT EXISTS off-path scans when active event sequences form a contiguous range", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "linear-off-path",
      sessionKey: "agent:main:linear-off-path",
      env: state.env,
    };
    const resolved = resolveSqliteTranscriptScope(scope);
    const options = toDatabaseOptions(resolved);
    await importSqliteSessionRowsBatch([
      {
        ...scope,
        entry: { sessionId: scope.sessionId, updatedAt: 1 },
        transcriptMtimeMs: 1,
        readTranscriptEvents(append) {
          append({ ...header, id: scope.sessionId });
          let parentId: string | null = null;
          for (let index = 0; index < 32; index++) {
            const id = `linear-msg-${index}`;
            append(messageEvent(id, parentId, `linear message ${index}`));
            parentId = id;
          }
        },
      },
    ]);

    const result = withOpenClawAgentDatabaseReadOnly((database) => {
      const snapshot = readCurrentProjectionSnapshot(database, resolved, (projection) => {
        const tracker = trackSqliteStatementExecutions(
          requireNativeSqliteDatabase(database.db),
          ["offPathNotExists", "offPathRangeScan"],
          (sql) => {
            if (sql.includes('not exists (select "active"."event_seq"')) {
              return "offPathNotExists";
            }
            if (sql.includes('"event"."seq" as "position"')) {
              return "offPathRangeScan";
            }
            return null;
          },
        );
        try {
          const page = readSessionTranscriptSourcePageFromProjection(projection, {
            mode: "page",
            includeOffPathMessages: true,
          });
          const exhausted = readSessionTranscriptSourcePageFromProjection(projection, {
            mode: "page",
            includeOffPathMessages: true,
            cursor: {
              kind: "off-path",
              position: 0,
              messageSeq: 32,
              snapshot: page.snapshot,
            },
          });
          return { page, exhausted, counts: { ...tracker.counts } };
        } finally {
          tracker.restore();
        }
      });
      assert(snapshot.kind === "value");
      return snapshot.value;
    }, options);

    assert(result.found);
    expect(result.value.page.events.length).toBe(33);
    expect(result.value.page.nextCursor).toBeUndefined();
    expect(result.value.exhausted.events).toEqual([]);
    expect(result.value.exhausted.nextCursor).toBeUndefined();
    expect(result.value.counts.offPathNotExists).toBe(0);
    // Only the initial off-path pass queries seq < minActiveSeq; the exhausted cursor skips SQL entirely.
    expect(result.value.counts.offPathRangeScan).toBe(1);
  });
});
