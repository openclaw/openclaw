import { setImmediate } from "node:timers/promises";
import { expect, it, vi, type Mock } from "vitest";
import { createDeferredCore } from "../../../shared/deferred.js";
import { startControlProducer } from "./subagent-control-native.test-support.js";
import {
  SUBAGENT_ENDED_REASON_COMPLETE,
  SUBAGENT_ENDED_REASON_KILLED,
} from "./subagent-lifecycle-events.js";
import {
  createSubagentTestGate,
  readLifecycleRun,
  mutateLifecycleRun,
  type CompleteLifecycleRun,
  type LifecycleTestDrivers,
} from "./subagent-registry-lifecycle-controller.test-support.js";
import { observeRootWork } from "./subagent-registry.browser-cleanup.test-support.js";
import type { SubagentCompletionRequest, SubagentRunRecord } from "./subagent-registry.types.js";

export function registerPrivateCompletionSettlementTests({
  createRunEntry,
  createLifecycleController,
}: Pick<LifecycleTestDrivers, "createRunEntry" | "createLifecycleController">): void {
  it.each([false, true])(
    "holds a private result until its requester's turn has ended (yielded: %s)",
    async (requesterYielded) => {
      const entry = createRunEntry({
        endedAt: Date.now() - 31 * 60_000,
        outcome: { status: "ok" },
        endedReason: SUBAGENT_ENDED_REASON_COMPLETE,
        requesterTurnRunId: "run-requester",
        requesterTurnYielded: requesterYielded || undefined,
        completionTarget: "parent",
        expectsCompletionMessage: true,
        retainAttachmentsOnKeep: true,
        completion: { required: true, resultText: "private child result" },
      });
      const deliverSubagentResult = vi.fn(async () => {});
      const waiting = createDeferredCore();
      const controller = createLifecycleController({
        entry,
        deliverSubagentResult,
        beforeWrite: () => waiting.resolve(),
      });
      const requester = startControlProducer(
        entry.requesterSessionKey,
        "private-result-requester",
        "/synthetic/requester/sessions.json",
        undefined,
        "run-requester",
      );
      requester.operation.setPhase("running");
      const join = observeRootWork();
      try {
        expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
        await waiting.promise;
        if (requesterYielded) {
          requester.operation.yield();
        }
        await setImmediate();
        expect(deliverSubagentResult).not.toHaveBeenCalled();
        expect(readLifecycleRun(entry).delivery?.status).toBe("pending");
        expect(readLifecycleRun(entry).completion?.resultText).toBe("private child result");
      } finally {
        await requester.finish();
        await join();
      }
      expect(deliverSubagentResult).toHaveBeenCalledOnce();
      expect(readLifecycleRun(entry).delivery?.status).toBe("delivered");
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
    },
  );
}

export function makeSubagentCompletion(
  entry: SubagentRunRecord,
  overrides: Omit<Partial<SubagentCompletionRequest>, "runId"> = {},
): SubagentCompletionRequest {
  return {
    runId: entry.runId,
    endedAt: 4_000,
    outcome: { status: "ok" },
    reason: SUBAGENT_ENDED_REASON_COMPLETE,
    triggerCleanup: false,
    terminalReply: { disposition: "visible", text: "final completion reply" },
    ...overrides,
  };
}

export function makeKilledSubagentCompletion(
  entry: SubagentRunRecord,
  overrides: Omit<Partial<SubagentCompletionRequest>, "runId"> = {},
): SubagentCompletionRequest {
  return makeSubagentCompletion(entry, {
    outcome: { status: "error", error: "agent run aborted" },
    reason: SUBAGENT_ENDED_REASON_KILLED,
    terminalReply: undefined,
    ...overrides,
  });
}

export function registerNativeCompletionAuthorityTest({
  createRunEntry,
  createLifecycleController,
  completeRun,
  helperMocks,
}: Omit<LifecycleTestDrivers, "waitForLifecycleState"> & {
  completeRun: CompleteLifecycleRun;
  helperMocks: { persistSubagentSessionTiming: Mock<() => Promise<void>> };
}) {
  it("keeps provisional cancellation when a repeated success has no producer reply evidence", async () => {
    const entry = createRunEntry({
      expectsCompletionMessage: true,
      endedAt: 4_000,
      outcome: { status: "error", error: "killed" },
      endedReason: SUBAGENT_ENDED_REASON_KILLED,
      suppressAnnounceReason: "killed",
      killReconciliation: { killedAt: 4_000, suppressTaskDelivery: true },
      completion: { required: true, resultText: null, capturedAt: 4_000 },
    });
    const original = structuredClone(entry);
    const controller = createLifecycleController({ entry });
    await completeRun(controller, entry, {
      endedAt: 4_001,
      terminalReply: undefined,
      triggerCleanup: false,
    });
    expect(readLifecycleRun(entry)).toEqual(original);
    expect(helperMocks.persistSubagentSessionTiming).not.toHaveBeenCalled();
  });
  it.each(["replacement", "host authority"] as const)(
    "does not commit a captured result after %s retires its owner",
    async (transition) => {
      const entry = createRunEntry({ expectsCompletionMessage: false });
      const runs = new Map([[entry.runId, entry]]);
      await using gate = createSubagentTestGate();
      const beforeWrite = vi.fn();
      let hostCurrent = true;
      const controller = createLifecycleController({
        entry,
        runs,
        beforeWrite,
        captureSubagentCompletionReply: async () => {
          await gate.wait();
          return "old result";
        },
      });
      const pending = completeRun(controller, entry, {
        terminalReply: undefined,
        triggerCleanup: false,
        recoveryCurrent: {
          prepare: async () => true,
          isHostCurrent: () => hostCurrent,
        },
      });
      const settled = gate.track(Promise.allSettled([pending]));
      await gate.entered;
      if (transition === "host authority") {
        hostCurrent = false;
      } else {
        await mutateLifecycleRun(entry, (draft) => {
          draft.generation = (draft.generation ?? 0) + 1;
          draft.execution = {
            status: "terminal",
            endedAt: 3_000,
            outcome: { status: "error", error: "cancelled" },
          };
          draft.endedReason = SUBAGENT_ENDED_REASON_KILLED;
          draft.killReconciliation = { killedAt: 3_000, taskCancellationAccepted: true };
        });
      }
      const successor = runs.get(entry.runId);
      beforeWrite.mockClear();
      gate.release();
      const [result] = await settled;
      expect(result).toMatchObject({
        status: "rejected",
        reason: expect.objectContaining({ message: "Subagent terminal execution changed" }),
      });
      expect(runs.get(entry.runId)).toBe(successor);
      expect(beforeWrite).not.toHaveBeenCalled();
      expect(helperMocks.persistSubagentSessionTiming).not.toHaveBeenCalled();
    },
  );
}
