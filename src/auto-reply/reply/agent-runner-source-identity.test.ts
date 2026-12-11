import { expect, it } from "vitest";
import { buildAgentRunBlockedUserMessage } from "../../agents/harness/before-agent-run.js";
import {
  listSessionPendingInputs,
  loadSessionEntry,
  loadTranscriptEvents,
} from "../../config/sessions/session-accessor.js";
import { resolveStartupRestartMarker } from "../../gateway/session-restart-resume-discovery.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { captureCurrentReplyMessageInjectionTarget } from "../../sessions/session-controller.message-injection.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { createDeliverySuite } from "./agent-runner-delivery-suite.test-support.js";
import { createReplyActorFixture } from "./reply-actor.test-support.js";
import { createReplyInputAdmission } from "./reply-input-admission.js";

const { createFixture } = createDeliverySuite();

it("binds the admitted source identity for ordinary steering", async () => {
  const fixture = await createFixture();
  const { storePath, replyOperation: operation, followupRun } = fixture.context;
  const sessionKey = fixture.context.sessionKey!;
  await fixture.replace({ sessionId: fixture.sessionId, updatedAt: 1 });
  await using actor = createReplyActorFixture({
    agentId: "main",
    storePath,
    sessionKey,
    getSessionId: () => operation.sessionId,
    operation,
  });
  await actor.bind();
  operation.attachBackend({
    kind: "embedded",
    runId: "backend-run",
    cancel: () => {},
    messageInjection: { isAvailable: () => true, queueMessage: async () => {} },
  });
  const input = createReplyInputAdmission({
    followupRun,
    replyOperation: operation,
    runId: "backend-run",
    sourceTurnId: "current-source",
    sessionKey,
    storePath,
    setEntry: () => {},
  });
  await input.admitUserTurn();
  expect(captureCurrentReplyMessageInjectionTarget(sessionKey)).toMatchObject({
    sourceTurnId: "current-source",
  });
});

it("transfers queued input into durable running custody before source adoption", async () => {
  const fixture = await createFixture();
  const { storePath, replyOperation, followupRun, runId } = fixture.context;
  const sessionKey = fixture.context.sessionKey!;
  const target = { agentId: "main", sessionId: fixture.sessionId, sessionKey, storePath };
  // A stopped run leaves its writer claim behind; the queued run must take it over.
  await fixture.replace({
    sessionId: fixture.sessionId,
    updatedAt: 1,
    status: "done",
    activeWriterRunId: "stopped-run",
  });
  const recorder = createUserTurnTranscriptRecorder({
    input: { text: "Queued input must survive adoption", idempotencyKey: `${runId}:user` },
    target: { ...target, sessionEntry: { sessionId: fixture.sessionId, updatedAt: 1 } },
  });
  followupRun.userTurnTranscriptRecorder = recorder;
  await recorder.stageApproved!({ runId, assertCurrent() {} });
  expect((await listSessionPendingInputs(target)).items).toHaveLength(1);
  await using actor = createReplyActorFixture({
    ...target,
    getSessionId: () => fixture.sessionId,
    operation: replyOperation,
  });
  await actor.bind();
  const input = createReplyInputAdmission({
    followupRun,
    replyOperation,
    runId,
    sessionKey,
    storePath,
    sourceTurnId: `${runId}:user`,
    setEntry() {},
  });
  try {
    await input.admitUserTurn(recorder);
    // No runtime start or adoption callback has run. The append transaction
    // must already own recovery once it has consumed the queued row.
    expect((await listSessionPendingInputs(target)).items).toEqual([]);
    const entry = loadSessionEntry(target);
    expect(entry).toMatchObject({
      lifecycleRunId: runId,
      activeWriterRunId: runId,
      abortedLastRun: false,
    });
    expect(entry?.status).toBeUndefined();
    expect(entry?.startedAt).toBeGreaterThanOrEqual(replyOperation.startedAtMs);
    expect(await loadTranscriptEvents(target)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.objectContaining({
            role: "user",
            content: "Queued input must survive adoption",
          }),
        }),
      ]),
    );
  } finally {
    recorder.finishPendingInput?.("interrupted", "failed");
    await recorder.waitForPendingInputSettlement?.();
  }
});

it("keeps pending input as the sole recovery owner while before_agent_run is pending and redacts on block", async () => {
  const registry = createEmptyPluginRegistry();
  registry.typedHooks.push({
    pluginId: "policy-gate",
    hookName: "before_agent_run",
    handler: async () => ({ outcome: "block", reason: "secret-policy", message: "Blocked." }),
    source: "test",
  });
  initializeGlobalHookRunner(registry);
  try {
    const fixture = await createFixture();
    const { storePath, replyOperation, followupRun, runId } = fixture.context;
    const sessionKey = fixture.context.sessionKey!;
    const target = { agentId: "main", sessionId: fixture.sessionId, sessionKey, storePath };
    await fixture.replace({
      sessionId: fixture.sessionId,
      updatedAt: 1,
      status: "done",
      activeWriterRunId: "stopped-run",
    });
    const recorder = createUserTurnTranscriptRecorder({
      input: { text: "TOP_SECRET_PROMPT_211446", idempotencyKey: `${runId}:user` },
      target: { ...target, sessionEntry: { sessionId: fixture.sessionId, updatedAt: 1 } },
    });
    followupRun.userTurnTranscriptRecorder = recorder;
    await recorder.stageApproved!({ runId, assertCurrent() {} });
    expect((await listSessionPendingInputs(target)).items).toHaveLength(1);
    await using actor = createReplyActorFixture({
      ...target,
      getSessionId: () => fixture.sessionId,
      operation: replyOperation,
    });
    await actor.bind();
    const publishedEntries: unknown[] = [];
    const input = createReplyInputAdmission({
      followupRun,
      replyOperation,
      runId,
      sessionKey,
      storePath,
      sourceTurnId: `${runId}:user`,
      setEntry(entry) {
        publishedEntries.push(entry);
      },
    });
    try {
      await input.admitUserTurn(recorder);

      // Raw prompt must not be committed before before_agent_run evaluates, and queued custody stays intact.
      await expect(recorder.persistFallback()).resolves.toBeUndefined();
      expect(recorder.hasPersisted()).toBe(false);
      expect((await listSessionPendingInputs(target)).items).toHaveLength(1);
      expect(await loadTranscriptEvents(target)).toEqual([]);

      // While before_agent_run is pending, lifecycle/writer handoff is also deferred so a crash
      // in a recorded restart window does not classify the session as an orphaned running turn
      // alongside the still-queued input.
      const entryWhilePending = loadSessionEntry(target);
      expect(entryWhilePending).toMatchObject({
        status: "done",
        activeWriterRunId: "stopped-run",
      });
      expect(entryWhilePending?.lifecycleRunId).toBeUndefined();
      expect(publishedEntries).toEqual([]);
      const restartCheck = resolveStartupRestartMarker(entryWhilePending!, true, {
        parked: undefined,
        skip: undefined,
        windows: [{ startedAt: 0, endedAt: Date.now() + 60_000 }],
      });
      expect(restartCheck.orphanedRun).toBeUndefined();
      expect(restartCheck.marker).toBeUndefined();

      // When before_agent_run blocks, persistBlocked commits only the redacted replacement
      // without starting a running lifecycle.
      const redacted = buildAgentRunBlockedUserMessage(runId, {
        message: "Blocked by security policy.",
        blockedBy: "policy-gate",
      });
      await recorder.persistBlocked(redacted);
      expect(recorder.isBlocked()).toBe(true);
      const entryAfterBlock = loadSessionEntry(target);
      expect(entryAfterBlock?.lifecycleRunId).toBeUndefined();
      expect(entryAfterBlock?.status).toBe("done");
      const events = await loadTranscriptEvents(target);
      expect(JSON.stringify(events)).not.toContain("TOP_SECRET_PROMPT_211446");
      expect(JSON.stringify(events)).toContain("Blocked by security policy.");

      // Settling pending input custody transitions the queued row to cancelled without committing raw content.
      recorder.finishPendingInput?.("cancelled", "failed");
      await recorder.waitForPendingInputSettlement?.();
      expect((await listSessionPendingInputs(target)).items).toEqual([
        expect.objectContaining({
          runId,
          state: "cancelled",
          endCause: "failed",
        }),
      ]);
    } finally {
      recorder.finishPendingInput?.("interrupted", "failed");
      await recorder.waitForPendingInputSettlement?.();
    }
  } finally {
    resetGlobalHookRunner();
  }
});

it.each(["approved", "handled"])("commits %s input and writer handoff", async (outcome) => {
  const registry = createEmptyPluginRegistry();
  registry.typedHooks.push({
    pluginId: "policy-gate",
    hookName: "before_agent_run",
    handler: async () => ({ outcome: "pass" }),
    source: "test",
  });
  initializeGlobalHookRunner(registry);
  try {
    const fixture = await createFixture();
    const { storePath, replyOperation, followupRun, runId } = fixture.context;
    const sessionKey = fixture.context.sessionKey!;
    const target = { agentId: "main", sessionId: fixture.sessionId, sessionKey, storePath };
    await fixture.replace({
      sessionId: fixture.sessionId,
      updatedAt: 1,
      status: "done",
      activeWriterRunId: "stopped-run",
    });
    const recorder = createUserTurnTranscriptRecorder({
      input: { text: "Approved user turn after gate", idempotencyKey: `${runId}:user` },
      target: { ...target, sessionEntry: { sessionId: fixture.sessionId, updatedAt: 1 } },
    });
    followupRun.userTurnTranscriptRecorder = recorder;
    await recorder.stageApproved!({ runId, assertCurrent() {} });
    await using actor = createReplyActorFixture({
      ...target,
      getSessionId: () => fixture.sessionId,
      operation: replyOperation,
    });
    await actor.bind();
    const publishedEntries: unknown[] = [];
    const input = createReplyInputAdmission({
      followupRun,
      replyOperation,
      runId,
      sessionKey,
      storePath,
      sourceTurnId: `${runId}:user`,
      setEntry(entry) {
        publishedEntries.push(entry);
      },
    });
    try {
      await input.admitUserTurn(recorder);
      expect(recorder.hasPersisted()).toBe(false);
      expect(await loadTranscriptEvents(target)).toEqual([]);
      expect(loadSessionEntry(target)?.lifecycleRunId).toBeUndefined();

      if (outcome === "handled") {
        await recorder.persistHandledReply?.();
      } else {
        await recorder.persistApproved();
      }
      await recorder.persistFallback();
      expect(recorder.hasPersisted()).toBe(true);
      expect((await listSessionPendingInputs(target)).items).toEqual([]);
      const entryAfterApprove = loadSessionEntry(target);
      expect(entryAfterApprove).toMatchObject({
        lifecycleRunId: runId,
        activeWriterRunId: runId,
        abortedLastRun: false,
      });
      expect(entryAfterApprove?.status).toBeUndefined();
      expect(entryAfterApprove?.startedAt).toBeGreaterThanOrEqual(replyOperation.startedAtMs);
      expect(publishedEntries).toHaveLength(1);
      expect(await loadTranscriptEvents(target)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.objectContaining({
              role: "user",
              content: "Approved user turn after gate",
              ...(outcome === "handled" ? { excludeFromContext: true } : {}),
            }),
          }),
        ]),
      );
    } finally {
      recorder.finishPendingInput?.("interrupted", "failed");
      await recorder.waitForPendingInputSettlement?.();
    }
  } finally {
    resetGlobalHookRunner();
  }
});
