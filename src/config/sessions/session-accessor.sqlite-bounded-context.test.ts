import assert from "node:assert/strict";
import path from "node:path";
import { expect, it as baseIt, vi } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { captureTranscriptSql } from "../../../test/helpers/transcript-plan-stats.js";
import { CURRENT_SESSION_VERSION, SessionManager } from "../../agents/sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { withSqliteReaderOwner } from "../../infra/sqlite-reader-lifecycle.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { openOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { captureRuntimeConfigAsyncReader } from "../io.runtime.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  persistSessionTranscriptTurn,
  loadTranscriptEventsSync,
  readTranscriptStatsSync,
  upsertSessionEntryCore,
} from "./session-accessor.js";
import { readSessionTranscriptBoundedActiveContextCore as boundedContext } from "./session-accessor.sqlite-active-context.js";
import {
  readRecentSessionTranscriptActiveEvents as recentEvents,
  readSessionTranscriptMessageEventPage as messagePage,
  readSessionTranscriptBoundedMessageTailPage as tailPage,
} from "./session-accessor.sqlite-active-events.js";
import {
  clearHistoryNavigation,
  readActiveTranscriptStats as activeStats,
  readSessionTranscriptHistoryEventById as historyEvent,
  withRecentActiveTranscriptEvents as visitRecentEvents,
} from "./session-accessor.sqlite-history.test-support.js";
import { seedUnindexedTranscriptForTest } from "./session-accessor.sqlite-import.test-support.js";
import { withTranscriptWriteSequence } from "./session-accessor.sqlite-transcript-write.js";
import { restoreHeldTranscriptEntries } from "./session-actor-transcript-replica.js";
import { prepareSessionTranscriptHydration } from "./session-transcript-hydration.js";
import type { HeldTranscriptEntries } from "./session-transcript-hydration.types.js";
import { runWithSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import { waitForSessionTranscriptProjection as waitProjection } from "./session-transcript-reconcile.js";
import { transcriptMessage } from "./transcript-message.test-support.js";
import { observePayloadAcquisition } from "./transcript-payload-acquisition.test-support.js";

const readSessionTranscriptMessageEventCount = (scope: Parameters<typeof messagePage>[0]): number =>
  messagePage(scope, { maxMessages: 0, offset: 0 }).totalMessages;

type Scope = { agentId: string; sessionId: string; sessionKey: string; storePath: string };
function persist(
  scope: Scope,
  messages: Parameters<typeof persistSessionTranscriptTurn>[1]["messages"],
) {
  return persistSessionTranscriptTurn(scope, { messages, touchSessionEntry: false });
}

function user(id: string, parent: string | null, content = id) {
  return transcriptMessage(id, parent, { role: "user", content });
}

function assistant(id: string, parent: string | null, content = id) {
  return transcriptMessage(id, parent, { role: "assistant", content });
}

function toolResult(id: string, parent: string, call: string, text: string, second: number) {
  return transcriptMessage(id, parent, {
    role: "toolResult",
    toolCallId: call,
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: Date.UTC(2026, 7, 15, 0, 0, second),
  });
}

function storedMessage(
  id: string,
  parentId: string | null,
  role: "user" | "assistant",
  content: string,
) {
  return { type: "message", id, parentId, message: { role, content } };
}

function compaction(id: string, parentId: string, firstKeptEntryId: string, summary: string) {
  return {
    type: "compaction",
    id,
    parentId,
    firstKeptEntryId,
    summary,
    timestamp: "2026-08-30T00:00:00.000Z",
    tokensBefore: 100,
  };
}

function reset(id: string, parentId: string, firstKeptEntryId?: string) {
  return {
    type: "reset",
    id,
    parentId,
    firstKeptEntryId,
    reason: "new",
    timestamp: "2026-08-30T00:00:00.000Z",
  };
}

function eventIds(events: unknown[]) {
  return events.map((event) => (event as { id: string }).id);
}

function serializedBytes(events: unknown[]) {
  return events.reduce<number>(
    (total, event) => total + Buffer.byteLength(JSON.stringify(event)) + 1,
    0,
  );
}

function readContext(scope: Scope, maxBytes = 1024, maxEvents = 10) {
  return boundedContext(scope, { maxBytes, maxEvents });
}

async function withBoundedContextScope(run: (scope: Scope) => Promise<void>): Promise<void> {
  await withOpenClawTestState({ label: "bounded-transcript-context" }, async (state) => {
    await captureRuntimeConfigAsyncReader()();
    const scope = {
      agentId: "main",
      sessionId: "bounded-context",
      sessionKey: "agent:main:bounded-context",
      storePath: path.join(state.sessionsDir("main"), "sessions.json"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    await run(scope);
  });
}

const it = baseIt.extend<{ scope: Scope }>({
  scope: async ({ task: _task }, use) => withBoundedContextScope(use),
});

function pendingResult() {
  return {
    ...makeAgentAssistantMessage({
      provider: "openclaw",
      model: "automation-result",
      content: [{ type: "text" as const, text: "Retained background result" }],
    }),
    excludeFromContext: true,
    openclawModelPlacement: "pending",
  };
}

it("limits dependency probes to nonempty or missing facts beyond a 100-event window", async ({
  scope,
}) => {
  await persist(scope, [transcriptMessage("pending", null, pendingResult())]);
  await waitProjection(scope);
  const database = openOpenClawAgentDatabase({ agentId: scope.agentId });
  const db = requireNativeSqliteDatabase(database.db);
  let identityReads = 0;
  let emptyDecodes = 0;
  let sourceDecodes = 0;
  db.function("observe_identity", (value) => {
    identityReads++;
    return value;
  });
  db.function("observe_navigation", (value) => {
    if (value === "{}") {
      emptyDecodes++;
    } else {
      sourceDecodes++;
    }
    return value;
  });
  const { sessionId } = scope;
  let previous = 1;
  let expectedDecodes: number | undefined;
  db.exec("SAVEPOINT dependency_scale");
  try {
    for (const count of [1_000, 10_000, 50_000]) {
      db.prepare(
        `WITH RECURSIVE tail(seq) AS (SELECT CAST(? AS INTEGER) UNION ALL SELECT seq + 1 FROM tail WHERE seq < CAST(? AS INTEGER))
         INSERT INTO transcript_events (session_id, seq, created_at, event_json)
         SELECT ?, seq, seq, json_object('type', 'message', 'id', 'm' || seq,
           'parentId', CASE WHEN seq = 2 THEN 'pending' ELSE 'm' || (seq - 1) END,
           'message', json_object('role', 'user', 'content', 'continue')) FROM tail`,
      ).run(previous + 1, count, sessionId);
      db.prepare(
        `INSERT INTO transcript_event_identities (session_id, event_id, seq, event_type, created_at)
         SELECT session_id, 'm' || seq, seq, 'message', seq FROM transcript_events
         WHERE session_id = ? AND seq > ?`,
      ).run(sessionId, previous);
      db.prepare(
        `INSERT INTO session_transcript_active_events
           (session_id, active_position, event_seq, message_position, context_eligible)
         SELECT session_id, seq - 1, seq, seq - 1, 1 FROM transcript_events
         WHERE session_id = ? AND seq > ?`,
      ).run(sessionId, previous);
      db.prepare(
        `INSERT INTO session_transcript_active_event_facts
           (session_id, seq, serialized_bytes, dependency_navigation_json)
         SELECT session_id, seq, octet_length(event_json) + 1, '{}' FROM transcript_events
         WHERE session_id = ? AND seq > ? AND seq <> 2`,
      ).run(sessionId, previous);
      db.prepare(
        `UPDATE session_transcript_index_state SET indexed_seq = ?, leaf_event_id = ?,
           active_event_count = ?, active_message_count = ? WHERE session_id = ?`,
      ).run(count, `m${count}`, count, count, sessionId);
      previous = count;
      const { queries } = captureTranscriptSql(db, () => {
        const context = boundedContext(scope, {
          maxBytes: 65_536,
          maxEvents: 100,
          transaction: database,
        });
        expect(eventIds(context.events)).toEqual([
          sessionId,
          "pending",
          ...Array.from({ length: 100 }, (_, i) => `m${count - 99 + i}`),
        ]);
        expect(context.serializedBytes).toBe(serializedBytes(context.events));
      });
      const query = queries.find(({ sql }) => sql.startsWith('with "dependency"'));
      assert(query);
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all();
      expect(plan).toContainEqual(
        expect.objectContaining({
          detail: expect.stringMatching(/^SEARCH indexed USING (?:COVERING )?INDEX /u),
        }),
      );
      expect(plan).not.toContainEqual(
        expect.objectContaining({
          detail: expect.stringMatching(/LIST SUBQUERY/u),
        }),
      );
      identityReads = emptyDecodes = sourceDecodes = 0;
      const observed = query.sql
        .replaceAll('"indexed"."event_type"', 'observe_identity("indexed"."event_type")')
        .replaceAll(
          '"dependency"."navigation_json"',
          'observe_navigation("dependency"."navigation_json")',
        );
      expect(db.prepare(observed).all()).toMatchObject([{ event_seq: 1 }]);
      expect(identityReads).toBe(1);
      expect(emptyDecodes).toBe(0);
      expectedDecodes ??= sourceDecodes;
      expect(expectedDecodes).toBeGreaterThan(0);
      expect(sourceDecodes).toBe(expectedDecodes);
    }
  } finally {
    db.exec("ROLLBACK TO dependency_scale; RELEASE dependency_scale");
  }
});

it("keeps bounded hydration identical with complete, partial and absent active facts", async ({
  scope,
}) => {
  const compare = async (ids: string[], maxEvents = 1) => {
    await waitProjection(scope);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId });
    const { db } = database;
    const countFacts = () =>
      db
        .prepare(
          "SELECT count(*) AS count FROM session_transcript_active_event_facts WHERE session_id = ?",
        )
        .get(scope.sessionId)?.count;
    const count = countFacts();
    expect(count).toBeGreaterThan(0);
    const read = () =>
      boundedContext(scope, { maxBytes: 16_384, maxEvents, transaction: database });
    db.exec("SAVEPOINT active_fact_coverage");
    try {
      const full = read();
      const stats = activeStats(scope);
      expect(eventIds(full.events)).toEqual([scope.sessionId, ...ids]);
      expect(full.serializedBytes).toBe(serializedBytes(full.events));
      for (const predicate of ["AND seq % 2 = 0", ""]) {
        db.prepare(
          `DELETE FROM session_transcript_active_event_facts WHERE session_id = ? ${predicate}`,
        ).run(scope.sessionId);
        expect(read()).toEqual(full);
        expect(activeStats(scope)).toEqual(stats);
      }
      expect(countFacts()).toBe(0);
    } finally {
      db.exec("ROLLBACK TO active_fact_coverage; RELEASE active_fact_coverage");
    }
    expect(countFacts()).toBe(count);
  };
  const pending = pendingResult();
  await persist(scope, [
    user("root", null),
    transcriptMessage("pending", "root", pending),
    transcriptMessage("excluded", "pending", { ...pending, model: "ordinary" }),
    user("tail", "excluded"),
  ]);
  await compare(["pending", "tail"]);
  await appendTranscriptEvent(scope, {
    type: "custom",
    id: "placement",
    parentId: "tail",
    customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
    data: { afterEntryId: "tail", resultEntryIds: ["pending"] },
  });
  await persist(scope, [user("next", "placement")]);
  await compare(["pending", "placement", "next"], 2);
  await appendTranscriptEvent(scope, reset("reset", "next"));
  await persist(scope, [user("fresh", "reset")]);
  await compare(["reset", "fresh"]);
  await appendTranscriptEvent(scope, compaction("summary", "fresh", "fresh", "Earlier work"));
  await persist(scope, [user("newest", "summary")]);
  await compare(["summary", "newest"]);
  await appendTranscriptEvent(scope, {
    type: "leaf",
    id: "switch",
    parentId: "newest",
    targetId: "fresh",
  });
  await compare(["reset", "fresh"]);
  await persist(scope, [user("branch", "fresh")]);
  await compare(["reset", "branch"]);
});

it("reports slow hydration scan shape without formatting fast reads or draining byte-limited scans", async ({
  scope,
}) => {
  await persist(scope, [
    user("old", null),
    transcriptMessage("pending", "old", {
      ...makeAgentAssistantMessage({
        provider: "openclaw",
        model: "automation-result",
        content: [],
      }),
      excludeFromContext: true,
      openclawModelPlacement: "pending",
    }),
    user("large", "pending", "x".repeat(4096)),
    user("tail", "large"),
  ]);
  await waitProjection(scope);
  const opened = openOpenClawAgentDatabaseReadOnly({ agentId: scope.agentId });
  assert(opened.found);
  const database = opened.database;
  const counter = trackSqliteStatementExecutions(
    requireNativeSqliteDatabase(database.db),
    ["metadata", "dependency"],
    (sql) =>
      sql.startsWith('select "active"."event_seq", "active"."active_position"')
        ? "metadata"
        : sql.startsWith('with "dependency"')
          ? "dependency"
          : null,
  );
  const logger = { warn: vi.fn() };
  const formatAgent = vi.fn(() => "main");
  try {
    for (const [maxEvents, maxBytes, metadataRows, exhausted] of [
      [10, 16_384, 3, 1],
      [1, 16_384, 2, 0],
      [10, 1024, 2, 0],
    ] as const) {
      for (const slow of [false, true]) {
        logger.warn.mockClear();
        formatAgent.mockClear();
        counter.counts.metadata = counter.counts.dependency = 0;
        counter.rowCounts.metadata = counter.rowCounts.dependency = 0;
        withSqliteReaderOwner(
          { operation: "sessions.transcript-hydration.cron-model", ownerKind: "worker" },
          () => {
            runSqliteReadSnapshotSync(
              database.db,
              () => boundedContext(scope, { maxEvents, maxBytes, transaction: database }),
              {
                logger,
                slowTransactionHoldMs: slow ? 0 : Infinity,
              },
            );
            if (slow) {
              runSqliteReadSnapshotSync(database.db, () => undefined, {
                logger,
                slowTransactionHoldMs: 0,
              });
            }
          },
          {
            get agentId() {
              return formatAgent();
            },
          },
        );
        expect(counter.counts).toEqual({ metadata: 1, dependency: 1 });
        expect(counter.rowCounts).toEqual({ metadata: metadataRows, dependency: 1 });
        if (!slow) {
          expect(logger.warn).not.toHaveBeenCalled();
          expect(formatAgent).not.toHaveBeenCalled();
          continue;
        }
        expect(logger.warn).toHaveBeenCalledWith(
          "slow SQLite transaction hold",
          expect.objectContaining({
            operation: "sessions.transcript-hydration.cron-model",
            context: {
              agentId: "main",
              metadataRows,
              metadataLimit: maxEvents + 1,
              activeEvents: 4,
              dependencyRows: 1,
              exhausted,
            },
          }),
        );
        expect(logger.warn).toHaveBeenLastCalledWith(
          "slow SQLite transaction hold",
          expect.objectContaining({ context: { agentId: "main" } }),
        );
        expect(formatAgent).toHaveBeenCalledTimes(2);
      }
    }
  } finally {
    counter.restore();
    database.close();
  }
});

async function seedImportedTranscript(scope: Scope, events: unknown[]) {
  await seedUnindexedTranscriptForTest({
    ...scope,
    entry: { sessionId: scope.sessionId, updatedAt: 1 },
    events: events.map((event, seq) => ({
      session_id: scope.sessionId,
      seq,
      created_at: seq,
      event_json: JSON.stringify(event),
    })),
  });
}

function readHistory(scope: Scope) {
  return tailPage(scope, { maxBytes: 1024 * 1024, maxMessages: 100, offset: 0 });
}

it("does not acquire unrelated excluded history while selecting background dependencies", async ({
  scope,
}) => {
  const marker = "unrelated-excluded-history";
  const excluded = Array.from({ length: 16 }, (_, index) =>
    transcriptMessage(`${marker}-${index}`, index === 0 ? null : `${marker}-${index - 1}`, {
      ...makeAgentAssistantMessage({ content: [] }),
      excludeFromContext: true,
    }),
  );
  await persist(scope, [...excluded, user("anchor", `${marker}-15`), user("tail", "anchor")]);
  await waitProjection(scope);
  const { db } = openOpenClawAgentDatabase({ agentId: scope.agentId });
  const acquisition = observePayloadAcquisition(db, marker, () => {
    expect(eventIds(readContext(scope, 16384, 1).events)).toEqual([scope.sessionId, "tail"]);
  });
  expect(acquisition.acquiredBytes).toBe(0);
});

it.for([false, true])(
  "bounds legacy payload reads with an unindexed header: %s",
  async (unindexedHeader, { scope }) => {
    const marker = "unselected-legacy-payload";
    await persist(scope, [
      ...Array.from({ length: 16 }, (_, index) =>
        user(`old-${index}`, index === 0 ? null : `old-${index - 1}`, marker),
      ),
      user("tail", "old-15"),
    ]);
    await waitProjection(scope);
    runOpenClawAgentWriteTransaction(
      (database) => {
        clearHistoryNavigation(database, scope.sessionId);
        if (unindexedHeader) {
          database.db
            .prepare(
              "DELETE FROM transcript_event_identities WHERE session_id = ? AND event_id = ?",
            )
            .run(scope.sessionId, scope.sessionId);
        }
      },
      { agentId: scope.agentId },
    );
    const database = openOpenClawAgentDatabaseReadOnly({ agentId: scope.agentId });
    assert(database.found);
    const nativeJson = new (requireNodeSqlite().DatabaseSync)(":memory:");
    const validJson = nativeJson.prepare("SELECT json_valid(?) AS valid");
    let unrelatedParses = 0;
    try {
      requireNativeSqliteDatabase(database.database.db).function(
        "json_valid",
        { deterministic: true },
        (value) => {
          unrelatedParses += Number(typeof value === "string" && value.includes(marker));
          return validJson.get(value)?.valid ?? 0;
        },
      );
      const context = runSqliteReadSnapshotSync(database.database.db, () =>
        boundedContext(scope, { maxBytes: 4096, maxEvents: 1, transaction: database.database }),
      );
      expect(eventIds(context.events)).toEqual([scope.sessionId, "tail"]);
      expect(context).toMatchObject({ totalEvents: 17, truncated: true });
      expect(unrelatedParses).toBeLessThanOrEqual(unindexedHeader ? 1 : 0);
    } finally {
      database.database.close();
      nativeJson.close();
    }
  },
);

it.for([1, 40])(
  "retains settings outside the payload window with %s events",
  async (maxEvents, { scope }) => {
    const timestamp = "2026-12-17T00:00:00.000Z";
    await persist(scope, [user("start", null)]);
    const oldModel = {
      type: "model_change",
      id: "old-model",
      parentId: "start",
      timestamp,
      provider: "test",
      modelId: "old",
    };
    const oldThinking = {
      type: "thinking_level_change",
      id: "old-thinking",
      parentId: "old-model",
      timestamp,
      thinkingLevel: "off",
    };
    const model = { ...oldModel, id: "model", parentId: "old-thinking", modelId: "selected" };
    const thinking = { ...oldThinking, id: "thinking", parentId: "model", thinkingLevel: "high" };
    const artifact = { ...model, id: "artifact", parentId: "thinking", provider: "openclaw" };
    for (const event of [oldModel, oldThinking, model, thinking, artifact]) {
      await appendTranscriptEvent(scope, event);
    }
    await persist(scope, [user("oversized", "artifact", "large".repeat(1000))]);
    await appendTranscriptEvent(
      scope,
      compaction("boundary", "oversized", "thinking", "Earlier work."),
    );
    await waitProjection(scope);
    const context = readContext(scope, 2048, maxEvents);
    expect(eventIds(context.events)).toEqual([scope.sessionId, "model", "thinking", "boundary"]);
    expect(context.serializedBytes).toBe(serializedBytes(context.events));
    expect(context.serializedBytes).toBeLessThanOrEqual(2048);
    expect(context.firstKeptRanges.get("boundary")).toEqual({
      startIndex: 3,
      endIndex: 3,
      truncated: true,
    });
    expect(context.truncated).toBe(true);
    const restored = (
      await SessionManager.openBoundedAsync(scope, { maxBytes: 2048, maxEvents })
    ).buildSessionContext();
    expect(restored.thinkingLevel).toBe("high");
    expect(restored.model).toEqual({ provider: "test", modelId: "selected" });
  },
);

it("enforces context count and byte budgets and releases rejected reads for later appends", async ({
  scope,
}) => {
  const append = (id: string, parent: string | null, content = id) =>
    persist(scope, [user(id, parent, content)]);
  await append("old", null);
  await append("large", "old", "🦞".repeat(1024));
  await append("new", "large");
  const read = (maxBytes: number, maxEvents = 100) => readContext(scope, maxBytes, maxEvents);
  const ids = (context: ReturnType<typeof read>) => eventIds(context.events);
  const counted = read(16_384, 2);
  expect(ids(counted)).toEqual([scope.sessionId, "large", "new"]);
  expect(counted).toMatchObject({ activeLeafEntryId: "new", totalEvents: 3, truncated: true });
  expect(counted.serializedBytes).toBe(serializedBytes(counted.events));
  expect(counted.serializedBytes).toBeLessThanOrEqual(16_384);
  expect(read(16_384, 3).truncated).toBe(false);
  const headerBytes = Buffer.byteLength(JSON.stringify(counted.events[0])) + 1;
  const bounded = (maxBytes: number) => {
    const context = read(maxBytes);
    expect(context.truncated).toBe(true);
    return context;
  };
  expect(ids(bounded(1024))).toEqual([scope.sessionId, "new"]);
  const exact = bounded(headerBytes);
  expect(ids(exact)).toEqual([scope.sessionId]);
  expect(exact.events[0]).toMatchObject({ type: "session" });
  expect(exact.serializedBytes).toBe(headerBytes);
  await append("oversized", "new", "🦞".repeat(1024));
  expect(ids(bounded(1024))).toEqual([scope.sessionId]);
  await append("next", "oversized");
  expect(ids(bounded(1024))).toEqual([scope.sessionId, "next"]);
});

it.for(["identity", "compressed"] as const)(
  "decodes %s context payloads without expanded SQL copies",
  async (storage, { scope }) => {
    const marker = "synthetic-context-payload:";
    const content = marker + "🦞".repeat(storage === "compressed" ? 256 : 16);
    await persist(scope, [
      user("a", null, content),
      assistant("b", "a", content),
      user("c", "b", content),
    ]);
    const { db } = openOpenClawAgentDatabase({ agentId: scope.agentId });
    expect(
      db
        .prepare("SELECT count(*) AS count FROM transcript_events WHERE event_zstd IS NOT NULL")
        .get()?.count,
    ).toBe(storage === "compressed" ? 3 : 0);
    const acquisition = observePayloadAcquisition(db, marker, () => {
      const context = readContext(scope, 16_384);
      expect(eventIds(context.events)).toEqual([scope.sessionId, "a", "b", "c"]);
      expect(context.serializedBytes).toBe(serializedBytes(context.events));
      expect(recentEvents(scope, 3)).toEqual(context.events.slice(1));
    });
    expect(acquisition.decodedRows).toBe(6);
    expect(acquisition.pendingRows).toBe(0);
    expect(acquisition.peakPendingBytes).toBeLessThanOrEqual(acquisition.largestRowBytes);
    if (storage === "compressed") {
      expect(acquisition.acquiredBytes).toBe(0);
    }
  },
);

it("rebuilds the full context from held entries without reading their payloads again", async ({
  scope,
}) => {
  const marker = "synthetic-held-payload:";
  await persist(scope, [
    user("a", null, "first"),
    assistant("b", "a", `${marker}b`),
    user("c", "b", `${marker}c`),
  ]);
  const limits = { maxBytes: 16_384, maxEvents: 10 };
  let held: HeldTranscriptEntries | undefined;
  let heldSequences: number[] = [];
  const full = boundedContext(scope, {
    ...limits,
    onRead: (projection, rows) => {
      heldSequences = rows.map(({ rawSeq }) => rawSeq);
      held = { version: projection.version, ranges: heldSequences.map((seq) => [seq, seq]) };
    },
  });
  const heldEvents = new Map(heldSequences.map((seq, index) => [seq, full.events[index]]));
  expect(eventIds(full.events)).toEqual([scope.sessionId, "a", "b", "c"]);
  const { db } = openOpenClawAgentDatabase({ agentId: scope.agentId });
  let reused: typeof full | undefined;
  let residentRows: Array<{ rawSeq: number; serializedBytes: number }> | undefined;
  const acquisition = observePayloadAcquisition(db, marker, () => {
    reused = boundedContext(scope, {
      ...limits,
      held,
      onRead: (_projection, rows) => {
        residentRows = rows;
      },
    });
  });
  expect(acquisition).toMatchObject({ acquiredBytes: 0, decodedRows: 0 });
  expect(reused?.events).toEqual([full.events[0], full.events[1], undefined, undefined]);
  const restored = restoreHeldTranscriptEntries(
    { kind: "bounded", snapshot: reused!, residentRows },
    heldEvents,
  );
  expect(restored.snapshot).toEqual(full);
  expect(eventIds(restored.snapshot.events)).toEqual([scope.sessionId, "a", "b", "c"]);
});

it.for(["header", "compaction"] as const)(
  "bounds oversized %s before acquiring its payload",
  async (kind, { scope }) => {
    const marker = "synthetic-oversized-payload:";
    const payload = marker + "x".repeat(4096);
    if (kind === "header") {
      await appendTranscriptEvent(scope, {
        type: "session",
        version: CURRENT_SESSION_VERSION,
        id: scope.sessionId,
        cwd: payload,
      });
    } else {
      const kept = SessionManager.open(scope).appendMessage({
        role: "user",
        content: "retained",
        timestamp: 1,
      });
      await appendTranscriptEvent(scope, {
        ...compaction("oversized-boundary", kept, kept, "summary"),
        details: { payload },
      });
      await appendTranscriptMessage(scope, {
        eventId: "tail",
        message: { role: "user", content: "latest", timestamp: 2 },
      });
      await waitProjection(scope);
    }
    runOpenClawAgentWriteTransaction(
      (database) => clearHistoryNavigation(database, scope.sessionId),
      { agentId: scope.agentId },
    );
    const { db } = openOpenClawAgentDatabase({ agentId: scope.agentId });
    const acquisition = observePayloadAcquisition(db, marker, () => {
      if (kind === "header") {
        expect(() => readContext(scope)).toThrow(
          "Session transcript header exceeds the active-context byte limit",
        );
      } else {
        const context = readContext(scope, 1024, 1);
        expect(eventIds(context.events)).toEqual([scope.sessionId, "tail"]);
        expect(context).toMatchObject({ truncated: true, boundaryCount: 1 });
        expect(context.serializedBytes).toBe(serializedBytes(context.events));
      }
    });
    expect(acquisition.acquiredBytes).toBe(0);
  },
);

it("keeps escaped legacy IDs distinct from SQLite replacement strings", async ({ scope }) => {
  const escaped = storedMessage("\ud800", null, "user", "Escaped ID.");
  const replacement = storedMessage(
    "\ufffd\ufffd\ufffd",
    "\ud800",
    "assistant",
    "Literal replacement ID.",
  );
  await seedImportedTranscript(scope, [
    { type: "session", version: 3, id: scope.sessionId },
    escaped,
    replacement,
  ]);
  const database = openOpenClawAgentDatabase({ agentId: scope.agentId });
  expect(
    database.db
      .prepare("SELECT COUNT(*) AS count FROM transcript_event_identities WHERE session_id = ?")
      .get(scope.sessionId),
  ).toEqual({ count: 0 });
  expect(historyEvent(scope, "\ud800", { currentOnly: true, maxBytes: 1024 })?.event).toEqual(
    escaped,
  );
  expect(
    historyEvent(scope, "\ufffd\ufffd\ufffd", { currentOnly: true, maxBytes: 1024 })?.event,
  ).toEqual(replacement);
});

it("selects imported headers and retention anchors before later indexed duplicates", async ({
  scope,
}) => {
  const events = [
    storedMessage("mirror", null, "assistant", "New session started."),
    { type: "session", version: 3, id: scope.sessionId },
    storedMessage("kept", "mirror", "user", "Imported kept question."),
    {
      type: "compaction",
      id: "cut",
      parentId: "kept",
      firstKeptEntryId: "kept",
      summary: "Summary.",
    },
    storedMessage("reply", "cut", "assistant", "Original reply."),
  ];
  await seedImportedTranscript(scope, events);
  const database = openOpenClawAgentDatabase({ agentId: scope.agentId });
  expect(
    database.db
      .prepare("SELECT COUNT(*) AS count FROM transcript_event_identities WHERE session_id = ?")
      .get(scope.sessionId),
  ).toEqual({ count: 0 });
  await appendTranscriptMessage(scope, {
    eventId: "kept",
    parentId: "reply",
    message: { role: "assistant", content: "Later indexed duplicate.".repeat(100) },
  });
  const context = readContext(scope, 32_768, 10);
  expect(context.events[0]).toMatchObject({ type: "session", version: 3, id: scope.sessionId });
  const range = context.firstKeptRanges.get("cut");
  expect(range).toBeDefined();
  expect(context.events.slice(range!.startIndex, range!.endIndex)).toEqual([
    expect.objectContaining({
      id: "kept",
      message: { role: "user", content: "Imported kept question." },
    }),
  ]);
  expect(historyEvent(scope, "kept", { currentOnly: true, maxBytes: 100 })).toBeUndefined();
});

it("retains the latest boundary and counts earlier resets before a truncated tail", async ({
  scope,
}) => {
  await persist(scope, [user("old", null)]);
  await appendTranscriptEvent(scope, reset("prior-reset", "old"));
  await appendTranscriptEvent(scope, compaction("summary", "prior-reset", "old", "earlier work"));
  await persist(scope, [user("middle", "summary"), assistant("new", "middle")]);

  const context = readContext(scope, 2048, 1);

  expect(eventIds(context.events)).toEqual([scope.sessionId, "summary", "new"]);
  expect(context.events.at(-1)).toMatchObject({ parentId: "middle" });
  expect(context.parents).toEqual(
    new Map([
      ["summary", "prior-reset"],
      ["new", "middle"],
    ]),
  );
  expect(context.opaqueParents.get("middle")).toBe("summary");
  expect(context.boundaryCount).toBe(2);
});

it("keeps the latest compaction ahead of superseded checkpoints and newer rows", async ({
  scope,
}) => {
  const systemPrompt = (id: string, parentId: string, data: Record<string, unknown>) =>
    appendTranscriptEvent(scope, {
      type: "custom",
      customType: "openclaw.system-prompt",
      id,
      parentId,
      timestamp: "2026-08-30T00:00:00.000Z",
      data,
    });
  const checkpoint = { prefix: "p".repeat(8192), restart: false };
  await persist(scope, [user("old", null)]);
  await appendTranscriptEvent(scope, compaction("summary", "old", "old", "earlier work"));
  await persist(scope, [user("question", "summary")]);
  await systemPrompt("checkpoint-1", "question", checkpoint);
  await systemPrompt("restart", "checkpoint-1", { restart: true, routeKey: "route" });
  await persist(scope, [assistant("answer", "restart")]);
  await systemPrompt("checkpoint-2", "answer", checkpoint);
  await persist(scope, [user("follow-up", "checkpoint-2")]);
  await systemPrompt("checkpoint-3", "follow-up", checkpoint);
  const stored = loadTranscriptEventsSync(scope);
  const bytes = new Map(
    eventIds(stored).map((id, index) => [id, serializedBytes([stored[index]])]),
  );
  const budget = (ids: string[]) => ids.reduce((total, id) => total + bytes.get(id)!, 16);
  const context = readContext(
    scope,
    budget([scope.sessionId, "answer", "checkpoint-2", "follow-up", "checkpoint-3"]),
    100,
  );

  expect(eventIds(context.events)).toEqual([
    scope.sessionId,
    "old",
    "summary",
    "question",
    "restart",
    "answer",
    "follow-up",
    "checkpoint-3",
  ]);
  expect(context.serializedBytes).toBe(serializedBytes(context.events));
  expect(context.truncated).toBe(false);

  const tight = readContext(
    scope,
    budget([scope.sessionId, "summary", "follow-up", "checkpoint-3"]),
    100,
  );
  expect(eventIds(tight.events)).toEqual([scope.sessionId, "summary", "follow-up", "checkpoint-3"]);
  expect(tight.serializedBytes).toBe(serializedBytes(tight.events));
  expect(tight.truncated).toBe(true);
  expect(context.firstKeptRanges.get("summary")).not.toHaveProperty("truncated");
  expect(tight.firstKeptRanges.get("summary")).toHaveProperty("truncated", true);
});

it("reports lost kept history by chat order when replies are stored before questions", async ({
  scope,
}) => {
  const chat = [
    storedMessage("old", null, "user", "old"),
    storedMessage("old-reply", "old", "assistant", "old reply"),
    storedMessage("kept", "old-reply", "user", "kept"),
    storedMessage("kept-reply", "kept", "assistant", "kept reply"),
    storedMessage("kept-2", "kept-reply", "user", "kept 2"),
    storedMessage("kept-reply-2", "kept-2", "assistant", "kept reply 2"),
    compaction("summary", "kept-reply-2", "kept-2", "earlier work"),
    storedMessage("next", "summary", "user", "next"),
    storedMessage("next-reply", "next", "assistant", "next reply"),
  ].map((event) =>
    Object.assign(event, { timestamp: "2026-08-30T00:00:00.000Z", appendMode: "side" }),
  );
  const stored = [1, 0, 3, 2, 5, 4, 6, 8, 7].map((index) => chat[index]!);
  await withTranscriptWriteSequence(scope, (writer) =>
    writer.replaceEvents([
      { type: "session", version: CURRENT_SESSION_VERSION, id: scope.sessionId },
      ...stored,
      {
        type: "leaf",
        id: "selected",
        parentId: "next-reply",
        targetId: "next-reply",
        appendParentId: "next-reply",
        timestamp: "2026-08-30T00:00:00.000Z",
      },
    ]),
  );
  await waitProjection(scope);

  for (let maxEvents = 1; maxEvents <= 8; maxEvents++) {
    const limits = { maxBytes: 65_536, maxEvents };
    const manager = await SessionManager.openBoundedAsync(scope, limits);
    const loaded = new Set(manager.getBranch().map((entry) => entry.id));
    expect({
      maxEvents,
      historyDropped: manager.getHistoryGuardPressure(limits).historyDropped,
    }).toEqual({ maxEvents, historyDropped: !loaded.has("kept-2") || !loaded.has("kept-reply-2") });
  }
});

it.for([
  { name: "in order", order: [0, 1, 2, 3, 4, 5, 6, 7], omitted: ["archived"] },
  { name: "with a reply before its question", order: [0, 1, 5, 2, 3, 4, 6, 7], omitted: [] },
])("keeps the branch without replaced messages, stored $name", async (testCase, { scope }) => {
  const chat = [
    storedMessage("beyond", null, "user", "beyond"),
    { type: "model_change", id: "model", parentId: "beyond", provider: "openai", modelId: "a" },
    storedMessage("archived", "model", "user", "archived"),
    { type: "leaf", id: "branch", parentId: "archived", targetId: "archived" },
    storedMessage("kept", "branch", "user", "kept"),
    storedMessage("reply", "kept", "assistant", "reply"),
    compaction("summary", "reply", "kept", "earlier work"),
    {
      type: "leaf",
      id: "end",
      parentId: "summary",
      targetId: "summary",
      appendParentId: "summary",
    },
  ].map((event) =>
    Object.assign(event, { timestamp: "2026-08-30T00:00:00.000Z", appendMode: "side" }),
  );
  const header = { type: "session", version: CURRENT_SESSION_VERSION, id: scope.sessionId };
  await withTranscriptWriteSequence(scope, (writer) =>
    writer.replaceEvents([header, ...testCase.order.map((index) => chat[index]!)]),
  );
  await waitProjection(scope);
  const readBranch = async (omitReplacedMessages?: true) => {
    const limits = { maxBytes: 65_536, maxEvents: 5, omitReplacedMessages };
    return eventIds((await SessionManager.openAsync(scope, "/tmp", limits)).getBranch());
  };
  const whole = await readBranch();
  expect(whole).toEqual(["model", "archived", "kept", "reply", "summary"]);
  expect(await readBranch(true)).toEqual(whole.filter((id) => !testCase.omitted.includes(id)));
});

it("omits replaced messages only after the background result is fitted", async ({ scope }) => {
  const result = storedMessage("result", null, "assistant", "x".repeat(1_500));
  Object.assign(result.message, {
    provider: "openclaw",
    model: "automation-result",
    excludeFromContext: true,
    openclawModelPlacement: "pending",
  });
  const chat = [
    result,
    storedMessage("beyond", "result", "user", "z".repeat(8_000)),
    { type: "custom", id: "saved", parentId: "beyond", customType: "plugin", data: {} },
    storedMessage("replaced", "saved", "user", "y".repeat(1_000)),
    storedMessage("kept", "replaced", "user", "kept"),
    compaction("summary", "kept", "kept", "earlier work"),
  ].map((event) => Object.assign(event, { timestamp: "2026-08-30T00:00:00.000Z" }));
  const header = { type: "session", version: CURRENT_SESSION_VERSION, id: scope.sessionId };
  await withTranscriptWriteSequence(scope, (writer) => writer.replaceEvents([header, ...chat]));
  await waitProjection(scope);
  const read = async (maxBytes: number, omitReplacedMessages?: true) => {
    const limits = { maxBytes, maxEvents: 5, omitReplacedMessages };
    return eventIds((await SessionManager.openAsync(scope, "/tmp", limits)).getEntries());
  };
  const seen = new Set<string>();
  for (let maxBytes = 2_600; maxBytes <= 4_600; maxBytes += 100) {
    const whole = await read(maxBytes);
    seen.add(whole.join(","));
    expect(await read(maxBytes, true)).toEqual(whole.filter((id) => id !== "replaced"));
  }
  expect([...seen]).toEqual([
    "result,kept,summary",
    "result,replaced,kept,summary",
    "result,saved,replaced,kept,summary",
  ]);
});

it.for([
  { role: "user" as const, ids: ["result", "kept", "summary"] },
  { role: "assistant" as const, ids: ["result", "replaced", "kept", "summary"] },
])(
  "omits only a replaced $role message that the background result pushes over the limit",
  async ({ role, ids }, { scope }) => {
    const result = storedMessage("result", null, "assistant", "x".repeat(1_500));
    Object.assign(result.message, {
      provider: "openclaw",
      model: "automation-result",
      excludeFromContext: true,
      openclawModelPlacement: "pending",
    });
    const chat = [
      result,
      storedMessage("oldest", "result", "user", "z".repeat(1_000)),
      storedMessage("replaced", "oldest", role, "y".repeat(1_000)),
      storedMessage("kept", "replaced", "user", "kept"),
      compaction("summary", "kept", "kept", "earlier work"),
    ].map((event) => Object.assign(event, { timestamp: "2026-08-30T00:00:00.000Z" }));
    const header = { type: "session", version: CURRENT_SESSION_VERSION, id: scope.sessionId };
    await withTranscriptWriteSequence(scope, (writer) => writer.replaceEvents([header, ...chat]));
    await waitProjection(scope);
    const limits = { maxBytes: 3_600, maxEvents: 10 };
    const whole = boundedContext(scope, limits);
    expect(whole.truncated).toBe(true);
    expect(eventIds(whole.events)).toEqual([
      scope.sessionId,
      "result",
      "replaced",
      "kept",
      "summary",
    ]);
    let scans = 0;
    const statements = observeMainThreadSql({
      onStatement(sql) {
        scans += sql.includes("lag(") ? 1 : 0;
      },
    });
    let shorter: typeof whole;
    try {
      shorter = boundedContext(scope, { ...limits, omitReplacedMessages: true });
    } finally {
      statements.restore();
    }
    expect(eventIds(shorter.events)).toEqual([scope.sessionId, ...ids]);
    expect(shorter.omittedReplacedMessages !== undefined).toBe(role === "user");
    expect(scans).toBe(role === "user" ? 1 : 0);
  },
);

it("keeps a summary-only checkpoint restored at the event limit", async ({ scope }) => {
  await persist(scope, [user("old", null)]);
  await appendTranscriptEvent(scope, compaction("summary", "old", "summary", "earlier work"));
  await persist(scope, [user("question", "summary"), assistant("answer", "question")]);
  let parentId = "answer";
  for (const id of ["prompt-1", "prompt-2", "prompt-3", "prompt-4"]) {
    await appendTranscriptEvent(scope, {
      type: "custom",
      customType: "openclaw.system-prompt",
      id,
      parentId,
      timestamp: "2026-08-30T00:00:00.000Z",
      data: { restart: false },
    });
    parentId = id;
  }

  const context = readContext(scope, 65_536, 6);
  expect(eventIds(context.events)).toEqual([
    scope.sessionId,
    "summary",
    "question",
    "answer",
    "prompt-4",
  ]);
  expect(context.truncated).toBe(true);
  expect(context.firstKeptRanges.get("summary")).not.toHaveProperty("truncated");
});

it("keeps reset history closed across compaction with a warm history cache", async ({ scope }) => {
  const manager = SessionManager.open(scope);
  const appendUser = (content: string) =>
    manager.appendMessage({ role: "user", content, timestamp: 1 });
  const expectHistory = async (ids: string[]) => {
    manager.flushPendingPersistence();
    await waitProjection(scope);
    const page = readHistory(scope);
    expect(page.totalMessages).toBe(ids.length);
    expect(page.events.map(({ event }) => (event as { id: string }).id)).toEqual(ids);
    const hydrated = await prepareSessionTranscriptHydration(scope, { compaction: true }).read();
    expect(hydrated.kind).toBe("bounded");
    expect(hydrated.snapshot).toEqual(boundedContext(scope, { compaction: true }));
  };
  const expectContext = (messages: unknown[]) => {
    expect(manager.buildSessionContext().messages).toMatchObject(messages);
    expect(activeStats(scope).eventCount).toBe(messages.length);
  };
  const summary = (text: string) => ({ role: "compactionSummary", summary: text });
  const message = (content: string) => ({ role: "user", content });

  appendUser("before-reset user");
  manager.appendMessage(
    makeAgentAssistantMessage({ content: [{ type: "text", text: "before-reset assistant" }] }),
  );
  const resetId = manager.appendResetBoundary("new");
  const abandoned = appendUser("abandoned branch");
  manager.branch(resetId);
  const freshUserId = appendUser("fresh user");
  await expectHistory([freshUserId]);
  expect(eventIds(boundedContext(scope, { compaction: true }).events)).not.toContain(abandoned);

  manager.appendCompaction("fresh-only summary", freshUserId, 100);
  await expectHistory([freshUserId]);
  expectContext([summary("fresh-only summary"), message("fresh user")]);

  const nextUserId = appendUser("after compaction");
  await expectHistory([freshUserId, nextUserId]);
  expect(activeStats(scope).eventCount).toBe(3);

  manager.appendResetBoundary("new", nextUserId);
  const newestUserId = appendUser("after second reset");
  await expectHistory([nextUserId, newestUserId]);
  expectContext([message("after compaction"), message("after second reset")]);

  manager.appendCompaction("newest-only summary", newestUserId, 100);
  await expectHistory([nextUserId, newestUserId]);
  const reopened = SessionManager.open(scope);
  expect(reopened.buildSessionContext().messages).toMatchObject([
    summary("newest-only summary"),
    message("after second reset"),
  ]);
  expect(activeStats(scope).eventCount).toBe(2);
});

it("counts paired reset tool results without counting discarded orphan results", async ({
  scope,
}) => {
  const assistantMessage = makeAgentAssistantMessage({
    content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
    stopReason: "toolUse",
  });
  await persist(scope, [
    user("discarded-old", null, `discarded ${"x".repeat(12_000)}`),
    user("kept-user", "discarded-old", "kept question"),
    transcriptMessage("kept-assistant", "kept-user", assistantMessage),
    toolResult("kept-result", "kept-assistant", "call-1", `paired ${"p".repeat(3_000)}`, 1),
    toolResult("discarded-orphan", "kept-result", "orphan-call", `orphan ${"o".repeat(20_000)}`, 2),
  ]);
  await appendTranscriptEvent(scope, reset("reset-boundary", "discarded-orphan", "kept-user"));
  await persist(scope, [user("post-reset", "reset-boundary", "fresh turn")]);

  const stats = activeStats(scope);
  expect(stats.eventCount).toBe(4);
  expect(stats.sizeBytes).toBeGreaterThan(3_000);
  expect(stats.sizeBytes).toBeLessThan(8_000);
  expect(readHistory(scope).totalMessages).toBe(3);

  await persist(scope, [assistant("second-post-reset", "post-reset", "fresh answer")]);
  expect(activeStats(scope).eventCount).toBe(5);

  await appendTranscriptEvent(
    scope,
    compaction("fresh-compaction", "second-post-reset", "post-reset", "fresh-only summary"),
  );
  const history = readHistory(scope);
  expect(history.totalMessages).toBe(4);
  expect(history.events.map(({ event }) => (event as { id: string }).id)).toEqual([
    "kept-user",
    "kept-assistant",
    "post-reset",
    "second-post-reset",
  ]);
  expect(activeStats(scope).eventCount).toBe(3);
  expect(activeStats(scope).sizeBytes).toBeLessThan(8_000);
});

it("keeps later unindexed feedback payloads outside an admitted context read", async ({
  scope,
}) => {
  const events = [
    { type: "session", version: CURRENT_SESSION_VERSION, id: scope.sessionId },
    storedMessage("imported-user", null, "user", "Imported conversation."),
  ];
  await seedImportedTranscript(scope, events);
  const admitted = await appendTranscriptMessage(scope, {
    eventId: "current-user",
    parentId: "imported-user",
    message: { role: "user", content: "Current request.", timestamp: 2 },
  });
  const anchor = admitted.anchor;
  assert(anchor, "missing admission anchor");
  const marker = "synthetic-later-feedback-payload:";
  const privateText = marker + "x".repeat(4096);
  const details: unknown = JSON.parse(
    `${"[".repeat(1_001)}${JSON.stringify(privateText)}${"]".repeat(1_001)}`,
  );
  const { recordChannelFeedbackEvent } = await import("openclaw/plugin-sdk/channel-inbound");
  expect(
    await recordChannelFeedbackEvent({
      cfg: { session: { store: scope.storePath } },
      agentId: scope.agentId,
      sessionKey: scope.sessionKey,
      event: {
        type: "custom_message",
        customType: "synthetic-feedback",
        content: "Later feedback.",
        display: true,
        details,
      },
    }),
  ).toBe(true);
  await waitProjection(scope);
  const { db } = openOpenClawAgentDatabase({ agentId: scope.agentId });
  const acquisition = observePayloadAcquisition(db, marker, () => {
    runWithSessionTranscriptReadFence({ ...anchor, logicalTurnId: "current", role: "user" }, () => {
      const context = readContext(scope, 1024, 10);
      expect(eventIds(context.events)).toEqual([scope.sessionId, "imported-user"]);
      expect(context.activeLeafEntryId).toBe("imported-user");
    });
  });
  expect(acquisition.acquiredBytes).toBe(0);
});

it("keeps repeated visits on one snapshot and expires their reader on return", async ({
  scope,
}) => {
  await persist(scope, [user("seed", null, "before")]);
  const database = openOpenClawAgentDatabase(scope);
  const { DatabaseSync } = requireNodeSqlite();
  const writer = new DatabaseSync(database.path);
  let savedVisit: ((visitor: (event: unknown) => void) => void) | undefined;
  const first: unknown[] = [];
  const second: unknown[] = [];
  try {
    visitRecentEvents(scope, 1, (visit) => {
      savedVisit = visit;
      visit((event) => first.push(event));
      writer
        .prepare("UPDATE transcript_events SET event_json = ? WHERE session_id = ?")
        .run(JSON.stringify(storedMessage("seed", null, "user", "after")), scope.sessionId);
      visit((event) => second.push(event));
    });
  } finally {
    writer.close();
  }
  expect(first).toMatchObject([{ message: { content: "before" } }]);
  expect(second).toEqual(first);
  expect(recentEvents(scope, 1)).toMatchObject([{ message: { content: "after" } }]);
  expect(() => savedVisit?.(() => {})).toThrow("outside its read snapshot");
});

it.for(["json", "sql", "compressed", "consumer"] as const)(
  "preserves %s failure precedence and releases the read cursor",
  async (failureKind, { scope }) => {
    await persist(scope, [
      user("oldest", null),
      assistant("middle", "oldest"),
      user("newest", "middle"),
    ]);
    const database = openOpenClawAgentDatabase(scope);
    const failure = new Error("consumer stopped");
    const malformed = '{"old":}';
    let parseFailure: Error | undefined;
    try {
      JSON.parse(malformed);
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      parseFailure = error;
    }
    if (failureKind !== "consumer") {
      database.db.exec(`CREATE TEMP VIEW transcript_events AS
        SELECT event.session_id, event.seq, event.created_at,
          CASE WHEN identity.event_id = 'middle' AND ${failureKind === "compressed" ? 1 : 0}
            THEN x'01' ELSE event.event_zstd END AS event_zstd,
          CASE WHEN identity.event_id = 'middle' AND ${failureKind === "compressed" ? 1 : 0}
            THEN 0 ELSE event.event_utf8_bytes END AS event_utf8_bytes,
          event.navigation_json,
          CASE identity.event_id
            WHEN 'oldest' THEN ${failureKind === "sql" ? "json_extract('{broken', '$')" : "'{\"old\":}'"}
            WHEN 'middle' THEN ${failureKind === "compressed" ? "NULL" : "'{\"newer\":}'"}
            ELSE event.event_json
          END AS event_json
        FROM main.transcript_events AS event
        JOIN transcript_event_identities AS identity
          ON identity.session_id = event.session_id AND identity.seq = event.seq`);
    }
    try {
      if (failureKind === "consumer") {
        expect(() =>
          visitRecentEvents(scope, 3, (visit) => {
            visit(() => {
              throw failure;
            });
          }),
        ).toThrow(failure);
      } else {
        expect(() => recentEvents(scope, 3)).toThrow(
          failureKind === "sql"
            ? "malformed JSON"
            : failureKind === "compressed"
              ? "Invalid compressed transcript payload bounds"
              : parseFailure,
        );
      }
    } finally {
      if (failureKind !== "consumer") {
        database.db.exec("DROP VIEW temp.transcript_events");
      }
    }
    expect(database.db.isTransaction).toBe(false);
    expect(database.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0 });
    expect(recentEvents(scope, 3)).toHaveLength(3);
    await appendTranscriptEvent(scope, { type: "custom", id: "after", parentId: "newest" });
    expect(recentEvents(scope, 1)).toMatchObject([{ id: "after" }]);
  },
);

it.for(["unbounded", "reset"] as const)(
  "does not count display-only activity toward %s context pressure",
  async (boundary, { scope }) => {
    const activity = {
      role: "custom",
      customType: "tool-activity",
      display: true,
      excludeFromContext: true,
      content: "",
      details: { output: "x".repeat(32_000) },
      timestamp: 1,
    };
    await persist(scope, [
      user("kept-user", null, "question"),
      transcriptMessage("display-prefix", "kept-user", activity),
      assistant("kept-assistant", "display-prefix", "answer"),
    ]);
    if (boundary === "reset") {
      await appendTranscriptEvent(scope, {
        ...reset("boundary", "kept-assistant", "kept-user"),
        reason: "reset",
      });
    }
    const contextIds = new Set(["kept-user", "kept-assistant"]);
    const contextEvents = loadTranscriptEventsSync(scope).filter((event) =>
      contextIds.has((event as { id: string }).id),
    );
    const expected = {
      eventCount: contextEvents.length,
      sizeBytes: serializedBytes(contextEvents),
    };
    expect(activeStats(scope)).toEqual(expected);
    const physicalBefore = readTranscriptStatsSync(scope);
    const historyBefore = readSessionTranscriptMessageEventCount(scope);
    await persist(scope, [{ eventId: "display-tail", message: activity }]);

    expect(activeStats(scope)).toEqual(expected);
    expect(readTranscriptStatsSync(scope).sizeBytes).toBeGreaterThan(
      physicalBefore.sizeBytes + 32_000,
    );
    expect(readSessionTranscriptMessageEventCount(scope)).toBe(historyBefore + 1);
  },
);

it.for([false, true])(
  "looks for a label before it scans the stored order: %s",
  async (labeled, { scope }) => {
    const label = {
      type: "label",
      id: "label",
      parentId: "summary",
      targetId: "kept",
      label: "noted",
    };
    const chat = [
      storedMessage("oldest", null, "user", "oldest"),
      storedMessage("replaced", "oldest", "user", "replaced"),
      storedMessage("kept", "replaced", "user", "kept"),
      compaction("summary", "kept", "kept", "earlier work"),
      ...(labeled ? [label] : []),
      storedMessage("after", labeled ? "label" : "summary", "user", "after"),
    ].map((event) => Object.assign(event, { timestamp: "2026-08-30T00:00:00.000Z" }));
    const header = { type: "session", version: CURRENT_SESSION_VERSION, id: scope.sessionId };
    await withTranscriptWriteSequence(scope, (writer) => writer.replaceEvents([header, ...chat]));
    await waitProjection(scope);
    const scans: string[] = [];
    const statements = observeMainThreadSql({
      onStatement(sql) {
        if (sql.includes("lag(")) {
          scans.push(sql);
        }
      },
    });
    try {
      boundedContext(scope, {
        maxBytes: 65_536,
        maxEvents: chat.length - 1,
        omitReplacedMessages: true,
      });
    } finally {
      statements.restore();
    }
    expect(scans).toHaveLength(labeled ? 0 : 1);
  },
);
