import { serialize } from "node:v8";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import { withSqliteDatabaseWriteScope } from "../../infra/sqlite-database-admission.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { readTranscriptEventRows } from "./session-accessor.sqlite-read.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import type {
  SessionActorHotState,
  SessionActorPendingFinalDelivery,
} from "./session-actor-contract.js";
import { restoreSessionActorCommittedOutcome } from "./session-actor-receipt.js";
import { withActor, type Fixture, type Mutation } from "./session-actor-worker.test-support.js";
import { readPendingInput } from "./session-pending-input-operations.kernel.js";
import type { PendingInputMutation } from "./session-pending-input-operations.types.js";
import { buildSessionTranscriptTurnExpectedState } from "./session-transcript-turn-state.js";
import type { InternalSessionEntry } from "./types.js";

// mock-isolation: Actor ownership proof must not schedule unrelated background maintenance.
vi.mock("./session-accessor.sqlite-maintenance-kick.js", () => ({
  kickSessionEntryMaintenanceAfterWrite() {},
}));
// mock-isolation: The fixture owns its database lifetime without background history eviction.
vi.mock("./session-history-eviction.js", () => ({ kickSessionHistoryDiskBudgetMaintenance() {} }));

it.each(["commit", "preparation", "abort"] as const)(
  "settles a resident single-node adoption after %s without losing its native receipt",
  async (mode) => {
    await withActor(async (f) => {
      if (mode === "abort") {
        f.database.db.exec(
          "CREATE TEMP TRIGGER refuse_adoption BEFORE INSERT ON session_nodes BEGIN SELECT RAISE(ABORT, 'synthetic adoption refused'); END",
        );
      }
      const initial = f.read();
      const command: Mutation = {
        type: "session.actor.adoptRun",
        input: {
          target: f.target,
          expected: initial.version,
          commandId: `single-node-${mode}`,
          phaseId: "adoption",
          sessionId: f.scope.sessionId,
          expectedState: buildSessionTranscriptTurnExpectedState(initial.entry!),
          runId: "next-run",
          lifecycle: {},
        },
      };
      await f.prepare(command);
      if (mode === "preparation") {
        f.hooks.admit = (stage) => {
          if (stage === "commit") {
            throw new Error("synthetic final admission refused");
          }
        };
      }
      const writes = trackSqliteStatementExecutions(f.database.db, ["nodes", "envelope"], (sql) =>
        /^(?:begin|commit)\b/iu.test(sql)
          ? "envelope"
          : /^insert into "session_nodes"/iu.test(sql)
            ? "nodes"
            : null,
      );
      const changesBefore = f.database.db.prepare("SELECT total_changes() AS count").get()?.count;
      try {
        const outcome = f.mutate(command);
        delete f.hooks.admit;
        if (mode === "commit") {
          assert(outcome.kind === "committed");
          expect(writes.counts).toEqual({ nodes: 1, envelope: 0 });
          expect(outcome.receipt.postimage.entry?.activeWriterRunId).toBe("next-run");
          expect(f.read().writeToken).toBe(outcome.receipt.postimage.writeToken);
          expect(f.read().version).toEqual(outcome.receipt.afterVersion);
          expect(f.nativeEntry()?.activeWriterRunId).toBe("next-run");
        } else {
          expect(outcome).toMatchObject({ kind: "rolled-back" });
          expect(writes.counts).toEqual({ nodes: 1, envelope: 0 });
          expect(f.database.db.prepare("SELECT total_changes() AS count").get()?.count).toBe(
            changesBefore,
          );
          expect(f.read()).toEqual(initial);
          expect(f.nativeEntry()).toEqual(initial.entry);
        }
      } finally {
        writes.restore();
      }
    });
  },
);

type Events = readonly TranscriptEvent[];

function seedEntry(f: Fixture, overrides: Partial<InternalSessionEntry>, events: Events = []) {
  runSqliteImmediateTransactionSync(f.database.db, () => {
    writeSessionEntry(f.database, f.target.sessionKey, { ...f.nativeEntry()!, ...overrides });
    if (events.length) {
      appendTranscriptEventsInTransaction(f.database, f.scope, events);
    }
  });
}

function userEvent(id: string, content: string, message = {}, parentId: string | null = null) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:01Z",
    message: { role: "user", content, idempotencyKey: id, ...message },
  };
}

function seedConversation(
  f: Fixture,
  entry: Partial<InternalSessionEntry>,
  event: ReturnType<typeof userEvent>,
) {
  seedEntry(f, entry, [
    {
      type: "session",
      id: f.scope.sessionId,
      version: 3,
      timestamp: "2026-01-01T00:00:00Z",
      cwd: "/synthetic",
    },
    event,
  ]);
}

function pendingInput(
  f: Fixture,
  key: string,
  content: string,
  overrides: Partial<Extract<PendingInputMutation, { kind: "stage" }>>,
) {
  const pending = {
    kind: "stage" as const,
    sessionKey: f.target.sessionKey,
    sessionId: f.scope.sessionId,
    inputId: key,
    idempotencyKey: key,
    runId: "recovery-run",
    requestHash: key,
    lifecycleGeneration: "recovery-generation",
    trackCompletion: true,
    messageJson: JSON.stringify({ role: "user", content, idempotencyKey: key }),
    ...overrides,
  };
  const expected = readPendingInput(f.database, pending);
  assert(expected.kind === "stage", "Expected pending-input preparation");
  return { ...pending, expected };
}

function expectRollback(outcome: ReturnType<Fixture["mutate"]>, message: string) {
  expect(outcome).toMatchObject({ kind: "rolled-back", error: { message } });
}

function commandInput(snapshot: SessionActorHotState, commandId: string, phaseId: string) {
  return { target: snapshot.target, expected: snapshot.version, commandId, phaseId };
}

function expectCommitted(outcome: ReturnType<Fixture["mutate"]>, expected?: object) {
  assert(outcome.kind === "committed", "Expected native commit");
  if (expected) {
    expect(outcome).toMatchObject(expected);
  }
  return outcome;
}

function revoke(f: Fixture, boundary: "commit" | "transaction", message: string) {
  f.hooks.admit = (stage) => {
    if (stage === boundary) {
      throw new Error(message);
    }
  };
}

function countStatements<Key extends string>(
  ...args: Parameters<typeof trackSqliteStatementExecutions<Key>>
) {
  const counter = trackSqliteStatementExecutions(...args);
  return { ...counter, [Symbol.dispose]: counter.restore };
}

function patch(snapshot: SessionActorHotState, updatedAt: number): Mutation {
  return {
    type: "session.actor.patch",
    input: {
      ...commandInput(snapshot, `activity-${updatedAt}`, "terminal-accounting"),
      reducers: [{ kind: "activity", updatedAt }],
    },
  };
}

it.each(["matching", "stale"] as const)(
  "uses a %s entry reference without hiding a changed commit entry",
  async (revision) => {
    await withActor(async (f) => {
      const initial = f.read();
      const command = patch(initial, 123);
      command.input.entryReference =
        revision === "matching" ? initial.writeToken : "stale-revision";
      await f.prepare(command);
      const snapshots: unknown[] = [];
      f.hooks.admit = (stage, facts) => {
        snapshots.push(facts);
        if (stage === "commit") {
          expect(facts).toMatchObject({ snapshot: { entry: { updatedAt: 123 } } });
          throw new Error("Changed entry refused by live policy");
        }
      };
      expect(f.mutate(command)).toMatchObject({
        kind: "rolled-back",
        error: { message: "Changed entry refused by live policy" },
      });
      expect(snapshots.filter(Boolean)).toMatchObject([
        { preimage: revision === "matching" ? true : { entry: initial.entry } },
      ]);
      expect(f.nativeEntry()).toEqual(initial.entry);
    });
  },
);

it("hydrates a cold command inside its transaction and returns a retryable preimage without rereading", () =>
  withActor(async (f) => {
    const command: Mutation = {
      type: "session.actor.patch",
      input: {
        target: f.target,
        commandId: "cold-patch",
        phaseId: "turn",
        reducers: [{ kind: "activity", updatedAt: 25 }],
      },
    };
    await f.prepare(command);
    using reads = countStatements(f.database.db, ["select"], (sql) => {
      if (!/^select\b/iu.test(sql)) {
        return null;
      }
      expect(f.database.db.isTransaction).toBe(true);
      return "select";
    });
    const first = expectCommitted(f.mutate(command));
    expect(first.receipt.postimage.entry?.updatedAt).toBe(25);
    expect(reads.counts.select).toBe(1);
    f.restartActor();
    const stale = f.mutate(patch(first.receipt.postimage, 26));
    assert(stale.kind === "stale-version", "Expected replacement worker preimage");
    expect(stale.expected).toEqual(first.receipt.afterVersion);
    expect(stale.postimage.entry?.updatedAt).toBe(25);
    expect(stale.postimage.version.epoch).not.toBe(first.receipt.afterVersion.epoch);
    expect(reads.counts.select).toBe(2);
    expectCommitted(f.mutate(patch(stale.postimage, 26)), {
      receipt: {
        beforeVersion: stale.postimage.version,
        postimage: { entry: { updatedAt: 26 } },
      },
    });
    expect(reads.counts.select).toBe(2);
    expect(f.hooks.transactions).toBe(3);
  }));

it("installs native commits before reply, retains known commits after reply failure, and rolls back revoked authority", () =>
  withActor(async (f) => {
    seedEntry(f, { cliSessionIds: { synthetic: "original-session" } });
    const initial = f.read();
    const command = patch(initial, 10);
    await f.prepare(command);
    f.hooks.afterTransaction = () => {
      throw new Error("synthetic reply failure after native commit");
    };
    const committed = expectCommitted(f.mutate(command));
    expect(committed.failure).toEqual({
      name: "Error",
      message: "synthetic reply failure after native commit",
    });
    expect(f.reply()).toEqual({ kind: "committed", failure: committed.failure });
    expect(committed.receipt).toMatchObject({
      beforeVersion: initial.version,
      afterVersion: { epoch: initial.version.epoch, sequence: 1 },
      transcript: { appendedMessages: [], projectionNeedsReconcile: false },
      reducers: [{ index: 0, kind: "activity", changed: true }],
      postimage: { entry: { updatedAt: 10 } },
    });
    expect(f.receipt()).toMatchObject({
      kind: "native-commit",
      committed: {
        facts: {
          kind: "committed",
          receipt: {
            entryReference: true,
            entryDelta: { values: [["updatedAt", 10]], removed: [] },
            postimage: { entry: undefined },
          },
        },
      },
    });
    expect(f.nativeEntry()?.updatedAt).toBe(10);
    delete f.hooks.afterTransaction;
    const current = f.read();
    expect(current.version).toEqual(committed.receipt.afterVersion);
    current.entry!.cliSessionIds!.synthetic = "caller read edit";
    committed.receipt.postimage.entry!.updatedAt = 999;
    committed.receipt.postimage.entry!.cliSessionIds!.synthetic = "caller receipt edit";
    expect(f.read().entry?.updatedAt).toBe(10);
    expect(f.read().entry?.cliSessionIds).toEqual({ synthetic: "original-session" });

    revoke(f, "commit", "live run revoked before commit");
    expectRollback(f.mutate(patch(current, 20)), "live run revoked before commit");
    expect(f.receipt()).toBeUndefined();
    expect(f.nativeEntry()?.updatedAt).toBe(10);
    delete f.hooks.admit;
    expect(f.read().entry?.updatedAt).toBe(10);
  }));

it("fences a commit whose settlement is lost and rehydrates its durable state without replay", () =>
  withActor(async (f) => {
    const initial = f.read();
    const command = patch(initial, 30);
    await f.prepare(command);
    f.hooks.withCommit = (commit) => {
      commit();
      throw new Error("native commit returned without managed settlement");
    };
    const unknown = f.mutate(command);
    expect(unknown).toMatchObject({ kind: "unknown", commandId: "activity-30" });
    expect(f.database.db.isOpen).toBe(false);
    expect(f.receipt()).toBeUndefined();
    delete f.hooks.withCommit;
    await f.reopenDatabase();
    const writesBeforeRead = f.hooks.transactions;
    const recovered = f.read();
    expect(recovered.entry?.updatedAt).toBe(30);
    expect(recovered.version.epoch).not.toBe(initial.version.epoch);
    expect(f.hooks.transactions).toBe(writesBeforeRead);
    expect(f.mutate(command)).toMatchObject({
      kind: "stale-version",
      postimage: recovered,
      error: { message: "Session actor version changed before command admission" },
    });
    expect(f.nativeEntry()?.updatedAt).toBe(30);
  }));

it("invalidates resident facts on native writes and keeps missing, replaced, and closed targets distinct", () =>
  withActor((f) => {
    const otherKey = "agent:main:other-native-writer";
    f.writeEntry({ sessionId: "other-session", updatedAt: 1 }, otherKey);
    const initial = f.read();
    using sibling = openNodeSqliteDatabase(f.database.path);
    withSqliteDatabaseWriteScope(sibling, [otherKey], () =>
      runSqliteImmediateTransactionSync(sibling, () => {
        sibling
          .prepare("UPDATE session_nodes SET updated_at = 2 WHERE session_key = ?")
          .run(otherKey);
      }),
    );
    expect(f.read()).toEqual(initial);
    f.database.db
      .prepare(
        "UPDATE session_nodes SET entry_json = json_set(entry_json, '$.label', ?) WHERE session_key = ?",
      )
      .run("native writer", f.target.sessionKey);
    const replaced = f.read();
    expect(replaced.entry?.label).toBe("native writer");
    expect(replaced.version.epoch).not.toBe(initial.version.epoch);
    expect(f.mutate(patch(initial, 40)).kind).toBe("stale-version");

    const missing = f.read({ ...f.target, sessionKey: "agent:main:absent" });
    expect(missing.entry).toBeUndefined();
    expectRollback(f.mutate(patch(missing, 40)), "Session actor requires an existing session");
    assert(f.target.database.kind === "file", "Expected durable target");
    const other = {
      ...f.target,
      database: { ...f.target.database, physicalIdentity: "different-file" },
    };
    expect(() => f.read(other)).toThrow("lost its physical database owner");
    f.closeActor();
    expect(() => f.read()).toThrow("lost its physical database owner");
  }));

it("evicts the least recently used settled actor and hydrates a new epoch after worker loss", () =>
  withActor((f) => {
    const initial = f.read();
    const inactive = Array.from({ length: 128 }, (_, index) => ({
      ...f.target,
      sessionKey: `agent:main:inactive-${index}`,
    }));
    const oldest = f.read(inactive[0]);
    for (const target of inactive.slice(1, 127)) {
      f.read(target);
    }
    expect(f.read().version).toEqual(initial.version);
    f.read(inactive[127]);
    expect(f.read().version).toEqual(initial.version);
    expect(f.read(inactive[0]).version.epoch).not.toBe(oldest.version.epoch);

    const beforeLoss = f.read();
    f.restartActor();
    f.hooks.admit = () => {
      throw new Error("old process run authority expired");
    };
    expect(() => f.read()).toThrow("old process run authority expired");
    delete f.hooks.admit;
    const rehydrated = f.read();
    expect(rehydrated.entry).toEqual(beforeLoss.entry);
    expect(rehydrated.version.epoch).not.toBe(beforeLoss.version.epoch);
  }));

it("adopts a run only under the exact lifecycle and current transaction and commit authority", () =>
  withActor(async (f) => {
    const initial = f.read();
    const command = {
      type: "session.actor.adoptRun",
      input: {
        ...commandInput(initial, "adopt-first", "adoption"),
        sessionId: f.scope.sessionId,
        expectedState: buildSessionTranscriptTurnExpectedState(initial.entry!),
        runId: "current-run",
        lifecycle: { abortedLastRun: false, startedAt: 2 },
      },
    } satisfies Mutation;
    await f.prepare(command);
    expect(f.mutate(command).kind).toBe("committed");
    const adopted = f.read();
    expect(adopted.entry).toMatchObject({
      activeWriterRunId: "current-run",
      abortedLastRun: false,
    });
    expectRollback(
      f.mutate({
        ...command,
        input: {
          ...command.input,
          expected: adopted.version,
          expectedState: { ...command.input.expectedState, abortedLastRun: true },
        },
      }),
      "Session actor lifecycle changed before its durable phase",
    );
    const live = f.read();
    revoke(f, "transaction", "placement expired at effect boundary");
    expectRollback(f.mutate(patch(live, 50)), "placement expired at effect boundary");
    delete f.hooks.admit;
    expect(f.nativeEntry()).toMatchObject({
      activeWriterRunId: "current-run",
      abortedLastRun: false,
    });
    expect(f.nativeEntry()?.updatedAt).not.toBe(50);
  }));

it.each([
  { phase: "acceptInput", initial: true, cold: false },
  { phase: "acceptInput", initial: false, cold: false },
  { phase: "adoptRun", initial: false, cold: false },
  { phase: "acceptInput", initial: false, cold: true },
] as const)(
  "commits $phase transcript custody and lifecycle together (initial=$initial, cold=$cold)",
  (mode) =>
    withActor(async (f) => {
      const target = mode.initial
        ? { ...f.target, sessionKey: "agent:main:first-input" }
        : f.target;
      if (mode.cold) {
        seedEntry(f, { status: "done" });
      }
      const before = mode.cold ? undefined : f.read(target);
      const sessionId = mode.initial ? "first-input" : f.scope.sessionId;
      const expectedState = buildSessionTranscriptTurnExpectedState(
        (mode.cold ? f.nativeEntry() : before?.entry) ?? { sessionId, updatedAt: 1 },
      );
      const lifecycle = { status: undefined, startedAt: 2 };
      const content = "accepted bytes ".repeat(256);
      const turn = {
        agentId: "main",
        sessionKey: target.sessionKey,
        options: {
          expectedSessionId: sessionId,
          ...(mode.initial ? { initialSessionEntry: { sessionId, updatedAt: 1 } } : {}),
          sessionFile: "synthetic.jsonl",
          messages: [
            {
              eventId: "accepted-message",
              message: { role: "user", content, idempotencyKey: "accepted-once" },
            },
          ],
        },
      };
      const input = {
        target,
        expected: before?.version,
        commandId: "accept-transcript",
        phaseId: "input",
        entryReference: before?.writeToken,
        expectedState,
        lifecycle,
        turn,
      };
      const command: Mutation =
        mode.phase === "acceptInput"
          ? { type: "session.actor.acceptInput", input }
          : { type: "session.actor.adoptRun", input: { ...input, sessionId } };
      const grants: unknown[] = [];
      f.hooks.admit = (stage, facts) => {
        if (stage === "commit" && isRecord(facts) && facts.final === true) {
          grants.push(facts.publication);
        }
      };
      await f.prepare(command);
      const committed = restoreSessionActorCommittedOutcome(
        expectCommitted(f.mutate(command)),
        before,
      );
      expect(grants).toMatchObject([{ kind: "session-turn" }]);
      expect(serialize(grants[0]).byteLength).toBeLessThan(1024);
      expect(committed.receipt.postimage).toEqual(f.read(target));
      expect(committed.receipt.postimage).toMatchObject({
        entry: { sessionId, startedAt: 2 },
        hasUnconsumedInputs: false,
      });
      expect(f.read(target)?.entry?.status).toBeUndefined();
      expect(
        readTranscriptEventRows(f.database, sessionId).map((row) => JSON.parse(row.eventJson)),
      ).toMatchObject([
        { type: "session", id: sessionId },
        {
          type: "message",
          id: "accepted-message",
          message: { content },
        },
      ]);
    }),
);

it.each([
  { stored: "current-generation", requested: null },
  { stored: undefined, requested: "old-generation" },
])("refuses raw appends across nullable lifecycle revisions: %j", ({ stored, requested }) =>
  withActor(async (f) => {
    seedEntry(f, { lifecycleRevision: stored });
    const before = f.read();
    const events = readTranscriptEventRows(f.database, f.scope.sessionId);
    const command: Mutation = {
      type: "session.actor.appendTranscriptEvent",
      input: {
        ...commandInput(before, "stale-model-change", "model"),
        sessionId: f.scope.sessionId,
        lifecycleRevision: requested,
        eventJson: JSON.stringify({
          type: "model_change",
          id: "stale-model",
          parentId: null,
          timestamp: "2026-01-01T00:00:00Z",
          provider: "synthetic",
          modelId: "test-model",
        }),
      },
    };
    await f.prepare(command);
    expectRollback(f.mutate(command), "Session actor transcript lifecycle changed before append");
    expect(f.receipt()).toBeUndefined();
    expect(f.nativeEntry()).toEqual(before.entry);
    expect(readTranscriptEventRows(f.database, f.scope.sessionId)).toEqual(events);
  }),
);

it("stages queued custody without rewriting the active session lifecycle", () =>
  withActor(async (f) => {
    const before = f.read();
    const pending = pendingInput(f, "queued-input", "queued", {
      runId: "queued-run",
      requestHash: "queued-request",
      lifecycleGeneration: "queued-generation",
    });
    expectCommitted(
      f.mutate({
        type: "session.actor.acceptInput",
        input: {
          ...commandInput(before, "stage-only", "input"),
          expectedState: buildSessionTranscriptTurnExpectedState(before.entry!),
          lifecycle: {},
          pending,
        },
      }),
    );
    expect(f.read().hasUnconsumedInputs).toBe(true);
    expect(f.nativeEntry()).toEqual(before.entry);
  }));
it("keeps evicted append receipts independent of unconsumed inputs and flips on the last one", () =>
  withActor(async (f) => {
    seedConversation(f, {}, userEvent("event-0", "question"));
    let count = 0;
    const appendEvicted = async () => {
      f.restartActor();
      const parentId = `event-${count++}`;
      const command: Mutation = {
        type: "session.actor.appendTranscriptEvent",
        input: {
          target: f.target,
          commandId: `append-${count}`,
          phaseId: "model",
          sessionId: f.scope.sessionId,
          lifecycleRevision: null,
          eventJson: JSON.stringify({
            type: "model_change",
            id: `event-${count}`,
            parentId,
            timestamp: "2026-01-01T00:00:02Z",
            provider: "synthetic",
            modelId: "test-model",
          }),
        },
      };
      await f.prepare(command);
      const { postimage } = expectCommitted(f.mutate(command)).receipt;
      return { bytes: serialize(postimage).byteLength, open: postimage.hasUnconsumedInputs };
    };
    const consume = (where: string) =>
      f.database.db.exec(
        `UPDATE session_pending_inputs SET consumed_event_id = 'event-0' WHERE ${where}`,
      );

    const empty = await appendEvicted();
    f.database.db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1800)
         INSERT INTO session_pending_inputs
           (input_id, session_key, session_id, idempotency_key, run_id, request_hash,
            message_json, lifecycle_generation, state, accepted_at)
         SELECT 'input-' || i, ?, ?, 'key-' || i, 'run-' || i, 'hash-' || i, '{}', 'generation',
           CASE WHEN i % 4 = 0 THEN 'queued' ELSE 'cancelled' END, i FROM n`,
      )
      .run(f.target.sessionKey, f.scope.sessionId);
    const full = await appendEvicted();
    expect(Math.abs(full.bytes - empty.bytes)).toBeLessThan(64);
    expect([empty.open, full.open]).toEqual([false, true]);

    consume("input_id <> 'input-1'");
    expect((await appendEvicted()).open).toBe(true);
    consume("input_id = 'input-1'");
    expect((await appendEvicted()).open).toBe(false);
  }));
it("rejects bookkeeping from a superseded writer without changing durable state", () =>
  withActor((f) => {
    const before = f.read();
    expect(
      f.mutate({
        type: "session.actor.completeTurn",
        input: {
          ...commandInput(before, "stale-bookkeeping", "terminal"),
          bookkeeping: {
            sessionId: f.scope.sessionId,
            lifecycleRevision: before.entry!.lifecycleRevision ?? null,
            writerRunId: "superseded",
            expectedState: buildSessionTranscriptTurnExpectedState(before.entry!),
          },
        },
      }),
    ).toMatchObject({ kind: "rolled-back", reason: "stale-state" });
    expect(f.nativeEntry()).toEqual(before.entry);
  }));

it.each(["assistant append", "empty append"] as const)(
  "commits terminal custody and guarded accounting atomically with %s",
  (mode) =>
    withActor(async (f) => {
      seedConversation(
        f,
        {
          activeWriterRunId: "terminal-run",
          modelProvider: "openai",
          model: "fixture-before",
        },
        userEvent("turn-input", "question"),
      );
      const initial = f.read();
      const originalEvents = readTranscriptEventRows(f.database, f.scope.sessionId);
      const pending: SessionActorPendingFinalDelivery = {
        kind: "replayable",
        text: "final response",
        createdAt: 50,
        intentId: "terminal-intent",
        deliveries: [{ id: "terminal-payload", state: "prepared" }],
      };
      const lifecycle = { status: "done", endedAt: 50 } as const;
      const messages = [
        {
          eventId: "terminal-answer",
          message: {
            role: "assistant",
            content: "final response",
            idempotencyKey: "terminal-answer",
          },
        },
      ];
      const complete = (
        writerRunId = "terminal-run",
      ): Extract<Mutation, { type: "session.actor.completeTurn" }> => ({
        type: "session.actor.completeTurn",
        input: {
          ...commandInput(initial, "complete-fixture-before", "terminal"),
          pendingFinalDelivery: pending,
          turn: {
            agentId: "main",
            sessionKey: f.target.sessionKey,
            options: {
              expectedSessionId: f.scope.sessionId,
              expectedWriterRunId: writerRunId,
              expectedSessionState: buildSessionTranscriptTurnExpectedState(initial.entry!),
              sessionLifecyclePatch: lifecycle,
              sessionFile: "synthetic.jsonl",
              messages: mode === "assistant append" ? messages : [],
            },
          },
          reducers: [
            { kind: "activity", updatedAt: 60 },
            {
              kind: "live-model",
              expected: { modelProvider: "openai", model: "fixture-before" },
              next: { modelProvider: "openai", model: "fixture-after" },
            },
            { kind: "group-intro", needsSystemIntro: false },
          ],
        },
      });
      expect(f.mutate(complete("superseded-run"))).toMatchObject({
        kind: "rolled-back",
        reason: "stale-state",
      });
      expect(f.receipt()).toBeUndefined();
      expect(f.nativeEntry()).toEqual(initial.entry);
      expect(readTranscriptEventRows(f.database, f.scope.sessionId)).toEqual(originalEvents);

      const committed = (() => {
        using clock = vi.spyOn(Date, "now");
        clock.mockReturnValue(55);
        return expectCommitted(f.mutate(complete()));
      })();
      const appended = committed.receipt.transcript.appendedMessages;
      if (mode === "assistant append") {
        expect(appended).toMatchObject([
          { appended: true, messageId: "terminal-answer", effectiveParentId: "turn-input" },
        ]);
      } else {
        expect(appended).toEqual([]);
        expect(committed.receipt.transcript.after).toEqual(initial.transcript.version);
      }
      f.restartActor();
      const rehydrated = f.read();
      expect(rehydrated.entry).toMatchObject({
        ...lifecycle,
        updatedAt: 60,
        model: "fixture-after",
        groupActivationNeedsSystemIntro: false,
      });
      expect(rehydrated.entry?.pendingFinalDelivery).toEqual(pending);
      expect(rehydrated.transcript.version).toEqual(committed.receipt.transcript.after);
      expect(readTranscriptEventRows(f.database, f.scope.sessionId)).toHaveLength(
        originalEvents.length + (mode === "assistant append" ? 1 : 0),
      );
      const mismatch = f.mutate({
        type: "session.actor.patch",
        input: {
          ...commandInput(rehydrated, "superseded-model-selection", "terminal"),
          reducers: [
            {
              kind: "live-model",
              expected: { modelProvider: "openai", model: "fixture-before" },
              next: { modelProvider: "openai", model: "must-not-replace-current-selection" },
              clearPending: true,
            },
          ],
        },
      });
      expectCommitted(mismatch);
      expect(f.nativeEntry()?.model).toBe("fixture-after");
    }),
);

it("publishes actual pending-final state and evidence only after live commit authority", () =>
  withActor((f) => {
    seedEntry(f, {
      abortedLastRun: true,
      pendingFinalDelivery: {
        kind: "replayable",
        text: "answer",
        createdAt: 10,
        intentId: "intent",
        context: { channel: "telegram", to: "chat" },
        deliveries: [{ id: "payload", state: "queued" }],
      },
    });
    const initial = f.read();
    const command = {
      type: "session.actor.deliverySettled",
      input: {
        ...commandInput(initial, "settle", "delivery"),
        settlement: {
          sessionId: f.scope.sessionId,
          intentId: "intent",
          deliveryId: "payload",
          state: "delivered",
        },
        evidence: {
          result: { channel: "telegram", target: { id: "chat" }, platformMessageId: "message" },
        },
      },
    } satisfies Mutation;
    revoke(f, "commit", "harness claim revoked");
    expect(f.mutate(command)).toMatchObject({ kind: "rolled-back" });
    expect(f.nativeEntry()).toEqual(initial.entry);
    delete f.hooks.admit;
    const committed = expectCommitted(
      f.mutate({ ...command, input: { ...command.input, expected: f.read().version } }),
      { value: { state: "delivered" } },
    );
    expect(committed.receipt.postimage.entry?.pendingFinalDelivery?.deliveries).toEqual([
      {
        id: "payload",
        state: "delivered",
        receipt: { platformMessageId: "message", resultCount: 1 },
      },
    ]);
    expectCommitted(
      f.mutate({
        ...command,
        input: {
          ...command.input,
          expected: f.read().version,
          commandId: "replay",
          evidence: undefined,
        },
      }),
      { value: { state: "delivered" } },
    );
  }));
