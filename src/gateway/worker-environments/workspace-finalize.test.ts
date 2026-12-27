import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkerWorkspaceReconcileResult } from "./tunnel-contract.js";
import {
  reconcileWorkspaceWithFinalFence,
  verifyReconciledWorkspaceFinal,
  WorkerWorkspaceRemoteChangedError,
} from "./workspace-finalize.js";

function fixture() {
  const log: string[] = [];
  const record = (event: string) => async () => {
    log.push(event);
  };
  const reconciliation: WorkerWorkspaceReconcileResult = {
    manifestRef: "sha256:" + "c".repeat(64),
    changed: true,
    verifyStable: record("remote"),
    verifyLocalStable: record("local"),
    applyPreparedStagedResult: record("apply-prepared"),
    publishStagedResult: record("publish"),
    discardPreparedStagedResult: record("discard-prepared"),
  };
  const finalize = (assertActive = async () => {}) =>
    verifyReconciledWorkspaceFinal(reconciliation, { assertActive, resume: async () => {} });
  return { log, reconciliation, finalize, record };
}

describe("final worker workspace fences", () => {
  it("rejects quiescence lost while the staged result is finalized", async () => {
    const { log, finalize } = fixture();
    let quiescenceChecks = 0;
    await expect(
      finalize(async () => {
        quiescenceChecks += 1;
        log.push("quiescence");
        if (quiescenceChecks === 2) {
          throw new Error("quiescence expired during finalization");
        }
      }),
    ).rejects.toMatchObject({
      message: "quiescence expired during finalization",
      reclaimDisposition: "preserve-result",
    });
    expect(log).toEqual([
      "quiescence",
      "remote",
      "apply-prepared",
      "local",
      "quiescence",
      "discard-prepared",
    ]);
  });

  it("rejects a late write enrolled by the pre-apply renewal before applying", async () => {
    let remoteChanged = false;
    const apply = vi.fn(async () => {});
    const { reconciliation, finalize } = fixture();
    reconciliation.applyPreparedStagedResult = apply;
    reconciliation.verifyStable = async () => {
      if (remoteChanged) {
        throw new Error("writer mutated before SIGSTOP");
      }
    };
    await expect(
      finalize(async () => {
        remoteChanged = true;
      }),
    ).rejects.toMatchObject({
      message: "writer mutated before SIGSTOP",
      reclaimDisposition: "retry",
    });
    expect(apply).not.toHaveBeenCalled();
  });

  it("discards a prepared result when the final remote fence fails", async () => {
    const { log, reconciliation, finalize, record } = fixture();
    let applied = false;
    reconciliation.verifyStable = async () => {
      if (applied) {
        throw new Error("late remote write");
      }
    };
    reconciliation.applyPreparedStagedResult = async () => {
      await record("apply-prepared")();
      applied = true;
    };
    await expect(finalize()).rejects.toThrow("late remote write");
    expect(log).toEqual(["apply-prepared", "local", "discard-prepared"]);
  });

  it("best-effort discards a candidate when staged finalization fails", async () => {
    const discard = vi.fn(async () => {
      throw new Error("candidate cleanup failed");
    });
    const { reconciliation, finalize } = fixture();
    reconciliation.discardPreparedStagedResult = discard;
    reconciliation.publishStagedResult = async () => {
      throw new Error("publish failed");
    };
    await expect(finalize()).rejects.toThrow("publish failed");
    expect(discard).toHaveBeenCalledOnce();
  });
});

describe("final worker workspace recapture", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const remoteChanged = () =>
    new WorkerWorkspaceRemoteChangedError("Cloud workspace changed during final reconciliation");

  function recaptureFixture(
    attempt: (index: number, current: ReturnType<typeof fixture>) => void = () => {},
  ) {
    const attempts: ReturnType<typeof fixture>[] = [];
    const assertActive = vi.fn(async () => {});
    const resume = vi.fn(async () => {});
    const assertCurrent = vi.fn();
    const reconcile = vi.fn(async () => {
      const current = fixture();
      attempts.push(current);
      attempt(attempts.length - 1, current);
      return current.reconciliation;
    });
    const run = (signal?: AbortSignal) =>
      reconcileWorkspaceWithFinalFence({
        quiescence: { assertActive, resume },
        reconcile,
        assertCurrent,
        signal,
      });
    return { attempts, assertActive, resume, assertCurrent, reconcile, run };
  }

  it("recaptures cloud changes seen before local apply under the same lease", async () => {
    vi.useFakeTimers();
    const recapture = recaptureFixture((index, current) => {
      if (index === 0) {
        current.reconciliation.verifyStable = async () => {
          throw remoteChanged();
        };
      }
    });
    recapture.reconcile.mockImplementationOnce(async () => {
      throw remoteChanged();
    });
    const result = recapture.run();
    await vi.advanceTimersByTimeAsync(999);
    expect(recapture.reconcile).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(recapture.reconcile).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(recapture.reconcile).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    const { reconciliation } = await result;
    expect(recapture.reconcile).toHaveBeenCalledTimes(3);
    expect(reconciliation).toBe(recapture.attempts[1]!.reconciliation);
    expect(recapture.attempts[0]!.log).toEqual(["discard-prepared"]);
    expect(recapture.attempts[1]!.log).toEqual([
      "remote",
      "apply-prepared",
      "local",
      "remote",
      "local",
      "publish",
    ]);
    expect(recapture.assertCurrent).toHaveBeenCalledTimes(2);
    expect(recapture.resume).not.toHaveBeenCalled();
  });

  it("stops after three recaptures of persistent cloud churn", async () => {
    vi.useFakeTimers();
    const recapture = recaptureFixture((_index, current) => {
      current.reconciliation.verifyStable = async () => {
        throw remoteChanged();
      };
    });
    const result = expect(recapture.run()).rejects.toMatchObject({
      reclaimDisposition: "retry",
      cause: expect.any(WorkerWorkspaceRemoteChangedError),
    });
    await vi.advanceTimersByTimeAsync(12_000);
    await result;
    expect(recapture.reconcile).toHaveBeenCalledTimes(4);
    for (const attempt of recapture.attempts) {
      expect(attempt.log).toEqual(["discard-prepared"]);
    }
  });

  it.each(["abort", "owner", "lease"] as const)(
    "stops recapturing when the %s ends during backoff",
    async (loss) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const lost = new Error(`${loss} lost`);
      const recapture = recaptureFixture((_index, current) => {
        current.reconciliation.verifyStable = async () => {
          throw remoteChanged();
        };
      });
      if (loss === "owner") {
        recapture.assertCurrent.mockImplementation(() => {
          throw lost;
        });
      }
      const result = recapture.run(controller.signal);
      const outcome =
        loss === "abort"
          ? expect(result).rejects.toBe(lost)
          : expect(result).rejects.toMatchObject({ message: lost.message });
      await vi.advanceTimersByTimeAsync(0);
      if (loss === "abort") {
        controller.abort(lost);
      }
      if (loss === "lease") {
        recapture.assertActive.mockRejectedValueOnce(lost);
      }
      await vi.advanceTimersByTimeAsync(1_000);
      await outcome;
      expect(recapture.reconcile).toHaveBeenCalledOnce();
    },
  );

  it.each(["after local apply", "for other failures"] as const)(
    "does not recapture %s",
    async (scenario) => {
      const recapture = recaptureFixture((_index, current) => {
        if (scenario === "for other failures") {
          current.reconciliation.verifyStable = async () => {
            throw new Error(
              "Gateway workspace changed while cloud reconciliation was being prepared",
            );
          };
          return;
        }
        let applied = false;
        current.reconciliation.applyPreparedStagedResult = async () => {
          applied = true;
        };
        current.reconciliation.verifyStable = async () => {
          if (applied) {
            throw remoteChanged();
          }
        };
      });
      await expect(recapture.run()).rejects.toMatchObject({
        reclaimDisposition: scenario === "after local apply" ? "preserve-result" : "retry",
      });
      expect(recapture.reconcile).toHaveBeenCalledOnce();
      expect(recapture.attempts[0]!.log.at(-1)).toBe("discard-prepared");
    },
  );
});
