import type { WorkerSessionPlacementRecord, WorkerSessionTurnClaim } from "./placement-store.js";
import type {
  WorkerPlacementDispatchContract,
  WorkerPlacementRedispatch,
} from "./service-contract.js";
import type { WorkerEnvironmentService } from "./service.js";
import type { WorkerSessionWorkspace } from "./session-workspace.js";
import type { WorkerTurnAdmissionOptions } from "./worker-turn-admission.js";
import type {
  WorkerTurnEnvironmentService,
  WorkerTurnPartialIdentity,
} from "./worker-turn-failure.js";
import type { WorkerWorkspaceOperationCoordinator } from "./workspace-operation-coordinator.js";

export type WorkerTurnLauncherOptions = WorkerTurnAdmissionOptions & {
  environments: WorkerTurnEnvironmentService &
    Pick<WorkerEnvironmentService, "ensureRetainedRunning">;
  resolveWorkspace: (identity: {
    sessionId: string;
    agentId: string;
    sessionKey: string;
  }) => Promise<WorkerSessionWorkspace>;
  workspaceOperations: WorkerWorkspaceOperationCoordinator;
  waitForInitialPlacement?: (
    placement: WorkerSessionPlacementRecord,
    signal?: AbortSignal,
  ) => Promise<WorkerSessionPlacementRecord>;
  redispatchPlacement: WorkerPlacementRedispatch;
  observeDeviceWait?: (sessionId: string, notify: (waiting: boolean) => void) => () => void;
  /** Dispatches a placed parent's sessions_spawn child onto the parent's profile. */
  dispatchChild?: WorkerPlacementDispatchContract["dispatch"];
  prepareAcceptedWorkspacePublication?: (claim: WorkerSessionTurnClaim) => Promise<void>;
  publishAcceptedWorkspace?: (claim: WorkerSessionTurnClaim) => Promise<void>;
  persistAbandonedPartial?: (claim: WorkerTurnPartialIdentity) => Promise<void>;
};
