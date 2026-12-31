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
import { startControlProducer } from "./subagent-control-native.test-support.js";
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
  it("bounds a cleanup burst while retaining admitted work when admission closes", async () => {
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
    const announcesStarted = createDeferredCore();
    const gate = createDeferredCore();
    const started: string[] = [];
    const announce = vi.fn(
      async (_params: Parameters<SubagentLifecycleOptions["runSubagentAnnounceFlow"]>[0]) => {
        if (announce.mock.calls.length === 2) {
          announcesStarted.resolve();
        }
        await gate.promise;
        return "delivered" as const;
      },
    );
    const controller = createLifecycleController({
      entry: entries[0]!,
      runs,
      runSubagentAnnounceFlow: announce,
    });
    const runBackgroundWork = controller.runBackgroundWork;
    using preparation = vi.spyOn(controller, "runBackgroundWork");
    preparation.mockImplementation((entry, run) =>
      runBackgroundWork(entry, (release) => {
        if (!started.includes(entry.childSessionKey)) {
          started.push(entry.childSessionKey);
        }
        return run(release);
      }),
    );
    try {
      for (const entry of entries) {
        expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
      }
      await announcesStarted.promise;
      expect(announce).toHaveBeenCalledTimes(2);
      expect(started).toEqual(entries.slice(0, 2).map((entry) => entry.childSessionKey));
      expect(rootWork.getActiveGatewayRootWorkCount()).toBe(entries.length);
      rootWork.markGatewayRestartDraining();
      gate.resolve();
      await joinCleanup(true);
      expect(rootWork.getActiveGatewayRootWorkCount()).toBe(0);
      expect(started).toEqual(entries.map((entry) => entry.childSessionKey));
      expect(announce).toHaveBeenCalledTimes(entries.length);
      expect(new Set(announce.mock.calls.map(([params]) => params.childSessionKey))).toEqual(
        new Set(entries.map((entry) => entry.childSessionKey)),
      );
      expect([...runs.values()].every((entry) => entry.cleanupCompletedAt !== undefined)).toBe(
        true,
      );
    } finally {
      gate.resolve();
      await joinCleanup();
      controller.clearRuntimeState();
      rootWork.resetGatewayWorkAdmission();
    }
  });
}

export function registerDroppedQueuedCleanupTest({
  createRunEntry,
  createLifecycleController,
}: Pick<fixtures.LifecycleTestDrivers, "createRunEntry" | "createLifecycleController">) {
  it("does not announce a result dropped while its cleanup waits for a slot", async () => {
    const joinCleanup = observeRootWork();
    const entries = Array.from({ length: 3 }, (_, index) =>
      createRunEntry({
        runId: `dropped-cleanup-${index}`,
        childSessionKey: `agent:main:subagent:dropped-cleanup-${index}`,
        endedAt: 4_000,
        expectsCompletionMessage: true,
        delivery: { status: "pending" },
      }),
    );
    const dropped = entries[2]!;
    const runs = new Map(entries.map((entry) => [entry.runId, entry]));
    const slotsTaken = createDeferredCore();
    const gate = createDeferredCore();
    const announce = vi.fn(
      async (_params: Parameters<SubagentLifecycleOptions["runSubagentAnnounceFlow"]>[0]) => {
        if (announce.mock.calls.length === 2) {
          slotsTaken.resolve();
        }
        await gate.promise;
        return "delivered" as const;
      },
    );
    const controller = createLifecycleController({
      entry: entries[0]!,
      runs,
      runSubagentAnnounceFlow: announce,
    });
    try {
      for (const entry of entries) {
        expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
      }
      await slotsTaken.promise;
      expect(
        await controller.retireSubagentObligations(dropped, () => {}, {
          requesterNotified: true,
          retirePendingDelivery: true,
        }),
      ).toBe(true);
      gate.resolve();
      await joinCleanup(true);
      expect(announce.mock.calls.map(([params]) => params.childSessionKey)).not.toContain(
        dropped.childSessionKey,
      );
      expect(runs.get(dropped.runId)).toMatchObject({
        delivery: { status: "not_required" },
        cleanupCompletedAt: expect.any(Number),
      });
    } finally {
      gate.resolve();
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
    const runSubagentAnnounceFlow = vi.fn(async () => {
      await cleanupReady.promise;
      // Check before dispatch, which independently detaches an agent turn.
      inheritedStorage = Boolean(getSessionActorStorageBinding({}));
      await dispatch();
      await transcripts.runWithOwnedSessionTranscriptWrite({ sessionKey }, freshTranscriptWrite);
      return "delivered" as const;
    });
    const controller = createLifecycleController({
      entry,
      runSubagentAnnounceFlow,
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
    expect(runSubagentAnnounceFlow).toHaveBeenCalledOnce();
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
        disposition: "delivered",
        deliveredAt: 4_010,
        announcedAt: 4_020,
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
              requesterSettleWake: { status: "pending", attemptCount: 0 },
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

  it("keeps the announce deadline waiting for its live requester, then expires an orphan", async () => {
    await useRetryTimers();
    const finished = createDeferredCore<"undelivered">();
    const announceStarted = createDeferredCore();
    const announce = vi.fn<SubagentLifecycleOptions["runSubagentAnnounceFlow"]>(async () => {
      announceStarted.resolve();
      return finished.promise;
    });
    using run = fixture(
      {
        requesterTurnRunId: "live-expiry-requester",
        delivery: {
          status: "pending",
          requesterDelivery: { state: "waiting", blockingRunId: "live-expiry-requester" },
        },
      },
      { runSubagentAnnounceFlow: announce },
    );
    const requester = startControlProducer(
      run.entry.requesterSessionKey,
      "expiry-requester",
      "/synthetic/requester/sessions.json",
      undefined,
      "live-expiry-requester",
    );
    requester.operation.setPhase("running");
    const progress = setInterval(
      () => requester.operation.watchdog.progress("semantic", "requester-work"),
      60_000,
    );
    const join = observeRootWork();
    try {
      run.controller.startSubagentAnnounceCleanupFlow(run.entry);
      await announceStarted.promise;
      expect(announce).toHaveBeenCalledOnce();
      expect(run.read().delivery?.requesterDelivery).toMatchObject({
        state: "waiting",
        blockingRunId: "live-expiry-requester",
      });
      const signal = announce.mock.calls[0]![0].signal!;
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(requester.operation.result).toBeNull();
      expect(signal.aborted).toBe(false);
      await requester.finish();
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(signal.aborted).toBe(true);
    } finally {
      clearInterval(progress);
      finished.resolve("undelivered");
      await requester.finish();
      await join();
    }
  });

  it.each(["delivered", "expired", "expired during preparation"] as const)(
    "keeps a required final scheduled after detached cleanup failures (%s)",
    async (outcome) => {
      await useRetryTimers();
      const maintenance = setTimeout(() => {}, 30_000);
      const countPendingDescendantRuns = vi.fn<
        SubagentLifecycleOptions["countPendingDescendantRuns"]
      >(async () => {
        throw new Error("descendant preparation failed");
      });
      const runSubagentAnnounceFlow = vi.fn<SubagentLifecycleOptions["runSubagentAnnounceFlow"]>(
        async () => "undelivered",
      );
      using run = fixture(
        {
          outcome: { status: "ok" },
          endedReason: ended.SUBAGENT_ENDED_REASON_COMPLETE,
          delivery: { status: "pending", deadlineAt: Date.now() + 30 * 60_000 },
        },
        { countPendingDescendantRuns, runSubagentAnnounceFlow },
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
        for (let retry = 0; retry < 3; retry += 1) {
          await advanceRetry();
        }
        expect(countPendingDescendantRuns).toHaveBeenCalledTimes(4);
        expect(read().requesterSettleWake).toBeUndefined();
        expect(read().delivery?.status).toBe("pending");
        expect(controller.scheduledResumeTimers.size).toBe(1);
        if (outcome === "delivered") {
          countPendingDescendantRuns.mockResolvedValue(0);
          runSubagentAnnounceFlow.mockResolvedValue("delivered");
        } else if (outcome === "expired") {
          vi.setSystemTime(entry.delivery!.deadlineAt!);
        } else {
          countPendingDescendantRuns.mockImplementationOnce(async () => {
            vi.setSystemTime(entry.delivery!.deadlineAt!);
            throw new Error("descendant preparation crossed delivery deadline");
          });
        }
        await advanceRetry();
        if (outcome === "expired during preparation") {
          await advanceRetry();
        }
        expect(rootWork.getActiveGatewayRootWorkCount()).toBe(0);
        expect(read().delivery?.status).toBe("delivered");
        expect(read().cleanupCompletedAt).toBeTypeOf("number");
        if (outcome !== "delivered") {
          expect(countPendingDescendantRuns).toHaveBeenCalledTimes(outcome === "expired" ? 4 : 5);
          expect(runSubagentAnnounceFlow.mock.lastCall?.[0].signal?.aborted).toBe(true);
        }
        expect(runSubagentAnnounceFlow).toHaveBeenCalledTimes(
          outcome === "expired during preparation" ? 6 : 5,
        );
      } finally {
        await join();
        clearTimeout(maintenance);
      }
    },
  );
}
