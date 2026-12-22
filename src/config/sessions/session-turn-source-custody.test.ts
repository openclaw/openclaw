import fs from "node:fs";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, expect, it, vi } from "vitest";
import { clearRotatedSessionMetadata } from "../../agents/session-reset-metadata.js";
import { deferSqlitePostCommitPublication } from "../../infra/sqlite-post-commit.js";
import * as admission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { resolveReplyMessageInjectionFailure } from "../../sessions/session-controller.message-injection-failure.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import { stageSessionPendingInput } from "./session-accessor.pending-inputs.js";
import { readExactSessionEntryRow } from "./session-accessor.sqlite-entry-store.js";
import { patchSessionEntryCore, replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import { readSessionPendingInputByKey } from "./session-accessor.sqlite-pending-inputs.js";
import { readTranscriptEventRows } from "./session-accessor.sqlite-read.js";
import { persistSessionTranscriptTurn } from "./session-accessor.transcript-turn.js";
import { createSessionCompoundWorkerFixture as fixture } from "./session-compound-worker.test-support.js";
import {
  acquireSessionInputActor,
  bindUserTurnInputActor,
  withSessionInputActor,
} from "./session-input-actor.js";
import { SessionPendingInputCustodyError } from "./session-pending-input-custody-error.js";
import { createUserPendingInput } from "./session-pending-input.test-support.js";
import { deriveSessionLifecycleSnapshot } from "./session-run-lifecycle-projection.js";
import { buildSessionTranscriptTurnExpectedState } from "./session-transcript-turn-state.js";
import { recoverTerminalSessionEntryForVisibleTurn } from "./terminal-status.js";
import { withSessionTranscriptSourcePublication } from "./transcript-write-context.js";

afterEach(() => {
  vi.restoreAllMocks();
});

it("prepares shared-ID input through its transcript owner and retains intervening metadata", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const f = fixture();
    const base = { ...f.scope, sessionKey: "agent:main:cron:job" };
    const run = { ...base, sessionKey: `${base.sessionKey}:run:${base.sessionId}` };
    replaceSessionEntrySync(base, {
      sessionId: base.sessionId,
      updatedAt: 2,
      lifecycleRevision: "base",
      label: "base entry",
    });
    replaceSessionEntrySync(run, {
      sessionId: run.sessionId,
      updatedAt: 3,
      lifecycleRevision: "run",
      label: "run entry",
    });
    const baseEntry = readExactSessionEntryRow(f.database, base.sessionKey)!.entry;
    const input = expectDefined(
      await acquireSessionInputActor(
        { ...run, target: { canonicalKey: run.sessionKey, storeKeys: [run.sessionKey] } },
        { assertCurrent() {}, assertReadable() {} },
      ),
      "transcript owner actor",
    );
    const persist = async (key: string) => {
      const recorder = createUserTurnTranscriptRecorder({
        message: { role: "user", content: key, timestamp: 1, idempotencyKey: key },
        target: { ...base, expectedSessionId: base.sessionId, sessionEntry: baseEntry },
        updateMode: "none",
      });
      bindUserTurnInputActor(recorder, { phase: "acceptInput", acquire: async () => input });
      return recorder.persistApproved();
    };
    try {
      await expect(persist("shared-id:first")).resolves.toMatchObject({
        appended: true,
        sessionEntry: { lifecycleRevision: "run", label: "run entry" },
      });
      await patchSessionEntryCore(run, () => ({ label: "later metadata" }));
      await expect(persist("shared-id:second")).resolves.toMatchObject({
        appended: true,
        sessionEntry: { lifecycleRevision: "run", label: "later metadata" },
      });
      expect(readExactSessionEntryRow(f.database, base.sessionKey)?.entry).toEqual(baseEntry);
      expect(f.events().filter((event) => event.type === "message")).toHaveLength(2);
    } finally {
      await input.actor.release();
    }
  });
});

it.each([
  { warm: false, logical: false },
  { warm: true, logical: false },
  { warm: false, logical: true },
])(
  "commits initialized first input from an absent preimage (warm=$warm, logical=$logical)",
  async ({ warm, logical }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      setRuntimeConfigSnapshot({});
      const f = fixture();
      const legacySelector = state.statePath("agents", "main", "sessions", "sessions.json");
      const scope = {
        ...f.scope,
        storePath: logical ? legacySelector : f.scope.storePath,
        sessionKey: "agent:main:first-input",
        sessionId: "first-input",
      };
      expect(fs.existsSync(legacySelector)).toBe(false);
      const input = expectDefined(
        await acquireSessionInputActor(
          { ...scope, target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] } },
          { assertCurrent() {}, assertReadable() {} },
        ),
        "initial input actor",
      );
      const recorder = createUserTurnTranscriptRecorder({
        message: {
          role: "user",
          content: "Initial lifecycle",
          timestamp: 1,
          idempotencyKey: "first-input:user",
        },
        target: {
          ...scope,
          expectedSessionId: scope.sessionId,
          sessionEntry: undefined,
          initialSessionEntry: {
            sessionId: scope.sessionId,
            updatedAt: 1,
            status: "done",
            abortedLastRun: false,
          },
        },
        updateMode: "none",
      });
      try {
        if (warm) {
          await input.actor.read({ assertCurrent() {}, authorize() {} });
        }
        bindUserTurnInputActor(recorder, { phase: "acceptInput", acquire: async () => input });
        await expect(recorder.persistApproved()).resolves.toMatchObject({ appended: true });
        expect(readExactSessionEntryRow(f.database, scope.sessionKey)?.entry).toMatchObject({
          sessionId: scope.sessionId,
          status: "done",
          abortedLastRun: false,
        });
        expect(
          readTranscriptEventRows(f.database, scope.sessionId)
            .map((row) => JSON.parse(row.eventJson))
            .filter((event) => event.type === "message"),
        ).toHaveLength(1);
        expect(fs.existsSync(legacySelector)).toBe(false);
      } finally {
        await input.actor.release();
      }
    });
  },
);

it("returns the durable committed message when prepared input arrives after its key", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const f = fixture();
    const input = expectDefined(
      await acquireSessionInputActor(
        { agentId: f.scope.agentId, storePath: f.scope.storePath, target: f.target },
        { assertCurrent() {}, assertReadable() {} },
      ),
      "durable input actor",
    );
    const original = { role: "user", content: "Original", idempotencyKey: "prepared-input" };
    const accepted = { ...original, content: "Accepted" };
    const append = (commandId: string, message: unknown) =>
      input.actor.appendToolResult(
        {
          commandId,
          phaseId: "prepared-input",
          turn: {
            agentId: f.scope.agentId,
            sessionKey: f.scope.sessionKey,
            options: {
              expectedSessionId: f.scope.sessionId,
              sessionFile: "synthetic-session.jsonl",
              messages: [
                {
                  eventId: "accepted-input",
                  message: original,
                  preparedMessage: { prepared: true, message },
                },
              ],
            },
          },
        },
        { assertCurrent() {}, authorize() {} },
      );
    try {
      expect(await append("first", accepted)).toMatchObject({ kind: "committed" });
      const replay = await append("retry", {
        ...original,
        content: "Must not replace accepted input",
      });
      expect(replay).toMatchObject({
        kind: "committed",
        receipt: {
          transcript: {
            appendedMessages: [{ appended: false, messageId: "accepted-input", message: accepted }],
          },
        },
      });
      expect(f.events().filter((event) => event.type === "message")).toEqual([
        expect.objectContaining({ id: "accepted-input", message: accepted }),
      ]);
    } finally {
      await input.actor.release();
    }
  });
});

it.each([
  { phase: "acceptInput", change: "metadata" },
  { phase: "adoptRun", change: "metadata" },
  { phase: "acceptInput", change: "lifecycle" },
  { phase: "adoptRun", change: "lifecycle" },
] as const)(
  "preserves input custody across a $change write before $phase admission",
  async ({ phase, change }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const f = fixture();
      const input = expectDefined(
        await acquireSessionInputActor(
          { agentId: f.scope.agentId, storePath: f.scope.storePath, target: f.target },
          { assertCurrent() {}, assertReadable() {} },
        ),
        "durable input actor",
      );
      const message = {
        role: "user" as const,
        content: "Retain one prepared input.",
        timestamp: 1,
        idempotencyKey: "intervening-write:user",
      };
      const prepare = vi.fn<
        NonNullable<Parameters<typeof createUserTurnTranscriptRecorder>[0]["beforeMessageWrite"]>
      >(({ message: preparedMessage }) => preparedMessage);
      const entry = expectDefined(f.read(), "initial session entry");
      const recorder = createUserTurnTranscriptRecorder({
        message,
        target: { ...f.scope, expectedSessionId: f.scope.sessionId, sessionEntry: entry },
        ...(change === "lifecycle"
          ? { expectedSessionState: buildSessionTranscriptTurnExpectedState(entry) }
          : {}),
        beforeMessageWrite: prepare,
        updateMode: "none",
        onPersistenceError() {},
      });
      bindUserTurnInputActor(recorder, { phase, acquire: async () => input });
      let changed = false;
      const intervene = async () => {
        if (changed) {
          return;
        }
        changed = true;
        await patchSessionEntryCore(f.scope, () =>
          change === "metadata" ? { updatedAt: 2, startedAt: 2 } : { abortedLastRun: true },
        );
      };
      if (phase === "acceptInput") {
        const execute = input.actor.acceptInput.bind(input.actor);
        vi.spyOn(input.actor, "acceptInput").mockImplementation(async (...args) => {
          await intervene();
          return execute(...args);
        });
      } else {
        const execute = input.actor.adoptRun.bind(input.actor);
        vi.spyOn(input.actor, "adoptRun").mockImplementation(async (...args) => {
          await intervene();
          return execute(...args);
        });
      }
      try {
        const persistence = recorder.persistApproved();
        if (change === "metadata") {
          await expect(persistence).resolves.toMatchObject({ appended: true, message });
          expect(recorder.hasPersisted()).toBe(true);
          expect(recorder.getAdmissionReceipt()).toMatchObject({ sessionId: f.scope.sessionId });
          expect(f.events().filter((event) => event.type === "message")).toEqual([
            expect.objectContaining({ message }),
          ]);
          expect(f.read()).toMatchObject({ startedAt: 2 });
        } else {
          await expect(persistence).rejects.toThrow(
            "Session actor turn was refused by its current owner",
          );
          expect(recorder.hasPersisted()).toBe(false);
          expect(recorder.getAdmissionReceipt()).toBeUndefined();
          expect(f.events()).toEqual([]);
          expect(f.read()).toMatchObject({ abortedLastRun: true });
        }
        expect(prepare).toHaveBeenCalledOnce();
      } finally {
        await input.actor.release();
      }
    });
  },
);

it.each([
  { phase: "acceptInput", recovery: "visible turn", aborted: false },
  { phase: "adoptRun", recovery: "visible turn", aborted: false },
  { phase: "acceptInput", recovery: "rotated session", aborted: false },
  { phase: "adoptRun", recovery: "rotated session", aborted: false },
  { phase: "acceptInput", recovery: "visible turn", aborted: true },
  { phase: "adoptRun", recovery: "visible turn", aborted: true },
] as const)(
  "settles input prepared after $recovery recovery when a run starts before $phase (aborted=$aborted)",
  async ({ phase, recovery, aborted }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const f = fixture();
      const failed = {
        ...expectDefined(f.read(), "initial session entry"),
        status: "failed" as const,
        abortedLastRun: false,
      };
      replaceSessionEntrySync(
        f.scope,
        recovery === "visible turn"
          ? recoverTerminalSessionEntryForVisibleTurn(failed)
          : clearRotatedSessionMetadata(failed),
      );
      const entry = expectDefined(f.read(), "recovered session entry");
      expect(entry.abortedLastRun).toBeUndefined();
      const input = expectDefined(
        await acquireSessionInputActor(
          { ...f.scope, target: f.target },
          { assertCurrent() {}, assertReadable() {} },
        ),
        "durable input actor",
      );
      const message = {
        role: "user" as const,
        content: "Queued before the run started.",
        timestamp: 1,
        idempotencyKey: "queued-input",
      };
      const persist = () => {
        const recorder = createUserTurnTranscriptRecorder({
          message,
          target: { ...f.scope, expectedSessionId: f.scope.sessionId, sessionEntry: entry },
          expectedSessionState: buildSessionTranscriptTurnExpectedState(entry),
          updateMode: "none",
          onPersistenceError() {},
        });
        bindUserTurnInputActor(recorder, { phase, acquire: async () => input });
        return recorder.persistApproved();
      };
      const startRun = async () => {
        await patchSessionEntryCore(f.scope, () => ({
          ...deriveSessionLifecycleSnapshot({
            session: entry,
            event: { ts: 2, data: { phase: "start", startedAt: 2 } },
          }),
          ...(aborted ? { abortedLastRun: true } : {}),
        }));
        expect(f.read()?.abortedLastRun).toBe(aborted);
      };
      if (phase === "acceptInput") {
        const execute = input.actor.acceptInput.bind(input.actor);
        vi.spyOn(input.actor, "acceptInput").mockImplementationOnce(async (...args) => {
          await startRun();
          return execute(...args);
        });
      } else {
        const execute = input.actor.adoptRun.bind(input.actor);
        vi.spyOn(input.actor, "adoptRun").mockImplementationOnce(async (...args) => {
          await startRun();
          return execute(...args);
        });
      }
      try {
        const messages = () => f.events().filter((event) => event.type === "message");
        if (aborted) {
          await expect(persist()).rejects.toThrow(
            "Session actor turn was refused by its current owner",
          );
          expect(messages()).toEqual([]);
        } else {
          await expect(persist()).resolves.toMatchObject({ appended: true, message });
          await expect(persist()).resolves.toMatchObject({ appended: false, message });
          expect(messages()).toEqual([expect.objectContaining({ message })]);
        }
      } finally {
        await input.actor.release();
      }
    });
  },
);

it.each([
  { phase: "acceptInput", explicit: false },
  { phase: "acceptInput", explicit: true },
  { phase: "adoptRun", explicit: false },
  { phase: "adoptRun", explicit: true },
] as const)(
  "admits $phase after prior-run completion unless its lifecycle was explicit (explicit=$explicit)",
  async ({ phase, explicit }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const f = fixture();
      const expectedState = { status: undefined, abortedLastRun: false };
      await patchSessionEntryCore(f.scope, () => ({
        ...expectedState,
        lifecycleRevision: "same-session",
        activeWriterRunId: "preceding-run",
      }));
      const input = expectDefined(
        await acquireSessionInputActor(
          { ...f.scope, target: f.target },
          { assertCurrent() {}, assertReadable() {} },
        ),
        "durable input actor",
      );
      const authority = { assertCurrent() {}, authorize() {} };
      let completion: ReturnType<typeof input.actor.completeTurn> | undefined;
      const recorder = createUserTurnTranscriptRecorder({
        message: {
          role: "user",
          content: "Follow up after completion.",
          timestamp: 2,
          idempotencyKey: "next-input",
        },
        target: { ...f.scope, expectedSessionId: f.scope.sessionId, sessionEntry: undefined },
        ...(explicit ? { expectedSessionState: expectedState } : {}),
        beforeMessageWrite: ({ message }) => {
          // Queue settlement after preparation, ahead of the input actor command.
          completion = input.actor.completeTurn(
            {
              commandId: "preceding-run-complete",
              phaseId: "completion",
              bookkeeping: {
                sessionId: f.scope.sessionId,
                lifecycleRevision: "same-session",
                writerRunId: "preceding-run",
                expectedState,
                lifecycle: { status: "done", abortedLastRun: false },
              },
            },
            authority,
          );
          return message;
        },
        updateMode: "none",
      });
      bindUserTurnInputActor(recorder, { phase, acquire: async () => input });
      try {
        const persistence = recorder.persistApproved();
        if (explicit) {
          await expect(persistence).rejects.toThrow(
            "Session actor turn was refused by its current owner",
          );
          expect(f.events().filter((event) => event.type === "message")).toEqual([]);
        } else {
          await expect(persistence).resolves.toMatchObject({ appended: true });
          expect(f.events().filter((event) => event.type === "message")).toHaveLength(1);
        }
        await expect(completion).resolves.toMatchObject({ kind: "committed" });
        expect(f.read()).toMatchObject({
          sessionId: f.scope.sessionId,
          lifecycleRevision: "same-session",
          status: "done",
          abortedLastRun: false,
        });
      } finally {
        await input.actor.release();
      }
    });
  },
);

it("keeps actor release during input preparation a terminal custody refusal", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const f = fixture();
    const pending = expectDefined(
      await stageSessionPendingInput(
        f.scope,
        createUserPendingInput("closed-actor", "Retain pending input", "closed-actor:user"),
      ),
      "pending input",
    );
    const input = expectDefined(
      await acquireSessionInputActor(
        { ...f.scope, target: f.target },
        { assertCurrent() {}, assertReadable() {} },
      ),
      "durable input actor",
    );
    try {
      const error = await pending
        .run(() =>
          withSessionInputActor({ phase: "adoptRun", acquire: async () => input }, () =>
            persistSessionTranscriptTurn(f.scope, {
              expectedSessionId: f.scope.sessionId,
              messages: [
                {
                  message: pending.message,
                  shouldAppend: async () => {
                    await input.actor.release();
                    return true;
                  },
                },
              ],
              updateMode: "none",
            }),
          ),
        )
        .then(
          () => undefined,
          (failure: unknown) => failure,
        );
      expect(error).toBeInstanceOf(SessionPendingInputCustodyError);
      expect(
        resolveReplyMessageInjectionFailure(error, { assertCurrent() {}, accepted: false }),
      ).toEqual({ status: "failed", error });
      expect(readSessionPendingInputByKey(f.database, f.scope, "closed-actor:user")).toMatchObject({
        state: "queued",
      });
      expect(f.events()).toEqual([]);
    } finally {
      pending.finish("interrupted");
      await pending.settled?.();
      await input.actor.release();
    }
  });
});

it("retains actor-bound recorder custody through a durable worker publication failure", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const f = fixture();
    const input = await acquireSessionInputActor(
      { agentId: f.scope.agentId, storePath: f.scope.storePath, target: f.target },
      { assertCurrent() {}, assertReadable() {} },
    );
    if (!input) {
      throw new Error("Durable input must acquire a session actor");
    }
    const failure = new Error("durable input publication failed");
    const message = {
      role: "user" as const,
      content: "Keep the worker's committed input.",
      timestamp: 1,
      idempotencyKey: "durable-actor:user",
    };
    const recorder = createUserTurnTranscriptRecorder({
      message,
      target: { ...f.scope, expectedSessionId: f.scope.sessionId, sessionEntry: f.read() },
      updateMode: "none",
      onPersistenceError() {},
    });
    bindUserTurnInputActor(recorder, { phase: "acceptInput", acquire: async () => input });
    try {
      expect(input.actor.target.database.kind).toBe("file");
      await expect(
        recorder.stageApproved?.({ runId: "durable-actor", assertCurrent() {} }),
      ).resolves.toBe(true);
      expect(
        readSessionPendingInputByKey(f.database, f.scope, message.idempotencyKey),
      ).toMatchObject({
        state: "queued",
        consumed_event_id: null,
      });
      expect(f.events()).toEqual([]);
      bindUserTurnInputActor(recorder, { phase: "adoptRun", acquire: async () => input });
      const published = vi.fn<Parameters<typeof withSessionTranscriptSourcePublication>[1]>(() => {
        expect(recorder.hasPersisted()).toBe(true);
        expect(recorder.getPersistedMessage?.()).toEqual(message);
        expect(recorder.getAdmissionReceipt()).toMatchObject({ sessionId: f.scope.sessionId });
        throw failure;
      });
      await expect(
        withSessionTranscriptSourcePublication(f.scope, published, () =>
          recorder.persistApproved(),
        ),
      ).rejects.toThrow(failure.message);
      const identity = readOpenClawAgentDatabaseIdentity(f.database);
      expect(published).toHaveBeenCalledExactlyOnceWith(
        {
          agentId: f.scope.agentId,
          path: f.database.path,
          databaseIdentity: identity.identity,
          databaseBirthtime: identity.birthtime,
        },
        expect.objectContaining({ sessionId: f.scope.sessionId }),
      );
      const receipt = expectDefined(recorder.getAdmissionReceipt(), "committed worker admission");
      expect(recorder.isPendingInputConsumed?.()).toBe(true);
      expect(
        readSessionPendingInputByKey(f.database, f.scope, message.idempotencyKey),
      ).toBeUndefined();
      await expect(recorder.persistFallback()).resolves.toMatchObject({
        appended: true,
        messageId: receipt.entryId,
        message,
      });
      expect(f.events().filter((event) => event.type === "message")).toEqual([
        expect.objectContaining({ id: receipt.entryId, message }),
      ]);
      expect(published).toHaveBeenCalledOnce();
    } finally {
      try {
        recorder.finishPendingInput?.("interrupted");
        await recorder.waitForPendingInputSettlement?.();
      } finally {
        await input.actor.release();
      }
    }
  });
});

it.each(["fresh", "replay"])(
  "fences unstaged original input at COMMIT while retaining %s semantics",
  async (mode) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const f = fixture();
      let live = true;
      const sourceCommitted = vi.fn();
      const assertCurrent = vi.fn(() => {
        if (!live) {
          throw new Error("original input authority closed");
        }
      });
      const recorder = () =>
        createUserTurnTranscriptRecorder({
          message: {
            role: "user",
            content: "synthetic command",
            timestamp: Date.now(),
            idempotencyKey: "unstaged-command",
          },
          target: { ...f.scope, expectedSessionId: f.scope.sessionId, sessionEntry: f.read() },
          assertOriginalInputCommit: assertCurrent,
          beforeMessageWrite: ({ message }) => {
            assertCurrent();
            return message;
          },
          onPersistenceError: () => {},
          updateMode: "none",
        });
      const persist = () =>
        withSessionTranscriptSourcePublication(f.scope, sourceCommitted, () =>
          recorder().persistFallback(),
        );
      if (mode === "replay") {
        await persist();
        expect(sourceCommitted).toHaveBeenCalledOnce();
        sourceCommitted.mockClear();
        live = false;
        assertCurrent.mockClear();
      }
      let commitSeen = false;
      probe.admission(admission, (request, grant, callback) => {
        if (request.stage === "commit") {
          commitSeen = true;
          live = false;
        }
        callback(request, grant);
      });
      if (mode === "fresh") {
        await expect(persist()).rejects.toThrow("original input authority closed");
        expect(commitSeen).toBe(true);
        expect(sourceCommitted).not.toHaveBeenCalled();
        expect(f.events()).toEqual([]);
      } else {
        await expect(persist()).resolves.toMatchObject({ appended: false });
        expect(assertCurrent).not.toHaveBeenCalled();
        expect(sourceCommitted).toHaveBeenCalledOnce();
        expect(f.events().filter((event) => event.type === "message")).toHaveLength(1);
      }
    });
  },
);

it.each(["worker", "native"] as const)(
  "retains a new Goal's committed store through a %s postcommit failure",
  async (writer) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      setRuntimeConfigSnapshot({});
      const scope = {
        agentId: "main",
        sessionKey: "agent:main:goal-source-custody",
        sessionId: "goal-source-custody",
        storePath: state.statePath("goal-source.sqlite"),
      };
      const failure = new Error("synthetic postcommit failure");
      const sourceCommitted = vi.fn<Parameters<typeof withSessionTranscriptSourcePublication>[1]>();
      const persistence = expect(
        withSessionTranscriptSourcePublication(scope, sourceCommitted, () =>
          persistSessionTranscriptTurn(scope, {
            expectedSessionId: scope.sessionId,
            initialSessionEntry: { sessionId: scope.sessionId, updatedAt: Date.now() },
            sessionTurnMutation: {
              kind: "goal",
              runId: "goal-source-run",
              operation: {
                action: "start",
                objective: "Retain this committed Goal.",
                operationId: "goal-source-operation",
                requestFingerprint: "goal-source-fingerprint",
                issuedAtMs: Date.now(),
              },
            },
            messages: [
              {
                eventId: "goal-source-message",
                message: { role: "user", content: "Retain this committed Goal." },
                ...(writer === "native"
                  ? {
                      beforeFreshMessageCommit() {
                        const database = openOpenClawAgentDatabase({
                          agentId: scope.agentId,
                          path: scope.storePath,
                        });
                        expect(
                          deferSqlitePostCommitPublication(database.db, () => {
                            throw failure;
                          }),
                        ).toBe(true);
                      },
                    }
                  : {}),
              },
            ],
            ...(writer === "worker"
              ? {
                  onMessageCommitted() {
                    throw failure;
                  },
                }
              : {}),
          }),
        ),
      );
      if (writer === "worker") {
        await persistence.rejects.toBe(failure);
      } else {
        await persistence.resolves.toMatchObject({ messages: [{ appended: true }] });
      }
      const database = openOpenClawAgentDatabase({
        agentId: scope.agentId,
        path: scope.storePath,
      });
      const identity = readOpenClawAgentDatabaseIdentity(database);
      expect(sourceCommitted).toHaveBeenCalledExactlyOnceWith(
        {
          agentId: database.agentId,
          path: database.path,
          databaseIdentity: identity.identity,
          databaseBirthtime: identity.birthtime,
        },
        expect.objectContaining({
          sessionId: scope.sessionId,
          goal: expect.objectContaining({ objective: "Retain this committed Goal." }),
        }),
      );
      expect(readExactSessionEntryRow(database, scope.sessionKey)?.entry.goal?.objective).toBe(
        "Retain this committed Goal.",
      );
      expect(
        readTranscriptEventRows(database, scope.sessionId).filter(
          (row) => JSON.parse(row.eventJson).id === "goal-source-message",
        ),
      ).toHaveLength(1);
    });
  },
);
