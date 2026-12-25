import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PreparedWorkerWorkspaceRecovery } from "./placement-reclaim-contract.js";
import {
  projectPlacementTurnClaim,
  type WorkerSessionPlacementRecord,
} from "./placement-record.js";
import type { PlacementRecoveryDeps } from "./placement-recovery-contract.js";
import { sessionWorkspaceRoot } from "./session-workspace.js";
import { holdsUnsavedDeviceWorkspace } from "./unsaved-workspace-retention.js";
import { boundedWorkerError } from "./worker-error.js";
import { recoverWorkerWorkspaceReconciliation } from "./workspace-reconcile.js";

type DrainingPlacement = Extract<WorkerSessionPlacementRecord, { state: "draining" }>;
type AttachedPlacement = Extract<WorkerSessionPlacementRecord, { state: "active" | "draining" }>;
type ReclaimedPlacement = Extract<WorkerSessionPlacementRecord, { state: "reclaimed" }>;
type KeepUnsavedDeps = Pick<
  PlacementRecoveryDeps,
  "placements" | "environments" | "workspaceOperations"
>;

const log = createSubsystemLogger("gateway/worker-placement");

async function findPendingResult(deps: Pick<KeepUnsavedDeps, "placements">, sessionId: string) {
  const [pending] = await deps.placements.listPendingWorkspaceResultsAsync(sessionId);
  return pending;
}

export async function findUnfinishedSave(
  { placements }: Pick<KeepUnsavedDeps, "placements">,
  { environmentId }: Pick<AttachedPlacement, "environmentId">,
) {
  return (await placements.listWorkspaceReconciliationOwners()).find(
    (owner) => owner.environmentId === environmentId,
  );
}

export async function explainUnfinishedSave(
  deps: Pick<KeepUnsavedDeps, "placements">,
  placement: AttachedPlacement,
  error: unknown,
): Promise<unknown> {
  if (!(await findUnfinishedSave(deps, placement))) {
    return error;
  }
  const cause = error instanceof Error && "rollbackError" in error ? error.rollbackError : error;
  return new Error(
    `OpenClaw couldn’t undo an unfinished save on the Gateway, so the chat didn’t stop. The latest files are still on the device. Fix the cause, then stop the chat again. Reason: ${boundedWorkerError(cause)}`,
    { cause: error },
  );
}

export async function undoUnfinishedSave(
  deps: Pick<KeepUnsavedDeps, "placements" | "workspaceOperations"> &
    Pick<PlacementRecoveryDeps, "withPreparedRecovery">,
  placement: Extract<AttachedPlacement, { state: "active" }>,
  assertCurrent: () => void,
): Promise<void> {
  const { placements } = deps;
  const owner = await findUnfinishedSave(deps, placement);
  if (!owner) {
    return;
  }
  try {
    await deps.withPreparedRecovery(placement, assertCurrent, (recovery) =>
      deps.workspaceOperations.run(placement.environmentId, async () => {
        const journal = await placements.loadWorkspaceReconciliation(
          owner,
          undefined,
          recovery.assertCurrent,
        );
        if (journal && !journal.appliedManifestRef) {
          await recoverWorkerWorkspaceReconciliation({
            root: sessionWorkspaceRoot(recovery.workspace),
            journal,
            assertCurrent: recovery.assertCurrent,
          });
        }
        await placements.abortWorkspaceReconciliation(owner, undefined, recovery.assertCurrent);
      }),
    );
  } catch (error) {
    throw await explainUnfinishedSave(deps, placement, error);
  }
}

export async function releaseKeptWorkspacePlacement(
  deps: Pick<KeepUnsavedDeps, "placements">,
  sessionId: string,
): Promise<ReclaimedPlacement> {
  const { placements } = deps;
  let current = await placements.getAsync(sessionId);
  if (current?.state === "draining") {
    const claim = projectPlacementTurnClaim(current);
    if (claim) {
      await placements.closeWorkerTurnToolState(claim);
    }
    const pending = await findPendingResult(deps, sessionId);
    if (pending && claim) {
      await placements.cancelWorkspaceResultAndReleaseTurn(claim, { reason: "save-failed" });
    } else if (pending) {
      await placements.abandonWorkspaceResult(pending);
    }
    current = await placements.startReconcile({
      sessionId,
      environmentId: current.environmentId,
      ownerEpoch: current.activeOwnerEpoch,
      expectedGeneration: current.generation,
      requireUnclaimed: true,
    });
  }
  if (current?.state === "reconciling") {
    current = await placements.transition({
      sessionId,
      from: "reconciling",
      to: "reclaimed",
      expectedGeneration: current.generation,
    });
  }
  if (current?.state !== "reclaimed") {
    throw new Error(`Session ${sessionId} did not finish stopping with its files kept`);
  }
  return current;
}

export async function keepUnsavedDeviceWorkspace(
  deps: KeepUnsavedDeps,
  params: {
    placement: DrainingPlacement;
    recovery: Pick<PreparedWorkerWorkspaceRecovery, "reportFailure">;
    error: unknown;
    assertCurrent: () => void;
  },
): Promise<ReclaimedPlacement | undefined> {
  const { environments } = deps;
  const { placement, recovery } = params;
  return await deps.workspaceOperations.run(placement.environmentId, async () => {
    params.assertCurrent();
    const pending = await findPendingResult(deps, placement.sessionId);
    if (
      !holdsUnsavedDeviceWorkspace(environments.get(placement.environmentId), placement, pending) ||
      (await findUnfinishedSave(deps, placement))
    ) {
      return undefined;
    }
    await recovery
      .reportFailure(boundedWorkerError(params.error), {
        directory: placement.remoteWorkspaceDir,
        chat: "stopped",
      })
      .catch((error: unknown) => {
        log.warn(`Unsaved workspace notice failed: ${boundedWorkerError(error)}`);
      });
    let reclaimed: ReclaimedPlacement | undefined;
    await environments.keepUnsavedWorkspace(
      placement.environmentId,
      {
        sessionId: placement.sessionId,
        ownerEpoch: placement.activeOwnerEpoch,
        directory: placement.remoteWorkspaceDir,
        authorize: params.assertCurrent,
      },
      async () => {
        reclaimed = await releaseKeptWorkspacePlacement(deps, placement.sessionId);
      },
    );
    return reclaimed;
  });
}
