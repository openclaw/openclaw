import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { StatementSync } from "node:sqlite";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  observeSqliteReadSql,
  trackSqliteStatementExecutions,
} from "../../../test/helpers/sqlite-statement-execution-counter.js";
import {
  appendTranscriptMessage,
  resolveSessionTranscriptDatabasePath,
  upsertSessionEntryCore,
  waitForSessionTranscriptProjection,
} from "../../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import type { TranscriptTurnAdmission } from "../../config/sessions/transcript-entry-anchor.js";
import { withSessionTranscriptWriteAssertion } from "../../config/sessions/transcript-write-context.js";
import type { ContextEngine, ContextEngineSessionTarget } from "../../context-engine/types.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import {
  readSqliteDatabaseScopedWriteToken,
  readSqliteDatabaseWriteRevision,
  sqliteSessionIdWriteScope,
} from "../../infra/sqlite-database-admission.js";
import { admitSqliteSchema } from "../../infra/sqlite-schema-facts.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { runOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import {
  completedTurnMessageAnchor,
  captureCompletedTurnMessageAnchor,
  sessionManagerReadMessageAnchor,
} from "../sessions/session-manager-message-anchor.js";
import { SessionManager } from "../sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../test-helpers/agent-message-fixtures.js";
import {
  drainPendingContextEngineTurnsBeforeRun,
  finalizeAcceptedContextEngineTurn,
  type ContextEngineTurnAttemptFacts,
} from "./context-engine-turn-attempt.js";
import { openContextEngineTurnOutboxWorkerStore } from "./context-engine-turn-outbox-store.js";
import {
  drainContextEngineTurnOutbox,
  isRetryableContextEngineTurnReadFailure,
} from "./context-engine-turn-outbox.js";
import {
  acceptContextEngineTurnIntent,
  enqueueContextEngineTurnCommit,
  enqueueContextEngineTurnIntent,
  recoverContextEngineTurnOutbox,
} from "./context-engine-turn-outbox.kernel.worker.js";
import { bindSqliteWorkerBackend } from "./context-engine-turn-outbox.worker.js";
import {
  appendTurnMessage,
  createCommitTurn,
  createTurnBoundary,
  createTurnEngine as createEngine,
  createTurnLease as createLease,
  createTurnTarget,
  finalizeTurn,
} from "./context-engine-turn.test-support.js";

const tempDirs = useSessionStoreTempDirs(afterEach, "openclaw-context-outbox-");
const runtimeContext = {
  provider: "anthropic",
  modelId: "claude-sonnet-4-6",
  tokenBudget: 180_000,
  modelContextWindow: 200_000,
  promptCache: { lastCallUsage: { input: 1_200, cacheRead: 150_000, total: 151_200 } },
};
type TurnPayload = Parameters<typeof enqueueContextEngineTurnCommit>[0]["payload"];

function createPayload(
  databasePath: string,
  advancementKey: string,
  sessionId = "session-a",
  sequence = 1,
): TurnPayload {
  return {
    boundary: createTurnBoundary(databasePath, advancementKey, sessionId, sequence),
    messages: [],
  };
}

function createDatabase() {
  return openOpenClawAgentDatabase({
    agentId: "main",
    env: { OPENCLAW_STATE_DIR: tempDirs.make() },
  });
}

function outboxFixture(commitTurn: NonNullable<ContextEngine["commitTurn"]>, durable = true) {
  const database = createDatabase();
  const engine = createEngine(commitTurn, durable);
  const lease = createLease(engine);
  const warn = vi.fn();
  const store = openContextEngineTurnOutboxWorkerStore({
    agentId: database.agentId,
    path: database.path,
  });
  const enqueue = (key: string, sessionId = "session-a", sequence = 1) => {
    const payload = createPayload(database.path, key, sessionId, sequence);
    enqueueContextEngineTurnCommit({ database, engineId: "test", payload });
    return payload;
  };
  return {
    database,
    lease,
    warn,
    enqueue,
    drain: (options: Partial<Parameters<typeof drainContextEngineTurnOutbox>[0]> = {}) =>
      drainContextEngineTurnOutbox({ store, engine, engineId: "test", warn, ...options }),
  };
}

function runtimeRecorder(content = "current", timestamp = 1_000) {
  const currentMessage = { role: "user" as const, content, timestamp };
  const recorder = createUserTurnTranscriptRecorder({
    message: currentMessage,
    target: async () => undefined,
  });
  return { currentMessage, recorder };
}

async function prepareRuntimeAdmission(target: ContextEngineSessionTarget) {
  const runtime = runtimeRecorder();
  const lease = createLease(createEngine(createCommitTurn()));
  await drainPendingContextEngineTurnsBeforeRun({
    admission: undefined,
    lease,
    recorder: runtime.recorder,
    sessionTarget: target,
  });
  return { ...runtime, lease };
}

function readRow(database: ReturnType<typeof createDatabase>, key: string, columns: string) {
  return database.db
    .prepare(`SELECT ${columns} FROM context_engine_turn_outbox WHERE advancement_key = ?`)
    .get(key);
}

function readPayload(database: ReturnType<typeof createDatabase>, key: string): unknown {
  const row = readRow(database, key, "payload_json") as { payload_json: string } | undefined;
  return JSON.parse(row?.payload_json ?? "{}");
}

async function createTranscript(sessionId: string, content = "current") {
  const stateDir = tempDirs.make();
  const target = createTurnTarget(path.join(stateDir, "sessions.json"), sessionId);
  await upsertSessionEntryCore(target, { sessionId, updatedAt: 1 });
  const current = await appendTranscriptMessage(target, {
    message: { role: "user", content },
    now: 1_000,
  });
  assert(current?.anchor, "expected admitted transcript entry");
  const admission = {
    ...current.anchor,
    logicalTurnId: `${sessionId}-logical-turn`,
    role: "user" as const,
  } satisfies TranscriptTurnAdmission;
  const database = openOpenClawAgentDatabase({ agentId: "main", path: admission.storePath });
  return { stateDir, target, current, anchor: current.anchor, admission, database };
}

describe("context-engine turn outbox", () => {
  it.each(["unchanged", "rewrite", "branch", "reset"] as const)(
    "validates the committed terminal receipt at consumption after %s",
    async (change) => {
      const { target, admission } = await createTranscript(`terminal-receipt-${change}`);
      const manager = await SessionManager.openAsync(target);
      const message = makeAgentAssistantMessage({
        content: [{ type: "text", text: "committed reply" }],
      });
      const appended = await manager.appendMessageWithTranscriptAnchorAsync(message);
      const completed = captureCompletedTurnMessageAnchor(manager, appended.entryId);
      const terminal = completed?.anchor;
      await manager.appendCustomEntryAsync("openclaw.cache-ttl", { timestamp: 1 });
      expect(manager[sessionManagerReadMessageAnchor](appended.entryId)).toEqual(terminal);

      if (change === "rewrite") {
        await replaceTranscriptEvents(
          target,
          manager.getPersistedEntries().map((entry) =>
            asOptionalRecord(entry)?.id === appended.entryId
              ? Object.assign({}, entry, {
                  message: { ...message, content: [{ type: "text", text: "rewritten" }] },
                })
              : entry,
          ),
        );
        await manager.reloadPersistedTranscriptAsync();
        expect(manager[sessionManagerReadMessageAnchor](appended.entryId)).toBeUndefined();
      } else if (change === "branch") {
        await manager.appendLeafControlAsync({
          targetId: admission.entryId,
          appendParentId: admission.entryId,
        });
        await waitForSessionTranscriptProjection(target);
      } else if (change === "reset") {
        await manager.appendResetBoundaryAsync("reset");
        await manager.appendMessageAsync({ role: "user", content: "next turn", timestamp: 2 });
        await manager.appendMessageAsync(
          makeAgentAssistantMessage({ content: [{ type: "text", text: "next reply" }] }),
        );
        expect(manager[sessionManagerReadMessageAnchor](appended.entryId)).toBeUndefined();
      }

      const commitTurn = createCommitTurn();
      const lease = createLease(createEngine(commitTurn));
      const record = vi.fn<(facts: ContextEngineTurnAttemptFacts) => void>();
      const finalize = (receipt = completed) =>
        finalizeTurn({
          contextEngine: lease.engine,
          sessionIdUsed: target.sessionId,
          sessionKey: target.sessionKey,
          sessionFile: target.storePath,
          runtimeContext: { promptCache: runtimeContext.promptCache },
          turnCandidate: {
            admission,
            terminalEntryId: appended.entryId,
            [completedTurnMessageAnchor]: receipt,
            record,
          },
        });
      await finalize();
      expect(record).toHaveBeenCalledOnce();
      const facts = record.mock.calls[0]![0];
      expect(facts.boundary.terminal).toEqual(terminal);
      const warn = vi.fn();
      await finalizeAcceptedContextEngineTurn({ facts, lease, warn });
      if (change === "unchanged" || change === "reset") {
        expect(commitTurn).toHaveBeenCalledOnce();
        expect(commitTurn.mock.calls[0]![0].messages).toEqual([
          { role: "user", content: "current" },
          message,
        ]);
        const { promptCache } = runtimeContext;
        expect(commitTurn.mock.calls[0]![0].runtimeContext).toMatchObject({ promptCache });
        expect(warn).not.toHaveBeenCalled();
      } else {
        expect(commitTurn).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("transcript range is stale"));
      }
      if (change === "unchanged") {
        let active = true;
        await withSessionTranscriptWriteAssertion(
          target,
          () => {
            if (!active) {
              throw new Error("writer revoked");
            }
          },
          async () => {
            const receipt = captureCompletedTurnMessageAnchor(manager, appended.entryId);
            active = false;
            await expect(finalize(receipt)).rejects.toThrow("writer revoked");
          },
        );
        expect(record).toHaveBeenCalledOnce();
      }
    },
  );

  it("retries only transcript failures that can make progress", () => {
    expect(isRetryableContextEngineTurnReadFailure("projection-unavailable")).toBe(true);
    expect(isRetryableContextEngineTurnReadFailure("too-large")).toBe(false);
    expect(isRetryableContextEngineTurnReadFailure("stale")).toBe(false);
  });

  it.each(["invalid-result", "missing-state"] as const)(
    "retains a queued turn with %s",
    async (failure) => {
      let valid = failure === "missing-state";
      const commitTurn = vi.fn(async () =>
        valid ? { status: "committed" as const } : ({ status: "ignored" } as never),
      );
      const { database, warn, enqueue, drain } = outboxFixture(commitTurn, false);
      const payload = enqueue(`session-a:${failure}`);
      if (failure === "missing-state") {
        database.db
          .prepare(
            "UPDATE context_engine_turn_outbox SET payload_json = '{}', payload_state = NULL WHERE advancement_key = ?",
          )
          .run(payload.boundary.admission.logicalTurnId);
      }
      const row = () =>
        readRow(database, payload.boundary.admission.logicalTurnId, "attempt_count, last_error");
      const result = await drain();
      if (failure === "missing-state") {
        expect(result.pending).toBe(true);
        expect(commitTurn).not.toHaveBeenCalled();
        expect(row()).toBeDefined();
        return;
      }
      expect(row()).toEqual({
        attempt_count: 1,
        last_error: "invalid commitTurn result status: ignored",
      });
      valid = true;
      const onCommitted = vi.fn(() => {
        throw new Error("maintenance handoff failed");
      });
      await drain({ onCommitted });
      expect(warn).toHaveBeenCalledWith(
        "[context-engine] committed turn notification failed: maintenance handoff failed",
      );
      expect(row()).toBeUndefined();
    },
  );

  it.each(["accepted", "admission-only"] as const)(
    "recovers %s prior work before recording the next dispatch",
    async (state) => {
      const accepted = state !== "admission-only";
      const {
        target,
        current: admitted,
        admission,
        database,
      } = await createTranscript(accepted ? "recovered-turn" : "unaccepted-turn", "first");
      enqueueContextEngineTurnIntent({
        admission,
        database,
        engineId: "test",
      });
      const terminal = await appendTurnMessage(
        target,
        "assistant",
        accepted ? "first answer" : "rejected fallback",
        2_000,
        admitted.messageId,
      );
      assert(terminal?.anchor, "expected terminal transcript entry");
      if (accepted) {
        acceptContextEngineTurnIntent({
          boundary: { admission, terminal: terminal.anchor },
          database,
          engineId: "test",
          runtimeContext: { ...runtimeContext },
        });
      }
      const current = await appendTurnMessage(target, "user", "second", 3_000, terminal.messageId);
      assert(current?.anchor, "expected current transcript entry");
      const currentAdmission = {
        ...current.anchor,
        logicalTurnId: "current-logical-turn",
        role: "user" as const,
      } satisfies TranscriptTurnAdmission;
      const { currentMessage, recorder } = runtimeRecorder("second", 3_000);
      const commitTurn = createCommitTurn();
      const lease = createLease(createEngine(commitTurn));
      const warn = vi.fn();
      await drainPendingContextEngineTurnsBeforeRun({
        admission: accepted ? undefined : currentAdmission,
        lease,
        warn,
        ...(accepted ? { recorder, sessionTarget: target } : {}),
      });
      if (accepted) {
        expect(commitTurn).toHaveBeenCalledOnce();
        expect(commitTurn.mock.calls[0]?.[0]).toMatchObject({
          advancementKey: admission.logicalTurnId,
          runtimeContext,
          runtimeSettings: {
            model: { provider: "anthropic", resolved: "claude-sonnet-4-6" },
            limits: { promptTokenBudget: 180_000 },
          },
          messages: [
            { role: "user", content: "first" },
            { role: "assistant", content: "first answer" },
          ],
        });
        expect(
          database.db.prepare("SELECT advancement_key FROM context_engine_turn_outbox").all(),
        ).toHaveLength(0);
        expect(commitTurn.mock.calls[0]?.[0]).not.toHaveProperty("prePromptMessageCount");
        recorder.markRuntimePersisted(currentMessage, currentAdmission);
        expect(recorder.hasRuntimePersistencePending()).toBe(true);
        await recorder.waitForRuntimePersistence();
      } else {
        expect(commitTurn).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          `[context-engine] discarded unaccepted turn advancement: ${admission.logicalTurnId}: recovery found no host acceptance`,
        );
      }
      const queued = database.db
        .prepare("SELECT advancement_key, payload_json FROM context_engine_turn_outbox")
        .all() as Array<{ advancement_key: string; payload_json: string }>;
      expect(
        queued.map(({ advancement_key, payload_json }) => [
          advancement_key,
          JSON.parse(payload_json).state,
        ]),
      ).toEqual([[currentAdmission.logicalTurnId, "admitted"]]);
      if (accepted) {
        expect(lease.degradeBeforeStart).not.toHaveBeenCalled();
        await drainPendingContextEngineTurnsBeforeRun({ admission: undefined, lease });
        expect(lease.degradeBeforeStart).not.toHaveBeenCalled();
      }
    },
  );

  it("retains unrecoverable accepted recovery as a terminal marker without blocking later turns", async () => {
    const commitTurn = createCommitTurn();
    const { database, lease, enqueue } = outboxFixture(commitTurn);
    const payload = createPayload(database.path, "session-a:unrecoverable", "session-a", 1);
    const { admission } = payload.boundary;
    const owner = { database, engineId: "test" };
    enqueueContextEngineTurnIntent({ ...owner, admission });
    const row = () => readRow(database, admission.logicalTurnId, "payload_state, enqueue_sequence");
    expect(row()).toEqual({ payload_state: "admitted", enqueue_sequence: 1 });
    acceptContextEngineTurnIntent({ ...owner, boundary: payload.boundary });
    expect(row()).toEqual({ payload_state: "accepted", enqueue_sequence: 1 });
    const warn = vi.fn();

    recoverContextEngineTurnOutbox({
      ...owner,
      sessionId: admission.sessionId,
      warn,
    });
    expect(row()).toEqual({ payload_state: "blocked", enqueue_sequence: 1 });

    expect(readPayload(database, admission.logicalTurnId)).toMatchObject({
      state: "blocked",
      failure: "session-rebound",
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("blocked unrecoverable turn advancement"),
    );

    enqueue("session-a:later-ready", "session-a", 3);
    const { degradeBeforeStart } = lease;
    const currentAdmission = {
      ...admission,
      logicalTurnId: "session-a:current",
    };
    const runWarn = vi.fn();

    await drainPendingContextEngineTurnsBeforeRun({
      admission: currentAdmission,
      lease,
      warn: runWarn,
    });

    expect(runWarn).not.toHaveBeenCalled();
    expect(commitTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ advancementKey: "session-a:later-ready" }),
    );
    expect(degradeBeforeStart).not.toHaveBeenCalled();
    expect(readRow(database, admission.logicalTurnId, "1")).toBeDefined();
    expect(readRow(database, "session-a:later-ready", "1")).toBeUndefined();
    expect(readPayload(database, currentAdmission.logicalTurnId)).toMatchObject({
      state: "admitted",
    });
  });

  it("leaves non-ready session heads queued without spinning or overtaking them", async () => {
    const commitTurn = createCommitTurn();
    const { database, enqueue, drain } = outboxFixture(commitTurn, false);
    for (const sessionId of ["admitted", "accepted"]) {
      const payload = createPayload(database.path, `${sessionId}:head`, sessionId);
      enqueueContextEngineTurnIntent({
        database,
        engineId: "test",
        admission: payload.boundary.admission,
      });
      if (sessionId === "accepted") {
        acceptContextEngineTurnIntent({ database, engineId: "test", boundary: payload.boundary });
      }
      enqueue(`${sessionId}:tail`, sessionId);
    }
    const before = database.db.prepare("SELECT * FROM context_engine_turn_outbox").all();
    const store = openContextEngineTurnOutboxWorkerStore({ agentId: "main", path: database.path });
    const read = vi.spyOn(store, "readNextPending");

    expect(await drain({ store })).toEqual({ pending: true });

    expect(read).not.toHaveBeenCalled();
    expect(commitTurn).not.toHaveBeenCalled();
    expect(database.db.prepare("SELECT * FROM context_engine_turn_outbox").all()).toEqual(before);
  });

  it("does not let later same-session turns overtake a failed commit", async () => {
    let failFirstTurn = true;
    const commitTurn = vi.fn(async ({ advancementKey }: { advancementKey: string }) => {
      if (advancementKey === "session-a:z-first" && failFirstTurn) {
        throw new Error("temporary failure");
      }
      return { status: "committed" as const };
    });
    const { database, enqueue, drain } = outboxFixture(commitTurn, false);
    enqueue("session-a:z-first", "session-a", 1);
    for (let turn = 2; turn <= 17; turn += 1) {
      enqueue(turn === 2 ? "session-a:a-second" : `session-a:${turn}`, "session-a", turn * 2 - 1);
    }
    enqueue("session-b:1", "session-b", 1);
    database.db.exec(`
      UPDATE context_engine_turn_outbox SET created_at = CASE
        WHEN session_id = 'session-a' THEN 1
        ELSE 100
      END;
    `);

    await drain();

    expect(commitTurn.mock.calls.map(([call]) => call.advancementKey)).toEqual([
      "session-a:z-first",
      "session-b:1",
    ]);
    expect(readRow(database, "session-a:z-first", "enqueue_sequence, attempt_count")).toEqual({
      enqueue_sequence: 1,
      attempt_count: 1,
    });
    commitTurn.mockClear();
    failFirstTurn = false;

    await drain({ limit: 2 });

    expect(commitTurn.mock.calls.map(([call]) => call.advancementKey)).toEqual([
      "session-a:z-first",
      "session-a:a-second",
    ]);
    commitTurn.mockClear();

    await drain({ limit: 1 });

    expect(commitTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ advancementKey: "session-a:3" }),
    );
  });

  it("retries the current session before the next run and degrades if it stays blocked", async () => {
    let blocked = true;
    const commitTurn = vi.fn<NonNullable<ContextEngine["commitTurn"]>>(async () => {
      if (blocked) {
        throw new Error("temporary failure");
      }
      return { status: "committed" as const };
    });
    const { database, lease, warn, drain, enqueue } = outboxFixture(commitTurn);
    const payload = {
      ...createPayload(database.path, "session-a:retry"),
      runtimeContext: { ...runtimeContext },
    };
    enqueueContextEngineTurnCommit({ database, engineId: "test", payload });
    const { degradeBeforeStart } = lease;
    await drain();
    blocked = false;
    await drainPendingContextEngineTurnsBeforeRun({
      admission: payload.boundary.admission,
      lease,
      warn,
    });

    expect(commitTurn).toHaveBeenCalledTimes(2);
    for (const [call] of commitTurn.mock.calls) {
      expect(call).toMatchObject({
        runtimeContext: { tokenBudget: 180_000, modelContextWindow: 200_000 },
      });
    }
    expect(degradeBeforeStart).not.toHaveBeenCalled();

    enqueue("session-a:blocked", "session-a", 3);
    blocked = true;
    await drainPendingContextEngineTurnsBeforeRun({
      admission: payload.boundary.admission,
      lease,
      warn,
    });

    expect(degradeBeforeStart).toHaveBeenCalledWith(
      "pending durable turn advancement could not be completed before the next turn",
    );
  });

  it("stores turn anchors without display stamps, so a retry with unstamped anchors is not a collision", () => {
    const database = createDatabase();
    const boundary = createTurnBoundary(database.path, "stamped-retry");
    const stamped = {
      admission: { ...boundary.admission, displaySeq: 1, recordTimestampMs: 1_000 },
      terminal: {
        ...boundary.terminal,
        displaySeq: 2,
        recordTimestampMs: 2_000,
        activityAfterRawSeq: null,
      },
    };
    enqueueContextEngineTurnCommit({
      database,
      engineId: "test",
      payload: { boundary: stamped, messages: [] },
    });
    expect(() =>
      enqueueContextEngineTurnCommit({
        database,
        engineId: "test",
        payload: { boundary, messages: [] },
      }),
    ).not.toThrow();
    const row = database.db
      .prepare("SELECT payload_json FROM context_engine_turn_outbox WHERE advancement_key = ?")
      .get("stamped-retry");
    expect(JSON.parse(String(row?.payload_json))).toEqual({
      boundary,
      messages: [],
      state: "ready",
    });
  });

  it("preserves an unbound incognito namespace under a symlinked state directory", () => {
    const stateDir = tempDirs.make();
    const alias = path.join(tempDirs.make(), "state");
    fs.symlinkSync(fs.realpathSync(stateDir), alias, "junction");
    const storePath = path.join(
      alias,
      "agents",
      "main",
      "agent",
      "incognito-openclaw-agent.sqlite",
    );
    expect(
      resolveSessionTranscriptDatabasePath({
        agentId: "main",
        sessionId: "unbound-incognito",
        sessionKey: "agent:main:dashboard:incognito-unbound",
        storePath,
      }),
    ).toBe(storePath);
  });

  it("admits a runtime transcript through a symlinked state directory", async () => {
    const { stateDir, target, admission, database } = await createTranscript("symlink-turn");
    const alias = path.join(tempDirs.make(), "state");
    fs.symlinkSync(fs.realpathSync(stateDir), alias, "junction");
    const { currentMessage, recorder, lease } = await prepareRuntimeAdmission({
      ...target,
      storePath: path.join(alias, "sessions.json"),
    });

    recorder.markRuntimePersisted(currentMessage, admission);
    await expect(recorder.waitForRuntimePersistence()).resolves.toBeUndefined();
    expect(lease.degradeBeforeStart).not.toHaveBeenCalled();
    expect(readPayload(database, admission.logicalTurnId)).toMatchObject({ state: "admitted" });
  });

  it("queues a runtime admission reported inside a session write lane behind that lane", async () => {
    const { stateDir, target, admission, database } = await createTranscript("lane-turn");
    const { currentMessage, recorder, lease } = await prepareRuntimeAdmission(target);

    const otherDatabase = openOpenClawAgentDatabase({
      agentId: "other",
      env: { OPENCLAW_STATE_DIR: stateDir },
    });
    const otherGate = createEnteredGate();
    const otherWrite = runOpenClawAgentWriteAdmission(
      { agentId: otherDatabase.agentId, path: otherDatabase.path },
      otherGate.wait,
    );
    await otherGate.entered;
    const otherQueuedWrite = runOpenClawAgentWriteAdmission(
      { agentId: otherDatabase.agentId, path: otherDatabase.path },
      () => undefined,
    );
    try {
      await runOpenClawAgentWriteAdmission(
        { agentId: database.agentId, path: database.path },
        () => {
          recorder.markRuntimePersisted(currentMessage, admission);
          expect(recorder.hasRuntimePersistencePending()).toBe(true);
        },
      );
      await recorder.waitForRuntimePersistence();

      expect(lease.degradeBeforeStart).not.toHaveBeenCalled();
      expect(readPayload(database, admission.logicalTurnId)).toMatchObject({ state: "admitted" });
    } finally {
      otherGate.release();
      await Promise.all([otherWrite, otherQueuedWrite]);
    }
  });

  it("rejects the pre-dispatch runtime wait when the admission write fails", async () => {
    const { anchor } = await createTranscript("failed-admission-turn");
    const { currentMessage, recorder } = runtimeRecorder();
    recorder.setAdmissionHandler?.(async () => {
      throw new Error("admission write failed");
    });

    recorder.markRuntimePersisted(currentMessage, anchor);

    expect(recorder.hasRuntimePersistencePending()).toBe(true);
    await expect(recorder.waitForRuntimePersistence()).rejects.toThrow("admission write failed");
  });

  it("prepares from the recovery snapshot and observes completed rows without a second read", () => {
    const database = createDatabase();
    const payload = createPayload(database.path, "snapshot-turn", "snapshot-session", 1);
    const backend = bindSqliteWorkerBackend(undefined, {
      databasePath: database.path,
      database: database.db,
      admit: () => undefined,
    });
    const command = {
      type: "prepareRun" as const,
      input: { engineId: "test", sessionId: "snapshot-session" },
    };
    const transcriptToken = () =>
      readSqliteDatabaseScopedWriteToken(database.db, [
        sqliteSessionIdWriteScope(command.input.sessionId),
      ]);
    const before = transcriptToken();
    expect(before).toBeDefined();
    const revision = readSqliteDatabaseWriteRevision(database.db);
    enqueueContextEngineTurnCommit({ database, engineId: "test", payload });
    expect(readSqliteDatabaseWriteRevision(database.db)).not.toBe(revision);
    expect(transcriptToken()).toBe(before);
    const statements = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["outbox"],
      (sql) => {
        if (!/^select/i.test(sql) || !sql.includes("context_engine_turn_outbox")) {
          return null;
        }
        return "outbox";
      },
    );
    try {
      expect(backend.execute(command)).toEqual({ warnings: [], pending: true, admitted: false });
      expect(statements.counts.outbox).toBe(1);
      const enqueued = readSqliteDatabaseWriteRevision(database.db);
      backend.execute({ type: "complete", input: { advancementKey: "snapshot-turn" } });
      expect(readSqliteDatabaseWriteRevision(database.db)).not.toBe(enqueued);
      expect(transcriptToken()).toBe(before);
      expect(backend.execute(command)).toEqual({ warnings: [], pending: false, admitted: false });
      expect(statements.counts.outbox).toBe(2);
      expect(backend.execute({ type: "hasPending", input: command.input })).toBe(false);
      expect(statements.counts.outbox).toBe(3);
    } finally {
      statements.restore();
    }
  });

  it("skips ready payload bodies during recovery and falls back for NULL or unknown state", () => {
    const { database, enqueue } = outboxFixture(createCommitTurn());
    const ready = enqueue("session-a:ready-large");
    const legacyNull = enqueue("session-a:legacy-null");
    const legacyUnknown = enqueue("session-a:legacy-unknown");
    const readyKey = ready.boundary.admission.logicalTurnId;
    const nullKey = legacyNull.boundary.admission.logicalTurnId;
    const unknownKey = legacyUnknown.boundary.admission.logicalTurnId;
    const readyBody = JSON.stringify({
      ...(readPayload(database, readyKey) as Record<string, unknown>),
      padding: "x".repeat(64 * 1024),
    });
    database.db
      .prepare("UPDATE context_engine_turn_outbox SET payload_json = ? WHERE advancement_key = ?")
      .run(readyBody, readyKey);
    database.db
      .prepare(
        "UPDATE context_engine_turn_outbox SET payload_state = NULL WHERE advancement_key = ?",
      )
      .run(nullKey);
    database.db
      .prepare(
        "UPDATE context_engine_turn_outbox SET payload_state = 'legacy' WHERE advancement_key = ?",
      )
      .run(unknownKey);
    const nullBody = (readRow(database, nullKey, "payload_json") as { payload_json: string })
      .payload_json;
    const unknownBody = (readRow(database, unknownKey, "payload_json") as { payload_json: string })
      .payload_json;

    const observation = observeSqliteReadSql(StatementSync.prototype);
    const parse = vi.spyOn(JSON, "parse");
    let pending = false;
    let parsedPayloads: unknown[] = [];
    let recoveryQueries: string[] = [];
    try {
      pending = recoverContextEngineTurnOutbox({
        database,
        engineId: "test",
        sessionId: "session-a",
        warn: vi.fn(),
      });
      parsedPayloads = parse.mock.calls.map(([payload]) => payload);
      recoveryQueries = observation.queries.filter((query) =>
        query.includes("context_engine_turn_outbox"),
      );
    } finally {
      parse.mockRestore();
      observation.restore();
    }

    expect(pending).toBe(true);
    expect(parsedPayloads).not.toContain(readyBody);
    expect(parsedPayloads).toContain(nullBody);
    expect(parsedPayloads).toContain(unknownBody);
    expect(
      parsedPayloads.filter((payload) => payload === nullBody || payload === unknownBody),
    ).toEqual([nullBody, unknownBody]);
    expect(recoveryQueries).toHaveLength(1);
    expect(recoveryQueries[0]?.toLowerCase()).toMatch(/order by .*enqueue_sequence.*asc/u);
  });

  it("reuses admitted outbox schema across worker commands without DDL or catalog reads", async () => {
    const { target, database } = await createTranscript("schema-turn");
    for (const firstUse of [false, true]) {
      using connection = openNodeSqliteDatabase(database.path);
      if (firstUse) {
        connection.exec("DROP TABLE context_engine_turn_outbox");
      }
      admitSqliteSchema(connection);
      const backend = bindSqliteWorkerBackend(undefined, {
        databasePath: database.path,
        database: connection,
        admit: () => undefined,
      });
      const command = {
        type: "hasPending" as const,
        input: { engineId: "test", sessionId: target.sessionId },
      };
      if (firstUse) {
        expect(backend.execute(command)).toBe(false);
        expect(backend.execute(command)).toBe(false);
      }
      const exec = vi.spyOn(connection, "exec");
      const observation = observeSqliteReadSql(StatementSync.prototype);
      try {
        expect([backend.execute(command), backend.execute(command)]).toEqual([false, false]);
        expect(exec.mock.calls.filter(([sql]) => sql.includes("CREATE TABLE"))).toEqual([]);
        expect(observation.queries.filter((sql) => /sqlite_(?:schema|master)/iu.test(sql))).toEqual(
          [],
        );
      } finally {
        observation.restore();
        exec.mockRestore();
      }
    }
  });
});
