import type { SchemaContract } from "../../../packages/gateway-protocol/src/schema-contract.js";
import type {
  WorktreeBranch,
  WorktreeRecord,
  WorktreesRemoveResult,
  WorktreesRetireSnapshotParams,
} from "../../../packages/gateway-protocol/src/schema/worktrees.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { ProjectCheckoutAcquisition } from "../../projects/project-registry.types.js";
import type { OpenClawStateAsyncLeaseContext } from "../../state/openclaw-state-lease-context.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import type { SandboxStateOwnerPath } from "../sandbox/state-owner-path.js";
import type { WorkspaceFilesystemEvidence } from "../workspace-state-guard.js";

export type WorktreeWaitBudget = { remainingMs: number };

export type ManagedWorktreeOwnerKind = "manual" | "workboard" | "session";

export type ManagedWorktreeRunEndCleanupOutcome =
  | "removed-lossless"
  | "retained-busy"
  | "retained-dirty"
  | "retained-unpushed"
  | "retained-provisioned-drift"
  | "failed";

export type ManagedWorktreeRunEndCleanup = {
  outcome: ManagedWorktreeRunEndCleanupOutcome;
  at: number;
  reason?: string;
};

export type ProvisionedFileState = {
  path: string;
  mode: number | null;
  chunks: number;
};

export type WorktreeRemovalDeferral = {
  stage: string;
  elapsedMs: number;
  attempts: number;
  retryAt: number | null;
};

export type ManagedWorktreeRecord = Omit<
  SchemaContract<WorktreeRecord>,
  "ownerKind" | "runEndCleanup"
> & {
  ownerKind: ManagedWorktreeOwnerKind;
  runEndCleanup?: ManagedWorktreeRunEndCleanup;
  gcRetry?: WorktreeRemovalDeferral;
};

export type WorktreeCleanupMutation = <T>(
  run: () => Promise<T>,
  options?: { settle?: true },
) => Promise<T>;

export type WorktreeCleanupOwnerPolicy = {
  retryDeferred?: boolean;
  beforeRemoval?: (record: ManagedWorktreeRecord) => Promise<void>;
  prepareOwners?: (
    records: readonly ManagedWorktreeRecord[],
  ) => Promise<Pick<WorktreeCleanupOwnerPolicy, "readOwnerState" | "readOwnerActivityAt">>;
  readOwnerState?: (
    ownerKind: ManagedWorktreeOwnerKind,
    ownerId: string,
  ) => "active" | "retired" | "idle" | "other";
  readOwnerActivityAt?: (ownerId: string) => number | undefined;
  withOwnerCleanup?: <T>(
    record: ManagedWorktreeRecord,
    run: (withOwnerMutation: WorktreeCleanupMutation) => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>;
};

export type WorktreeRegistryPredicate =
  | { kind: "activity"; id: string; lastActiveAt: number }
  | { kind: "session-owner"; id: string; sessionKey: string }
  | {
      kind: "record" | "binding" | "exact-snapshot" | "snapshot-retirement" | "live-binding";
      record: ManagedWorktreeRecord;
    }
  | {
      kind: "exact-owner";
      record: Pick<
        ManagedWorktreeRecord,
        | "id"
        | "ownerKind"
        | "ownerId"
        | "createdAt"
        | "lastActiveAt"
        | "path"
        | "branch"
        | "repoRoot"
      >;
    }
  | { kind: "removal-claim"; id: string; token: string }
  | { kind: "removal-claims"; ids: readonly string[]; token: string }
  | { kind: "projection"; id: string; ownerId: string; path: string; repoRoot: string }
  | { kind: "source-owner"; ownerId: string; id: string; path: string; repoRoot: string }
  | {
      kind: "source-record";
      id: string;
      ownerId?: string;
      repoRoot: string;
      repoFingerprint: string;
    };

export type WorktreeLeaseSet = {
  context: OpenClawStateWorkerContext;
  leases: readonly OpenClawStateAsyncLeaseContext[];
  mutationWorktreeIds?: readonly string[];
};

export type WorktreeWorkerAuthority = {
  workspaceEvidence?: readonly WorkspaceFilesystemEvidence[];
  stateOwnerPath?: SandboxStateOwnerPath;
  leaseSet?: WorktreeLeaseSet;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  predicates?: readonly WorktreeRegistryPredicate[];
};

export type WorktreeMutationGuard = Pick<CreateManagedWorktreeParams, "signal" | "commitGuard"> & {
  idleIoPriority?: boolean;
  workerAuthority?: WorktreeWorkerAuthority;
};

export type WorktreeSourceCurrent = {
  assertCurrent: SessionSourceAssertion;
  workerAuthority?: Omit<WorktreeWorkerAuthority, "leaseSet">;
  assertCheckoutCurrent?: () => void;
  signal?: AbortSignal;
};

export type WorktreeSourceStage = <T>(
  run: (current: WorktreeSourceCurrent) => T | Promise<T>,
  acquisition?: ProjectCheckoutAcquisition,
) => Promise<T>;

export type ManagedWorktreeCreationTarget = Readonly<
  Pick<ManagedWorktreeRecord, "repoRoot" | "path" | "name" | "branch" | "ownerKind" | "ownerId">
>;

export type WorktreeSetupRepository = {
  repoRoot: string;
  sourceRoot: string;
  commonDir: string;
  originUrl: string;
};

export type CreateManagedWorktreeParams = {
  repoRoot: string;
  name?: string;
  suggestedName?: string;
  baseRef?: string;
  profiles?: string[];
  checkoutCommit?: string;
  checkoutFromRef?: boolean;
  ownerKind?: ManagedWorktreeOwnerKind;
  ownerId?: string;
  admitCreation?: (target: ManagedWorktreeCreationTarget) => Promise<void>;
  runSetupScript?: boolean;
  canStartSetup?: {
    matchesRepository: (
      repository: WorktreeSetupRepository,
      worktreePath: string,
    ) => Promise<boolean>;
    allows: () => boolean;
  };
  provisionIgnoredFiles?: boolean;
  prepareCheckout?: (path: string, guard: WorktreeMutationGuard) => Promise<void>;
  signal?: AbortSignal;
  onProgress?: (phase: "base" | "checkout" | "setup") => void;
  onPromptReady?: (facts: {
    id: string;
    path: string;
    branch: string;
    repoRoot: string;
    commit: string;
  }) => Promise<void>;
  commitGuard?: () => void;
  waitBudget?: WorktreeWaitBudget;
  withSource?: WorktreeSourceStage;
  withRollback?: <T>(run: (assertCurrent: () => void) => Promise<T>) => Promise<T>;
};

export type CreateEmptyManagedWorktreeParams = Omit<
  CreateManagedWorktreeParams,
  "repoRoot" | "baseRef" | "checkoutCommit" | "checkoutFromRef" | "profiles" | "prepareCheckout"
> & {
  ownerKind: "session";
  ownerId: string;
};

export type ManagedWorktreeCreationOutcome = {
  record: ManagedWorktreeRecord;
  materialized: boolean;
};

export type WorktreeCreationPublication = {
  id: string;
  pending?: ManagedWorktreeRecord;
  record?: ManagedWorktreeRecord;
};

export type RemoveManagedWorktreeResult = Omit<SchemaContract<WorktreesRemoveResult>, "cleanup"> & {
  cleanup?: ManagedWorktreeRunEndCleanup;
};

export type ManagedWorktreeBranch = WorktreeBranch;

type ManagedWorktreeRepositoryStatus = "git" | "not_git" | "unavailable";

export type ManagedWorktreeBranchesResult = {
  branches: ManagedWorktreeBranch[];
  defaultBranch?: string;
  headBranch?: string;
  repositoryStatus?: ManagedWorktreeRepositoryStatus;
  branchesUnavailable?: boolean;
  refreshing?: boolean;
};

export type ManagedWorktreeGcResult = {
  removed: string[];
  orphansDeleted: number;
  orphansRetired: number;
  retiredCheckoutPaths: string[];
  retiredCheckoutBacklog?: import("./retired-worktree-cleanup-contract.js").RetiredCheckoutBacklog;
  snapshotsPruned: number;
  scratch?: import("../../infra/scratch-cleanup.js").ScratchCleanupResult;
  scratchDeferred?: "io-pressure";
  gitMaintenance?: {
    repoRoot: string;
    stage: "packs" | "objects" | "maintenance" | "completed" | "suspended" | "throttled";
    packsBefore?: number;
    packsAfter?: number;
  };
  packsRemoved?: number;
  outcome: "completed" | "deferred" | "partial";
  issues: {
    id?: string;
    stage: "idle" | "templates" | "limits" | "size" | "orphans" | "snapshots" | "git-maintenance";
    outcome: "failed" | "deferred" | "retired";
    reason: string;
  }[];
  issueCount: number;
  eligibleCount: number;
  deferredCount: number;
  failedCount: number;
  failuresByStage?: Partial<Record<ManagedWorktreeGcResult["issues"][number]["stage"], number>>;
  protectedCount: number;
  protectionReasons: Record<string, number>;
  limitsSatisfied: boolean | null;
  evictions?: Partial<Record<"merged" | "squashed" | "idle-age" | "dirty-purged", number>>;
  idleSkips?: { notIdle: number; ownerKind: number };
  removalPressure?: { waits: number; waitedMs: number; waitingSince: number | null };
};

export type ManagedWorktreeGcReceipt = ManagedWorktreeGcResult & {
  jobId: string;
  state: "queued" | "running" | "completed" | "failed";
  startedAt: number | null;
  completedAt: number | null;
  error: string | null;
};

export type RetireManagedWorktreeSnapshotParams = Omit<
  WorktreesRetireSnapshotParams,
  "expectedOwnerId"
> & {
  signal?: AbortSignal;
  commitGuard?: () => void;
};
