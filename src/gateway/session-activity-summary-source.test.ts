import { assert, expect, it, vi } from "vitest";
import {
  trackSqliteStatementExecutions,
  observeSqliteReadSql,
} from "../../test/helpers/sqlite-statement-execution-counter.js";
import {
  ACTIVITY_SUMMARY_FORMAT_REVISION,
  type SessionActivitySummary,
} from "../config/sessions/activity-summary.js";
import { readSessionTranscriptBoundedActiveContextCore } from "../config/sessions/session-accessor.sqlite-active-context.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { replaceSqliteTranscriptEventsInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import {
  createSessionActorReplica,
  retainSessionActorTranscriptReplica,
} from "../config/sessions/session-actor-replica.js";
import { seedSessionActorTranscriptContext } from "../config/sessions/session-actor-transcript-replica.js";
import { withActor } from "../config/sessions/session-actor-worker.test-support.js";
import type { PreparedSessionTranscriptHydration } from "../config/sessions/session-history-read.types.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
import { readActivitySummaryBatchFromReplica } from "./session-activity-summary-replica.js";
import { readActivitySummarySource } from "./session-activity-summary-source.js";
import { readActivitySummaryBatch } from "./session-activity-summary-source.worker.js";

// mock-isolation: The fixture owns its database and transcript maintenance lifetime.
vi.mock("../config/sessions/session-accessor.sqlite-maintenance-kick.js", () => ({
  kickSessionEntryMaintenanceAfterWrite() {},
}));
// mock-isolation: The fixture controls archival rather than launching disk-budget maintenance.
vi.mock("../config/sessions/session-history-eviction.js", () => ({
  kickSessionHistoryDiskBudgetMaintenance() {},
}));

it("reuses complete actor context with the worker's byte bounds, anchors and role-aware omissions", () =>
  withActor(async (f) => {
    assert(f.target.database.kind === "file", "Summary replica requires a durable actor");
    const makeEvent = (index: number, role: string, content: string) => ({
      type: "message",
      id: `message-${index}`,
      parentId: index === 0 ? "runtime-context" : `message-${index - 1}`,
      timestamp: "2026-01-01T00:00:00Z",
      message: { role, content },
    });
    const exactCapEvent = makeEvent(5, "assistant", "");
    exactCapEvent.message.content = "x".repeat(
      128 * 1024 - 1 - Buffer.byteLength(JSON.stringify(exactCapEvent)),
    );
    const events = [
      makeEvent(0, "toolResult", "t".repeat(128 * 1024)),
      makeEvent(1, "user", "Small question"),
      makeEvent(2, "assistant", "a".repeat(128 * 1024)),
      makeEvent(3, "user", "é".repeat(40 * 1024)),
      makeEvent(4, "assistant", "é".repeat(40 * 1024)),
      exactCapEvent,
      makeEvent(6, "assistant", "y".repeat(exactCapEvent.message.content.length + 1)),
      ...Array.from({ length: 4 }, (_, index) => makeEvent(index + 7, "user", `Question ${index}`)),
      ...Array.from({ length: 64 }, (_, index) =>
        makeEvent(index + 11, "toolResult", "tool output"),
      ),
    ];
    runSqliteImmediateTransactionSync(f.database.db, () => {
      writeSessionEntry(f.database, f.target.sessionKey, {
        sessionId: f.scope.sessionId,
        updatedAt: 1,
      });
      replaceSqliteTranscriptEventsInTransaction(f.database, f.scope, [
        {
          type: "session",
          id: f.scope.sessionId,
          version: 3,
          timestamp: "2026-01-01T00:00:00Z",
          cwd: "/synthetic",
        },
        {
          type: "custom",
          id: "model-snapshot",
          parentId: null,
          customType: "model-snapshot",
          data: { provider: "synthetic", modelId: "test-model" },
        },
        {
          type: "custom_message",
          id: "runtime-context",
          parentId: "model-snapshot",
          customType: "openclaw.runtime-context",
          content: "Current synthetic runtime facts",
          display: false,
        },
        ...events,
      ]);
    });
    const replica = createSessionActorReplica({
      target: { ...f.target, database: f.target.database },
      lifetime: { assertCurrent() {}, assertReadable() {} },
      currentGeneration: () => "summary-fixture",
    });
    try {
      const limits = { maxBytes: 1024 * 1024, maxEvents: 100 };
      let residentRows: Extract<
        PreparedSessionTranscriptHydration,
        { kind: "bounded" }
      >["residentRows"];
      const snapshot = readSessionTranscriptBoundedActiveContextCore(f.scope, {
        ...limits,
        onRead: (_projection, rows) => {
          residentRows = rows;
        },
      });
      const hot = f.read();
      expect(replica.beginRead()(hot)).toBe(true);
      const retained = seedSessionActorTranscriptContext(
        undefined,
        hot,
        { kind: "bounded", snapshot, residentRows },
        limits,
      );
      assert(retained, "Canonical bounded context did not seed the actor replica");
      retainSessionActorTranscriptReplica(hot, retained);
      const previous = (coveredMessages: number): SessionActivitySummary => ({
        version: 1,
        formatRevision: 2,
        text: "Earlier work",
        updatedAt: 1,
        sessionId: f.scope.sessionId,
        generation: hot.transcript.version.generation,
        maxSeq: coveredMessages,
        leafEntryId: `message-${coveredMessages - 1}`,
        coveredMessages,
        totalMessages: events.length,
        omittedContent: true,
      });
      const readReplica = (prior?: SessionActivitySummary) =>
        readActivitySummaryBatchFromReplica({ scope: f.scope, previous: prior });
      const notes = [
        expect.stringMatching(/^assistant: x+ … x+$/u),
        ...[0, 1, 2, 3].map((n) => `user: Question ${n}`),
      ];
      for (const [prior, expected] of [
        [undefined, { notes, omitted: true }],
        [previous(1), { notes, omitted: true }],
        [previous(events.length), { notes: [], omitted: true }],
        [
          { ...previous(events.length), formatRevision: ACTIVITY_SUMMARY_FORMAT_REVISION },
          { notes: [], omitted: true },
        ],
        ...[
          { ...previous(1), generation: "obsolete" },
          { ...previous(1), leafEntryId: "off-path" },
          previous(events.length + 1),
        ].map((invalid) => [invalid, { previous: undefined, notes }] as const),
      ] as const) {
        const input = { scope: f.scope, previous: prior };
        const resident = readReplica(prior);
        expect(resident).toMatchObject(expected);
        expect(resident).toEqual(readActivitySummaryBatch(input));
      }

      const reads = trackSqliteStatementExecutions(
        requireNativeSqliteDatabase(f.database.db),
        ["read"],
        () => "read",
      );
      try {
        const source = await readActivitySummarySource({
          scope: f.scope,
          previous: previous(1),
          assertCurrent() {},
        });
        expect(source?.notes).toEqual(notes);
        expect(reads.counts.read).toBe(0);
        assert(source);
        source.notes[0] = "caller mutation";
        expect(readReplica(previous(1))?.notes).toEqual(notes);
      } finally {
        reads.restore();
      }
      const pages = observeSqliteReadSql(requireNodeSqlite().StatementSync.prototype);
      try {
        const prior = {
          ...previous(events.length - 1),
          formatRevision: ACTIVITY_SUMMARY_FORMAT_REVISION,
        };
        const appended = readActivitySummaryBatch({ scope: f.scope, previous: prior });
        expect(appended?.notes).toEqual([]);
        expect(appended).toEqual(readReplica(prior));
        expect(pages.queries.filter((sql) => sql.includes('as "oversized"'))).toHaveLength(1);
      } finally {
        pages.restore();
      }
    } finally {
      replica.close();
    }
  }));
