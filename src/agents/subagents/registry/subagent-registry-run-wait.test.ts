import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import { SqliteWorkerError } from "../../../infra/sqlite-worker-contract.js";
import {
  beginGatewayRestartSignalAdmission,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../../../process/gateway-work-admission.js";
import { closeOpenClawStateDatabaseAsync } from "../../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import * as persistence from "./subagent-registry-persistence.js";
import { withQueuedRegistrationFixture } from "./subagent-registry-queued-registration.test-support.js";

it.each(["during wait", "before retry", "rolled back"] as const)(
  "retries an interrupted wait only when the original gateway can still run it (%s)",
  async (restart) => {
    await withQueuedRegistrationFixture(async (f) => {
      await f.register();
      const entry = f.current();
      f.options.scheduleSweep.mockClear();
      const writes = f.writes;
      const gateway = vi.spyOn(f.options, "callGateway").mockImplementationOnce(async () => {
        if (restart === "during wait") {
          markGatewayRestartDraining();
        }
        throw new Error("gateway closed (1006): transport close");
      });
      const retry = vi.spyOn(f.manager, "waitForSubagentCompletion");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await f.manager.waitForSubagentCompletion(entry.runId, entry);
        expect(gateway).toHaveBeenCalledTimes(1);
        expect(f.options.scheduleSweep).toHaveBeenCalledTimes(restart === "during wait" ? 0 : 1);
        retry.mockClear().mockResolvedValue(undefined);
        if (restart === "before retry") {
          markGatewayRestartDraining();
          resetGatewayWorkAdmission();
        } else if (restart === "rolled back") {
          expect(beginGatewayRestartSignalAdmission()?.rollback()).toBe(true);
        }
        await vi.advanceTimersByTimeAsync(5_000);
        expect(retry).toHaveBeenCalledTimes(restart === "rolled back" ? 1 : 0);
        expect(f.current().execution.endedAt).toBeUndefined();
        expect(f.writes).toBe(writes);
      } finally {
        vi.useRealTimers();
        retry.mockRestore();
        gateway.mockRestore();
        resetGatewayWorkAdmission();
      }
    });
  },
);

it.each(["live", "closing"] as const)(
  "settles failed completion recovery with a %s state database",
  async (lifecycle) => {
    await withQueuedRegistrationFixture(async (f) => {
      await f.register();
      await f.change((draft) => {
        draft.execution = { status: "terminal", startedAt: 1, endedAt: 2 };
        draft.cleanupHandled = true;
      });
      const original = f.current();
      const before = structuredClone(original);
      const persisted = f.stored();
      expect(persisted).toBeDefined();
      const write = f.holdNextWrite("before");
      const writesBefore = f.writes;
      const recoveryQueued = createDeferred();
      const mutate = persistence.mutateSubagentRuns;
      let recovering = false;
      let predecessor: Promise<void> | undefined;
      const mutation = vi.spyOn(persistence, "mutateSubagentRuns").mockImplementation((...args) => {
        const pending = mutate(...args);
        if (recovering) {
          recoveryQueued.resolve();
        }
        return pending;
      });
      const timing = vi
        .spyOn(f.options, "resolveSubagentSessionStartedAt")
        .mockImplementation(async () => {
          predecessor = f.change((draft) => {
            draft.label = "queued before recovery";
          });
          await awaitGateBeforeSettlement(write.entered, predecessor, "Predecessor did not write");
          recovering = true;
          throw new Error("synthetic timing read failed");
        });
      const waiting = f.track(f.manager.waitForSubagentCompletion(original.runId, original));
      let closing: Promise<void> | undefined;
      try {
        await awaitGateBeforeSettlement(
          recoveryQueued.promise,
          waiting,
          "Recovery did not reserve its mutation",
        );
        if (lifecycle === "closing") {
          closing = closeOpenClawStateDatabaseAsync();
          expect(() => captureOpenClawStateWorkerContext()).toThrow("read admission is closed");
        }
        write.release();
        await expect(waiting).resolves.toBeUndefined();
        await closing;
        expect(f.writes).toBe(writesBefore + 1);
        if (lifecycle === "live") {
          await predecessor;
          expect(f.current()).toMatchObject({
            cleanupHandled: false,
            label: "queued before recovery",
          });
          expect(f.stored()?.cleanupHandled).toBe(false);
          expect(f.options.resumeSubagentRun).toHaveBeenCalledExactlyOnceWith(original.runId);
        } else {
          expect(f.stored()).toEqual(persisted);
          expect(f.current()).toEqual(before);
          expect(f.options.resumeSubagentRun).not.toHaveBeenCalled();
          expect(f.options.scheduleSweep).not.toHaveBeenCalled();
        }
      } finally {
        write.release();
        await Promise.allSettled([waiting, predecessor, closing]);
        timing.mockRestore();
        mutation.mockRestore();
      }
    });
  },
);

it.each([false, true])(
  "retires a closed wait without hiding an unknown outcome (%s)",
  async (unknown) => {
    await withQueuedRegistrationFixture(async (f) => {
      await f.register();
      const original = f.current();
      const before = structuredClone(original);
      const entered = createDeferred();
      const release = createDeferred();
      const fault = new SqliteWorkerError("synthetic unknown write outcome", "outcome-unknown");
      const timing = vi
        .spyOn(f.options, "resolveSubagentSessionStartedAt")
        .mockImplementation(async () => {
          entered.resolve();
          await release.promise;
          if (unknown) {
            throw fault;
          }
        });
      const waiting = f.track(f.manager.waitForSubagentCompletion(original.runId, original));
      try {
        await awaitGateBeforeSettlement(
          entered.promise,
          waiting,
          "Wait did not reach reconciliation",
        );
        await closeOpenClawStateDatabaseAsync();
        release.resolve();
        if (unknown) {
          await expect(waiting).rejects.toBe(fault);
        } else {
          await expect(waiting).resolves.toBeUndefined();
        }
        expect(f.current()).toEqual(before);
        expect(f.options.resumeSubagentRun).not.toHaveBeenCalled();
        expect(f.options.scheduleSweep).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await Promise.allSettled([waiting]);
        timing.mockRestore();
      }
    });
  },
);
