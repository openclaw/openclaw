import { existsSync } from "node:fs";
import { setImmediate as yieldImmediate } from "node:timers/promises";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import type { OpenClawConfig } from "../../config/config.js";
import * as lifecycleReads from "../../config/sessions/lifecycle-read.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { listSessionPendingInputs } from "../../config/sessions/session-accessor.pending-inputs.js";
import { replaceTranscriptEvents } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import {
  acquireSessionInputActor,
  bindUserTurnInputActor,
} from "../../config/sessions/session-input-actor.js";
import { runExclusiveSessionStoreWrite } from "../../config/sessions/store-writer.js";
import {
  beginSessionEffect,
  isSessionMutationActive,
  runSessionMutation,
} from "../../sessions/session-controller.lifecycle.js";
import {
  releaseSessionControllerClaim,
  retireSessionControllerInput,
  submitSessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import { getReplyOperationSessionReader } from "../../sessions/session-controller.session-reader.js";
import { getSessionControllerEntryForOperation } from "../../sessions/session-controller.state.js";
import { waitForReplyRunSuccessorAdmission } from "../../sessions/session-controller.wait.js";
import { captureSelfSnooze } from "../../sessions/session-self-snooze.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { createQueueTestRun } from "./queue.test-helpers.js";
import { prepareReplyAgentTurn } from "./reply-agent-turn-preparation.js";
import { admitReplyTurn, runWithReplyOperationLifecycleAdmission } from "./reply-turn-admission.js";
import { resolveReplySessionInitializationOptions } from "./session-initialization-admission.js";
import * as resetCleanup from "./session-reset-cleanup.js";
import {
  initSessionState,
  writeSessionStore as writeSessionStoreFast,
} from "./test/session.test-support.js";
import { createTypingController } from "./typing.js";

export function telegramTurn(sessionKey: string, body: string, from: string) {
  return {
    Body: body,
    RawBody: body,
    CommandBody: body,
    From: from,
    To: "bot",
    ChatType: "direct",
    SessionKey: sessionKey,
    Provider: "telegram",
    Surface: "telegram",
  };
}

type Scope = { agentId: string; storePath: string; sessionKey: string };

async function admit(scope: Scope, sessionId: string, resetTriggered: boolean) {
  const admitted = await admitReplyTurn({ ...scope, sessionId, kind: "visible", resetTriggered });
  assert(admitted.status === "owned" && admitted.databaseClaim, "Expected retained admission");
  const controller = getSessionControllerEntryForOperation(admitted.operation);
  return {
    ...admitted,
    controller,
    databaseClaim: admitted.databaseClaim,
    async [Symbol.asyncDispose]() {
      admitted.operation.complete();
      await waitForReplyRunSuccessorAdmission(scope.sessionKey, null, {
        target: controller.target,
      });
    },
  };
}

function initialize(
  scope: Scope,
  admitted: Awaited<ReturnType<typeof admit>>,
  body: string,
  reset?: { mode: "idle"; idleMinutes: number },
) {
  return runWithReplyOperationLifecycleAdmission(admitted.operation, () =>
    initSessionState({
      cfg: { session: { store: scope.storePath, ...(reset ? { reset } : {}) } },
      ctx: telegramTurn(scope.sessionKey, body, "initialization-user"),
      replyOperation: admitted.operation,
    }),
  );
}

export function registerSessionInitializationAdmissionTests({
  makeStorePath,
}: {
  makeStorePath: (prefix: string, agentId?: string) => Promise<string>;
}) {
  const makeScope = async (name: string, sessionKey = `agent:main:${name}`) => ({
    agentId: "main",
    storePath: await makeStorePath(`openclaw-${name}-`, "main"),
    sessionKey,
  });
  const seed = (scope: Scope, sessionId: string, lifecycleRevision: string) =>
    upsertSessionEntryCore(scope, {
      sessionId,
      lifecycleRevision,
      updatedAt: Date.now(),
      sessionStartedAt: Date.now(),
    });
  it("refuses a scheduled turn whose owner requires a sandbox in an existing host session", async () => {
    const startTurn = (scope: Scope) =>
      initSessionState({
        cfg: { session: { store: scope.storePath } },
        ctx: {
          ...telegramTurn(scope.sessionKey, "run this on the host", "scheduled-guest"),
          SessionCreation: {
            via: "cron",
            actor: { type: "human", source: "profile", id: "profile-guest" },
            sandbox: "required",
          },
        },
      });
    const hostScope = await makeScope("sandbox-required-host-session");
    await seed(hostScope, "host-session", "host-generation");
    await expect(startTurn(hostScope)).rejects.toThrow(/requires a sandboxed session/u);
    expect(loadSessionEntry({ ...hostScope, readConsistency: "latest" })?.sandbox).toBeUndefined();
    const sandboxedScope = await makeScope("sandbox-required-own-session");
    await upsertSessionEntryCore(sandboxedScope, {
      sessionId: "sandboxed-session",
      updatedAt: Date.now(),
      sessionStartedAt: Date.now(),
      sandbox: "required",
    });
    expect((await startTurn(sandboxedScope)).sessionId).toBe("sandboxed-session");
    const created = await startTurn(await makeScope("sandbox-required-new-session"));
    expect(created.sessionEntry.sandbox).toBe("required");
  });
  it.each(["queued", "committed", "channel"] as const)(
    "doesn't count %s input again at dispatch or promotion",
    async (kind) => {
      const scope = await makeScope("self-snooze-input-order");
      const target = { ...scope, sessionId: "ordered-input" };
      await seed(scope, target.sessionId, "original-revision");
      const initializeInput = (recorder?: ReturnType<typeof createUserTurnTranscriptRecorder>) =>
        initSessionState({
          ...resolveReplySessionInitializationOptions({ userTurnTranscriptRecorder: recorder }),
          cfg: { session: { store: scope.storePath } },
          ctx: telegramTurn(scope.sessionKey, "Follow up", "test-user"),
        });
      const first = captureSelfSnooze(target);
      const channel = kind === "channel";
      try {
        if (channel) {
          await initializeInput();
        }
        const recorder = createUserTurnTranscriptRecorder({
          target: { ...target, sessionEntry: undefined },
          input: { text: "Follow up", idempotencyKey: kind },
          inputAlreadyAccepted: channel,
        });
        if (kind === "queued") {
          expect(await recorder.stageApproved!({ runId: kind, assertCurrent() {} })).toBe(true);
        } else if (!channel) {
          expect(await recorder.persistApproved()).toBeDefined();
        }
        expect(first.current()).toBe(false);
        const newer = captureSelfSnooze(target);
        try {
          if (!channel) {
            await initializeInput(recorder);
          } else {
            expect(await recorder.stageApproved!({ runId: kind, assertCurrent() {} })).toBe(true);
          }
          expect(await recorder.persistApproved()).toBeDefined();
          expect(newer.current()).toBe(true);
        } finally {
          recorder.releasePendingInput?.();
          newer.release();
        }
      } finally {
        first.release();
      }
    },
  );
  it("blocks secondary reply initialization until its canonical Template admission completes", async () => {
    const scope = await makeScope("template-secondary-admission");
    const canonicalKey = "agent:main:main";
    const entry = { sessionId: "template-canonical", updatedAt: Date.now() };
    await writeSessionStoreFast(scope.storePath, {
      [canonicalKey]: {
        ...entry,
        initializationPending: true,
        templateInitialization: {
          source: { packageName: "@openclaw/admission-fixture", version: "1.0.0" },
          agentConfig: {},
          workspaceIdentity: "verified-workspace",
        },
      },
    });
    const initializeSecondary = () =>
      initSessionState({
        cfg: { session: { store: scope.storePath } },
        ctx: telegramTurn(scope.sessionKey, "hello", "template-user"),
      });
    await expect(initializeSecondary()).rejects.toThrow("Template setup is still initializing");
    expect(loadSessionEntry(scope)).toBeUndefined();
    await writeSessionStoreFast(scope.storePath, { [canonicalKey]: entry });
    const initialized = await initializeSecondary();
    expect(initialized.sessionKey).toBe(scope.sessionKey);
    expect(loadSessionEntry(scope)?.sessionId).toBe(initialized.sessionId);
  });
  it.each(["same-id", "new-id", "created", "reset-before-read"] as const)(
    "hands the acknowledged %s initialization to a fresh view of its original admission",
    async (kind) => {
      const sessionKey = kind === "new-id" ? "agent:main:acp:handoff" : "agent:main:handoff";
      const scope = await makeScope("initialization-admission", sessionKey);
      const originalId = "before-initialization";
      if (kind !== "created") {
        await seed(scope, originalId, "before-initialization");
      }
      await using admitted = await admit(scope, originalId, kind !== "created");
      const previousReader = getReplyOperationSessionReader(admitted.operation);
      const initialized = await initialize(scope, admitted, kind === "created" ? "hello" : "/new");
      expect(initialized.sessionEntry.lifecycleRevision).not.toBe("before-initialization");
      expect(initialized.sessionId === originalId).toBe(
        kind === "same-id" || kind === "reset-before-read",
      );
      expect(admitted.databaseClaim.isCurrent()).toBe(false);
      if (previousReader) {
        await expect(
          previousReader.withRead(
            { sessionKeys: [sessionKey] },
            () => {},
            () => "obsolete",
          ),
        ).rejects.toThrow("released");
      }
      const reader = getReplyOperationSessionReader(admitted.operation);
      assert(reader, "Acknowledged initialization must retain its new reader");
      const read = () =>
        reader.withRead(
          { sessionKeys: [sessionKey] },
          () => {},
          (cohort) => cohort.entries.find((row) => row.sessionKey === sessionKey)?.entry,
        );
      if (kind === "reset-before-read") {
        await upsertSessionEntryCore(scope, {
          ...initialized.sessionEntry,
          lifecycleRevision: "later-reset-after-acknowledgment",
        });
        await expect(read()).rejects.toThrow("Session entry changed during read");
      } else {
        await expect(read()).resolves.toMatchObject({
          sessionId: initialized.sessionId,
          lifecycleRevision: initialized.sessionEntry.lifecycleRevision,
        });
      }
    },
  );
  it("stages first-turn input through its initialized owner without opening the legacy locator", async () => {
    const scope = await makeScope("initialization-input-custody");
    const text = "Keep this first request before maintenance.";
    const idempotencyKey = "first-turn-input-custody";
    await using admitted = await admit(scope, "initializing-input", false);
    const initialized = await initialize(scope, admitted, text);
    const target = {
      ...scope,
      sessionId: initialized.sessionId,
      sessionEntry: initialized.sessionEntry,
    };
    const recorder = createUserTurnTranscriptRecorder({
      input: { text, idempotencyKey },
      target,
      updateMode: "none",
    });
    let gatewayInput: ReturnType<typeof acquireSessionInputActor> | undefined;
    bindUserTurnInputActor(recorder, {
      phase: "acceptInput",
      acquire: () =>
        (gatewayInput ??= acquireSessionInputActor(
          {
            ...scope,
            target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] },
          },
          { assertCurrent() {}, assertReadable() {} },
        )),
    });
    const queued = createQueueTestRun({ prompt: text, messageId: idempotencyKey });
    const followupRun = {
      ...queued,
      userTurnTranscriptRecorder: recorder,
      run: {
        ...queued.run,
        agentId: scope.agentId,
        sessionId: target.sessionId,
        sessionKey: scope.sessionKey,
        config: { session: { store: scope.storePath } },
      },
    };
    const input = submitSessionControllerInput(
      scope.sessionKey,
      followupRun,
      { mode: "followup" },
      {
        protocolRunId: idempotencyKey,
        storePath: scope.storePath,
      },
    );
    const typing = createTypingController({});
    const checkpoint = new Error("first-turn input reached the maintenance boundary");
    let releaseSourceAdmission: (() => Promise<void>) | undefined;
    try {
      expect(existsSync(scope.storePath)).toBe(false);
      const prepared = await prepareReplyAgentTurn({
        queued: followupRun,
        kind: "visible",
        providedReplyOperation: admitted.operation,
        onOperationOwned: () => true,
        defaults: {
          typing,
          typingMode: "never",
          defaultModel: queued.run.model,
          sessionEntry: target.sessionEntry,
          sessionStore: initialized.sessionStore,
          sessionKey: scope.sessionKey,
          storePath: scope.storePath,
          opts: { runId: idempotencyKey },
        },
        signalRunStart: async () => {
          expect(await listSessionPendingInputs(target)).toMatchObject({
            total: 1,
            items: [{ state: "queued", message: { role: "user", content: text, idempotencyKey } }],
          });
          expect(existsSync(scope.storePath)).toBe(false);
          throw checkpoint;
        },
      });
      assert(prepared.kind === "admitted", "First-turn preparation must retain its admitted owner");
      releaseSourceAdmission = prepared.turn.releaseSourceAdmission;
      expect(prepared.turn.preflightError).toBe(checkpoint);
      expect(existsSync(scope.storePath)).toBe(false);
    } finally {
      try {
        await releaseSourceAdmission?.();
      } finally {
        admitted.operation.complete();
        try {
          const claim = input.claim;
          if (claim) {
            releaseSessionControllerClaim(claim);
            await claim.settlement.promise;
          } else {
            retireSessionControllerInput(input);
            await input.settlement.promise;
          }
        } finally {
          typing.cleanup();
          await (await gatewayInput?.catch(() => undefined))?.actor.release();
        }
      }
    }
  });

  it.for(["prepared", "retiring"] as const)(
    "joins reply close while the initialization handoff is %s",
    async (stage, { signal }) => {
      const scope = await makeScope("initialization-close");
      const { sessionKey } = scope;
      const sessionId = "initialization-close";
      await seed(scope, sessionId, "before-close");
      await using admitted = await admit(scope, sessionId, true);
      const previous = admitted.databaseClaim;
      assert(
        "kind" in previous && typeof previous.afterTransition === "function",
        "Expected initialization handoff",
      );
      const prepare = previous.afterTransition.bind(previous);
      const prepared = createDeferred<Awaited<ReturnType<typeof prepare>>>();
      const paused = createDeferred();
      const continueHandoff = createDeferred();
      const pause = async (currentStage: typeof stage) => {
        if (stage === currentStage) {
          paused.resolve();
          await continueHandoff.promise;
        }
      };
      const prepareSpy = vi
        .spyOn(previous, "afterTransition")
        .mockImplementation(async (...args) => {
          const next = await prepare(...args);
          prepared.resolve(next);
          await pause("prepared");
          return next;
        });
      const release = previous.release.bind(previous);
      const releaseSpy =
        stage === "retiring"
          ? vi.spyOn(previous, "release").mockImplementation(async () => {
              await release();
              await pause("retiring");
            })
          : undefined;
      let initialization: ReturnType<typeof initSessionState> | undefined;
      let closing: ReturnType<typeof waitForReplyRunSuccessorAdmission> | undefined;
      try {
        initialization = initialize(scope, admitted, "/new");
        void initialization.catch(() => {});
        await withinTest(
          awaitGateBeforeSettlement(
            paused.promise,
            initialization,
            `Initialization settled before its ${stage} handoff`,
          ),
          signal,
        );
        const next = await prepared.promise;
        admitted.operation.complete();
        expect(previous.isCurrent()).toBe(false);
        if (stage === "retiring") {
          expect(next.isCurrent()).toBe(false);
        }
        let closed = false;
        closing = waitForReplyRunSuccessorAdmission(sessionKey, null, {
          target: admitted.controller.target,
        }).then((result) => {
          closed = true;
          return result;
        });
        await yieldImmediate();
        expect(closed).toBe(false);
        continueHandoff.resolve();
        await expect(withinTest(initialization, signal)).rejects.toThrow(
          "Session reader operation is no longer current",
        );
        expect(await withinTest(closing, signal)).toMatchObject({ settled: true });
        expect(next.isCurrent()).toBe(false);
        expect(admitted.controller.active).toBeUndefined();
      } finally {
        continueHandoff.resolve();
        prepareSpy.mockRestore();
        releaseSpy?.mockRestore();
        admitted.operation.complete();
        await Promise.allSettled([initialization, closing]);
      }
    },
  );

  it("recovers initialization start time in its admitted cohort without a second header phase", async () => {
    const scope = await makeScope("initialization-header");
    const { storePath, sessionKey } = scope;
    const sessionId = "initialization-header";
    const startedAt = 1_700_000_000_123;
    await replaceTranscriptEvents({ ...scope, sessionId }, [
      { type: "session", version: 3, id: sessionId, timestamp: new Date(startedAt).toISOString() },
    ]);
    await writeSessionStoreFast(storePath, {
      [sessionKey]: {
        sessionId,
        lifecycleRevision: "header-generation",
        skillsSnapshot: { prompt: "retained skills", skills: [] },
        updatedAt: Date.now(),
        lastInteractionAt: Date.now(),
      },
    });
    expect(loadSessionEntry(scope)?.sessionStartedAt).toBeUndefined();
    await using admitted = await admit(scope, sessionId, false);
    const reader = getReplyOperationSessionReader(admitted.operation);
    assert(reader);
    const reads = vi.spyOn(reader, "withRead");
    onTestFinished(() => reads.mockRestore());
    const separateHeaderPhase = vi.spyOn(lifecycleReads, "resolveSessionLifecycleTimestampsAsync");
    onTestFinished(() => separateHeaderPhase.mockRestore());
    const initialized = await initialize(scope, admitted, "hello", {
      mode: "idle",
      idleMinutes: 60,
    });
    expect(initialized.isNewSession).toBe(false);
    expect(initialized.sessionEntry).toMatchObject({
      sessionId,
      lifecycleRevision: "header-generation",
      sessionStartedAt: startedAt,
      skillsSnapshot: { prompt: "retained skills", skills: [] },
    });
    const restore = reads.mock.calls.find(([request]) => request.includeColdMetadata);
    expect(restore?.[0].snapshotFields).toEqual([]);
    expect(admitted.databaseClaim.isCurrent()).toBe(true);
    expect(separateHeaderPhase).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "reuses a fresh replacement without interrupting its work",
      body: "continue",
      expectedInterruption: false,
    },
    {
      name: "reacquires a changed identity before an explicit reset",
      body: "/new",
      expectedInterruption: true,
    },
  ])("$name", async ({ body, expectedInterruption }) => {
    const storePath = await makeStorePath("openclaw-rollover-revalidation-");
    const sessionKey = "agent:main:telegram:dm:rollover-revalidation";
    const staleSessionId = "stale-session-before-revalidation";
    const replacementSessionId = "fresh-replacement-before-revalidation";
    const postDrainSessionId = "replacement-created-during-drain";
    const finalGapSessionId = "replacement-created-before-destructive-write";
    await writeSessionStoreFast(storePath, {
      [sessionKey]: {
        sessionId: staleSessionId,
        updatedAt: Date.now() - 10 * 60_000,
      },
    });

    let replacementInterrupted = false;
    let replacementIdentityFenced = false;
    let postDrainIdentityFenced = false;
    let finalGapIdentityFenced = false;
    let postDrainAdmission: Awaited<ReturnType<typeof beginSessionEffect>> | undefined;
    let finalGapAdmission: Awaited<ReturnType<typeof beginSessionEffect>> | undefined;
    const cleanupPrepared = createDeferred();
    let postDrainFinalization = Promise.resolve();
    let finalGapRebind = Promise.resolve();
    let releaseReplacementAdmission = () => {};
    const replacementAdmission = await beginSessionEffect({
      scope: storePath,
      identities: [replacementSessionId],
      assertAllowed: () => {},
      onInterrupt: () => {
        replacementInterrupted = true;
        replacementIdentityFenced = isSessionMutationActive(storePath, [replacementSessionId]);
        if (!expectedInterruption) {
          releaseReplacementAdmission();
          return;
        }
        postDrainFinalization = cleanupPrepared.promise
          .then(() =>
            runExclusiveSessionStoreWrite(storePath, async () => {
              await writeSessionStoreFast(storePath, {
                [sessionKey]: { sessionId: postDrainSessionId, updatedAt: Date.now() },
              });
            }),
          )
          .then(async () => {
            let releasePostDrainAdmission = () => {};
            postDrainAdmission = await beginSessionEffect({
              scope: storePath,
              identities: [postDrainSessionId],
              assertAllowed: () => {},
              onInterrupt: () => {
                postDrainIdentityFenced = isSessionMutationActive(storePath, [postDrainSessionId]);
                releasePostDrainAdmission();
                finalGapRebind = runExclusiveSessionStoreWrite(storePath, async () => {
                  await writeSessionStoreFast(storePath, {
                    [sessionKey]: { sessionId: finalGapSessionId, updatedAt: Date.now() },
                  });
                  let releaseFinalGapAdmission = () => {};
                  finalGapAdmission = await beginSessionEffect({
                    scope: storePath,
                    identities: [finalGapSessionId],
                    assertAllowed: () => {},
                    onInterrupt: () => {
                      finalGapIdentityFenced = isSessionMutationActive(storePath, [
                        finalGapSessionId,
                      ]);
                      releaseFinalGapAdmission();
                    },
                  });
                  releaseFinalGapAdmission = finalGapAdmission.release;
                });
              },
            });
            releasePostDrainAdmission = postDrainAdmission.release;
          })
          .finally(releaseReplacementAdmission);
      },
    });
    releaseReplacementAdmission = replacementAdmission.release;

    const { resolve: signalMutationStarted, promise: mutationStarted } = createDeferred();
    const { resolve: releaseMutation, promise: mutationGate } = createDeferred();
    const blockingMutation = runSessionMutation({
      scope: storePath,
      identities: [sessionKey, staleSessionId],
      run: async () => {
        signalMutationStarted();
        await mutationGate;
      },
    });
    await mutationStarted;

    const { resolve: signalWriterStarted, promise: writerStarted } = createDeferred();
    const { resolve: releaseWriter, promise: writerGate } = createDeferred();
    const blockingWriter = runExclusiveSessionStoreWrite(storePath, async () => {
      signalWriterStarted();
      await writerGate;
    });
    await writerStarted;

    const prepareCleanup = resetCleanup.prepareSessionResetCleanupGuard;
    const cleanupSpy = vi
      .spyOn(resetCleanup, "prepareSessionResetCleanupGuard")
      .mockImplementation(async (params) => {
        const cleanup = await prepareCleanup(params);
        if (params.expectedSession?.sessionId === replacementSessionId) {
          cleanupPrepared.resolve();
          await postDrainFinalization.catch((error: unknown) => {
            cleanup.release();
            throw error;
          });
        }
        return cleanup;
      });
    const initialization = initSessionState({
      ctx: telegramTurn(sessionKey, body, "user-rollover-revalidation"),
      cfg: {
        session: { store: storePath, reset: { mode: "idle", idleMinutes: 1 } },
      } as OpenClawConfig,
    });
    const replaceSession = runExclusiveSessionStoreWrite(storePath, async () => {
      await writeSessionStoreFast(storePath, {
        [sessionKey]: { sessionId: replacementSessionId, updatedAt: Date.now() },
      });
    });

    try {
      releaseWriter();
      await blockingWriter;
      await replaceSession;
      releaseMutation();
      await blockingMutation;

      const result = await initialization;
      await postDrainFinalization;
      await finalGapRebind;
      expect(replacementInterrupted).toBe(expectedInterruption);
      if (expectedInterruption) {
        expect(replacementIdentityFenced).toBe(true);
        expect(postDrainIdentityFenced).toBe(true);
        expect(finalGapIdentityFenced).toBe(true);
        expect(result.sessionId).toBe(finalGapSessionId);
      } else {
        expect(result.sessionId).toBe(replacementSessionId);
      }
    } finally {
      releaseWriter();
      releaseMutation();
      cleanupPrepared.resolve();
      cleanupSpy.mockRestore();
      replacementAdmission.release();
      postDrainAdmission?.release();
      finalGapAdmission?.release();
      await Promise.allSettled([blockingWriter, replaceSession, blockingMutation, initialization]);
      await postDrainFinalization.catch(() => {});
      await finalGapRebind.catch(() => {});
    }
  });
}
