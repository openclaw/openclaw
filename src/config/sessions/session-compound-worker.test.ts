import { afterEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../../test/helpers/promise.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { useSqliteWorkerFault } from "../../../test/helpers/sqlite-worker-fault.js";
import * as admission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { onSessionIdentityMutation } from "../../sessions/session-lifecycle-events.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import {
  stageSessionPendingInput,
  withSessionPendingInputPersistence,
} from "./session-accessor.pending-inputs.js";
import { replaceSessionEntry, replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import { resetSessionEntryLifecycle } from "./session-accessor.sqlite-lifecycle.js";
import { readCommittedTranscriptMessageSequence } from "./session-accessor.sqlite-transcript-sequences.js";
import { appendExpectedSessionTranscriptTurn } from "./session-accessor.sqlite-transcript-turn.js";
import type { SessionTranscriptTurnPersistOptions } from "./session-accessor.types.js";
import { createSessionCompoundWorkerFixture as baseFixture } from "./session-compound-worker.test-support.js";
import { SqliteSessionMutationConflictError } from "./session-mutation-conflict-error.js";
import { SessionPendingInputCustodyError } from "./session-pending-input-custody-error.js";
import { createUserPendingInput } from "./session-pending-input.test-support.js";
import * as transcriptReconcile from "./session-transcript-reconcile.js";

vi.mock("./session-accessor.sqlite-maintenance-kick.js", () => ({
  kickSessionEntryMaintenanceAfterWrite() {},
}));
vi.mock("./session-history-eviction.js", () => ({ kickSessionHistoryDiskBudgetMaintenance() {} }));

const delivery = vi.hoisted(() => ({
  afterCommit: undefined as ((type: string) => void) | undefined,
}));
vi.mock("../../state/openclaw-agent-execution.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/openclaw-agent-execution.js")>();
  const { decorateSessionExecutionCaptures } =
    await import("./session-execution-delivery.test-support.js");
  return {
    ...actual,
    ...decorateSessionExecutionCaptures(actual, (worker) => ({
      execute: async (command, commandOptions) => {
        const result = await worker.execute(command, commandOptions);
        delivery.afterCommit?.(command.type);
        return result;
      },
    })),
  };
});

function fixture() {
  setRuntimeConfigSnapshot({});
  const f = baseFixture();
  return {
    ...f,
    append: (options: SessionTranscriptTurnPersistOptions) =>
      appendExpectedSessionTranscriptTurn(f.scope, {
        expectedSessionId: f.scope.sessionId,
        sessionFile: "synthetic-session.jsonl",
        ...options,
      }),
    reset: (
      options: Omit<Parameters<typeof resetSessionEntryLifecycle>[0], "target" | "storePath">,
    ) =>
      resetSessionEntryLifecycle({
        ...f.scope,
        target: f.target,
        resetBoundary: { context: "clear", reason: "new", cwd: "/synthetic/workspace" },
        ...options,
      }),
  };
}

function withFixture(run: (f: ReturnType<typeof fixture>) => Promise<void>) {
  return withOpenClawTestState({ scenario: "minimal" }, () => run(fixture()));
}

const resetFault = useSqliteWorkerFault([
  {
    name: "reject_reset_reactions",
    match: /^delete from session_reactions /,
    sql: `CREATE TEMP TRIGGER reject_reset_reactions BEFORE DELETE ON main.session_reactions
      BEGIN SELECT RAISE(ABORT, 'synthetic reset collaboration refusal'); END;`,
  },
]);

afterEach(() => {
  delivery.afterCommit = undefined;
  vi.restoreAllMocks();
});

it.each(["turn", "reset"] as const)(
  "publishes an acknowledged %s exactly once after a lost worker reply",
  async (operation) => {
    await withFixture(async (f) => {
      const committed = vi.fn();
      const lostReply = vi.fn();
      delivery.afterCommit = (type) => {
        if (type === (operation === "turn" ? "session.turn.commit" : "session.lifecycle.reset")) {
          lostReply();
          throw new Error("worker reply lost after COMMIT");
        }
      };
      if (operation === "turn") {
        const result = await f.append({
          messages: [
            { eventId: "acknowledged-turn", message: { role: "user", content: "committed" } },
          ],
          onMessageCommitted: committed,
        });
        expect(result.appendedMessages).toMatchObject([
          { messageId: "acknowledged-turn", appended: true },
        ]);
        expect(f.events().filter((event) => event.id === "acknowledged-turn")).toHaveLength(1);
      } else {
        const buildNextEntry = vi.fn(() => ({ sessionId: "acknowledged-reset", updatedAt: 2 }));
        const result = await f.reset({
          buildNextEntry,
          afterEntryMutation: committed,
        });
        expect(result.nextEntry.sessionId).toBe("acknowledged-reset");
        expect(f.read()?.sessionId).toBe("acknowledged-reset");
        expect(f.events().filter((event) => event.type === "reset")).toHaveLength(1);
        expect(buildNextEntry).toHaveBeenCalledOnce();
      }
      expect(lostReply).toHaveBeenCalledOnce();
      expect(committed).toHaveBeenCalledOnce();
    });
  },
);

it("rolls back the turn and its pending-input custody after an idempotency conflict", async () => {
  await withFixture(async (f) => {
    const committed = vi.fn();
    const before = f.read();
    const pending = await stageSessionPendingInput(f.scope, {
      runId: "rollback-turn",
      message: { role: "user", content: "first", timestamp: 1, idempotencyKey: "rollback:user" },
      assertCurrent() {},
    });
    expect(pending).toBeDefined();
    try {
      await expect(
        pending!.run(() =>
          f.append({
            messages: [
              { message: pending!.message },
              {
                message: {
                  role: "assistant",
                  content: "conflicting second append",
                  idempotencyKey: "rollback:user",
                },
              },
            ],
            onMessageCommitted: committed,
          }),
        ),
      ).rejects.toThrow("conflicts with the admitted message");
      expect(pending!.state).toBe("queued");
      expect(committed).not.toHaveBeenCalled();
      expect(f.read()).toEqual(before);
      expect(f.events()).toEqual([]);
    } finally {
      pending!.finish("interrupted", "failed");
    }
  });
});

it.each([
  { operation: "turn", stage: "commit" },
  { operation: "reset", stage: "transaction" },
  { operation: "reset", stage: "commit" },
] as const)(
  "refuses revoked authority at the $operation $stage grant",
  async ({ operation, stage }) => {
    await withFixture(async (f) => {
      const before = f.read();
      let current = true;
      let resetPrepared = false;
      const refusal = new Error("compound authority revoked");
      const assertCurrent = () => {
        if (!current) {
          throw refusal;
        }
      };
      const pending =
        operation === "turn"
          ? await stageSessionPendingInput(f.scope, {
              runId: "revoked-turn",
              message: {
                role: "user",
                content: "must remain queued",
                timestamp: 1,
                idempotencyKey: "revoked:user",
              },
              assertCurrent,
            })
          : undefined;
      if (operation === "turn") {
        expect(pending).toBeDefined();
      }
      let finalGrant = false;
      probe.admission(admission, (request, grant, callback) => {
        if (request.stage === stage && (operation === "turn" || resetPrepared)) {
          finalGrant = true;
          if (pending) {
            expect(pending.state).toBe("queued");
          }
          current = false;
        }
        callback(request, grant);
      });
      const committed = vi.fn();
      try {
        const work =
          operation === "turn"
            ? pending!.run(() =>
                f.append({
                  messages: [{ message: pending!.message }],
                  onMessageCommitted: committed,
                }),
              )
            : f.reset({
                commitGuard: assertCurrent,
                buildNextEntry() {
                  resetPrepared = true;
                  return { sessionId: "revoked-reset", updatedAt: 2 };
                },
                afterEntryMutation: committed,
              });
        await expect(work).rejects.toBe(refusal);
        expect(finalGrant).toBe(true);
        expect(committed).not.toHaveBeenCalled();
        if (pending) {
          expect(pending.state).toBe("queued");
        }
        expect(f.read()).toEqual(before);
        expect(f.events()).toEqual([]);
      } finally {
        pending?.finish("interrupted", "failed");
      }
    });
  },
);

it.for(["turn", "reset"] as const)(
  "joins a turn completion and concurrent %s in physical FIFO order",
  async (operation, { signal }) => {
    await withFixture(async (f) => {
      const entered = createDeferredCore();
      const release = createDeferredCore();
      const order: string[] = [];
      const stopIdentity = onSessionIdentityMutation((change) => {
        if (change.kind === "reset" && change.current.sessionId === "fifo-reset") {
          order.push("reset:identity");
        }
      });
      const first = f.append({
        messages: [{ eventId: "first-turn", message: { role: "user", content: "first" } }],
        onMessageCommitted(_message, accept) {
          order.push("turn:callback");
          accept(async () => {
            entered.resolve();
            await release.promise;
            order.push("turn:completion");
          });
        },
      });
      let second: Promise<unknown> | undefined;
      try {
        await withinTest(
          awaitGateBeforeSettlement(entered.promise, first, "turn skipped completion"),
          signal,
        );
        second =
          operation === "turn"
            ? f.append({
                messages: [
                  {
                    eventId: "second-turn",
                    message: { role: "user", content: "second" },
                    shouldAppend() {
                      order.push("second:prepare");
                      return true;
                    },
                  },
                ],
                onMessageCommitted() {
                  order.push("second:callback");
                },
              })
            : f.reset({
                resetBoundary: {
                  context: "preserve-tail",
                  reason: "reset",
                  cwd: "/synthetic/workspace",
                },
                buildNextEntry({ currentEntry }) {
                  order.push(`reset:build:${currentEntry?.sessionId}`);
                  return { sessionId: "fifo-reset", updatedAt: 2 };
                },
                afterEntryMutation() {
                  order.push("reset:after");
                },
              });
        expect(order).toEqual(["turn:callback"]);
        release.resolve();
        await withinTest(Promise.all([first, second]), signal);
        expect(order).toEqual(
          operation === "turn"
            ? ["turn:callback", "turn:completion", "second:prepare", "second:callback"]
            : [
                "turn:callback",
                "turn:completion",
                "reset:build:original",
                "reset:identity",
                "reset:after",
              ],
        );
        expect(f.events()).toContainEqual(
          expect.objectContaining(
            operation === "turn"
              ? { type: "message", id: "second-turn", parentId: "first-turn" }
              : { type: "reset", parentId: "first-turn" },
          ),
        );
      } finally {
        release.resolve();
        await Promise.allSettled([first, second]);
        stopIdentity();
      }
    });
  },
);

it("reconciles a dirty reset transcript through the host owner after commit", async () => {
  await withFixture(async (f) => {
    await f.append({
      messages: [
        { eventId: "dirty-reset-seed", message: { role: "user", content: "Retained history" } },
      ],
    });
    f.database.db
      .prepare("UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = ?")
      .run(f.scope.sessionId);
    const projection = () =>
      f.database.db
        .prepare(
          "SELECT needs_rebuild, indexed_seq, leaf_event_id FROM session_transcript_index_state WHERE session_id = ?",
        )
        .get(f.scope.sessionId);
    expect(projection()).toMatchObject({ needs_rebuild: 1 });
    const reconcile = vi.spyOn(transcriptReconcile, "startSessionTranscriptIndexReconcile");
    const databaseOptions = { agentId: f.scope.agentId, path: f.database.path };
    try {
      await f.reset({
        resetBoundary: {
          context: "clear",
          reason: "new",
          cwd: "/synthetic/workspace",
          boundaryId: "dirty-reset-boundary",
        },
        buildNextEntry: () => ({ sessionId: "dirty-reset-successor", updatedAt: 2 }),
      });
      expect(reconcile).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          ...databaseOptions,
          preferredSessionId: "original",
        }),
      );
    } finally {
      await transcriptReconcile.waitForSessionTranscriptIndexReconcile(databaseOptions);
    }
    expect(projection()).toEqual({
      needs_rebuild: 0,
      indexed_seq: 2,
      leaf_event_id: "dirty-reset-boundary",
    });
    expect(f.read()?.sessionId).toBe("dirty-reset-successor");
  });
});

it.for([false, true])(
  "preserves reset conflict identity and does not overwrite a concurrent entry (boundary=%s)",
  async (withBoundary) => {
    await withFixture(async (f) => {
      const concurrent = { sessionId: "original", updatedAt: 2, label: "concurrent writer" };
      const replaceAfterSelection = vi.fn(() => replaceSessionEntrySync(f.scope, concurrent));
      delivery.afterCommit = (type) => {
        if (type === "session.entry.patch.prepare") {
          replaceAfterSelection();
        }
      };
      const buildNextEntry = vi.fn<
        Parameters<typeof resetSessionEntryLifecycle>[0]["buildNextEntry"]
      >(({ currentEntry }) => {
        expect(currentEntry?.label).toBe("initial");
        return { sessionId: "rejected-reset", updatedAt: 3 };
      });
      const committed = vi.fn();
      const work = f.reset({
        resetBoundary: withBoundary
          ? {
              context: "clear",
              reason: "new",
              cwd: "/synthetic/workspace",
            }
          : undefined,
        buildNextEntry,
        afterEntryMutation: committed,
      });
      await expect(work).rejects.toBeInstanceOf(SqliteSessionMutationConflictError);
      await expect(work).rejects.toMatchObject({ operationLabel: "reset" });
      expect(replaceAfterSelection).toHaveBeenCalledOnce();
      expect(buildNextEntry).toHaveBeenCalledOnce();
      expect(committed).not.toHaveBeenCalled();
      expect(f.read()).toMatchObject(concurrent);
      expect(f.events()).toEqual([]);
    });
  },
);

it("rolls collaboration cleanup back with a refused reset and clears only the committed target", async () => {
  await withFixture(async (f) => {
    const siblingKey = "agent:main:compound-sibling";
    await replaceSessionEntry(
      { ...f.scope, sessionKey: siblingKey },
      { sessionId: "sibling", updatedAt: 1 },
    );
    for (const key of [f.scope.sessionKey, siblingKey]) {
      f.database.db
        .prepare(
          "INSERT INTO session_members (session_key, identity_id, added_by, added_at) VALUES (?, ?, ?, ?)",
        )
        .run(key, "synthetic-member", "synthetic-owner", 1);
      f.database.db
        .prepare(
          "INSERT INTO session_suggestions (id, session_key, author_id, text, created_at, state) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(`suggestion:${key}`, key, "synthetic-member", "Synthetic suggestion", 1, "pending");
      f.database.db
        .prepare(
          "INSERT INTO session_reactions (session_key, session_id, message_id, emoji, identity_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          key,
          key === siblingKey ? "sibling" : "original",
          "synthetic-message",
          "👍",
          "synthetic-member",
          1,
        );
    }
    const collaboration = (key: string) =>
      ["session_members", "session_suggestions", "session_reactions"].map((table) =>
        f.database.db.prepare(`SELECT * FROM ${table} WHERE session_key = ?`).all(key),
      );
    const before = collaboration(f.scope.sessionKey);
    const siblingBefore = collaboration(siblingKey);
    const entryBefore = f.read();
    const committed = vi.fn();
    const reset = () =>
      f.reset({
        buildNextEntry: () => ({ sessionId: "collaboration-reset", updatedAt: 2 }),
        afterEntryMutation: committed,
      });
    resetFault.enable();
    try {
      await expect(reset()).rejects.toThrow("synthetic reset collaboration refusal");
      expect(collaboration(f.scope.sessionKey)).toEqual(before);
      expect(collaboration(siblingKey)).toEqual(siblingBefore);
      expect(f.read()).toEqual(entryBefore);
      expect(f.events()).toEqual([]);
      expect(committed).not.toHaveBeenCalled();
    } finally {
      resetFault.disable();
    }
    await reset();
    expect(collaboration(f.scope.sessionKey)).toEqual([[], [], []]);
    expect(collaboration(siblingKey)).toEqual(siblingBefore);
    expect(f.read()?.sessionId).toBe("collaboration-reset");
    expect(f.events().filter((event) => event.type === "reset")).toHaveLength(1);
    expect(committed).toHaveBeenCalledOnce();
  });
});

it("preserves worker custody refusal identity so callers cannot fall back to another dispatch", async () => {
  await withFixture(async (f) => {
    const message = {
      role: "user" as const,
      content: "owned input",
      timestamp: 1,
      idempotencyKey: "owned-input",
    };
    const pending = await stageSessionPendingInput(f.scope, {
      runId: "custody-refusal",
      message,
      assertCurrent() {},
    });
    expect(pending).toBeDefined();
    try {
      await expect(
        f.append({
          messages: [{ message }],
        }),
      ).rejects.toBeInstanceOf(SessionPendingInputCustodyError);
      expect(pending!.state).toBe("queued");
      expect(f.events()).toEqual([]);
    } finally {
      pending!.finish("interrupted", "failed");
    }
  });
});

it("commits a pending-input turn with zero host SQL", async () => {
  await withFixture(async (f) => {
    const pending = await stageSessionPendingInput(
      f.scope,
      createUserPendingInput("compound-turn", "synthetic input", "compound:user"),
    );
    expect(pending).toBeDefined();
    const grantStates: string[] = [];
    const observedCustody: string[] = [];
    const stopRows = sessionChanges.subscribe((change) => {
      if ("sessionKey" in change && change.sessionKey === f.scope.sessionKey) {
        observedCustody.push(pending!.state);
      }
    });
    probe.admission(admission, (request, grant, callback) => {
      if (request.stage === "commit") {
        grantStates.push(pending!.state);
      }
      callback(request, grant);
    });
    const committed = vi.fn<NonNullable<SessionTranscriptTurnPersistOptions["onMessageCommitted"]>>(
      (message) => {
        expect(pending!.state).toBe("consumed");
        expect(readCommittedTranscriptMessageSequence(message)).toBe(1);
      },
    );
    const turnRequests: string[] = [];
    delivery.afterCommit = (type) => {
      if (type.startsWith("session.turn.")) {
        turnRequests.push(type);
      }
    };
    const sql = observeHostDataSql();
    try {
      const turn = await pending!.run(() =>
        f.append({
          touchSessionEntry: true,
          messages: [{ message: pending!.message }],
          onMessageCommitted: committed,
        }),
      );
      expect(turn.appendedMessages).toHaveLength(1);
      expect(readCommittedTranscriptMessageSequence(turn.appendedMessages[0]!)).toBe(1);
      expect(pending!.state).toBe("consumed");
      expect(sql.queries, `T1 host SQL observations: ${sql.queries.length}`).toEqual([]);
      expect(grantStates.length).toBeGreaterThan(0);
      expect(new Set(grantStates)).toEqual(new Set(["queued"]));
      expect(committed).toHaveBeenCalledOnce();
      expect(observedCustody.length).toBeGreaterThan(0);
      expect(new Set(observedCustody)).toEqual(new Set(["consumed"]));
      expect(turnRequests.length, "pending-input promotion request budget").toBeLessThanOrEqual(2);
    } finally {
      sql.restore();
      stopRows();
      pending!.finish("interrupted", "failed");
    }
    expect(f.read()?.sessionId).toBe("original");
    expect(f.events()).toContainEqual(
      expect.objectContaining({ type: "message", id: pending!.inputId }),
    );
  });
});

it("evaluates the latest-assistant predicate against earlier writes in the same turn", async () => {
  await withFixture(async (f) => {
    const message = {
      role: "assistant",
      content: [{ type: "text", text: "already appended" }],
      stopReason: "stop",
      __openclaw: { runId: "same-run" },
    };
    const committed = vi.fn();
    const turnRequests: string[] = [];
    delivery.afterCommit = (type) => {
      if (type.startsWith("session.turn.")) {
        turnRequests.push(type);
      }
    };
    const sql = observeHostDataSql();
    try {
      const result = await f.append({
        messages: [
          { eventId: "first-assistant", message },
          {
            eventId: "duplicate-assistant",
            message,
            predicate: {
              kind: "latest-assistant-differs",
              runId: "same-run",
              text: "already appended",
            },
          },
        ],
        onMessageCommitted: committed,
      });
      expect(result.appendedMessages).toMatchObject([{ messageId: "first-assistant" }]);
      expect(committed).toHaveBeenCalledOnce();
      expect(sql.queries).toEqual([]);
      expect(turnRequests.length, "fixed transcript append request budget").toBeLessThanOrEqual(1);
    } finally {
      sql.restore();
    }
    expect(f.events().filter((event) => event.type === "message")).toMatchObject([
      { id: "first-assistant", message },
    ]);
    const prepare = vi.fn(() => undefined);
    const dependent = await f.append({
      messages: [
        {
          message: { ...message, idempotencyKey: "dependent" },
          predicate: {
            kind: "latest-assistant-differs",
            runId: "same-run",
            text: "already appended",
          },
        },
        {
          message: { ...message, idempotencyKey: "dependent" },
          workerPreparation: { prepareMessageAfterIdempotencyCheck: prepare },
        },
      ],
    });
    expect(prepare).toHaveBeenCalledOnce();
    expect(dependent.appendedMessages).toEqual([]);
    expect(f.events().filter((event) => event.type === "message")).toHaveLength(1);
  });
});

it("replays an exactly consumed input after its live custody has finished", async () => {
  await withFixture(async (f) => {
    const pending = await stageSessionPendingInput(
      f.scope,
      createUserPendingInput("finished-turn", "committed input", "finished:user"),
    );
    expect(pending).toBeDefined();
    const append = (message: unknown) =>
      f.append({
        messages: [{ message }],
      });
    try {
      await pending!.run(() => append(pending!.message));
      expect(pending!.state).toBe("consumed");
      pending!.finish("cancelled", "failed");
      const result = await withSessionPendingInputPersistence(pending!, () =>
        append(pending!.message),
      );
      expect(result.appendedMessages).toMatchObject([
        { appended: false, messageId: pending!.inputId },
      ]);
      const replay = await withSessionPendingInputPersistence(pending!, () =>
        append({ ...pending!.message, content: "different input" }),
      );
      expect(replay.appendedMessages[0]?.message).toEqual(pending!.message);
      expect(f.events().filter((event) => event.type === "message")).toMatchObject([
        { id: pending!.inputId, message: pending!.message },
      ]);
    } finally {
      pending!.finish("cancelled", "failed");
    }
  });
});
