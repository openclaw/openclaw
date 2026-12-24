import type {
  WorkerSessionPlacementIdentity,
  WorkerSessionPlacementRecord,
} from "./placement-record.js";
import type {
  WorkerPlacementAuthorization,
  WorkerPlacementReclaimRequest,
  WorkerPlacementReclaimSource,
} from "./service-contract.js";
import type { WorkerSessionWorkspace } from "./session-workspace.js";
import type { UnsavedWorkerWorkspace } from "./unsaved-workspace-retention.js";
import type {
  WorkerWorkspaceConflictReport,
  WorkspaceResultConflictLookup,
} from "./workspace-conflicts.js";

export type PreparedWorkerWorkspaceRecovery = {
  readonly workspace: WorkerSessionWorkspace;
  assertCurrent: () => void;
  resolveConflict: () => Promise<WorkspaceResultConflictLookup>;
  reportConflict: (report: WorkerWorkspaceConflictReport) => Promise<void>;
  reportNote: (note: string) => Promise<void>;
  reportFailure: (error: string, unsaved?: UnsavedWorkerWorkspace) => Promise<void>;
};

export type WithPreparedWorkerWorkspaceRecovery = <T>(
  identity: WorkerSessionPlacementIdentity,
  assertCurrent: () => void,
  run: (recovery: PreparedWorkerWorkspaceRecovery) => Promise<T>,
) => Promise<T>;

type WorkerReclaimStartPlacement = Extract<
  WorkerSessionPlacementRecord,
  { state: "draining" | "reclaimed" }
>;
export type WorkerReclaimPlacement = Extract<
  WorkerSessionPlacementRecord,
  { state: "local" | "reclaimed" }
>;

export type WorkerPlacementPendingOperations = {
  isCurrent: () => boolean;
  hasPendingDispatch: () => boolean;
  currentPlacement: () => WorkerPlacementReclaimSource | undefined;
  completedPlacement: () => WorkerPlacementReclaimSource | undefined;
  settled: Promise<unknown>;
};

export type WorkerPlacementReclaimBarriers = {
  runReclaimPreparation: (
    params: WorkerPlacementReclaimRequest & {
      authorize?: WorkerPlacementAuthorization;
      beforeDrain?: WorkerPlacementAuthorization;
      pendingOperations?: WorkerPlacementPendingOperations;
      run: (authorize?: WorkerPlacementAuthorization) => Promise<WorkerReclaimPlacement>;
    },
  ) => Promise<WorkerReclaimPlacement>;
  runReclaimBarrier: (
    params: WorkerPlacementReclaimRequest & {
      authorize?: WorkerPlacementAuthorization;
      beforeDrain?: WorkerPlacementAuthorization;
      begin: (assertCurrent?: () => void) => Promise<WorkerReclaimStartPlacement>;
      reclaim: (
        workspace: WorkerSessionWorkspace,
        placement: WorkerReclaimStartPlacement,
        authorize?: WorkerPlacementAuthorization,
      ) => Promise<WorkerReclaimPlacement>;
    },
  ) => Promise<WorkerReclaimPlacement>;
  runFailedReclaimBarrier: (
    params: WorkerPlacementReclaimRequest & {
      authorize?: WorkerPlacementAuthorization;
      reclaim: (authorize?: WorkerPlacementAuthorization) => Promise<WorkerReclaimPlacement>;
    },
  ) => Promise<WorkerReclaimPlacement>;
};
