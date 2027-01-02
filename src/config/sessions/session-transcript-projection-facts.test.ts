import assert from "node:assert/strict";
import { expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { captureTranscriptSql } from "../../../test/helpers/transcript-plan-stats.js";
import {
  readSqliteDatabaseScopedWriteToken,
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { resolveZstdCodec } from "../../infra/zstd-codec.js";
import { freezeTrustedJsonSnapshot } from "../../shared/immutable-data.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { openOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { appendSqliteTrajectoryRuntimeEventsWithWriter } from "../../trajectory/runtime-store.sqlite.js";
import { readSessionTranscriptBoundedActiveContextCore as readBoundedContext } from "./session-accessor.sqlite-active-context.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { readCurrentProjectionSnapshot as readProjection } from "./session-accessor.sqlite-projection-read.js";
import { resolveTranscriptBoundaryWindow } from "./session-accessor.sqlite-reset-window.js";
import {
  appendTranscriptEventsInTransaction,
  rewriteSqliteTranscriptEventRowsInTransaction as rewriteEvents,
} from "./session-accessor.sqlite-transcript-store.js";
import { projectSessionActorContextMetadata } from "./session-actor-context-metadata.js";
import type { SessionActorTarget } from "./session-actor-contract.js";
import type { SessionActorStoredState } from "./session-actor-hydration.types.js";
import {
  hydrateSessionActorState,
  projectSessionActorHotState,
} from "./session-actor-hydration.worker.js";
import {
  createSessionActorReplica,
  readSessionActorProjectionReceipt,
} from "./session-actor-replica.js";
import { withSessionActorTransactionState as withActorTransaction } from "./session-actor-transaction.js";
import { createSessionCompoundWorkerFixture } from "./session-compound-worker.test-support.js";
import { readSessionTranscriptAccountingFromProjection } from "./session-transcript-accounting.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import {
  markSessionTranscriptIndexDirtyInTransaction as markIndexDirty,
  reconcileSessionTranscriptIndexInTransaction as reconcileIndex,
} from "./session-transcript-index.js";
import { withSessionTranscriptProjectionReceipt as withReceipt } from "./session-transcript-projection-facts-scope.js";
import type { SessionTranscriptProjectionReceipt } from "./session-transcript-projection-facts.types.js";
import { runWithSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import { collectSessionEntryLookupKeys } from "./store-entry.js";
import { messageEvent } from "./transcript-message.test-support.js";
import { createTranscriptEventInserter } from "./transcript-payload.js";

// mock-isolation: These owner transactions do not exercise background entry maintenance.
vi.mock("./session-accessor.sqlite-maintenance-kick.js", () => ({
  kickSessionEntryMaintenanceAfterWrite() {},
}));
// mock-isolation: Keep background disk-budget eviction outside the projection-receipt proof.
vi.mock("./session-history-eviction.js", () => ({ kickSessionHistoryDiskBudgetMaintenance() {} }));

const expectedProjection = (rawSeq: number, state: Record<string, unknown>) => ({
  kind: "value",
  value: { version: { rawSeq }, state },
});

const user = messageEvent("user", null, { role: "user", content: "question" });
const assistant = messageEvent("assistant", "user", { role: "assistant", content: "answer" });

function fixture(initialEvents: TranscriptEvent[] = [user, assistant]) {
  const { database, scope: originalScope } = createSessionCompoundWorkerFixture();
  const scope = { ...originalScope, path: database.path };
  const options = { agentId: database.agentId, path: database.path };
  const write = <T>(run: () => T) => runOpenClawAgentWriteTransaction(run, options);
  const append = (events: TranscriptEvent[]) =>
    appendTranscriptEventsInTransaction(database, scope, events, {
      scheduleProjectionReconcile: false,
    });
  write(() => append(initialEvents));
  const identity = readOpenClawAgentDatabaseIdentity(database);
  assert(
    typeof identity.identity === "string",
    "Projection receipt proof requires a physical database",
  );
  const target = {
    sessionKey: scope.sessionKey,
    database: {
      kind: "file",
      physicalIdentity: identity.identity,
      birthtime: identity.birthtime,
      nativeLocation: database.path,
    },
  } satisfies SessionActorTarget;
  const writeScopes = [
    ...collectSessionEntryLookupKeys(scope.sessionKey),
    sqliteSessionIdWriteScope(scope.sessionId),
  ];
  const token = () => {
    const value = readSqliteDatabaseScopedWriteToken(database.db, writeScopes);
    assert(value !== undefined, "Projection receipt proof requires an admitted write token");
    return value;
  };
  const hydrate = () =>
    hydrateSessionActorState(database, target, { epoch: "projection-proof", sequence: 0 }, token());
  const receipt = (
    state: SessionActorStoredState = hydrate(),
  ): SessionTranscriptProjectionReceipt => {
    const {
      projection: facts,
      contextStats,
      version,
    } = projectSessionActorHotState(state).transcript;
    return {
      sessionId: scope.sessionId,
      writeScopes,
      writeToken: token(),
      facts,
      contextStats,
      contextStatsVersion: version,
    };
  };
  const read = (facts?: SessionTranscriptProjectionReceipt) =>
    withReceipt(facts, () =>
      readProjection(database, scope, (projection) => ({
        version: projection.version,
        state: projection.state,
        latestIndexedReset: projection.latestIndexedReset,
        hasUnindexedPrefix: projection.hasUnindexedPrefix,
      })),
    );
  const observe = () =>
    trackSqliteStatementExecutions(database.db, ["snapshot"], (query) =>
      query.includes('"reset_active_position"') ? "snapshot" : null,
    );
  return { database, scope, target, identity, write, append, hydrate, receipt, read, observe };
}

function withObservedSnapshot(
  f: ReturnType<typeof fixture>,
  run: (observed: ReturnType<ReturnType<typeof fixture>["observe"]>) => void,
) {
  const observed = f.observe();
  try {
    run(observed);
  } finally {
    observed.restore();
  }
}

it("carries a retained actor projection into the history reader and rejects it after a write", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const f = fixture();
    const replica = createSessionActorReplica({
      target: f.target,
      lifetime: { assertCurrent() {}, assertReadable() {} },
      currentGeneration: () => f.identity.incarnation,
    });
    const locator = {
      path: f.database.path,
      sessionKey: f.scope.sessionKey,
      sessionId: f.scope.sessionId,
    };
    try {
      expect(replica.beginRead()(f.hydrate().hot)).toBe(true);
      const receipt = readSessionActorProjectionReceipt(locator);
      assert(receipt, "Installed actor projection was not available to the history reader");
      expect(
        readSessionActorProjectionReceipt({ ...locator, sessionId: "another-session" }),
      ).toBeUndefined();
      withObservedSnapshot(f, (observed) => {
        expect(f.read(receipt)).toMatchObject(expectedProjection(1, { activeMessageCount: 2 }));
        expect(observed.counts.snapshot).toBe(0);
        f.write(() => f.append([{ ...user, id: "next", parentId: "assistant" }]));
        expect(f.read(receipt)).toMatchObject(expectedProjection(2, { activeMessageCount: 3 }));
        expect(observed.counts.snapshot).toBe(1);
      });
    } finally {
      replica.close();
    }
  });
});

it("keeps transcript receipts through unrelated trajectory append and trim", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const f = fixture();
    const receipt = f.receipt();
    withObservedSnapshot(f, (observed) => {
      for (const id of ["first", "replacement"]) {
        appendSqliteTrajectoryRuntimeEventsWithWriter(
          {
            sessionId: f.scope.sessionId,
            events: [{ runId: id, ts: "2026-10-12T00:00:00Z", line: JSON.stringify({ id }) }],
            discardPrevious: true,
          },
          f.database,
          (_label, write) => f.write(() => write(f.database)),
        );
        expect(f.read(receipt)).toMatchObject(expectedProjection(1, { activeMessageCount: 2 }));
      }
      expect(observed.counts.snapshot).toBe(0);
      expect(
        f.database.db
          .prepare("SELECT event_json FROM trajectory_runtime_events WHERE session_id = ?")
          .all(f.scope.sessionId),
      ).toEqual([{ event_json: JSON.stringify({ id: "replacement" }) }]);
      f.write(() => f.append([{ ...user, id: "next", parentId: "assistant" }]));
      expect(f.read(receipt)).toMatchObject(expectedProjection(2, { activeMessageCount: 3 }));
      expect(observed.counts.snapshot).toBe(1);
    });
  });
});

it("serves committed actor postimages without projection SQL and confines facts to the request", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const f = fixture();
    const actor = f.hydrate();
    const initial = freezeTrustedJsonSnapshot(f.receipt(actor));
    withObservedSnapshot(f, (observed) => {
      const first = f.read(initial);
      expect(first).toMatchObject(
        expectedProjection(1, { activeMessageCount: 2, leafEventId: "assistant" }),
      );
      assert(first.kind === "value");
      expect(first.value.state).toBe(initial.facts?.state);
      expect(f.read(initial)).toMatchObject({ kind: "value" });
      expect(observed.counts.snapshot).toBe(0);

      f.write(() =>
        withActorTransaction(f.database, actor, () =>
          f.append([{ ...user, id: "next", parentId: "assistant" }]),
        ),
      );
      const committed = f.receipt(actor);
      observed.counts.snapshot = 0;
      expect(f.read(committed)).toMatchObject(
        expectedProjection(2, { activeMessageCount: 3, leafEventId: "next" }),
      );
      expect(observed.counts.snapshot).toBe(0);

      expect(() =>
        withReceipt(committed, () => {
          throw new Error("request canceled");
        }),
      ).toThrow("request canceled");
      expect(f.read()).toMatchObject({ kind: "value", value: { version: { rawSeq: 2 } } });
      expect(observed.counts.snapshot).toBe(1);
      withReceipt(committed, () => {
        expect(f.read()).toMatchObject({ kind: "value" });
        readProjection(f.database, f.scope, () => undefined);
      });
      expect(observed.counts.snapshot).toBe(2);
    });
  });
});

it("keeps an imported chat readable when an unrelated selection was invalid", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const f = fixture([
      user,
      {
        type: "leaf",
        id: "skipped",
        parentId: "user",
        targetId: "user",
        appendParentId: "missing",
      },
      { type: "leaf", id: "kept", parentId: "user", targetId: "user" },
      {
        type: "compaction",
        id: "compact",
        parentId: "user",
        summary: "summary",
        firstKeptEntryId: "kept",
        tokensBefore: 10,
      },
    ]);
    f.write(() => {
      markIndexDirty(f.database.db, f.scope.sessionId);
      reconcileIndex(f.database.db, f.scope.sessionId);
    });
    expect(
      readProjection(
        f.database,
        f.scope,
        (projection) =>
          resolveTranscriptBoundaryWindow(projection, "context")?.keptMessagePositions,
      ),
    ).toEqual({ kind: "value", value: [0] });
    const context = readBoundedContext(f.scope, { maxBytes: 64_000, maxEvents: 10 });
    const range = context.firstKeptRanges.get("compact");
    assert(range);
    expect(context.events.slice(range.startIndex, range.endIndex)).toMatchObject([{ id: "user" }]);
  });
});

it("resolves a later selection only inside the admitted transcript snapshot", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const f = fixture([
      user,
      assistant,
      {
        type: "compaction",
        id: "compact",
        parentId: "assistant",
        summary: "summary",
        firstKeptEntryId: "selection",
        tokensBefore: 10,
      },
    ]);
    const retained = (beforeRawSeq?: number) =>
      readProjection(
        f.database,
        f.scope,
        (projection) =>
          resolveTranscriptBoundaryWindow(projection, "context", beforeRawSeq)
            ?.keptMessagePositions,
      );
    expect(retained()).toEqual({ kind: "value", value: [] });
    f.write(() =>
      f.append([
        { type: "leaf", id: "selection", parentId: "compact", targetId: "user" },
        { type: "leaf", id: "back", parentId: "user", targetId: "compact" },
      ]),
    );
    f.write(() => reconcileIndex(f.database.db, f.scope.sessionId));
    expect(retained()).toEqual({ kind: "value", value: [0, 1] });
    expect(retained(3)).toEqual({ kind: "value", value: [] });
    const context = readBoundedContext(f.scope, { maxBytes: 64_000, maxEvents: 10 });
    const range = context.firstKeptRanges.get("compact");
    assert(range);
    expect(context.events.slice(range.startIndex, range.endIndex)).toMatchObject([
      { id: "user" },
      { id: "assistant" },
    ]);
  });
});

it("reads just the summary header for an indexed compaction that keeps itself", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const f = fixture([
      user,
      assistant,
      {
        type: "compaction",
        id: "compact",
        parentId: "assistant",
        summary: "summary",
        firstKeptEntryId: "compact",
        tokensBefore: 10,
      },
    ]);
    const db = requireNativeSqliteDatabase(f.database.db);
    expect(
      readProjection(f.database, f.scope, (projection) => {
        const { result, queries } = captureTranscriptSql(db, () =>
          resolveTranscriptBoundaryWindow(projection, "context", 3),
        );
        expect(queries.filter(({ columns }) => columns.includes("event_json"))).toHaveLength(1);
        return result;
      }),
    ).toMatchObject({
      kind: "value",
      value: {
        boundarySeq: 2,
        boundaryType: "compaction",
        contextPrefixEventCount: 1,
        keptMessagePositions: [],
      },
    });
  });
});

it.each([
  {
    kind: "rewind",
    event: { type: "leaf", id: "rewind", parentId: "assistant", targetId: "user" },
    leaf: "user",
  },
  {
    kind: "reset",
    event: { type: "reset", id: "reset", parentId: "assistant", reason: "new" },
    leaf: "reset",
  },
  {
    kind: "compaction",
    event: {
      type: "compaction",
      id: "compact",
      parentId: "assistant",
      summary: "summary",
      firstKeptEntryId: "user",
      tokensBefore: 10,
    },
    leaf: "compact",
  },
])(
  "discards pre-$kind receipts after the transcript writer commits",
  async ({ kind, event, leaf }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const f = fixture();
      const retained = f.receipt();
      f.write(() => f.append([event]));
      withObservedSnapshot(f, (observed) => {
        expect(f.read(retained)).toMatchObject(
          expectedProjection(2, { indexedSeq: 2, leafEventId: leaf }),
        );
        expect(observed.counts.snapshot).toBe(1);
        const refreshed = f.receipt();
        expect(f.read(refreshed)).toMatchObject({
          kind: "value",
          value: { state: { indexedSeq: 2, leafEventId: leaf } },
        });
        expect(observed.counts.snapshot).toBe(1);
        if (kind === "reset") {
          expect(f.read(refreshed)).toMatchObject({
            value: { latestIndexedReset: { seq: 2, active_position: 2, event_type: "reset" } },
          });
        }
      });
    });
  },
);

it("invalidates exact rewrites and dirty/rebuilt projections even when the latest sequence is unchanged", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const f = fixture();
    const retained = f.receipt();
    f.write(() =>
      rewriteEvents(f.database, f.scope, [
        {
          seq: 1,
          expectedEventJson: JSON.stringify(assistant),
          event: { ...assistant, message: { role: "assistant", content: "corrected" } },
        },
      ]),
    );
    const rewritten = f.read(retained);
    expect(rewritten).toMatchObject({ kind: "value", value: { version: { rawSeq: 1 } } });
    assert(rewritten.kind === "value", "Exact rewrite left the projection unavailable");
    expect(rewritten.value.version.generation).not.toBe(retained.facts?.generation);
    const beforeDirty = f.receipt();
    const unavailable = { kind: "unavailable", version: rewritten.value.version };
    f.write(() => {
      markIndexDirty(f.database.db, f.scope.sessionId);
      expect(f.read(beforeDirty)).toEqual(unavailable);
    });
    expect(f.read(beforeDirty)).toEqual(unavailable);
    const dirty = f.receipt();
    f.write(() => reconcileIndex(f.database.db, f.scope.sessionId));
    expect(f.read(dirty)).toMatchObject({
      kind: "value",
      value: { state: { needsRebuild: false, activeMessageCount: 2, indexedSeq: 1 } },
    });
  });
});

it("rejects stale hot and cold receipts after archive-marker writes and restore", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const f = fixture();
    const hot = f.receipt();
    const writeMarker = (write: () => void) =>
      f.write(() =>
        withSqliteDatabaseWriteScope(
          f.database.db,
          [sqliteSessionIdWriteScope(f.scope.sessionId)],
          write,
        ),
      );
    writeMarker(() => {
      f.database.db
        .prepare(`INSERT INTO session_transcript_cold_archives
        (session_id, generation, archive_name, archive_sha256, event_count, raw_bytes,
         archive_bytes, last_seq, archived_at, storage, archive_blob)
        VALUES (?, 'generation', 'archive.zst', ?, 2, 1, 1, 1, 1, 'file', NULL)`)
        .run(f.scope.sessionId, "0".repeat(64));
    });
    expect(() => f.read(hot)).toThrow(SessionTranscriptColdError);
    const cold = f.receipt();
    expect(() => f.read(cold)).toThrow(SessionTranscriptColdError);
    writeMarker(() => {
      f.database.db
        .prepare("DELETE FROM session_transcript_cold_archives WHERE session_id = ?")
        .run(f.scope.sessionId);
    });
    expect(f.read(cold)).toMatchObject({
      kind: "value",
      value: { state: { activeMessageCount: 2 } },
    });
  });
});

it("covers the first append after hydrating an empty actor", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const f = fixture([]);
    const actor = f.hydrate();
    f.write(() => withActorTransaction(f.database, actor, () => f.append([user])));
    const receipt = f.receipt(actor);
    expect(receipt.facts?.contextMetadata).toBeUndefined();
    expect(
      withReceipt(receipt, () =>
        readBoundedContext(f.scope, {
          maxBytes: 1_000_000,
          maxEvents: 100,
        }),
      ),
    ).toMatchObject({
      events: [user],
      serializedBytes: Buffer.byteLength(JSON.stringify(user)) + 1,
    });
  });
});

function accountingEvents(olderCount: number, textSuffix = "", repeat = 256) {
  const older = Array.from({ length: olderCount }, (_, index) =>
    messageEvent(`old-${index}`, index ? `old-${index - 1}` : null, {
      role: "assistant",
      content: "older payload ".repeat(repeat) + textSuffix,
      __openclaw: { turnTainted: true },
    }),
  );
  const call = {
    type: "toolCall",
    id: "synthetic-tool",
    name: "read",
    arguments: { path: "output.txt" },
  };
  const trailing = {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text", text: "tool result ".repeat(repeat) + textSuffix }],
    isError: false,
    timestamp: 1,
  };
  return {
    trailing,
    events: [
      ...older,
      messageEvent("current-user", `old-${olderCount - 1}`, {
        role: "user",
        content: "current question ".repeat(repeat) + textSuffix,
      }),
      messageEvent("current-answer", "current-user", {
        role: "assistant",
        content: [{ type: "text", text: "current answer ".repeat(repeat) + textSuffix }, call],
        stopReason: "toolUse",
        usage: { input: 200, output: 7 },
      }),
      messageEvent("current-tool", "current-answer", trailing),
    ],
  };
}

it.each(["compressed", "plaintext", "escaped Unicode"])(
  "loads only the settled accounting suffix through native SQLite (%s)",
  async (storage) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const { events, trailing } = accountingEvents(
        512,
        storage === "escaped Unicode" ? "\ud800" : "",
        storage === "plaintext" ? 32 : 256,
      );
      const f = fixture(events);
      const db = requireNativeSqliteDatabase(f.database.db);
      expect(
        db
          .prepare(`SELECT
          sum(event_json IS NULL AND event_zstd IS NOT NULL AND navigation_json IS NOT NULL) AS compressed,
          sum(event_json IS NOT NULL AND event_zstd IS NULL AND navigation_json IS NULL) AS plaintext
          FROM transcript_events WHERE session_id = ?`)
          .get(f.scope.sessionId),
      ).toMatchObject(
        storage === "compressed"
          ? { compressed: 515, plaintext: 0 }
          : { compressed: 0, plaintext: 515 },
      );
      const expected = {
        usage: { promptTokens: 200, outputTokens: 7, trailingMessages: [trailing] },
        turnTainted: false,
      };
      const options = { includeByteSize: false, includeUsage: true, includeTurnTaint: true };
      const decompressions = vi.spyOn(resolveZstdCodec(), "decompress");
      const parses = vi.spyOn(JSON, "parse");
      const expectedDecompressions = storage === "compressed" ? 3 : 0;
      const evaluated: number[] = [];
      db.function("observe_accounting_payload", (seq, payload) => {
        evaluated.push(Number(seq));
        return payload;
      });
      try {
        expect(
          readProjection(f.database, f.scope, (projection) => {
            decompressions.mockClear();
            parses.mockClear();
            const { result, queries } = captureTranscriptSql(db, () =>
              readSessionTranscriptAccountingFromProjection(projection, options),
            );
            expect(result).toEqual(expected);
            expect(decompressions).toHaveBeenCalledTimes(expectedDecompressions);
            expect(parses.mock.calls.filter(([text]) => text.includes('"content":'))).toHaveLength(
              3,
            );
            const navigationQueries = queries.filter(({ columns }) =>
              columns.includes("navigation"),
            );
            expect(navigationQueries).toHaveLength(1);
            const navigation = db.prepare(navigationQueries[0]!.sql).all();
            expect(navigation).toHaveLength(512);
            if (storage !== "escaped Unicode") {
              expect(
                navigation.every((row) => Buffer.byteLength(String(row.navigation)) < 256),
              ).toBe(true);
            }
            const payloadQueries = queries.filter(({ columns }) => columns.includes("event_zstd"));
            expect(payloadQueries).toHaveLength(1);
            for (const query of payloadQueries) {
              const plan = db
                .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
                .all()
                .map((row) => String(row.detail));
              expect(plan.find((detail) => detail.startsWith("SEARCH "))).toMatch(
                /^SEARCH active /u,
              );
              expect(plan).toContainEqual(
                expect.stringMatching(/^SEARCH event .*\(session_id=\? AND seq=\?\)/u),
              );
              expect(plan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
            }
            db.exec(`CREATE TEMP VIEW transcript_events AS
            SELECT event.session_id, event.seq, event.event_json, event.navigation_json,
              event.event_utf8_bytes,
              observe_accounting_payload(event.seq, event.event_zstd) AS event_zstd
            FROM main.transcript_events AS event`);
            try {
              decompressions.mockClear();
              expect(readSessionTranscriptAccountingFromProjection(projection, options)).toEqual(
                expected,
              );
              expect(evaluated).toEqual([514, 513, 512]);
              expect(decompressions).toHaveBeenCalledTimes(expectedDecompressions);
            } finally {
              db.exec("DROP VIEW temp.transcript_events");
            }
            return result;
          }),
        ).toMatchObject({ kind: "value", value: expected });
      } finally {
        parses.mockRestore();
        decompressions.mockRestore();
      }
      expect(db.isTransaction).toBe(false);
      f.write(() =>
        f.append([
          messageEvent("after-accounting", "current-tool", { role: "user", content: "next" }),
        ]),
      );
      expect(f.read()).toMatchObject({ kind: "value" });
    });
  },
);

it.each([511, 512])("keeps the conservative taint limit at %s candidates", async (count) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const f = fixture(
      Array.from({ length: count }, (_, index) =>
        messageEvent(`answer-${index}`, index ? `answer-${index - 1}` : null, {
          role: "assistant",
          content: "answer",
          usage: { input: 200, output: 7 },
        }),
      ),
    );
    expect(
      readProjection(f.database, f.scope, (projection) =>
        readSessionTranscriptAccountingFromProjection(projection, {
          includeByteSize: false,
          includeUsage: true,
          includeTurnTaint: true,
        }),
      ),
    ).toEqual({
      kind: "value",
      value: {
        usage: { promptTokens: 200, outputTokens: 7, trailingMessages: [] },
        turnTainted: count === 512,
      },
    });
  });
});

it.each([
  {
    kind: "duplicate ids",
    events: [
      messageEvent("a", null, { role: "assistant", usage: { input: 10, output: 1 } }),
      messageEvent("b", "a", { role: "assistant", content: "branch" }),
      { type: "leaf", id: "rewind", parentId: "b", targetId: "a" },
      messageEvent("c", "rewind", { role: "assistant", usage: { input: 30, output: 3 } }),
      messageEvent("a", null, { role: "assistant", usage: { input: 40, output: 4 } }),
      { type: "leaf", id: "select-c", parentId: "a", targetId: "c" },
    ],
    expectedUsage: { promptTokens: 30, outputTokens: 3, trailingMessages: [] },
  },
  {
    kind: "escaped navigation",
    events: [
      messageEvent("\ud800", null, { role: "assistant", usage: { input: 20, output: 2 } }),
      messageEvent("\udc00", "\ud800", { role: "assistant", usage: { input: 40, output: 4 } }),
      { type: "leaf", id: "select-surrogate", parentId: "\udc00", targetId: "\ud800" },
    ],
    expectedUsage: { promptTokens: 20, outputTokens: 2, trailingMessages: [] },
  },
  {
    kind: "parentless entries",
    events: [
      { type: "message", id: "a", message: { role: "assistant", usage: { input: 20, output: 2 } } },
      { type: "message", id: "b", message: { role: "assistant", usage: { input: 40, output: 4 } } },
      { type: "leaf", id: "select-a", parentId: "b", targetId: "a" },
    ],
    expectedUsage: { promptTokens: 20, outputTokens: 2, trailingMessages: [] },
  },
])(
  "preserves logical accounting order for flat imports ($kind)",
  async ({ events, expectedUsage }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const f = fixture([events[0]!]);
      const db = requireNativeSqliteDatabase(f.database.db);
      f.write(() => {
        const insert = createTranscriptEventInserter(db, f.scope.sessionId);
        for (let seq = 1; seq < events.length; seq += 1) {
          insert({ seq, eventJson: JSON.stringify(events[seq]), createdAt: 1 });
        }
        markIndexDirty(db, f.scope.sessionId);
        reconcileIndex(db, f.scope.sessionId);
      });
      expect(
        readProjection(f.database, f.scope, (projection) => {
          db.exec(`CREATE TEMP VIEW session_transcript_active_events AS
          SELECT session_id, seq AS active_position, seq AS event_seq,
            NULL AS message_position, 1 AS context_eligible
          FROM main.transcript_events`);
          try {
            return readSessionTranscriptAccountingFromProjection(projection, {
              includeByteSize: false,
              includeUsage: true,
            });
          } finally {
            db.exec("DROP VIEW temp.session_transcript_active_events");
          }
        }),
      ).toEqual({
        kind: "value",
        value: { usage: expectedUsage },
      });
      expect(db.isTransaction).toBe(false);
    });
  },
);

it.each(["older-body", "required-body", "navigation", "older-nul", "required-nul"] as const)(
  "keeps accounting conservative for required corruption but skips irrelevant bodies (%s)",
  async (failure) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const { events, trailing } = accountingEvents(16);
      const f = fixture(events);
      const db = requireNativeSqliteDatabase(f.database.db);
      const options = { includeByteSize: false, includeUsage: true, includeTurnTaint: true };
      const expected = {
        usage: { promptTokens: 200, outputTokens: 7, trailingMessages: [trailing] },
        turnTainted: false,
      };
      const corruptSeq = failure === "required-body" || failure === "required-nul" ? 17 : 10;
      const literalNul = failure.endsWith("-nul");
      const corruptIdentity = JSON.stringify(events[corruptSeq]).replaceAll("'", "''");
      expect(
        readProjection(f.database, f.scope, (projection) => {
          db.exec(`CREATE TEMP VIEW transcript_events AS
            SELECT event.session_id, event.seq,
              CASE WHEN event.seq = ${corruptSeq} AND ${literalNul ? 1 : 0}
                THEN '${corruptIdentity}' || char(0)
                WHEN event.seq = ${corruptSeq} AND ${failure !== "navigation" ? 1 : 0}
                THEN NULL ELSE event.event_json END AS event_json,
              CASE WHEN event.seq = ${corruptSeq} AND ${failure !== "navigation" ? 1 : 0}
                THEN x'01' ELSE event.event_zstd END AS event_zstd,
              CASE WHEN event.seq = ${corruptSeq} AND ${failure !== "navigation" ? 1 : 0}
                THEN 0 ELSE event.event_utf8_bytes END AS event_utf8_bytes,
              CASE WHEN event.seq = ${corruptSeq} AND ${literalNul ? 1 : 0} THEN NULL
                WHEN event.seq = ${corruptSeq} AND ${failure === "navigation" ? 1 : 0}
                THEN '{"navigation":null}' ELSE event.navigation_json END AS navigation_json
            FROM main.transcript_events AS event`);
          try {
            return readSessionTranscriptAccountingFromProjection(projection, options);
          } finally {
            db.exec("DROP VIEW temp.transcript_events");
          }
        }),
      ).toEqual({
        kind: "value",
        value: failure === "older-body" ? expected : { turnTainted: true },
      });
      expect(db.isTransaction).toBe(false);
      expect(
        readProjection(f.database, f.scope, (projection) =>
          readSessionTranscriptAccountingFromProjection(projection, options),
        ),
      ).toEqual({ kind: "value", value: expected });
    });
  },
);

it("preserves bounded context and accounting with compact committed receipts", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const f = fixture();
    const actor = f.hydrate();
    const readContext = (receipt?: SessionTranscriptProjectionReceipt, maxEvents = 100) =>
      withReceipt(receipt, () => readBoundedContext(f.scope, { maxBytes: 1_000_000, maxEvents }));
    const readAccounting = (receipt?: SessionTranscriptProjectionReceipt) =>
      withReceipt(receipt && { ...receipt, contextOnly: true }, () =>
        readProjection(f.database, f.scope, (projection) =>
          readSessionTranscriptAccountingFromProjection(projection, {
            includeByteSize: true,
            includeUsage: true,
            includeTurnTaint: true,
          }),
        ),
      );
    const receipt = f.receipt(actor);
    freezeTrustedJsonSnapshot(receipt);
    assert(receipt.contextStats);
    withReceipt(receipt, () => {
      readProjection(f.database, f.scope, (projection) => {
        expect(projection.contextStats).toBe(receipt.contextStats);
      });
    });
    expect(readContext(receipt)).toEqual(readContext());
    expect(readAccounting(receipt)).toEqual(readAccounting());
    expect(readContext(receipt, 1)).toMatchObject({ events: [assistant], truncated: true });

    const next = {
      ...user,
      id: "next",
      parentId: "assistant",
      message: { role: "user", content: "é🦞" },
    };
    f.write(() => withActorTransaction(f.database, actor, () => f.append([next])));
    const committed = f.receipt(actor);
    expect(readContext(committed).events).toEqual([user, assistant, next]);
    expect(readAccounting(committed)).toMatchObject({
      kind: "value",
      value: {
        eventCount: 3,
        byteSize: [user, assistant, next].reduce(
          (bytes, event) => bytes + Buffer.byteLength(JSON.stringify(event)) + 1,
          0,
        ),
      },
    });
  });
});

it.each([2, 600])("pins accounting to the reader snapshot (%i events)", async (length) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const events = Array.from({ length }, (_, index) =>
      messageEvent(`user-${index}`, index ? `user-${index - 1}` : null, {
        role: "user",
        content: `message ${index}`,
      }),
    );
    const f = fixture(events);
    const countAggregates = (db: Parameters<typeof trackSqliteStatementExecutions>[0]) =>
      trackSqliteStatementExecutions(db, ["aggregate"], (sql) =>
        sql.includes('as "size_bytes"') && sql.includes("SUM(") ? "aggregate" : null,
      );
    const writer = countAggregates(f.database.db);
    const actor = f.hydrate();
    expect(actor.transcript.complete).toBe(length === 2);
    const beforeBytes = events.reduce(
      (sum, event) => sum + Buffer.byteLength(JSON.stringify(event)) + 1,
      0,
    );
    const opened = openOpenClawAgentDatabaseReadOnly({ agentId: "main", path: f.database.path });
    assert(opened.found);
    const reader = opened.database;
    const observed = countAggregates(requireNativeSqliteDatabase(reader.db));
    const read = (receipt?: SessionTranscriptProjectionReceipt) =>
      withReceipt(receipt, () =>
        readProjection(reader, f.scope, (projection) =>
          readSessionTranscriptAccountingFromProjection(projection, {
            includeByteSize: true,
            includeUsage: false,
          }),
        ),
      );
    let receipt: SessionTranscriptProjectionReceipt | undefined;
    const rewritten = {
      ...events[0]!,
      message: {
        role: "user",
        content: "message 0",
        __openclaw: { steerTargetRunId: "synthetic-run" },
      },
    };
    const afterBytes =
      beforeBytes +
      Buffer.byteLength(JSON.stringify(rewritten)) -
      Buffer.byteLength(JSON.stringify(events[0]));
    try {
      runSqliteReadSnapshotSync(reader.db, () => {
        expect(read()).toMatchObject({ kind: "value", value: { byteSize: beforeBytes } });
        f.write(() =>
          rewriteEvents(f.database, f.scope, [
            {
              seq: 0,
              expectedEventJson: JSON.stringify(events[0]),
              event: rewritten,
            },
          ]),
        );
        const current = f.receipt();
        if (actor.transcript.complete) {
          expect(current.contextStats).toMatchObject({
            eventCount: length,
            sizeBytes: afterBytes,
          });
        }
        receipt = { ...current, facts: undefined, entrySessionKey: undefined, contextOnly: true };
        expect(current.contextStatsVersion?.generation).toBe(
          actor.hot.transcript.version.generation,
        );
        expect(current.contextStatsVersion?.rawSeq).toBe(actor.hot.transcript.version.rawSeq);
        expect(current.contextStatsVersion?.updatedAt).not.toBe(
          actor.hot.transcript.version.updatedAt,
        );
        expect(read(receipt)).toMatchObject({ kind: "value", value: { byteSize: beforeBytes } });
      });
      expect(writer.counts.aggregate).toBe(0);
      const beforeRead = observed.counts.aggregate;
      const expected = { kind: "value", value: { eventCount: length, byteSize: afterBytes } };
      expect(read(receipt)).toMatchObject(expected);
      expect(read(receipt)).toMatchObject(expected);
      expect(observed.counts.aggregate - beforeRead).toBe(actor.transcript.complete ? 0 : 1);
    } finally {
      writer.restore();
      observed.restore();
      reader.close();
    }
  });
});

it("keeps stored header bytes, event limits and admitted-turn fences in the covered reader", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const header = { type: "session", version: 3, id: "header", cwd: "/synthetic/é" };
    const f = fixture([header, user, assistant]);
    const receipt = f.receipt();
    const headerBytes = Buffer.byteLength(JSON.stringify(header)) + 1;
    const answerBytes = Buffer.byteLength(JSON.stringify(assistant)) + 1;
    const read = (maxBytes: number) =>
      withReceipt(receipt, () => readBoundedContext(f.scope, { maxBytes, maxEvents: 100 }));
    expect(read(headerBytes + answerBytes)).toMatchObject({
      events: [header, assistant],
      serializedBytes: headerBytes + answerBytes,
      truncated: true,
    });
    expect(() => read(headerBytes - 1)).toThrow("header exceeds");
    assert(receipt.facts?.generation, "Transcript fixture requires a generation");
    const fence = {
      agentId: f.database.agentId,
      sessionKey: f.scope.sessionKey,
      sessionId: f.scope.sessionId,
      storePath: f.database.path,
      role: "user" as const,
      entryId: "user",
      logicalTurnId: "user-turn",
      rawSeq: 1,
      activeMessagePosition: 0,
      effectiveParentId: null,
      generation: receipt.facts.generation,
    };
    expect(runWithSessionTranscriptReadFence(fence, () => read(1_000_000))).toMatchObject({
      events: [header],
      serializedBytes: headerBytes,
    });
  });
});

it("charges conversation, not the saved system-prompt checkpoint, as active transcript bytes", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const checkpoint = {
      type: "custom",
      id: "sp",
      parentId: "assistant",
      customType: "openclaw.system-prompt",
      data: { prefix: "x".repeat(150_000), routeKey: "r", historyId: "h" },
    };
    const conversationBytes = [user, assistant].reduce(
      (bytes, event) => bytes + Buffer.byteLength(JSON.stringify(event)) + 1,
      0,
    );
    const expected = { kind: "value", value: { byteSize: conversationBytes, eventCount: 2 } };
    const options = { includeByteSize: true, includeUsage: false };
    const f = fixture([user, assistant, checkpoint as TranscriptEvent]);
    const accounting = () =>
      readProjection(f.database, f.scope, (projection) =>
        readSessionTranscriptAccountingFromProjection(projection, options),
      );
    expect(accounting()).toEqual(expected);
    expect(withReceipt(f.receipt(), accounting)).toEqual(expected);
    const state = f.hydrate();
    f.write(() =>
      withActorTransaction(f.database, state, () =>
        f.append([{ ...checkpoint, id: "sp-2", parentId: "sp" } as TranscriptEvent]),
      ),
    );
    expect(withReceipt(f.receipt(state), accounting)).toEqual(expected);
  });
});

it("omits the same superseded prompt checkpoints with and without actor facts", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const checkpoint = (id: string, parentId: string, data: Record<string, unknown>) => ({
      type: "custom",
      customType: "openclaw.system-prompt",
      id,
      parentId,
      timestamp: "2026-10-12T00:00:00.000Z",
      data,
    });
    const prefix = "p".repeat(4096);
    const restart = checkpoint("restart", "checkpoint-1", { restart: true, routeKey: "route" });
    const answer = { ...assistant, parentId: "restart" };
    const newest = checkpoint("checkpoint-2", "assistant", { prefix, restart: false });
    const f = fixture([
      user,
      checkpoint("checkpoint-1", "user", { prefix, restart: false }),
      restart,
      answer,
      newest,
    ]);
    const actor = f.hydrate();
    assert(projectSessionActorContextMetadata(actor), "Fixture must expose actor context facts");
    const limits = { maxBytes: 1_000_000, maxEvents: 100 };
    const withFacts = f.write(() =>
      withActorTransaction(f.database, actor, () => readBoundedContext(f.scope, limits)),
    );

    expect(withFacts.events).toEqual([user, restart, answer, newest]);
    expect(readBoundedContext(f.scope, limits).events).toEqual(withFacts.events);
  });
});
