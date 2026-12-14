import assert from "node:assert/strict";
import { expect, it } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { requireNativeSqliteDatabase } from "../../infra/sql-connection.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { readSessionTranscriptSourcePageFromProjection } from "./session-accessor.sqlite-history-source.js";
import { importSqliteSessionRowsBatch } from "./session-accessor.sqlite-import.js";
import { readCurrentProjectionSnapshot } from "./session-accessor.sqlite-projection-read.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";

const timestamp = "2026-01-01T00:00:00.000Z";
const header = { type: "session", version: 3, timestamp, cwd: "/synthetic" };

function messageEvent(id: string, parentId: string | null, text: string) {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: { role: "user", content: text },
  };
}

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
          for (let index = 0; index < 80; index++) {
            const id = `msg-${index}`;
            append(messageEvent(id, parentId, `active message ${index}`));
            parentId = id;
          }
          // Off-path branch sibling off msg-10, followed by active continuation off msg-79.
          append(messageEvent("off-path-msg", "msg-10", "off-path branch message"));
          append(messageEvent("msg-80", parentId, "active tip message"));
        },
      },
    ]);

    const readPage = (
      messageIds: string[],
      cursor?: Parameters<typeof readSessionTranscriptSourcePageFromProjection>[1]["cursor"],
    ) => {
      const result = withOpenClawAgentDatabaseReadOnly((database) => {
        const tracker = trackSqliteStatementExecutions(
          requireNativeSqliteDatabase(database.db),
          ["coverageProbe", "fallbackScan", "activeLookup"],
          (sql) => {
            if (sql.includes('as "identities"')) {
              return "coverageProbe";
            }
            if (sql.includes('not exists (select "identity"."seq"')) {
              return "fallbackScan";
            }
            if (sql.includes('with "matched_active" as materialized')) {
              return "activeLookup";
            }
            return null;
          },
        );
        try {
          const snapshot = readCurrentProjectionSnapshot(database, resolved, (projection) =>
            readSessionTranscriptSourcePageFromProjection(projection, {
              mode: "page",
              includeOffPathMessages: true,
              messageIds,
              ...(cursor ? { cursor } : {}),
            }),
          );
          assert(snapshot.kind === "value");
          return {
            ids: snapshot.value.events.map((entry) => (entry.event as { id?: string }).id),
            nextCursor: snapshot.value.nextCursor,
            snapshot: snapshot.value.snapshot,
            counts: { ...tracker.counts },
          };
        } finally {
          tracker.restore();
        }
      }, options);
      assert(result.found);
      return result.value;
    };

    const matched = readPage(["msg-42", "off-path-msg", "absent-id"]);
    expect(matched.ids).toEqual(["msg-42", "off-path-msg"]);
    expect(matched.counts.coverageProbe).toBe(1);
    expect(matched.counts.fallbackScan).toBe(0);
    expect(matched.counts.activeLookup).toBe(1);

    const missing = readPage(["absent-id"]);
    expect(missing.ids).toEqual([]);
    expect(missing.counts.coverageProbe).toBe(1);
    expect(missing.counts.fallbackScan).toBe(0);
    expect(missing.counts.activeLookup).toBe(0);

    // Removing one identity row forces the fallback path so unindexed events remain visible,
    // and continuation pages do not repeat the whole-transcript coverage count.
    runOpenClawAgentWriteTransaction(({ db }) => {
      db.prepare(
        "DELETE FROM transcript_event_identities WHERE session_id = ? AND event_id = ?",
      ).run(scope.sessionId, "msg-15");
    }, options);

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
