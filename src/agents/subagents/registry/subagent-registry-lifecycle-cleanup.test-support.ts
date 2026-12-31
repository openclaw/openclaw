import { expect, it, onTestFinished, vi, type Mock } from "vitest";
import { createMemorySessionActorOwner } from "../../../config/sessions/session-actor-memory.js";
import {
  getSessionActorStorageBinding,
  runWithSessionActorStorage,
} from "../../../config/sessions/session-actor-storage-binding.js";
import * as transcripts from "../../../config/sessions/transcript-write-context.js";
import type { CallGatewayOptions } from "../../../gateway/call.js";
import { dispatchGatewayMethodInProcess } from "../../../gateway/server-plugin-in-process-dispatch.js";
import { createContext as createGatewayContext } from "../../../gateway/server-plugin-in-process-dispatch.test-support.js";
import * as rootWork from "../../../process/gateway-work-admission.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../../state/openclaw-agent-db.paths.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { getOpenClawStateWorkerOwner } from "../../../state/openclaw-state-worker-owner.js";
import { createTestAdmittedRunContext } from "../../admitted-run-context.test-support.js";
import { createRequesterTranscriptWriter } from "../../test-helpers/requester-transcript-writer.test-support.js";
import { withGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";
import * as sessionEntryRuntime from "../announce/subagent-announce-delivery.runtime.js";
import * as ended from "./subagent-lifecycle-events.js";
import { resolveAnnounceRetryDelayMs } from "./subagent-registry-helpers.js";
import { scheduleResumeSubagentRun } from "./subagent-registry-lifecycle-cleanup.js";
import * as fixtures from "./subagent-registry-lifecycle-controller.test-support.js";
import type { SubagentLifecycleOptions } from "./subagent-registry-lifecycle.js";
import { markSubagentRunPausedAfterYield } from "./subagent-registry-run-pause.js";
import { observeRootWork } from "./subagent-registry.browser-cleanup.test-support.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

function capturePostimage(entry: SubagentRunRecord) {
  let latest: SubagentRunRecord | undefined;
  return {
    beforeWrite: ({ postimages }: fixtures.LifecycleFixtureWrite) => {
      const row = postimages.get(entry.runId);
      latest = row ? structuredClone(row) : latest;
    },
    read: () => latest,
  };
}

export function registerCleanupBurstAuthorityTest({
  createRunEntry,
  createLifecycleController,
}: Pick<fixtures.LifecycleTestDrivers, "createRunEntry" | "createLifecycleController">) {
  it.each([false, true])(
    "reports every child of a burst once and leaves the results owed during a restart drain (draining: %s)",
    async (draining) => {
      rootWork.resetGatewayWorkAdmission();
      const joinCleanup = observeRootWork();
      const entries = Array.from({ length: 130 }, (_, index) =>
        createRunEntry({
          runId: `bounded-cleanup-${index}`,
          childSessionKey: `agent:main:subagent:bounded-cleanup-${index}`,
          endedAt: 4_000,
          expectsCompletionMessage: true,
        }),
      );
      const runs = new Map(entries.map((entry) => [entry.runId, entry]));
      const deliver = vi.fn<SubagentLifecycleOptions["deliverSubagentResult"]>(async () => {});
      const controller = createLifecycleController({
        entry: entries[0]!,
        runs,
        deliverSubagentResult: deliver,
      });
      try {
        for (const entry of entries) {
          expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
        }
        expect(rootWork.getActiveGatewayRootWorkCount()).toBe(entries.length);
        if (draining) {
          rootWork.markGatewayRestartDraining();
        }
        await joinCleanup(true);
        expect(rootWork.getActiveGatewayRootWorkCount()).toBe(0);
        expect(deliver).toHaveBeenCalledTimes(entries.length);
        expect(new Set(deliver.mock.calls.map(([run]) => run.childSessionKey))).toEqual(
          new Set(entries.map((entry) => entry.childSessionKey)),
        );
        for (const run of runs.values()) {
          expect(run.delivery?.status).toBe(draining ? "pending" : "delivered");
          expect(run.cleanupCompletedAt !== undefined).toBe(!draining);
        }
      } finally {
        await joinCleanup();
        controller.clearRuntimeState();
        rootWork.resetGatewayWorkAdmission();
      }
    },
  );
}

export function registerDroppedQueuedCleanupTest({
  createRunEntry,
  createLifecycleController,
}: Pick<fixtures.LifecycleTestDrivers, "createRunEntry" | "createLifecycleController">) {
  it("does not announce a result dropped while its cleanup waits for a slot", async () => {
    const joinCleanup = observeRootWork();
    const dropped = createRunEntry({
      endedAt: 4_000,
      expectsCompletionMessage: true,
      delivery: { status: "pending" },
    });
    const gate = createDeferredCore();
    const deliverSubagentResult = vi.fn(async () => {});
    const controller = createLifecycleController({
      entry: dropped,
      deliverSubagentResult,
      countPendingDescendantRuns: async (_childSessionKey, assertCurrent) => {
        assertCurrent();
        return 0;
      },
    });
    const slots = [0, 1].map(() => controller.runBackgroundWork(dropped, () => gate.promise));
    try {
      expect(controller.startSubagentAnnounceCleanupFlow(dropped)).toBe(true);
      expect(
        await controller.retireSubagentObligations(dropped, () => {}, { dropResult: true }),
      ).toBe(true);
      expect(fixtures.readLifecycleRun(dropped).cleanupCompletedAt).toBeUndefined();
      gate.resolve();
      await joinCleanup(true);
      expect(deliverSubagentResult).not.toHaveBeenCalled();
      expect(fixtures.readLifecycleRun(dropped)).toMatchObject({
        delivery: { status: "not_required" },
        cleanupCompletedAt: expect.any(Number),
      });
    } finally {
      gate.resolve();
      await Promise.all(slots);
      await joinCleanup();
      controller.clearRuntimeState();
    }
  });
}

export function registerDetachedCleanupAuthorityTest({
  createRunEntry,
  createLifecycleController,
}: Pick<fixtures.LifecycleTestDrivers, "createRunEntry" | "createLifecycleController">) {
  it("delivers detached cleanup after its requester tool and transcript owners retire", async () => {
    const sessionKey = "agent:main:disposed-cleanup-owner";
    const agentId = "main";
    const path = resolveIncognitoOpenClawAgentSqlitePath({ agentId });
    const owner = createMemorySessionActorOwner({ agentId, path });
    const actor = await owner.acquire(
      { database: owner.identity, sessionKey },
      { assertCurrent() {}, assertReadable() {} },
    );
    onTestFinished(async () => {
      await actor.release();
      owner.close();
    });
    const entry = createRunEntry({
      requesterSessionKey: sessionKey,
      endedAt: 4_000,
      expectsCompletionMessage: true,
      retainAttachmentsOnKeep: true,
    });
    let disposed = false;
    const cleanupReady = createDeferredCore();
    const { requesterTranscriptWrite, withRequesterTranscriptWrite } =
      createRequesterTranscriptWriter(() => disposed);
    const freshTranscriptWrite = vi.fn(async () => {});
    const gatewayContext = createGatewayContext();
    const idempotencyKey = "detached-cleanup-delivery";
    const delivered = { runId: "cleanup-delivery", status: "ok" };
    gatewayContext.dedupe.set(`agent:${idempotencyKey}`, {
      ts: Date.now(),
      ok: true,
      payload: delivered,
    });
    const joinCleanup = observeRootWork();
    const dispatch = vi.fn(() =>
      dispatchGatewayMethodInProcess(
        "agent",
        { message: "Deliver the completed child result.", idempotencyKey },
        {
          expectFinal: true,
          forceSyntheticClient: true,
          resolveGatewayContext: () => gatewayContext,
        },
      ),
    );
    let inheritedStorage: boolean | undefined;
    const deliverSubagentResult = vi.fn(async () => {
      await cleanupReady.promise;
      // Check before dispatch, which independently detaches an agent turn.
      inheritedStorage = Boolean(getSessionActorStorageBinding({}));
      await dispatch();
      await transcripts.runWithOwnedSessionTranscriptWrite({ sessionKey }, freshTranscriptWrite);
    });
    const controller = createLifecycleController({
      entry,
      deliverSubagentResult,
    });

    const assertCurrent = () => {
      if (disposed) {
        throw new Error("requester storage is no longer active");
      }
    };
    await runWithSessionActorStorage(
      { agentId, path, actor, authority: { assertCurrent, authorize: assertCurrent } },
      () =>
        withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey,
            operationalRunInstance:
              createTestAdmittedRunContext("cleanup-requester").operationalRunInstance,
            receiptAuthority: () => {
              if (disposed) {
                throw new Error("agent tool caller authority is no longer active");
              }
            },
          },
          () =>
            transcripts.withOwnedSessionTranscriptWrites(
              { sessionKey, withTranscriptWrite: withRequesterTranscriptWrite },
              async () => {
                expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
              },
            ),
        ),
    );

    disposed = true;
    cleanupReady.resolve();
    await joinCleanup();
    expect(inheritedStorage).toBe(false);
    expect(deliverSubagentResult).toHaveBeenCalledOnce();
    await expect(dispatch.mock.results[0]?.value).resolves.toEqual(delivered);
    expect(freshTranscriptWrite).toHaveBeenCalledOnce();
    expect(fixtures.readLifecycleRun(entry).delivery?.status).toBe("delivered");
    expect(fixtures.readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
    expect(requesterTranscriptWrite).not.toHaveBeenCalled();
  });
}

export function registerDirectSessionCleanupAuthorityTests({
  createRunEntry,
  createLifecycleController,
  completeAndJoinCleanup,
  gatewayMocks,
}: Pick<fixtures.LifecycleTestDrivers, "createRunEntry" | "createLifecycleController"> & {
  completeAndJoinCleanup: fixtures.CompleteLifecycleRun;
  gatewayMocks: {
    callGateway: Mock<(options: CallGatewayOptions) => Promise<Record<string, unknown>>>;
  };
}) {
  it("preserves a delivered receipt while cleaning up a suppressed completion", async () => {
    const entry = createRunEntry({
      endedAt: 4_000,
      outcome: { status: "ok" },
      expectsCompletionMessage: true,
      suppressCompletionDelivery: true,
      delivery: {
        status: "delivered",
        deliveredAt: 4_010,
      },
    });
    const controller = createLifecycleController({ entry });
    const join = observeRootWork();
    expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
    await join();
    expect(fixtures.readLifecycleRun(entry)).toMatchObject({
      delivery: entry.delivery,
      cleanupCompletedAt: expect.any(Number),
    });
  });

  it("commits cancellation of a yielded run before browser cleanup", async () => {
    const entry = createRunEntry({ expectsCompletionMessage: false });
    expect(markSubagentRunPausedAfterYield({ entry, endedAt: 3_000 })).toBe(true);
    const persisted = capturePostimage(entry);
    let committedBeforeCleanup = false;
    const cleanupBrowser = vi.fn(async () => {
      committedBeforeCleanup = persisted.read()?.endedReason === ended.SUBAGENT_ENDED_REASON_KILLED;
    });
    const controller = createLifecycleController({
      entry,
      beforeWrite: persisted.beforeWrite,
      cleanupBrowserSessionsForLifecycleEnd: cleanupBrowser,
    });

    await controller.completeSubagentRun({
      runId: entry.runId,
      endedAt: 4_000,
      outcome: { status: "error", error: "operator cancelled" },
      reason: ended.SUBAGENT_ENDED_REASON_KILLED,
      triggerCleanup: true,
    });

    expect(persisted.read()).toMatchObject({
      endedReason: ended.SUBAGENT_ENDED_REASON_KILLED,
      execution: {
        status: "terminal",
        endedAt: 4_000,
        outcome: { status: "error", error: "operator cancelled" },
      },
      killReconciliation: { killedAt: 4_000 },
    });
    expect(persisted.read()?.pauseReason).toBeUndefined();
    expect(cleanupBrowser).toHaveBeenCalledOnce();
    expect(committedBeforeCleanup).toBe(true);
  });

  it.each(["changed during read", "missing lifecycle revision"] as const)(
    "retires direct cleanup without deleting an unowned child: %s",
    async (kind) => {
      const unversioned = kind === "missing lifecycle revision";
      const entry = createRunEntry({
        cleanup: "delete",
        expectsCompletionMessage: false,
        ...(unversioned
          ? {
              endedAt: 4_000,
              childSessionIdentity: { sessionId: "child-session-id" },
            }
          : { suppressCompletionDelivery: true }),
      });
      const runs = new Map([[entry.runId, entry]]);
      let current = true;
      using sessionRead = vi.spyOn(sessionEntryRuntime, "loadRequesterSessionEntry");
      sessionRead.mockImplementationOnce(async () => {
        current = false;
        return {
          cfg: {},
          canonicalKey: entry.childSessionKey,
          agentId: "main",
          entry: {
            sessionId: "child-session-id",
            updatedAt: 4_000,
            ...(unversioned ? {} : { lifecycleRevision: "child-lifecycle-revision" }),
          },
        };
      });
      const assertCurrent = () => {
        if (!current) {
          throw new Error("Child session changed");
        }
      };
      const postimage = capturePostimage(entry);
      const controller = createLifecycleController({
        entry,
        runs,
        beforeWrite: postimage.beforeWrite,
      });
      if (unversioned) {
        const join = observeRootWork();
        expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
        await join();
        expect(sessionRead).not.toHaveBeenCalled();
        expect(controller.scheduledResumeTimers.size).toBe(0);
      } else {
        await completeAndJoinCleanup(controller, entry, {
          triggerCleanup: true,
          sessionEffects: {
            isCurrent: async () => current,
            assertHostCurrent: assertCurrent,
            assertCurrentEntry: assertCurrent,
          },
        });
        expect(postimage.read()?.execution.status).toBe("terminal");
      }
      expect(gatewayMocks.callGateway).not.toHaveBeenCalled();
      expect(postimage.read()?.execution.suppressSessionEffects).toBe(true);
      expect(runs.has(entry.runId)).toBe(false);
    },
  );
}

export function registerDeliveryRetryOwnerTests({
  createRunEntry,
  createLifecycleController,
  helperMocks,
  waitForLifecycleState,
}: fixtures.LifecycleTestDrivers & {
  helperMocks: { safeRemoveAttachmentsDir: Mock<() => Promise<void>> };
}) {
  async function useRetryTimers() {
    await getOpenClawStateWorkerOwner().close();
    vi.useFakeTimers();
  }

  function fixture(
    overrides: Parameters<typeof createRunEntry>[0] = {},
    options: Omit<fixtures.LifecycleControllerFixtureOptions, "entry"> = {},
  ) {
    const entry = createRunEntry({
      endedAt: Date.now(),
      expectsCompletionMessage: true,
      ...overrides,
    });
    const controller = createLifecycleController({
      entry,
      resumeSubagentRun: () => controller.startSubagentAnnounceCleanupFlow(read()),
      ...options,
    });
    const read = () => fixtures.readLifecycleRun(entry);
    return {
      entry,
      controller,
      read,
      [Symbol.dispose]() {
        helperMocks.safeRemoveAttachmentsDir.mockReset().mockResolvedValue(undefined);
        controller.clearRuntimeState();
        rootWork.resetGatewayWorkAdmission();
        vi.useRealTimers();
      },
    };
  }

  it.each(["recovers", "exhausts"] as const)(
    "retries detached attachment cleanup until it %s",
    async (outcome) => {
      await useRetryTimers();
      helperMocks.safeRemoveAttachmentsDir[
        outcome === "recovers" ? "mockRejectedValueOnce" : "mockRejectedValue"
      ](new Error("cleanup failed"));
      using run = fixture({
        endedAt: 4_000,
        expectsCompletionMessage: false,
        retainAttachmentsOnKeep: false,
      });
      const { entry, controller, read } = run;
      expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
      await waitForLifecycleState(() => expect(read().cleanupHandled).toBe(false));
      expect(vi.getTimerCount()).toBe(1);
      if (outcome === "recovers") {
        expect(read().cleanupCompletedAt).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1_000);
        await waitForLifecycleState(() => expect(read().cleanupCompletedAt).toBeTypeOf("number"));
      } else {
        for (let attempts = 0; attempts < 10 && vi.getTimerCount() > 0; attempts += 1) {
          await vi.runOnlyPendingTimersAsync();
        }
        expect(helperMocks.safeRemoveAttachmentsDir.mock.calls.length).toBeGreaterThan(1);
        expect(helperMocks.safeRemoveAttachmentsDir.mock.calls.length).toBeLessThan(10);
        expect(read().cleanupHandled).toBe(false);
        expect(read().cleanupCompletedAt).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
      }
    },
  );

  it.each(["current", "completed cleanup", "replaced", "cancelled", "stale generation"] as const)(
    "resumes one scheduled delivery only for its current owner (%s)",
    async (state) => {
      const resume = vi.fn();
      using run = fixture(
        state === "completed cleanup"
          ? {
              cleanupCompletedAt: Date.now(),
              cleanupHandled: false,
            }
          : {},
        { resumeSubagentRun: resume },
      );
      const { entry, controller } = run;
      const runs = controller.options.runs;
      await useRetryTimers();
      if (state === "stale generation") {
        const stale = controller.bumpCleanupGeneration(entry);
        const current = controller.bumpCleanupGeneration(entry);
        scheduleResumeSubagentRun(controller, entry, 1_000, current);
        scheduleResumeSubagentRun(controller, entry, 2_000, stale);
      } else {
        controller.scheduleResume(entry, 1_000);
        controller.scheduleResume(entry, 1_000);
        expect(vi.getTimerCount()).toBe(1);
      }
      if (state === "replaced") {
        runs.set(entry.runId, createRunEntry({ ...entry, generation: 2 }));
      } else if (state === "cancelled") {
        controller.clearRuntimeState();
      }
      await vi.advanceTimersByTimeAsync(1_000);
      if (state === "stale generation") {
        expect(resume).toHaveBeenCalledExactlyOnceWith(entry.runId);
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(resume).toHaveBeenCalledTimes(state === "replaced" || state === "cancelled" ? 0 : 1);
      expect(controller.scheduledResumeTimers.size).toBe(0);
      await getOpenClawStateWorkerOwner().close(
        captureOpenClawStateWorkerContext().admission.identity,
      );
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("keeps a required final scheduled after detached cleanup failures", async () => {
    await useRetryTimers();
    const maintenance = setTimeout(() => {}, 30_000);
    const countPendingDescendantRuns = vi.fn<
      SubagentLifecycleOptions["countPendingDescendantRuns"]
    >(async () => {
      throw new Error("descendant preparation failed");
    });
    const deliverSubagentResult = vi.fn(async () => {});
    using run = fixture(
      { outcome: { status: "ok" }, endedReason: ended.SUBAGENT_ENDED_REASON_COMPLETE },
      { countPendingDescendantRuns, deliverSubagentResult },
    );
    const { entry, controller, read } = run;
    const join = observeRootWork();
    const advanceRetry = async () => {
      await vi.advanceTimersByTimeAsync(
        resolveAnnounceRetryDelayMs(countPendingDescendantRuns.mock.calls.length),
      );
      await join(true);
    };
    try {
      controller.startSubagentAnnounceCleanupFlow(entry);
      await join(true);
      expect(read().cleanupHandled).toBe(false);
      for (let retry = 0; retry < 6; retry += 1) {
        await advanceRetry();
      }
      expect(countPendingDescendantRuns).toHaveBeenCalledTimes(7);
      expect(deliverSubagentResult).not.toHaveBeenCalled();
      expect(read().delivery?.status).toBe("pending");
      expect(controller.scheduledResumeTimers.size).toBe(1);
      countPendingDescendantRuns.mockResolvedValue(0);
      await advanceRetry();
      expect(rootWork.getActiveGatewayRootWorkCount()).toBe(0);
      expect(read().delivery?.status).toBe("delivered");
      expect(read().cleanupCompletedAt).toBeTypeOf("number");
      expect(deliverSubagentResult).toHaveBeenCalledOnce();
    } finally {
      await join();
      clearTimeout(maintenance);
    }
  });
}
