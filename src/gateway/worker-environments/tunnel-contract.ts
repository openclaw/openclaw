import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { NODE_WORKER_CAPACITY_EXHAUSTED_ERROR_CODE } from "../../infra/node-commands.js";
import type { SpawnResult } from "../../process/exec.js";
import type { WorkerLaunchPlan } from "../../worker/launch-descriptor.js";
import type {
  NodeWorkerWorkspaceSeedInput,
  NodeWorkerWorkspaceQuiescenceInput,
  NodeWorkerWorkspaceProcessInput,
} from "../../worker/node-workspace-protocol.js";
import type { NodeWorkerWorkspaceTransferInput } from "../../worker/node-workspace-transfer-protocol.js";
import type { WorkerNodeLostError } from "../../worker/worker-node-loss.js";
import type { WorkerSessionTurnClaim } from "./placement-record.js";
import type {
  WorkerWorkspaceApplyResult,
  WorkerWorkspaceReconciliationJournalAdapter,
} from "./workspace-reconcile.js";
export type { WorkerTunnelStatus } from "@openclaw/gateway-protocol";

export async function joinWorkerTunnelStops(operations: readonly (Promise<void> | undefined)[]) {
  const outcomes = await Promise.allSettled(
    operations.filter((operation) => operation !== undefined),
  );
  const errors = outcomes.flatMap((outcome) =>
    outcome.status === "rejected" ? [outcome.reason] : [],
  );
  if (
    errors.length === 1 ||
    (errors.length > 1 &&
      errors.every((error) => error instanceof WorkerTunnelOwnerDisconnectedError))
  ) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "Worker tunnel cleanup failed");
  }
}

export class WorkerTunnelOwnerDisconnectedError extends Error {
  constructor(message = "Worker tunnel owner is no longer connected") {
    super(message);
    this.name = "WorkerTunnelOwnerDisconnectedError";
  }
}

export class WorkerRunnerUnavailableError extends Error {
  readonly code = "runner-offline";
  /** Set only when the worker-turn launcher knows handoff never happened. */
  providerDispatchStarted?: false;

  constructor() {
    super(
      "The device runner is offline. Reconnect it, retry later, or bring the session back to this gateway.",
    );
    this.name = "WorkerRunnerUnavailableError";
  }
}

export class WorkerRunnerCapacityError extends Error {
  readonly code = NODE_WORKER_CAPACITY_EXHAUSTED_ERROR_CODE;

  constructor() {
    super("device worker capacity remained full");
    this.name = "WorkerRunnerCapacityError";
  }
}

export type WorkerTunnelRequest = {
  environmentId: string;
  ownerEpoch: number;
  authorize?: () => void;
};

export type WorkerTunnelStopReason = "provider-destroying" | "provider-destroyed";

export type WorkerWorkspaceCommand = {
  argv: readonly string[];
  transportRetry: "idempotent" | "never";
  assertCurrent?: () => void;
  onDispatchReady?: () => void;
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  transfer?: NodeWorkerWorkspaceTransferInput;
  seed?: NodeWorkerWorkspaceSeedInput;
  process?: NodeWorkerWorkspaceProcessInput;
  quiescence?: NodeWorkerWorkspaceQuiescenceInput;
  legacyQuiescence?: true;
};

export type WorkerLocalWorkspaceSyncRequest = {
  localPath: string;
  sessionId: string;
  generation: number;
  gitAuthor?: { name?: string; email?: string };
  projectKey?: string;
  authorize?: () => void;
};

type WorkerRepositoryCheckpointPayload = {
  stagingRoot: string;
  baseManifestRaw: string;
  currentManifestRaw: string;
  baseManifestRef: string;
  currentManifestRef: string;
  publicationStagingRoot?: string;
  publicationDigest?: string;
  gitHistory?: import("./workspace-result-inventory.js").WorkerWorkspaceGitHistory;
  gitPackPath?: string;
  gitHistoryNote?: string;
};

type WorkerRepositoryCheckpointPreparation = {
  verify(): Promise<void>;
  publish(): Promise<unknown>;
  discard(): Promise<void>;
};

export type PreparedRepositoryWorkspace = {
  initialCheckpoint?: {
    environmentId: string;
    snapshot?: import("./prepared-repository-checkpoint.js").PreparedRepositorySnapshot;
  };
  baseCommit: string;
  workspaceDir: string;
  sourceManifestRef: string;
  preparedManifestRef: string;
};

type WorkerRepositoryWorkspaceSource = {
  kind: "repository";
  prepared?: PreparedRepositoryWorkspace;
  url: string;
  ref?: string;
  branch: string;
  baseCommit?: string;
  gitToken?: string;
  runSetupScript?: boolean;
  checkpoint?: Pick<
    WorkerRepositoryCheckpointPayload,
    | "stagingRoot"
    | "baseManifestRaw"
    | "currentManifestRaw"
    | "publicationStagingRoot"
    | "publicationDigest"
    | "gitHistory"
    | "gitPackPath"
    | "gitHistoryNote"
  >;
};

export type WorkerWorkspaceSyncRequest = {
  authorize?: () => void;
  sessionId: string;
  sessionKey?: string;
  generation: number;
  gitAuthor?: { name?: string; email?: string };
  source:
    | { kind: "local"; path: string; projectKey?: string }
    | { kind: "device-folder"; deviceId: string; path: string }
    | WorkerRepositoryWorkspaceSource;
};

export type WorkerWorkspaceSyncResult =
  | {
      mode: "git" | "plain" | "device-folder";
      remoteWorkspaceDir: string;
      manifestRef: string;
    }
  | {
      mode: "repository";
      remoteWorkspaceDir: string;
      manifestRef: string;
      baseCommit: string;
      baseManifestRef: string;
    };

export type WorkerLocalWorkspaceReconcileRequest = {
  localPath: string;
  remoteWorkspaceDir: string;
  baseManifestRef: string;
  journal: WorkerWorkspaceReconciliationJournalAdapter;
  assertCurrent?: () => void;
  stagedResult: {
    ref: string;
    record(ref: string): void | Promise<void>;
  };
};

export type WorkerWorkspaceReconcileRequest = {
  remoteWorkspaceDir: string;
  baseManifestRef: string;
  source:
    | {
        kind: "local";
        path: string;
        journal: WorkerWorkspaceReconciliationJournalAdapter;
        assertCurrent?: () => void;
        stagedResult: WorkerLocalWorkspaceReconcileRequest["stagedResult"];
      }
    | {
        kind: "repository";
        authorize?: () => void;
        markPhase?: (phase: string) => void;
        referenceManifestRef: string;
        acceptedManifestRef?: string;
        prepareCheckpoint(
          payload: WorkerRepositoryCheckpointPayload,
        ): Promise<WorkerRepositoryCheckpointPreparation>;
      };
};

export type WorkerWorkspaceReconcileResult = {
  manifestRef: string;
  changed: boolean;
  verifyStable(): Promise<void>;
  verifyLocalStable(): Promise<void>;
  applyPreparedStagedResult?(): Promise<void>;
  acceptUnchangedStagedResult?: () => Promise<void>;
  getAppliedWorkspaceResult?(): WorkerWorkspaceApplyResult | undefined;
  publishStagedResult(): Promise<void>;
  discardPreparedStagedResult(): Promise<void>;
};

export type WorkerWorkspaceQuiescence = {
  assertActive(): Promise<void>;
  resume(): Promise<void>;
};

type WorkerTurnLaunchRequest = {
  assertCurrent?: SessionSourceAssertion;
  plan: WorkerLaunchPlan;
  turnClaim: WorkerSessionTurnClaim;
  timeoutMs?: number;
  credentialExpiresAtMs?: number;
  signal?: AbortSignal;
  onDispatchReady?: () => void;
};

export type WorkerWorkspaceTunnelHandle = {
  environmentId: string;
  ownerEpoch: number;
  launchTurn?: never;
  measureLaunchTurn?: never;
  readLaunchCapabilities?: never;
  runWorkspaceCommand(command: WorkerWorkspaceCommand): Promise<SpawnResult>;
  stageAttachments?(request: {
    localPath: string;
    isAuthorized: () => boolean;
    signal: AbortSignal;
  }): Promise<void>;
  quiesceWorkspace(
    remoteWorkspaceDir: string,
    authorize?: () => void,
  ): Promise<WorkerWorkspaceQuiescence>;
  syncWorkspace(request: WorkerWorkspaceSyncRequest): Promise<WorkerWorkspaceSyncResult>;
  reconcileWorkspace(
    request: WorkerWorkspaceReconcileRequest,
  ): Promise<WorkerWorkspaceReconcileResult>;
  stop(): Promise<void>;
};

export type WorkerTurnProcessResult = SpawnResult & { nodeLoss?: WorkerNodeLostError };

export type WorkerTurnTunnelHandle = Omit<
  WorkerWorkspaceTunnelHandle,
  "launchTurn" | "measureLaunchTurn" | "readLaunchCapabilities"
> & {
  measureLaunchTurn(plan: WorkerLaunchPlan, claim: WorkerSessionTurnClaim): number;
  readLaunchCapabilities(): Promise<{
    toolNames: readonly string[];
    localMcp: boolean;
    requesterProcessStop: boolean;
  }>;
  launchTurn(request: WorkerTurnLaunchRequest): Promise<WorkerTurnProcessResult>;
};

export type WorkerTunnelHandle = WorkerWorkspaceTunnelHandle | WorkerTurnTunnelHandle;
