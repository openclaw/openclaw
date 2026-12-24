import assert from "node:assert/strict";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { closeCachedOpenClawAgentDatabase } from "../../state/openclaw-agent-db-lifecycle.js";
import {
  closeOpenClawAgentDatabaseByPath,
  closeOpenClawAgentDatabaseByPathAsync,
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../io.js";
import {
  applySessionEntryLifecycleMutation,
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  loadTranscriptEventsSync,
  patchSessionEntryCore,
  persistSessionTranscriptTurn,
  replaceSessionEntry,
  withTranscriptWriteLock,
} from "./session-accessor.js";
import { readSessionTranscriptMessageEventPage } from "./session-accessor.sqlite-active-events.js";
import { replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import { clearHistoryNavigation } from "./session-accessor.sqlite-history.test-support.js";
import { applySessionEntryCanonicalReplacements } from "./session-accessor.sqlite-replacement-projection.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { enforceSqliteSessionHistoryDiskBudget } from "./session-history-eviction.js";
import { resolveSqliteTargetFromSessionStorePath } from "./session-sqlite-target.js";
import {
  startSessionTranscriptIndexReconcile,
  waitForSessionTranscriptIndexReconcile,
  waitForSessionTranscriptProjection,
} from "./session-transcript-reconcile.js";
import { useReconcileWorkerObserver } from "./session-transcript-reconcile.test-support.js";
import { withSessionTranscriptWriteAssertion } from "./transcript-write-context.js";

vi.mock("node:worker_threads", async () =>
  (await import("./session-transcript-reconcile.test-support.js")).createObservedWorkerThreads(),
);

const observer = useReconcileWorkerObserver();
const archiveMaterializationHook = vi.hoisted(() => ({
  afterMaterialize: undefined as (() => void) | undefined,
}));

vi.mock("./session-accessor.sqlite-archive.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-accessor.sqlite-archive.js")>();
  return {
    ...actual,
    materializeSessionHistoryEvictionPlan: async (
      ...args: Parameters<typeof actual.materializeSessionHistoryEvictionPlan>
    ) => {
      const result = await actual.materializeSessionHistoryEvictionPlan(...args);
      archiveMaterializationHook.afterMaterialize?.();
      return result;
    },
  };
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("SQLite session handle lifecycle", () => {
  let scope: { sessionId: string; sessionKey: string; storePath: string };
  let databasePath: string;
  const databaseOptions = () => ({ agentId: "main", path: databasePath });
  const openDatabase = () => openOpenClawAgentDatabase(databaseOptions());
  const persist = (messages: Parameters<typeof persistSessionTranscriptTurn>[1]["messages"]) =>
    persistSessionTranscriptTurn(scope, { messages, touchSessionEntry: false });
  function evictHandle(database: ReturnType<typeof openDatabase>) {
    closeCachedOpenClawAgentDatabase(database);
    expect(database.db.isOpen).toBe(false);
  }
  async function seedRepair() {
    await persist([{ eventId: "target", message: { role: "user", content: "target" } }]);
    const database = openDatabase();
    database.db.prepare("UPDATE session_transcript_index_state SET needs_rebuild = 1").run();
    return database;
  }
  function runMessage(
    eventId: string,
    role: string,
    content: string,
    fields: Record<string, unknown> = {},
  ) {
    return { eventId, message: { role, content, ...fields } };
  }

  beforeEach(async () => {
    scope = {
      sessionId: "handle-session",
      sessionKey: "agent:main:handle-session",
      storePath: path.join(tempDirs.make("openclaw-session-handle-"), "sessions.json"),
    };
    setRuntimeConfigSnapshot({ session: { store: scope.storePath } });
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    databasePath = resolveSqliteTargetFromSessionStorePath(scope.storePath).path!;
  });

  afterEach(async () => {
    archiveMaterializationHook.afterMaterialize = undefined;
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
    clearRuntimeConfigSnapshot();
  });

  it("releases a transcript read after JSON parsing fails mid-stream", async () => {
    const events = [
      { type: "message", id: "first", message: { role: "user", content: "first" } },
      { type: "message", id: "second", message: { role: "assistant", content: "second" } },
      { type: "message", id: "third", message: { role: "user", content: "third" } },
    ];
    await replaceTranscriptEvents(scope, events);
    const database = openDatabase();
    const row = database.db
      .prepare(
        "SELECT seq, event_json FROM transcript_events WHERE session_id = ? ORDER BY seq LIMIT 1 OFFSET ?",
      )
      .get(scope.sessionId, 1) as { seq: number; event_json: string };
    const update = database.db.prepare(
      "UPDATE transcript_events SET event_json = ? WHERE session_id = ? AND seq = ?",
    );
    update.run("{malformed", scope.sessionId, row.seq);

    expect(() => loadTranscriptEventsSync(scope)).toThrow(SyntaxError);
    expect(database.db.isTransaction).toBe(false);
    expect(database.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({
      busy: 0,
    });

    update.run(row.event_json, scope.sessionId, row.seq);
    expect(loadTranscriptEventsSync(scope)).toEqual(events);
    await appendTranscriptMessage(scope, {
      message: { role: "assistant", content: "after failure" },
    });
    await expect(loadTranscriptEvents(scope)).resolves.toEqual([
      ...events,
      expect.objectContaining({ message: expect.objectContaining({ content: "after failure" }) }),
    ]);
  });

  it.each(["native", "worker"] as const)(
    "reads complete mirror facts across key batches (%s)",
    async (route) => {
      const messages = Array.from({ length: 901 }, (_, index) => ({
        eventId: "event-" + index,
        parentId: index === 0 ? null : "event-" + (index - 1),
        message: { role: "user", content: "body " + index, idempotencyKey: "mirror-" + index },
      }));
      await persist(messages);
      const database = openDatabase();
      const generation = database.db
        .prepare("SELECT generation FROM transcript_rewrite_watermarks WHERE session_id = ?")
        .get(scope.sessionId)?.generation;

      const read = () =>
        withTranscriptWriteLock(scope, async (transcript) => {
          const count = messages.length;
          const keys = messages.map(({ message }) => message.idempotencyKey);
          const counter = trackSqliteStatementExecutions(
            requireNativeSqliteDatabase(database.db),
            ["reads"],
            (query) => (query.startsWith("select ") ? "reads" : null),
          );
          try {
            const facts = await transcript.readMessageFacts({ idempotencyKeys: keys });
            expect([...facts.existingIdempotencyKeys]).toEqual(keys);
            expect([...facts.messagesByIdempotencyKey]).toEqual(
              messages.map(({ message }) => [message.idempotencyKey, message]),
            );
            expect([...facts.anchorsByIdempotencyKey]).toEqual(
              messages.map(({ eventId, parentId, message }, index) => [
                message.idempotencyKey,
                {
                  agentId: "main",
                  sessionId: scope.sessionId,
                  sessionKey: scope.sessionKey,
                  storePath: database.path,
                  generation,
                  entryId: eventId,
                  rawSeq: index + 1,
                  effectiveParentId: parentId,
                  activeMessagePosition: index,
                  idempotencyKey: message.idempotencyKey,
                  recordTimestampMs: expect.any(Number),
                  displaySeq: index + 1,
                },
              ]),
            );
            expect([...facts.anchorsByIdempotencyKey.values()].every(Object.isFrozen)).toBe(true);
            if (route === "worker") {
              expect(counter.counts.reads).toBe(0);
            } else {
              expect.soft(counter.counts.reads, "selected " + count).toBeLessThanOrEqual(12);
              expect
                .soft(counter.rowCounts.reads, "selected " + count)
                .toBeLessThanOrEqual(count + 10);
            }
          } finally {
            counter.restore();
          }
        });
      if (route === "native") {
        await withSessionTranscriptWriteAssertion(scope, () => {}, read);
      } else {
        await read();
      }
    },
  );

  it("stamps replayed mirror anchors after a compaction with a fixed number of reads", async () => {
    const timestamp = "2026-10-11T00:00:00.000Z";
    const message = (index: number) => ({
      type: "message",
      id: `compacted-${index}`,
      timestamp,
      message: {
        role: index % 2 ? "assistant" : "user",
        content: `body ${index}`,
        idempotencyKey: `compacted-${index}`,
      },
    });
    const compaction = {
      type: "compaction",
      id: "compact",
      firstKeptEntryId: "compacted-20",
      summary: "Earlier context",
      tokensBefore: 100,
      timestamp,
    };
    const events = [
      ...Array.from({ length: 30 }, (_, index) => message(index)),
      compaction,
      ...Array.from({ length: 30 }, (_, index) => message(index + 30)),
    ];
    await replaceTranscriptEvents(
      scope,
      events.map((event, index) =>
        Object.assign(event, { parentId: events[index - 1]?.id ?? null }),
      ),
    );
    await waitForSessionTranscriptProjection({ agentId: "main", ...scope });
    const database = openDatabase();
    const replay = (count: number) =>
      withSessionTranscriptWriteAssertion(
        scope,
        () => {},
        () =>
          withTranscriptWriteLock(scope, async (transcript) => {
            const counter = trackSqliteStatementExecutions(
              requireNativeSqliteDatabase(database.db),
              ["reads"],
              (query) => (query.startsWith("select ") ? "reads" : null),
            );
            try {
              const facts = await transcript.readMessageFacts({
                idempotencyKeys: Array.from(
                  { length: count },
                  (_, index) => `compacted-${59 - index}`,
                ),
              });
              const anchors = [...facts.anchorsByIdempotencyKey.values()];
              expect(anchors).toHaveLength(count);
              expect(anchors.every((anchor) => anchor.displaySeq !== undefined)).toBe(true);
              return counter.counts.reads;
            } finally {
              counter.restore();
            }
          }),
      );
    await replay(1);
    expect(await replay(30)).toBe(await replay(3));
  });

  it.each([false, true])(
    "limits message facts to the active branch (fallback=%s)",
    async (fallback) => {
      await persist([
        {
          eventId: "root",
          parentId: null,
          message: { role: "user", content: "root", idempotencyKey: "root" },
        },
        {
          eventId: "abandoned",
          parentId: "root",
          message: { role: "assistant", content: "old".repeat(1024), idempotencyKey: "abandoned" },
        },
        {
          eventId: "active",
          parentId: "root",
          message: { role: "assistant", content: "new", idempotencyKey: "active" },
        },
      ]);
      await withTranscriptWriteLock(scope, async (transcript) => {
        if (fallback) {
          openDatabase().db.exec("DELETE FROM session_transcript_index_state");
        }
        const query = { idempotencyKeys: ["root", "abandoned", "active", "missing"] };
        const all = await transcript.readMessageFacts(query);
        expect([...all.existingIdempotencyKeys]).toEqual(["root", "abandoned", "active"]);
        const visible = await transcript.readMessageFacts({ ...query, activeBranchOnly: true });
        expect([...visible.existingIdempotencyKeys]).toEqual(["root", "active"]);
        expect([...visible.messagesByIdempotencyKey.keys()]).toEqual(["root", "active"]);
        const bounded = await transcript.readMessageFacts({
          idempotencyKeys: ["root", "active"],
          maxMessageBytes: 1024,
        });
        expect([...bounded.messagesByIdempotencyKey.keys()]).toEqual(["root", "active"]);
        const oversized = await transcript.readMessageFacts({
          idempotencyKeys: ["abandoned"],
          maxMessageBytes: 1024,
        });
        expect([...oversized.existingIdempotencyKeys]).toEqual(["abandoned"]);
        expect(oversized.messagesByIdempotencyKey.size).toBe(0);
      });
    },
  );

  it("classifies unrelated rows before budgeting stale-projection mirror matches", async () => {
    const message = { role: "user", content: "x".repeat(1200), idempotencyKey: "wanted" };
    await persist([
      { eventId: "wanted", message },
      runMessage("other", "assistant", "unrelated", { idempotencyKey: "other" }),
    ]);
    const nested = `${"[".repeat(1100)}0${"]".repeat(1100)}`;
    const event = `{"type":"message","id":"other","message":{"role":"assistant","idempotencyKey":"other","content":${nested}}}`;
    await withTranscriptWriteLock(scope, async (transcript) => {
      const database = openDatabase();
      database.db.exec("DELETE FROM session_transcript_index_state");
      database.db
        .prepare(
          "UPDATE transcript_events SET event_json = ?, event_utf8_bytes = ? WHERE session_id = ? AND seq = 2",
        )
        .run(event, Buffer.byteLength(event), scope.sessionId);
      const facts = await transcript.readMessageFacts({
        idempotencyKeys: [message.idempotencyKey],
        maxMessageBytes: 2500,
      });
      expect([...facts.messagesByIdempotencyKey]).toEqual([[message.idempotencyKey, message]]);
    });
  });

  it("reads assistant run candidates alongside older idempotency keys", async () => {
    const messages = [
      runMessage("old-key", "assistant", "old answer", { idempotencyKey: "old-delivery" }),
      runMessage("run-input", "user", "question", { idempotencyKey: "source-run:user" }),
      ...Array.from({ length: 20 }, (_, index) =>
        runMessage(`tool-${index}`, "toolResult", "Unneeded tool output ".repeat(128), {
          __openclaw: { runId: "source-run" },
        }),
      ),
      runMessage("run-answer", "assistant", "delivered answer", {
        __openclaw: { runId: "source-run" },
      }),
    ];
    await persist(messages);
    runOpenClawAgentWriteTransaction(
      (database) => clearHistoryNavigation(database, scope.sessionId),
      databaseOptions(),
    );
    const facts = await withTranscriptWriteLock(scope, (transcript) =>
      transcript.readMessageFacts({
        idempotencyKeys: ["old-delivery"],
        sourceRunId: "source-run",
      }),
    );
    expect(facts.sourceEvents).toMatchObject([{ id: "run-answer" }]);
    expect(facts.messagesByIdempotencyKey.get("old-delivery")).toEqual({
      role: "assistant",
      content: "old answer",
      idempotencyKey: "old-delivery",
    });
    expect(facts.anchorsByIdempotencyKey.get("old-delivery")?.entryId).toBe("old-key");
  });
  it.each([
    ["missing projection", "DELETE FROM session_transcript_index_state"],
    ["ahead projection", "UPDATE session_transcript_index_state SET indexed_seq = 100"],
    [
      "unclassified projection",
      "UPDATE session_transcript_active_events SET context_eligible = NULL",
    ],
    ["missing generation", "DELETE FROM transcript_rewrite_watermarks"],
  ])("retains mirror messages without certifying anchors for %s", async (_name, mutation) => {
    const message = { role: "user", content: "retained", idempotencyKey: "mirror-state" };
    const appended = await appendTranscriptMessage(scope, { message });
    expect(appended?.anchor?.activeMessagePosition).toBe(0);
    const database = openDatabase();

    await withTranscriptWriteLock(scope, async (transcript) => {
      database.db.exec(mutation);
      const facts = await transcript.readMessageFacts({
        idempotencyKeys: [message.idempotencyKey],
      });
      expect([...facts.existingIdempotencyKeys]).toEqual([message.idempotencyKey]);
      expect([...facts.messagesByIdempotencyKey]).toEqual([[message.idempotencyKey, message]]);
      expect([...facts.anchorsByIdempotencyKey]).toEqual([]);
    });
  });
  it.each(["events", "message facts"])(
    "reads %s after a locked callback loses its handle",
    async (kind) => {
      const message = { role: "user", content: "retained", idempotencyKey: "handle-message" };
      await appendTranscriptMessage(scope, { message });
      const database = openDatabase();

      await withTranscriptWriteLock(scope, async (transcript) => {
        const before = await transcript.readEvents();
        evictHandle(database);
        if (kind === "events") {
          await expect(transcript.readEvents()).resolves.toEqual(before);
        } else {
          const facts = await transcript.readMessageFacts({
            idempotencyKeys: [message.idempotencyKey],
          });
          expect(facts.messagesByIdempotencyKey.get(message.idempotencyKey)).toMatchObject(message);
        }
      });
    },
  );

  it("commits a turn after its async predicate loses the cached handle", async () => {
    const planningDatabase = openDatabase();
    const result = await persistSessionTranscriptTurn(scope, {
      messages: [
        {
          message: { role: "user", content: "append after close" },
          shouldAppend: async () => {
            evictHandle(planningDatabase);
            return true;
          },
        },
      ],
      updateMode: "none",
    });

    expect(result.messages.filter((m) => m.appended)).toHaveLength(1);
    await expect(loadTranscriptEvents(scope)).resolves.toContainEqual(
      expect.objectContaining({
        message: expect.objectContaining({ content: "append after close" }),
      }),
    );
  });

  it("retires automatic maintenance with its database owner before reopening", async () => {
    const canonicalScope = {
      ...scope,
      storePath: path.join(
        tempDirs.make("openclaw-maintenance-retirement-"),
        "agents",
        "main",
        "sessions",
        "sessions.json",
      ),
    };
    await replaceSessionEntry(canonicalScope, {
      sessionId: canonicalScope.sessionId,
      updatedAt: 1,
    });
    const retiredPath = resolveSqliteTargetFromSessionStorePath(canonicalScope.storePath).path;
    const staleDashboardScope = {
      ...canonicalScope,
      sessionId: "stale-dashboard",
      sessionKey: "agent:main:dashboard:stale",
    };
    replaceSessionEntrySync(staleDashboardScope, {
      sessionId: staleDashboardScope.sessionId,
      updatedAt: 1,
    });
    const database = openOpenClawAgentDatabase({ agentId: "main", path: retiredPath });
    const writerStarted = createDeferred();
    const writerRelease = createDeferred();
    const blockedWrite = patchSessionEntryCore(
      canonicalScope,
      async () => {
        writerStarted.resolve();
        await writerRelease.promise;
        return { label: "replacement handle write" };
      },
      { skipMaintenance: true },
    );
    try {
      await writerStarted.promise;
      await yieldToEventLoop();
      expect(loadSessionEntry(staleDashboardScope)?.archivedAt).toBeUndefined();

      expect(closeOpenClawAgentDatabaseByPath(retiredPath)).toBe(true);
      expect(database.db.isOpen).toBe(false);
      writerRelease.resolve();
      await expect(blockedWrite).rejects.toThrow("Agent database execution admission is closed");
      await closeOpenClawAgentDatabaseByPathAsync(retiredPath);

      const replacement = openOpenClawAgentDatabase({ agentId: "main", path: retiredPath });
      expect(replacement.db.isOpen).toBe(true);
      expect(loadSessionEntry(canonicalScope)).toMatchObject({
        sessionId: canonicalScope.sessionId,
      });
      expect(loadSessionEntry(staleDashboardScope)?.archivedAt).toBeUndefined();
    } finally {
      writerRelease.resolve();
      await blockedWrite.catch(() => undefined);
    }
  });

  it.each(["cache eviction", "database retirement"] as const)(
    "retains lifecycle builder authority across %s only while its owner remains live",
    async (closure) => {
      const planningDatabase = openDatabase();
      const operation = applySessionEntryLifecycleMutation({
        storePath: scope.storePath,
        skipMaintenance: true,
        upserts: [
          {
            sessionKey: scope.sessionKey,
            buildEntry: async ({ currentEntry }) => {
              if (closure === "database retirement") {
                expect(closeOpenClawAgentDatabaseByPath(databasePath)).toBe(true);
              } else {
                evictHandle(planningDatabase);
              }
              return { ...currentEntry!, label: "built after close" };
            },
          },
        ],
      });
      if (closure === "database retirement") {
        await expect(operation).rejects.toThrow("Agent database execution admission is closed");
        await closeOpenClawAgentDatabaseByPathAsync(databasePath);
        expect(loadSessionEntry(scope)?.label).toBeUndefined();
      } else {
        await expect(operation).resolves.toMatchObject({ afterCount: 1 });
        expect(loadSessionEntry(scope)).toMatchObject({ label: "built after close" });
      }
    },
  );

  it("revalidates label ownership after the planning handle closes", async () => {
    const planningDatabase = openDatabase();
    await applySessionEntryCanonicalReplacements({
      storePath: scope.storePath,
      sessionKeys: [scope.sessionKey],
      includeLabelOwners: "Renamed",
      update: async ([snapshot]) => {
        evictHandle(planningDatabase);
        return {
          result: undefined,
          replacements: [
            {
              entry: { ...snapshot!.entry, label: "Renamed" },
              sessionKey: scope.sessionKey,
              previousSessionKeys: [],
            },
          ],
        };
      },
    });
    expect(loadSessionEntry(scope)?.label).toBe("Renamed");
  });

  it("waits for projection repair after its polling handle closes", async () => {
    const target = databaseOptions();
    const database = await seedRepair();
    startSessionTranscriptIndexReconcile(target);
    try {
      const ready = waitForSessionTranscriptProjection(scope);
      evictHandle(database);
      await ready;
      expect(
        readSessionTranscriptMessageEventPage(scope, { maxMessages: 0, offset: 0 }).totalMessages,
      ).toBe(1);
    } finally {
      await waitForSessionTranscriptIndexReconcile(target);
    }
  });

  it("cancels a projection wait while its worker is stalled", async () => {
    const target = databaseOptions();
    await seedRepair();
    let stalledWorker: Worker | undefined;
    const workerStarted = createDeferred();
    observer.beforeCreate = (filename, options) =>
      stalledWorker
        ? { filename, options }
        : { filename: "setInterval(() => {}, 1_000)", options: { eval: true } };
    observer.onTask = ({ worker }) => {
      stalledWorker ??= worker;
      workerStarted.resolve();
    };
    startSessionTranscriptIndexReconcile(target);
    const controller = new AbortController();
    const abortReason = new Error("cancel stalled projection wait");

    try {
      const ready = waitForSessionTranscriptProjection(scope, controller.signal).then(
        () => ({ kind: "resolved" as const }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      );
      await workerStarted.promise;
      controller.abort(abortReason);
      const outcome = await Promise.race([
        ready,
        new Promise<{ kind: "still-waiting" }>((resolve) => {
          setTimeout(() => resolve({ kind: "still-waiting" }), 250);
        }),
      ]);
      assert(outcome.kind === "rejected", "Projection wait must reject after cancellation");
      if (outcome.error !== abortReason) {
        assert(outcome.error instanceof Error);
        expect(outcome.error.name).toBe("AbortError");
        expect(outcome.error.cause).toBe(abortReason);
      }
    } finally {
      await stalledWorker?.terminate();
      await waitForSessionTranscriptIndexReconcile(target);
    }
  });

  it("completes a disk-budget sweep after its handle closes during archive materialization", async () => {
    const { sessionKey, sessionId, storePath } = scope;
    await replaceTranscriptEvents({ sessionKey, sessionId, storePath }, [
      { type: "session", id: sessionId, content: "retained history" },
    ]);
    await replaceSessionEntry(
      { sessionKey, storePath },
      { sessionId: "current-session", updatedAt: 2 },
    );
    const database = openDatabase();
    const closeHandle = vi.fn(() => {
      expect(database.db.isOpen).toBe(true);
      evictHandle(database);
    });
    archiveMaterializationHook.afterMaterialize = closeHandle;

    await expect(
      enforceSqliteSessionHistoryDiskBudget({
        storePath,
        mode: "enforce",
        maintenance: { maxDiskBytes: 1, highWaterBytes: 0 },
      }),
    ).resolves.toMatchObject({ removedEntries: 1, removedFiles: 1 });

    expect(closeHandle).toHaveBeenCalledOnce();
    expect(loadSessionEntry({ sessionKey, storePath })?.sessionId).toBe("current-session");
    await expect(loadTranscriptEvents({ sessionKey, sessionId, storePath })).resolves.toEqual([]);
  });
});
