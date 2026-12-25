import type {
  PlacementFailureActions,
  WorkerDispatchEnvironmentService,
  WorkerDispatchPlacementStore,
} from "./placement-dispatch-failure.js";
import type { WorkerPlacementRunnerAvailabilityReader } from "./placement-projector.js";
import type { WorkerSessionPlacementProjection } from "./placement-read-projection.types.js";
import type { WithPreparedWorkerWorkspaceRecovery } from "./placement-reclaim-contract.js";
import type { WorkerSessionPlacementIdentity, WorkerSessionTurnClaim } from "./placement-record.js";
import type { WorkerSessionWorkspace } from "./session-workspace.js";
import type { WorkerWorkspaceQuiescence } from "./tunnel-contract.js";
import type { WorkerWorkspaceOperationCoordinator } from "./workspace-operation-coordinator.js";

export type WorkerPlacementRecoveryAdmission = (
  sessionIds: readonly string[],
  run: (mode?: "results-only") => Promise<void>,
) => Promise<boolean>;

export type PlacementRecoveryDeps = {
  isShuttingDown?: () => boolean;
  placements: WorkerDispatchPlacementStore;
  environments: Pick<
    WorkerDispatchEnvironmentService,
    | "get"
    | "destroy"
    | "reclaim"
    | "keepUnsavedWorkspace"
    | "recoverDisconnectedNode"
    | "fenceWorkerTurnForRecovery"
    | "ensureRetainedRunning"
    | "startTunnel"
    | "stopTunnel"
    | "reconcileEnvironment"
    | "reconcileOnce"
    | "supportsProviderExecutionMode"
  >;
  failure: Omit<PlacementFailureActions, "cancelProvisioning">;
  runnerAvailability: Pick<WorkerPlacementRunnerAvailabilityReader, "read">;
  workspaceOperations: WorkerWorkspaceOperationCoordinator;
  resolveWorkspace: (params: WorkerSessionPlacementIdentity) => Promise<WorkerSessionWorkspace>;
  withPreparedRecovery: WithPreparedWorkerWorkspaceRecovery;
  recoverPlacementMoves?: (
    projection: WorkerSessionPlacementProjection,
    environmentId?: string,
  ) => Promise<Set<string>>;
  prepareAcceptedWorkspacePublication?: (claim: WorkerSessionTurnClaim) => Promise<void>;
  publishAcceptedWorkspace?: (claim: WorkerSessionTurnClaim) => Promise<void>;
  prepareGatewayMove?: (
    params: WorkerSessionPlacementIdentity & {
      assertCurrent: () => void;
      quiescence?: WorkerWorkspaceQuiescence;
      diskResult?: WorkerSessionTurnClaim;
    },
  ) => Promise<void>;
};
