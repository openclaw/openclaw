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

/** A disconnected node cannot hide an unfinished or failed local sibling cleanup. */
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

/** The retryable stop attempts for one durable owner were exhausted; callers park the binding. */
export class WorkerTunnelOwnerStopTerminalError extends WorkerTunnelOwnerDisconnectedError {
  constructor(message = "node worker environment stop reached its attempt bound") {
    super(message);
    this.name = "WorkerTunnelOwnerStopTerminalError";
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
  /** Initiating-operation authority; established tunnel custody is independent. */
  authorize?: () => void;
};

/** Provider teardown fences local work first; only its confirmed result releases physical ownership. */
export type WorkerTunnelStopReason = "provider-destroying" | "provider-destroyed";

export type WorkerWorkspaceCommand = {
  argv: readonly string[];
  transportRetry: "idempotent" | "never";
  /** Local owner guard revalidated after transport awaits, immediately before dispatch. */
  assertCurrent?: () => void;
  onDispatchReady?: () => void;
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  transfer?: NodeWorkerWorkspaceTransferInput;
  seed?: NodeWorkerWorkspaceSeedInput;
  process?: NodeWorkerWorkspaceProcessInput;
  quiescence?: NodeWorkerWorkspaceQuiescenceInput;
  /** Legacy scripts own their detached lease helper, not the foreground command scope. */
  legacyQuiescence?: true;
};

export type WorkerLocalWorkspaceSyncRequest = {
  localPath: string;
  sessionId: string;
  generation: number;
  gitAuthor?: { name?: string; email?: string };
  /** Immutable project identity from the owning environment's provisioning snapshot. */
  projectKey?: string;
  /** Initiating-operation authority, never retained by the connected tunnel. */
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

/** Attested by the dedicated node's one-use workspace binding. */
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
  /** Owner-held result of binding this exact dedicated prepared workspace. */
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
  /** Live initiating operation; retained workspace custody uses its independent owner. */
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
        /** Last durably accepted checkpoint, independent of placement/startup captures. */
        acceptedManifestRef?: string;
        prepareCheckpoint(
          payload: WorkerRepositoryCheckpointPayload,
        ): Promise<WorkerRepositoryCheckpointPreparation>;
      };
};

export type WorkerWorkspaceReconcileResult = {
  manifestRef: string;
  changed: boolean;
  /** Re-read the remote workspace after local acceptance, immediately before teardown. */
  verifyStable(): Promise<void>;
  /** Re-read the accepted local result after the remote stability fence. */
  verifyLocalStable(): Promise<void>;
  /** Apply the prepared candidate locally without making it restart-authoritative. */
  applyPreparedStagedResult?(): Promise<void>;
  /** Reverify and accept an exact local/base match without mutating either workspace. */
  acceptUnchangedStagedResult?: () => Promise<void>;
  /** Return the accepted local manifest and any keep-local conflicts after apply. */
  getAppliedWorkspaceResult?(): WorkerWorkspaceApplyResult | undefined;
  /** Publish the verified candidate for restart recovery. */
  publishStagedResult(): Promise<void>;
  discardPreparedStagedResult(): Promise<void>;
};

export type WorkerWorkspaceQuiescence = {
  /** Prove the watchdog lease still owns stopped processes and extend it through teardown. */
  assertActive(): Promise<void>;
  /** Resume only the remote processes stopped by this quiescence owner. */
  resume(): Promise<void>;
};

type WorkerTurnLaunchRequest = {
  assertCurrent?: SessionSourceAssertion;
  plan: WorkerLaunchPlan;
  turnClaim: WorkerSessionTurnClaim;
  timeoutMs?: number;
  // Expiry of the minted admission credential; launch adapters cap admission
  // re-arms so no advertised retry can outlive it.
  credentialExpiresAtMs?: number;
  signal?: AbortSignal;
  onDispatchReady?: () => void;
};

export type WorkerWorkspaceTunnelHandle = {
  integratePublication?: (
    input: import("../repository-publication-integration.js").RepositoryPublicationIntegrationInput,
  ) => ReturnType<
    import("../repository-publication-integration.js").PrepareRepositoryPublicationIntegration
  >;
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
  /** One current paired-node proof; installed-bundle features are checked separately. */
  readLaunchCapabilities(): Promise<{
    toolNames: readonly string[];
    localMcp: boolean;
    requesterProcessStop: boolean;
  }>;
  launchTurn(request: WorkerTurnLaunchRequest): Promise<WorkerTurnProcessResult>;
};

export type WorkerTunnelHandle = WorkerWorkspaceTunnelHandle | WorkerTurnTunnelHandle;
