import { expect, it, vi } from "vitest";
import { getActiveGatewayRootWorkCount } from "../../../process/gateway-work-admission.js";
import * as admission from "../../../state/agent-database-admission.js";
import {
  mutateRequesterCompletionBatch,
  SubagentCompletionSourceChangedError,
} from "../completion/subagent-completion-admission.store.js";
import * as lifecycle from "./subagent-registry-lifecycle-controller.test-support.js";
import type { SubagentLifecycleOptions } from "./subagent-registry-lifecycle.js";
import { observeRootWork } from "./subagent-registry.browser-cleanup.test-support.js";
import type { RequesterSettleWakeState } from "./subagent-registry.types.js";

const database = { agentId: "main", paths: ["/synthetic/db"], reason: "inspection" };
const inspectionError = (pending = false) =>
  new admission.AgentDatabaseAdmissionError(
    admission.createAgentDatabaseInspectionRefusal({ ...database, pending }),
  );

export function registerRequesterDatabaseAdmissionTests({
  createLifecycleController,
  waitForLifecycleState,
}: Pick<lifecycle.LifecycleTestDrivers, "createLifecycleController" | "waitForLifecycleState">) {
  function fixture(requesterSettleWake?: RequesterSettleWakeState) {
    const entry = lifecycle.createRunEntry({ endedAt: 4_000, requesterSettleWake });
    const warn = vi.fn();
    const settleWake =
      vi.fn<SubagentLifecycleOptions["maybeWakeRequesterAfterAllChildrenSettled"]>();
    const controller = createLifecycleController({
      entry,
      warn,
      maybeWakeRequesterAfterAllChildrenSettled: settleWake,
    });
    const read = () => lifecycle.readLifecycleRun(entry);
    const resume = async () => {
      const join = observeRootWork();
      controller.resumeRequesterSettleWake(entry.runId, read());
      await join();
    };
    return { entry, controller, warn, settleWake, read, resume };
  }

  it("bounds single-run dispatch retries while a fresh requester wake can start", async () => {
    const child = (runId: string, wake: RequesterSettleWakeState) =>
      lifecycle.createRunEntry({
        runId,
        childSessionKey: `agent:main:subagent:${runId}`,
        requesterSessionKey: "agent:main:parent",
        endedAt: 4_000,
        requesterSettleWake: wake,
      });
    const retry = (runId: string) =>
      child(runId, {
        status: "dispatching",
        attemptCount: 1,
        batchRunIds: [runId],
        rearmGeneration: 1,
      });
    const first = retry("first");
    const second = retry("second");
    const stale = retry("stale");
    const third = retry("third");
    const fresh = child("fresh", { status: "pending", attemptCount: 0, rearmGeneration: 1 });
    const runs = new Map([first, second, stale, third, fresh].map((row) => [row.runId, row]));
    const gate = lifecycle.createSubagentTestGate();
    const settle = vi.fn<SubagentLifecycleOptions["maybeWakeRequesterAfterAllChildrenSettled"]>(
      async () => {
        await gate.wait();
        return true;
      },
    );
    const controller = createLifecycleController({
      entry: first,
      runs,
      maybeWakeRequesterAfterAllChildrenSettled: settle,
    });
    const started = () => settle.mock.calls.map(([params]) => params.settledEntry.runId);
    const resume = (row: typeof first) =>
      controller.resumeRequesterSettleWake(row.runId, lifecycle.readLifecycleRun(row));
    const join = observeRootWork();
    try {
      for (const row of [first, second, stale, third, third]) {
        resume(row);
      }
      await waitForLifecycleState(() => expect(started()).toContain(second.runId));
      expect(started()).toEqual(["first", "second"]);
      resume(fresh);
      await waitForLifecycleState(() => expect(started()).toContain(fresh.runId));
      expect(started()).toEqual(["first", "second", "fresh"]);
      await lifecycle.mutateLifecycleRun(stale, (draft) => {
        draft.requesterSettleWake = { status: "pending", attemptCount: 0, rearmGeneration: 2 };
      });
      settle.mock.calls[0]?.[0].onAccepted?.();
      await waitForLifecycleState(() => expect(started()).toContain(third.runId));
    } finally {
      gate.release();
      await join();
    }
    expect(started()).toEqual(["first", "second", "fresh", "third"]);
  });

  it("finishes a committed dispatch after the child was retired without sending twice", async () => {
    const wake: RequesterSettleWakeState = {
      status: "dispatching",
      attemptCount: 1,
      batchRunIds: ["run-1"],
      rearmGeneration: 1,
    };
    const entry = lifecycle.createRunEntry({
      endedAt: 4_000,
      cleanup: "delete",
      retireAfterSettle: true,
      requesterSettleWake: wake,
    });
    const runs = new Map([[entry.runId, entry]]);
    const publish = vi.fn<() => void>().mockImplementationOnce(() => {
      throw new Error("post-commit callback failed");
    });
    const settle = vi.fn<SubagentLifecycleOptions["maybeWakeRequesterAfterAllChildrenSettled"]>(
      async ({ completeBatch, settledEntry }) => {
        await completeBatch(
          [settledEntry],
          wake.rearmGeneration,
          { delivered: true, path: "direct" },
          publish,
        );
        return true;
      },
    );
    const controller = createLifecycleController({
      entry,
      runs,
      maybeWakeRequesterAfterAllChildrenSettled: settle,
    });
    const first = observeRootWork();
    controller.resumeRequesterSettleWake(entry.runId, lifecycle.readLifecycleRun(entry));
    await first();
    await waitForLifecycleState(() => expect(controller.activeRequesterSettleWakes.size).toBe(0));
    expect(publish).toHaveBeenCalledOnce();
    expect(runs.has(entry.runId)).toBe(false);

    // The lifecycle fixture normally edits a live row. A committed retry only
    // reconciles the receipt for the deleted child.
    const mutation = vi.mocked(mutateRequesterCompletionBatch);
    mutation.mockResolvedValueOnce({ applied: true, publication: "published" });
    const retry = observeRootWork();
    const pending = controller.resumePendingRequesterSettlements();
    await retry();
    await waitForLifecycleState(() => expect(controller.activeRequesterSettleWakes.size).toBe(0));
    expect(pending).toBe(true);
    expect(mutation.mock.lastCall?.[0].committed?.result.retiredRunIds).toEqual([entry.runId]);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(settle).toHaveBeenCalledOnce();
    expect(controller.resumePendingRequesterSettlements()).toBe(false);
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  it.each(["ready", "cancelled"])(
    "retains a wake through pending database inspection until %s",
    async (outcome) => {
      const wake: RequesterSettleWakeState = {
        status: "dispatching",
        attemptCount: 1,
        batchRunIds: ["run-1"],
        requesterYieldBatch: true,
        rearmGeneration: 1,
      };
      const { controller, settleWake, read, resume } = fixture(wake);
      const pending = inspectionError(true);
      let ready = false;
      settleWake.mockImplementation(async ({ completeBatch, settledEntry }) => {
        if (!ready) {
          throw pending;
        }
        await completeBatch([settledEntry], wake.rearmGeneration, {
          delivered: true,
          path: "direct",
        });
        return true;
      });
      await resume();
      expect(read().requesterSettleWake).toEqual(wake);
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      expect(settleWake).toHaveBeenCalledOnce();
      ready = outcome === "ready";
      if (!ready) {
        await controller.retireSubagentObligations(read(), () => {}, { requesterNotified: true });
      }
      await resume();
      expect(settleWake).toHaveBeenCalledTimes(outcome === "cancelled" ? 1 : 2);
      expect(read().requesterSettleWake).toBeUndefined();
      expect(getActiveGatewayRootWorkCount()).toBe(0);
    },
  );

  it.each(["ordinary", "inspection-failed"])(
    "settles bookkeeping after a %s wake rejection before attempt admission",
    async (kind) => {
      const { entry, controller, warn, settleWake, read } = fixture();
      settleWake.mockImplementation(async () => {
        throw kind === "inspection-failed" ? inspectionError() : new Error("wake exploded");
      });
      await expect(
        controller.completeCleanupBookkeeping({
          runId: entry.runId,
          entry,
          cleanup: "keep",
          completedAt: 5_000,
        }),
      ).resolves.toBeUndefined();
      await waitForLifecycleState(() => {
        expect(warn).toHaveBeenCalledWith("requester settle wake failed", expect.anything());
        expect(read().requesterSettleWake).toBeUndefined();
      });
    },
  );

  it("yields a superseded wake attempt without a failure warning or settlement", async () => {
    const { entry, controller, warn, settleWake, read } = fixture();
    settleWake.mockImplementation(async () => {
      throw new SubagentCompletionSourceChangedError(
        "Requester completion source changed before continuation admission.",
      );
    });
    const join = observeRootWork();
    await controller.completeCleanupBookkeeping({
      runId: entry.runId,
      entry,
      cleanup: "keep",
      completedAt: 5_000,
    });
    await join();
    expect(settleWake).toHaveBeenCalledOnce();
    expect(warn.mock.calls.map(([message]) => message)).not.toContain(
      "requester settle wake failed",
    );
    expect(read().requesterSettleWake).toBeDefined();
  });
}
