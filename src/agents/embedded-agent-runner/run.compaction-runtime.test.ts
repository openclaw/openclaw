import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareCompaction } from "../../../packages/agent-core/src/harness/compaction/compaction.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { refreshSessionEntryFromStore } from "../../auto-reply/reply/agent-runner-core.js";
import {
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import type { ContextEngineRuntimeContext } from "../../context-engine/types.js";
import { onAgentEvent, type AgentEventPayload } from "../../infra/agent-events.js";
import { getReplyOperationSessionReader } from "../../sessions/session-controller.session-reader.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { makeAgentAssistantMessage } from "../test-helpers/agent-message-fixtures.js";
import {
  type RecoveryFixture,
  recoveryCompaction,
  unchangedMaintenance,
  withRecoveryFixture,
} from "./run.compaction-runtime.test-support.js";
import { readCompactionAccountingRecorder as readRecoveryAccountingRecorder } from "./run/compaction-accounting-bridge.js";

type Snapshot = Awaited<ReturnType<RecoveryFixture["snapshot"]>>;

function recoveryTest(
  name: string,
  options: Parameters<typeof withRecoveryFixture>[0],
  proof: Parameters<typeof withRecoveryFixture>[1],
) {
  it(name, () => withRecoveryFixture(options, proof));
}

function expectArchivedEvents(before: Snapshot, after: Snapshot) {
  expect(after.eventDigests.slice(0, before.eventDigests.length)).toEqual(before.eventDigests);
}

function expectCompactionAccounting(fixture: RecoveryFixture) {
  expect(fixture.recoveryState).toMatchObject({
    autoCompactionCount: 1,
    lastCompactionTokensAfter: 3_000,
  });
}

function expectStoppedBeforePublication(fixture: RecoveryFixture) {
  expect(fixture.afterHook).not.toHaveBeenCalled();
  expect(fixture.updates).not.toHaveBeenCalled();
  fixture.expectNoContinuation();
}

function realCompactor(fixture: RecoveryFixture) {
  return expectDefined(
    fixture.compact.getMockImplementation(),
    "Fixture must provide the real append implementation",
  );
}

describe("embedded compaction recovery authority", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("revokes a copied prompt reader before maintenance after overflow", async () => {
    await withRecoveryFixture({ oversized: false }, async (fixture) => {
      const accounting = fixture.recoveryState.beginAttempt(fixture.controller.signal);
      accounting.onCompactionRequestBudget(undefined, () => "Only during recovery");
      accounting.close();
      const compact = realCompactor(fixture);
      const model = {
        provider: "fixture-provider",
        id: "fixture-model",
        api: "openai-completions" as const,
        baseUrl: "https://example.invalid",
      };
      let read: (() => string | undefined) | undefined;
      fixture.compact.mockImplementationOnce(async (params) => {
        const reader = readRecoveryAccountingRecorder(
          params.runtimeContext,
        )?.readOverflowSystemPrompt;
        read = () => reader?.(model);
        expect(read()).toBe("Only during recovery");
        return compact(params);
      });
      await expect(fixture.recover()).resolves.toEqual({ action: "retry" });
      expect(expectDefined(read, "captured reader")()).toBeUndefined();
    });
  });

  it("keeps the admitted request identity after compaction rotates the session", async () => {
    await withRecoveryFixture({ oversized: false }, async (fixture) => {
      const writer = await fixture.openWriter();
      const request = {
        role: "user" as const,
        content: "Review this patch; do not publish it.",
        timestamp: 10,
        idempotencyKey: `${fixture.runId}:user`,
      };
      const appended = await writer.appendMessageWithTranscriptAnchorAsync(request);
      const admission = expectDefined(
        appended.anchor,
        "Fixture requires a durable input admission",
      );
      const recorder = createUserTurnTranscriptRecorder({
        target: { ...fixture.target, sessionEntry: fixture.loadEntry() },
        message: request,
      });
      recorder.markRuntimePersisted(request, admission, { appended: false });
      await recorder.waitForRuntimePersistence();
      fixture.runParams.userTurnTranscriptRecorder = recorder;

      const successorId = randomUUID();
      fixture.compact.mockImplementationOnce(async ({ runtimeContext }) => {
        expect(runtimeContext?.requestFromEntryId).toBe(admission.entryId);
        Object.freeze(runtimeContext);
        return recoveryCompaction({ sessionId: successorId });
      });
      await expect(fixture.recover()).resolves.toEqual({ action: "retry" });
      const successorTarget = expectDefined(
        fixture.getSessionTarget(),
        "Compaction must install a successor session target",
      );
      expect(successorTarget.sessionId).toBe(successorId);
      expect(fixture.maintain).toHaveBeenCalledOnce();
      const maintenance = expectDefined(
        fixture.maintain.mock.calls[0]?.[0],
        "Compaction must maintain the successor session",
      );
      expect(maintenance.sessionId).toBe(successorId);
      expect(maintenance.runtimeContext).not.toHaveProperty("requestFromEntryId");
      expect(readRecoveryAccountingRecorder(maintenance.runtimeContext)?.requestFromEntryId).toBe(
        admission.entryId,
      );

      const observation: PersistedUserTurnMessage = {
        role: "user",
        content: "A child reports progress on the active request.",
        timestamp: 12,
        provenance: { kind: "inter_session" },
      };
      await appendTranscriptMessage(successorTarget, {
        cwd: fixture.runParams.workspaceDir,
        eventId: admission.entryId,
        parentId: null,
        message: request,
        now: request.timestamp,
      });
      const observationAppend = await appendTranscriptMessage(successorTarget, {
        cwd: fixture.runParams.workspaceDir,
        message: observation,
        now: observation.timestamp,
      });
      await appendTranscriptMessage(successorTarget, {
        cwd: fixture.runParams.workspaceDir,
        message: makeAgentAssistantMessage({
          content: [{ type: "text", text: "The active review continues." }],
          timestamp: 13,
        }),
        now: 13,
      });

      fixture.compact.mockImplementationOnce(async (params) => {
        const accounting = readRecoveryAccountingRecorder(params.runtimeContext);
        expect(accounting?.requestFromEntryId).toBe(admission.entryId);
        expect(params.runtimeContext).not.toHaveProperty("requestFromEntryId");
        const requestBoundary = accounting?.requestFromEntryId
          ? {
              requestBoundary: {
                entryId: accounting.requestFromEntryId,
                preserve: false,
              },
            }
          : undefined;
        const compactionTarget = expectDefined(
          params.sessionTarget,
          "Recovery compaction must receive the successor target",
        );
        const compactionSessionId = expectDefined(
          compactionTarget.sessionId,
          "Recovery compaction target must identify the successor session",
        );
        expect(compactionSessionId).toBe(successorId);
        const { SessionManager } = await import("../sessions/session-manager.js");
        const successor = await SessionManager.openAsync(
          { ...fixture.target, sessionId: compactionSessionId },
          fixture.runParams.workspaceDir,
        );
        expect(successor.getBranch().at(-2)?.id).toBe(observationAppend.messageId);
        const missingRequest = prepareCompaction(
          successor.getBranch().filter((entry) => entry.id !== admission.entryId),
          { enabled: true, reserveTokens: 1_000, keepRecentTokens: 1 },
          "unresolved",
          requestBoundary,
        );
        expect(missingRequest).toMatchObject({
          ok: false,
          error: { code: "invalid_session" },
        });
        const preparation = prepareCompaction(
          successor.getBranch(),
          { enabled: true, reserveTokens: 1_000, keepRecentTokens: 1 },
          "unresolved",
          requestBoundary,
        );
        if (!preparation.ok) {
          throw preparation.error;
        }
        if (!preparation.value) {
          throw new Error("Expected compactable successor history");
        }
        expect(preparation.value.latestUnresolvedUserRequest).toBe(request.content);
        return recoveryCompaction();
      });
      fixture.recoveryState.overflowRecoveryAttempted = false;
      await expect(fixture.recover()).resolves.toEqual({ action: "retry" });
    });
  });

  it.for(["success", "failure", "abort", "hook notices"] as const)(
    "publishes %s compaction without waiting for optional progress callbacks",
    async (outcome, { signal }) => {
      await withRecoveryFixture({ oversized: outcome === "abort" }, async (fixture) => {
        const before = outcome === "abort" ? await fixture.snapshot() : undefined;
        const entered = createDeferred(),
          release = createDeferred();
        const callbackRelease = createDeferred(),
          callbackEnd = createDeferred();
        const originalCompact = realCompactor(fixture);
        const published: AgentEventPayload[] = [];
        const unsubscribe = onAgentEvent((event) => {
          if (event.runId === fixture.runId && event.stream === "compaction") {
            published.push(event);
          }
        });
        fixture.onAgentEvent.mockImplementation((event) => {
          if (event.stream === "compaction" && event.data.phase === "end") {
            callbackEnd.resolve();
          }
          return callbackRelease.promise;
        });
        fixture.compact.mockImplementationOnce(async (params) => {
          const notify = params.runtimeContext?.onCompactionHookMessages;
          if (outcome === "hook notices" && typeof notify === "function") {
            await notify({ phase: "before", messages: ["Preparing fixture context"] });
          }
          entered.resolve();
          await release.promise;
          params.abortSignal?.throwIfAborted();
          if (outcome === "failure") {
            throw new Error("Fixture compactor failed");
          }
          const result = await originalCompact(params);
          if (outcome === "hook notices" && typeof notify === "function") {
            await notify({ phase: "after", messages: ["Fixture context prepared"] });
          }
          return result;
        });
        const callbackEvents = () => fixture.onAgentEvent.mock.calls.map(([event]) => event);
        const phases = (events: readonly { data: { phase?: unknown } }[]) =>
          events.map((event) => event.data.phase);
        const pending = fixture.recover();
        const settled = pending.then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
        try {
          await awaitGateBeforeSettlement(entered.promise, pending, "Compactor was not held");
          expect(phases(callbackEvents())).toEqual(["start"]);
          expect(phases(published)).toEqual(["start"]);
          if (outcome === "abort") {
            fixture.stop();
          }
          release.resolve();
          const result = await withinTest(settled, signal);
          if (outcome === "abort") {
            expect(result).toEqual({ error: fixture.callerError });
            expect(await fixture.snapshot()).toEqual(before);
            expect(fixture.beforeHook).toHaveBeenCalledOnce();
            expect(fixture.maintain).not.toHaveBeenCalled();
            expect(fixture.recoveryState.autoCompactionCount).toBe(0);
            expectStoppedBeforePublication(fixture);
          } else if (outcome === "failure") {
            expect(result).toMatchObject({ value: { action: "surface" } });
          } else {
            expect(result).toEqual({ value: { action: "retry" } });
          }
          expect(phases(callbackEvents())).toEqual(["start"]);
          callbackRelease.resolve();
          await callbackEnd.promise;
          const events = callbackEvents();
          expect(phases(events)).toEqual([
            "start",
            ...(outcome === "hook notices" ? ["notice", "notice"] : []),
            "end",
          ]);
          const lifecycle = events.filter((event) => event.data.phase !== "notice");
          expect(phases(published)).toEqual(["start", "end"]);
          expect(
            [...lifecycle, ...published].every(
              (event) => event.sessionKey === fixture.target.sessionKey,
            ),
          ).toBe(true);
          expect(lifecycle[0]?.data.itemId).toEqual(expect.any(String));
          expect(lifecycle[1]?.data).toMatchObject({
            itemId: lifecycle[0]?.data.itemId,
            completed: outcome === "success" || outcome === "hook notices",
          });
          if (outcome === "hook notices") {
            expect(
              events
                .filter((event) => event.data.phase === "notice")
                .flatMap((event) => event.data.messages ?? []),
            ).toEqual(["Preparing fixture context", "Fixture context prepared"]);
          }
        } finally {
          fixture.stop();
          release.resolve();
          callbackRelease.resolve();
          await settled;
          unsubscribe();
        }
      });
    },
  );

  it("settles successful no-op engine hooks for overflow recovery", async () => {
    await withRecoveryFixture({ oversized: false }, async (fixture) => {
      const before = await fixture.snapshot();
      const entry = fixture.loadEntry();
      fixture.compact.mockResolvedValueOnce({ ok: true, compacted: false, reason: "proof no-op" });

      await fixture.recover();

      expect(fixture.beforeHook).toHaveBeenCalledTimes(1);
      expect(fixture.afterHook).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ compactedCount: 0 }),
        expect.objectContaining({ sessionKey: fixture.getSessionTarget()?.sessionKey }),
      );
      expect(fixture.maintain).not.toHaveBeenCalled();
      expect(fixture.getCommittedSuccessor()).toBeUndefined();
      expect(fixture.recoveryState.autoCompactionCount).toBe(0);
      expect(fixture.loadEntry()).toEqual(entry);
      expect(await fixture.snapshot()).toEqual(before);
    });
  });

  it.each(["overflow", "checkpoint-failed"] as const)(
    "accepts a healthy declared successor through the host writer (%s)",
    async (kind) => {
      await withRecoveryFixture({ oversized: false, replyAdmission: true }, async (fixture) => {
        const before = fixture.loadEntry();
        const checkpoint = vi.fn(async (context: unknown) => {
          expect(context).toEqual({
            sessionId: before?.sessionId,
            provider: "fixture-provider",
            model: "fixture-model",
            authProfileIdSource: "auto",
            contextTokenBudget: 4_096,
          });
          expect(fixture.loadEntry()).toEqual(before);
          if (kind === "checkpoint-failed") {
            throw new Error("Memory checkpoint unavailable");
          }
          return "completed";
        });
        fixture.runParams.beforeRecoveryCompaction = checkpoint;
        const successorId = randomUUID();
        fixture.compact.mockImplementationOnce(async ({ sessionTarget }) => {
          expect(checkpoint).toHaveBeenCalledOnce();
          expect(sessionTarget).not.toHaveProperty("expectedWriterRunId");
          expect(fixture.loadEntry()?.sessionId).toBe(before?.sessionId);
          return recoveryCompaction({
            summary: "Engine-owned successor context",
            sessionId: successorId,
            sessionTarget: { ...sessionTarget, sessionId: successorId, threadId: "thread-hint" },
          });
        });

        await expect(fixture.recover()).resolves.toEqual({ action: "retry" });

        const after = fixture.loadEntry();
        expect(fixture.getCommittedSuccessor()?.entry).toEqual(after);
        expectCompactionAccounting(fixture);
        expect(fixture.afterHook).toHaveBeenCalledWith(
          expect.objectContaining({ previousSessionId: before?.sessionId }),
          expect.objectContaining({ sessionId: successorId }),
        );
        fixture.assertActive();
        const refresh = () =>
          refreshSessionEntryFromStore({
            ...fixture.target,
            expectedGeneration: after,
            reader: getReplyOperationSessionReader(fixture.replyOperation),
          });
        await expect(refresh()).resolves.toMatchObject({ sessionId: successorId });
        await upsertSessionEntryCore(fixture.target, {
          ...after,
          sessionId: successorId,
          lifecycleRevision: "external-reset-after-compaction",
          updatedAt: Date.now(),
        });
        await expect(refresh()).rejects.toThrow("Session entry changed during read");
      });
    },
  );
  recoveryTest(
    "records successor target and tokens before an identity observer aborts recovery",
    { oversized: false, replyAdmission: true },
    async (fixture) => {
      const { onSessionIdentityMutation } =
        await import("../../sessions/session-lifecycle-events.js");
      const previousSessionId = fixture.loadEntry()?.sessionId;
      const successorId = randomUUID();
      const observe = () => ({
        accepted: fixture.getCommittedSuccessor(),
        count: fixture.recoveryState.autoCompactionCount,
        tokensAfter: fixture.recoveryState.lastCompactionTokensAfter,
      });
      let atObserver: ReturnType<typeof observe> | undefined;
      const unsubscribe = onSessionIdentityMutation((mutation) => {
        if (mutation.kind !== "replace" || mutation.previous.sessionId !== previousSessionId) {
          return;
        }
        atObserver = observe();
        fixture.updates.mockClear();
        fixture.stop();
      });
      fixture.compact.mockResolvedValueOnce(recoveryCompaction({ sessionId: successorId }));
      try {
        await expect(fixture.recover()).rejects.toBe(fixture.callerError);
        expect(atObserver).toMatchObject({
          accepted: {
            sessionId: successorId,
            previousSessionId,
            entry: { sessionId: successorId, activeWriterRunId: fixture.runId },
          },
          count: 1,
          tokensAfter: 3_000,
        });
        expect(fixture.getCommittedSuccessor()).toBe(atObserver?.accepted);
        expect(fixture.loadEntry()?.sessionId).toBe(successorId);
        expect(fixture.maintain).not.toHaveBeenCalled();
        expectStoppedBeforePublication(fixture);
      } finally {
        unsubscribe();
      }
    },
  );

  recoveryTest(
    "keeps overflow recovery read-only when detached without a caller-owned manager",
    { detached: true, oversized: false },
    async (fixture) => {
      const before = await fixture.snapshot();
      const entryBefore = fixture.loadEntry();
      let rewriteError: unknown;
      fixture.compact.mockResolvedValueOnce(
        recoveryCompaction({ summary: "engine-owned context" }),
      );
      fixture.maintain.mockImplementationOnce(async ({ runtimeContext }) => {
        try {
          await runtimeContext?.rewriteTranscriptEntries?.({
            replacements: [fixture.replacement],
          });
        } catch (error) {
          rewriteError = error;
        }
        return unchangedMaintenance();
      });
      fixture.updates.mockClear();

      await expect(fixture.recover()).resolves.toEqual({ action: "retry" });

      expect(await fixture.snapshot()).toEqual(before);
      expect(fixture.loadEntry()).toEqual(entryBefore);
      expect(fixture.getCommittedSuccessor()).toBeUndefined();
      expectCompactionAccounting(fixture);
      expect(fixture.updates).not.toHaveBeenCalled();
      expect(rewriteError).toBeInstanceOf(Error);
      expect(String(rewriteError)).toContain("detached recovery has no caller-owned transcript");
      fixture.assertActive();
    },
  );

  recoveryTest(
    "blocks an ordinary portable SessionManager write inside detached overflow compaction",
    { detached: true, oversized: false },
    async (fixture) => {
      const before = await fixture.snapshot();
      const entryBefore = fixture.loadEntry();
      fixture.updates.mockClear();

      const outcome = await fixture.recover();

      expect(fixture.compact).toHaveBeenCalledOnce();
      await expect.soft(fixture.compact.mock.results[0]?.value).rejects.toBeInstanceOf(Error);
      expect.soft(outcome).toMatchObject({ action: "surface", kind: "compaction_failure" });
      expect.soft(await fixture.snapshot()).toEqual(before);
      expect.soft(fixture.loadEntry()).toEqual(entryBefore);
      expect.soft(fixture.recoveryState).toMatchObject({
        autoCompactionCount: 0,
        lastCompactionTokensAfter: undefined,
      });
      expect(fixture.maintain).not.toHaveBeenCalled();
      expectStoppedBeforePublication(fixture);
    },
  );

  it.each(["closed", "replaced"] as const)(
    "stops overflow recovery when authority is %s without a caller signal",
    async (loss) => {
      await withRecoveryFixture({}, async (fixture) => {
        const before = await fixture.snapshot();
        fixture.updates.mockClear();
        fixture.compact.mockImplementationOnce(async () => {
          await fixture.invalidate(loss);
          throw new Error("engine failed after losing its owner");
        });

        await expect.soft(fixture.recover()).rejects.toBeInstanceOf(Error);

        expect.soft(await fixture.snapshot()).toEqual(before);
        expectStoppedBeforePublication(fixture);
      });
    },
  );

  recoveryTest(
    "retains committed accounting but stops publication after maintenance aborts",
    {},
    async (fixture) => {
      const before = await fixture.snapshot();
      let committed: Snapshot | undefined;
      fixture.maintain.mockImplementationOnce(async () => {
        committed = await fixture.snapshot();
        fixture.updates.mockClear();
        fixture.stop();
        return unchangedMaintenance();
      });
      await expect.soft(fixture.recover()).rejects.toBe(fixture.callerError);
      const after = expectDefined(committed, "maintenance must observe the committed compaction");
      expect(after.eventDigests).toHaveLength(before.eventDigests.length + 1);
      expectArchivedEvents(before, after);
      expect(after.compactionIds).toHaveLength(1);
      expect.soft(await fixture.snapshot()).toEqual(after);
      expectCompactionAccounting(fixture);
      expectStoppedBeforePublication(fixture);
    },
  );

  it.each(["active", "closed", "writer-replaced"] as const)(
    "binds a retained maintenance rewrite to its %s owner",
    async (owner) => {
      await withRecoveryFixture({}, async (fixture) => {
        let retainedRewrite: ContextEngineRuntimeContext["rewriteTranscriptEntries"];
        fixture.maintain.mockImplementationOnce(async ({ runtimeContext }) => {
          retainedRewrite = runtimeContext?.rewriteTranscriptEntries;
          return unchangedMaintenance();
        });
        await expect(fixture.recover()).resolves.toEqual({ action: "retry" });
        const rewriteTranscript = expectDefined(retainedRewrite, "Missing host rewrite capability");
        const before = await fixture.snapshot();
        fixture.updates.mockClear();
        if (owner !== "active") {
          const retainedWriter = await fixture.openWriter();
          await fixture.invalidate(owner);
          if (owner === "writer-replaced") {
            await expect(
              retainedWriter.appendMessageAsync(fixture.replacement.message),
            ).rejects.toThrow();
          }
        }

        const rewrite = rewriteTranscript({ replacements: [fixture.replacement] });
        if (owner === "active") {
          await expect(rewrite).resolves.toMatchObject({ changed: true, rewrittenEntries: 1 });
          const after = await fixture.snapshot();
          expectArchivedEvents(before, after);
          expect(after.leafId).not.toBe(before.leafId);
          expect(fixture.updates).toHaveBeenCalled();
        } else {
          await expect.soft(rewrite).rejects.toBeInstanceOf(Error);
          expect.soft(await fixture.snapshot()).toEqual(before);
          expect(fixture.updates).not.toHaveBeenCalled();
        }
      });
    },
  );

  it.each(["active", "closed"] as const)(
    "requires liveness but no durable claim for %s caller-owned in-memory recovery",
    async (owner) => {
      await withRecoveryFixture({ inMemory: true }, async (fixture) => {
        const before = await fixture.snapshot();
        expect(fixture.loadEntry()).toBeUndefined();
        if (owner === "active") {
          await expect(fixture.recover()).resolves.toEqual({ action: "retry" });
          expect((await fixture.snapshot()).compactionIds).toHaveLength(1);
          expect(fixture.recoveryState.autoCompactionCount).toBe(1);
        } else {
          fixture.compact.mockImplementationOnce(async () => {
            await fixture.invalidate("closed");
            throw new Error("engine failed after in-memory admission closed");
          });
          await expect.soft(fixture.recover()).rejects.toBeInstanceOf(Error);
          expect(await fixture.snapshot()).toEqual(before);
          expect(fixture.afterHook).not.toHaveBeenCalled();
          fixture.expectNoContinuation();
        }
        expect(fixture.loadEntry()).toBeUndefined();
        expect(fixture.getCommittedSuccessor()).toBeUndefined();
      });
    },
  );
});
