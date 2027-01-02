import { sleepWithAbort } from "../../infra/backoff.js";
import type {
  WorkerWorkspaceQuiescence,
  WorkerWorkspaceReconcileResult,
} from "./tunnel-contract.js";
import type { WorkerWorkspaceApplyResult } from "./workspace-reconcile.js";

export class WorkerWorkspaceFinalFenceError extends Error {
  readonly reclaimDisposition: "retry" | "preserve-result";

  constructor(cause: unknown, reclaimDisposition: "retry" | "preserve-result") {
    super(cause instanceof Error ? cause.message : "Worker workspace quiescence failed", { cause });
    this.name = "WorkerWorkspaceFinalFenceError";
    this.reclaimDisposition = reclaimDisposition;
  }
}

export class WorkerWorkspaceRemoteChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerWorkspaceRemoteChangedError";
  }
}

const FINAL_FENCE_RECAPTURE_DELAYS_MS: readonly number[] = [1_000, 3_000, 8_000];

async function runReconciledWorkspaceFinalFence(
  reconciliation: WorkerWorkspaceReconcileResult,
  quiescence: WorkerWorkspaceQuiescence,
  onLocalApply: () => void,
): Promise<WorkerWorkspaceApplyResult | undefined> {
  const acceptUnchanged = reconciliation.acceptUnchangedStagedResult;
  let disposition: WorkerWorkspaceFinalFenceError["reclaimDisposition"] = "retry";
  const fence = async (operation: () => Promise<void>) => {
    try {
      await operation();
    } catch (error) {
      throw new WorkerWorkspaceFinalFenceError(error, disposition);
    }
  };
  try {
    await fence(() => quiescence.assertActive());
    await fence(() => reconciliation.verifyStable());
    onLocalApply();
    if (acceptUnchanged) {
      await fence(acceptUnchanged);
    } else {
      await reconciliation.applyPreparedStagedResult?.();
      await reconciliation.verifyLocalStable();
      disposition = "preserve-result";
      await fence(() => quiescence.assertActive());
      await fence(() => reconciliation.verifyStable());
      await fence(() => reconciliation.verifyLocalStable());
    }
    await reconciliation.publishStagedResult();
    const applied = reconciliation.getAppliedWorkspaceResult?.();
    return applied;
  } catch (error) {
    await reconciliation.discardPreparedStagedResult().catch(() => undefined);
    throw error;
  }
}

export async function verifyReconciledWorkspaceFinal(
  reconciliation: WorkerWorkspaceReconcileResult,
  quiescence: WorkerWorkspaceQuiescence,
): Promise<WorkerWorkspaceApplyResult | undefined> {
  return await runReconciledWorkspaceFinalFence(reconciliation, quiescence, () => {});
}

function isRemoteWorkspaceChange(error: unknown): boolean {
  const cause =
    error instanceof WorkerWorkspaceFinalFenceError && error.reclaimDisposition === "retry"
      ? error.cause
      : error;
  return cause instanceof WorkerWorkspaceRemoteChangedError;
}

export async function reconcileWorkspaceWithFinalFence(params: {
  quiescence: WorkerWorkspaceQuiescence;
  reconcile: () => Promise<WorkerWorkspaceReconcileResult>;
  assertCurrent: () => void;
  signal?: AbortSignal;
}): Promise<{
  reconciliation: WorkerWorkspaceReconcileResult;
  applied: WorkerWorkspaceApplyResult | undefined;
}> {
  for (let attempt = 0; ; attempt += 1) {
    let localApplyStarted = false;
    try {
      const reconciliation = await params.reconcile();
      const applied = await runReconciledWorkspaceFinalFence(
        reconciliation,
        params.quiescence,
        () => {
          localApplyStarted = true;
        },
      );
      return { reconciliation, applied };
    } catch (error) {
      const delayMs = FINAL_FENCE_RECAPTURE_DELAYS_MS[attempt];
      if (
        localApplyStarted ||
        delayMs === undefined ||
        params.signal?.aborted ||
        !isRemoteWorkspaceChange(error)
      ) {
        throw error;
      }
      await sleepWithAbort(delayMs, params.signal).catch((sleepError: unknown) => {
        params.signal?.throwIfAborted();
        throw sleepError;
      });
      params.assertCurrent();
      try {
        await params.quiescence.assertActive();
      } catch (quiescenceError) {
        throw new WorkerWorkspaceFinalFenceError(quiescenceError, "retry");
      }
    }
  }
}
