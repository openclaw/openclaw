import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PreparedWorkerWorkspaceRecovery } from "./placement-reclaim-contract.js";
import {
  projectPlacementTurnClaim,
  type WorkerSessionPlacementRecord,
} from "./placement-record.js";
import type { PlacementRecoveryDeps } from "./placement-recovery-contract.js";
import { holdsUnsavedDeviceWorkspace } from "./unsaved-workspace-retention.js";
import { boundedWorkerError } from "./worker-error.js";

type DrainingPlacement = Extract<WorkerSessionPlacementRecord, { state: "draining" }>;
type ReclaimedPlacement = Extract<WorkerSessionPlacementRecord, { state: "reclaimed" }>;
type KeepUnsavedDeps = Pick<
  PlacementRecoveryDeps,
  "placements" | "environments" | "workspaceOperations"
>;

const log = createSubsystemLogger("gateway/worker-placement");

async function findPendingResult(deps: Pick<KeepUnsavedDeps, "placements">, sessionId: string) {
  return (await deps.placements.listPendingWorkspaceResultsAsync(sessionId)).find(
    (pending) => pending.sessionId === sessionId,
  );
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
    const journal = (await placements.listWorkspaceReconciliationOwners()).find(
      (owner) => owner.sessionId === sessionId,
    );
    if (journal) {
      await placements.abortWorkspaceReconciliation(journal, { force: true });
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
      !holdsUnsavedDeviceWorkspace(environments.get(placement.environmentId), placement, pending)
    ) {
      return undefined;
    }
    await recovery
      .reportFailure(boundedWorkerError(params.error), {
        directory: placement.remoteWorkspaceDir,
        stopped: true,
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
