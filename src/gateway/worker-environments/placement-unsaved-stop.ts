import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PreparedWorkerWorkspaceRecovery } from "./placement-reclaim-contract.js";
import {
  projectPlacementTurnClaim,
  type WorkerSessionPlacementRecord,
} from "./placement-record.js";
import type { PlacementRecoveryDeps } from "./placement-recovery-contract.js";
import { holdsUnsavedDeviceWorkspace } from "./unsaved-device-workspace.js";
import { boundedWorkerError } from "./worker-error.js";

type DrainingPlacement = Extract<WorkerSessionPlacementRecord, { state: "draining" }>;
type AttachedPlacement = Extract<WorkerSessionPlacementRecord, { state: "active" | "draining" }>;
type ReclaimedPlacement = Extract<WorkerSessionPlacementRecord, { state: "reclaimed" }>;
type ActivePlacement = Extract<WorkerSessionPlacementRecord, { state: "active" }>;
type UnsavedStopDeps = Pick<
  PlacementRecoveryDeps,
  "placements" | "environments" | "workspaceOperations"
>;

const log = createSubsystemLogger("gateway/worker-placement");

async function findPendingResult(deps: Pick<UnsavedStopDeps, "placements">, sessionId: string) {
  const [pending] = await deps.placements.listPendingWorkspaceResultsAsync(sessionId);
  return pending;
}

async function findUnfinishedSave(
  { placements }: Pick<UnsavedStopDeps, "placements">,
  { environmentId }: Pick<AttachedPlacement, "environmentId">,
) {
  return (await placements.listWorkspaceReconciliationOwners()).find(
    (owner) => owner.environmentId === environmentId,
  );
}

async function releaseUnsavedPlacement(
  deps: Pick<UnsavedStopDeps, "placements">,
  sessionId: string,
  authorize: () => void,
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
      await placements.cancelWorkspaceResultAndReleaseTurn(
        claim,
        { reason: "save-failed" },
        authorize,
      );
    } else if (pending) {
      await placements.abandonWorkspaceResult(pending, authorize);
    }
    current = await placements.startReconcile(
      {
        sessionId,
        environmentId: current.environmentId,
        ownerEpoch: current.activeOwnerEpoch,
        expectedGeneration: current.generation,
        requireUnclaimed: true,
      },
      authorize,
    );
  }
  if (current?.state === "reconciling") {
    current = await placements.transition(
      {
        sessionId,
        from: "reconciling",
        to: "reclaimed",
        expectedGeneration: current.generation,
      },
      authorize,
    );
  }
  if (current?.state !== "reclaimed") {
    throw new Error(`Session ${sessionId} did not finish stopping`);
  }
  return current;
}

export async function discardUnsavedDeviceWorkspace(
  deps: UnsavedStopDeps,
  params: {
    placement: DrainingPlacement;
    recovery: Pick<PreparedWorkerWorkspaceRecovery, "reportFailure">;
    error: unknown;
    assertCurrent: () => void;
    authorize: () => void;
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
    const reclaimed = await releaseUnsavedPlacement(deps, placement.sessionId, params.authorize);
    await environments.reclaim(placement.environmentId).catch((error: unknown) => {
      log.warn(`Device worker cleanup will retry: ${boundedWorkerError(error)}`);
    });
    return reclaimed;
  });
}

export async function resumeUnsavedDeviceWorkspace(
  deps: UnsavedStopDeps,
  params: {
    placement: DrainingPlacement;
    recovery: Pick<PreparedWorkerWorkspaceRecovery, "reportFailure">;
    error: unknown;
    authorize: () => void;
  },
): Promise<ActivePlacement | undefined> {
  const { environments, placements } = deps;
  const { placement } = params;
  return await deps.workspaceOperations.run(placement.environmentId, async () => {
    const pending = await findPendingResult(deps, placement.sessionId);
    const current = await placements.getAsync(placement.sessionId);
    const claim = current?.state === "draining" ? projectPlacementTurnClaim(current) : undefined;
    if (
      current?.state !== "draining" ||
      !holdsUnsavedDeviceWorkspace(environments.get(placement.environmentId), current, pending) ||
      (await findUnfinishedSave(deps, placement)) ||
      (claim && !pending)
    ) {
      return undefined;
    }
    await params.recovery
      .reportFailure(boundedWorkerError(params.error), {
        directory: placement.remoteWorkspaceDir,
        chat: "running",
      })
      .catch((error: unknown) => {
        log.warn(`Unsaved workspace notice failed: ${boundedWorkerError(error)}`);
      });
    if (claim && pending) {
      await placements.closeWorkerTurnToolState(claim);
      await placements.cancelWorkspaceResultAndReleaseTurn(
        claim,
        { reason: "save-failed" },
        params.authorize,
      );
    } else if (pending) {
      await placements.abandonWorkspaceResult(pending, params.authorize);
    }
    const released = await placements.getAsync(placement.sessionId);
    if (released?.state !== "draining") {
      return undefined;
    }
    const resumed = await placements.transition(
      {
        sessionId: placement.sessionId,
        from: "draining",
        to: "active",
        expectedGeneration: released.generation,
      },
      params.authorize,
    );
    return resumed.state === "active" ? resumed : undefined;
  });
}
