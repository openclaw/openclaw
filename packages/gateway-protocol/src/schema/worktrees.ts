import type { Static } from "typebox";
import { Type } from "typebox";
import { WORKTREE_SESSION_OWNER_BATCH_SIZE } from "../worktree-session-owner-limit.js";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";

const WorktreeNameSchema = Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" });
const WorktreeOidSchema = Type.String({ pattern: "^[a-f0-9]{40}(?:[a-f0-9]{24})?$" });
const WorktreeExactStateSchema = closedObject({
  ownerKind: Type.Union([
    Type.Literal("manual"),
    Type.Literal("session"),
    Type.Literal("workboard"),
  ]),
  ownerId: Type.Optional(Type.String()),
  createdAt: Type.Number(),
  lastActiveAt: Type.Number(),
  head: WorktreeOidSchema,
  branchHead: WorktreeOidSchema,
  indexSha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
});

const WorktreeRunEndCleanupSchema = Type.Union([
  closedObject({
    outcome: Type.String({
      enum: [
        "removed-lossless",
        "retained-busy",
        "retained-dirty",
        "retained-unpushed",
        "retained-provisioned-drift",
      ],
    }),
    at: Type.Integer({ minimum: 0 }),
    reason: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
  }),
  closedObject({
    outcome: Type.Literal("failed"),
    at: Type.Integer({ minimum: 0 }),
    reason: Type.String({ minLength: 1, maxLength: 500 }),
  }),
]);

const WorktreeCleanupSchema = closedObject({
  state: Type.String({ enum: ["preserved", "retrying"] }),
  reason: NonEmptyString,
  attempts: Type.Integer({ minimum: 1 }),
  nextAttemptAt: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
});

export const WorktreeRecordSchema = closedObject({
  id: NonEmptyString,
  name: WorktreeNameSchema,
  repoFingerprint: Type.String({ pattern: "^[a-f0-9]{16}$" }),
  repoRoot: NonEmptyString,
  path: NonEmptyString,
  branch: NonEmptyString,
  baseRef: NonEmptyString,
  ownerKind: Type.String({ enum: ["manual", "workboard", "session"] }),
  ownerId: Type.Optional(NonEmptyString),
  snapshotRef: Type.Optional(NonEmptyString),
  createdAt: Type.Integer({ minimum: 0 }),
  lastActiveAt: Type.Integer({ minimum: 0 }),
  removedAt: Type.Optional(Type.Integer({ minimum: 0 })),
  runEndCleanup: Type.Optional(WorktreeRunEndCleanupSchema),
  gcProtection: Type.Optional(NonEmptyString),
  cleanup: Type.Optional(WorktreeCleanupSchema),
});

export const WorktreesListParamsSchema = closedObject({});
export const WorktreesListResultSchema = closedObject({
  worktrees: Type.Array(WorktreeRecordSchema),
});

export const WorktreesSessionOwnersParamsSchema = closedObject({
  keys: Type.Array(NonEmptyString, { minItems: 1, maxItems: WORKTREE_SESSION_OWNER_BATCH_SIZE }),
});
export const WorktreesSessionOwnersResultSchema = closedObject({
  sessions: Type.Array(
    closedObject({
      requestedKey: NonEmptyString,
      key: NonEmptyString,
      agentId: NonEmptyString,
      label: Type.Optional(Type.String()),
      displayName: Type.Optional(Type.String()),
      boardFace: Type.Optional(Type.Union([Type.Literal("chat"), Type.Literal("dashboard")])),
    }),
  ),
});

export const WorktreesCreateParamsSchema = closedObject({
  repoRoot: NonEmptyString,
  name: Type.Optional(WorktreeNameSchema),
  baseRef: Type.Optional(NonEmptyString),
  profiles: Type.Optional(Type.Array(NonEmptyString)),
  expectedOwnerId: Type.Optional(NonEmptyString),
  expectedRepoIdentity: Type.Optional(NonEmptyString),
});

export const WorktreesRemoveParamsSchema = closedObject({
  id: NonEmptyString,
  force: Type.Optional(Type.Boolean()),
  retryPreserved: Type.Optional(Type.Boolean()),
  ifLossless: Type.Optional(Type.Boolean()),
  ownerCleanup: Type.Optional(
    closedObject({
      terminalBefore: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    }),
  ),
  exactState: Type.Optional(WorktreeExactStateSchema),
  expectedOwnerId: Type.Optional(NonEmptyString),
});
export const WorktreesRemoveResultSchema = closedObject({
  removed: Type.Boolean(),
  preserved: Type.Optional(WorktreeCleanupSchema),
  snapshotRef: Type.Optional(NonEmptyString),
  snapshotError: Type.Optional(NonEmptyString),
  recoveryPath: Type.Optional(NonEmptyString),
  recoveryRetainedUntil: Type.Optional(Type.Integer({ minimum: 0 })),
  cleanup: Type.Optional(WorktreeRunEndCleanupSchema),
});

const WORKTREE_REPOSITORY_STATUSES = ["git", "not_git", "unavailable"] as const;
export const WorktreeRepositoryStatusSchema = Type.String({
  enum: [...WORKTREE_REPOSITORY_STATUSES],
});
export const WorktreesBranchesParamsSchema = closedObject({
  repoRoot: NonEmptyString,
  includeRepositoryStatus: Type.Optional(Type.Boolean()),
});
export const WorktreeBranchSchema = closedObject({
  name: NonEmptyString,
  kind: Type.Union([Type.Literal("local"), Type.Literal("remote")]),
});
export const WorktreesBranchesResultSchema = closedObject({
  branches: Type.Array(WorktreeBranchSchema),
  defaultBranch: Type.Optional(NonEmptyString),
  headBranch: Type.Optional(NonEmptyString),
  repositoryStatus: Type.Optional(WorktreeRepositoryStatusSchema),
  requiresWorktree: Type.Optional(Type.Boolean()),
  branchesUnavailable: Type.Optional(Type.Boolean()),
  refreshing: Type.Optional(Type.Boolean()),
});

export const WorktreesRestoreParamsSchema = closedObject({
  id: NonEmptyString,
  sessionKey: Type.Optional(NonEmptyString),
  recoverExactState: Type.Optional(WorktreeExactStateSchema),
  expectedOwnerId: Type.Optional(NonEmptyString),
});
export const WorktreesGcParamsSchema = closedObject({
  expectedOwnerId: Type.Optional(NonEmptyString),
  jobId: Type.Optional(NonEmptyString),
  retryDeferred: Type.Optional(Type.Boolean()),
});
const FailureCount = Type.Optional(Type.Integer({ minimum: 1 }));
const WorktreeGcFailureCounts = {
  idle: FailureCount,
  templates: FailureCount,
  limits: FailureCount,
  size: FailureCount,
  orphans: FailureCount,
  snapshots: FailureCount,
  "git-maintenance": FailureCount,
};
export const WorktreesGcResultSchema = closedObject({
  jobId: Type.Optional(NonEmptyString),
  state: Type.Optional(Type.String({ enum: ["queued", "running", "completed", "failed"] })),
  startedAt: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.Null()])),
  completedAt: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.Null()])),
  error: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  removed: Type.Array(NonEmptyString),
  orphansDeleted: Type.Integer({ minimum: 0 }),
  snapshotsPruned: Type.Integer({ minimum: 0 }),
  scratchDeferred: Type.Optional(Type.Literal("io-pressure")),
  scratch: Type.Optional(
    closedObject({
      entriesRemoved: Type.Integer({ minimum: 0 }),
      bytesRemoved: Type.Integer({ minimum: 0 }),
      filesRemoved: Type.Integer({ minimum: 0 }),
      skippedLive: Type.Integer({ minimum: 0 }),
      scanned: Type.Integer({ minimum: 0 }),
      deferred: Type.Integer({ minimum: 0 }),
      errors: Type.Array(Type.String()),
    }),
  ),
  gitMaintenance: Type.Optional(
    closedObject({
      repoRoot: NonEmptyString,
      stage: Type.String({
        enum: ["packs", "objects", "maintenance", "completed", "suspended", "throttled"],
      }),
      packsBefore: Type.Optional(Type.Integer({ minimum: 0 })),
      packsAfter: Type.Optional(Type.Integer({ minimum: 0 })),
    }),
  ),
  packsRemoved: Type.Optional(Type.Integer({ minimum: 0 })),
  orphansRetired: Type.Optional(Type.Integer({ minimum: 0 })),
  retiredCheckoutPaths: Type.Optional(Type.Array(NonEmptyString)),
  retiredCheckoutBacklog: Type.Optional(
    closedObject({
      directories: Type.Integer({ minimum: 0 }),
      directoriesComplete: Type.Boolean(),
      bytes: Type.Integer({ minimum: 0 }),
      bytesComplete: Type.Boolean(),
    }),
  ),
  outcome: Type.Optional(Type.String({ enum: ["completed", "deferred", "partial"] })),
  issues: Type.Optional(
    Type.Array(
      closedObject({
        id: Type.Optional(NonEmptyString),
        stage: Type.String({ enum: Object.keys(WorktreeGcFailureCounts) }),
        outcome: Type.String({ enum: ["failed", "deferred", "retired"] }),
        reason: Type.String(),
      }),
    ),
  ),
  issueCount: Type.Optional(Type.Integer({ minimum: 0 })),
  eligibleCount: Type.Optional(Type.Integer({ minimum: 0 })),
  deferredCount: Type.Optional(Type.Integer({ minimum: 0 })),
  failedCount: Type.Optional(Type.Integer({ minimum: 0 })),
  failuresByStage: Type.Optional(closedObject(WorktreeGcFailureCounts)),
  protectedCount: Type.Optional(Type.Integer({ minimum: 0 })),
  protectionReasons: Type.Optional(Type.Record(Type.String(), Type.Integer({ minimum: 0 }))),
  limitsSatisfied: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
  evictions: Type.Optional(Type.Record(Type.String(), Type.Integer({ minimum: 0 }))),
  idleSkips: Type.Optional(
    closedObject({
      notIdle: Type.Integer({ minimum: 0 }),
      ownerKind: Type.Integer({ minimum: 0 }),
    }),
  ),
  removalPressure: Type.Optional(
    closedObject({
      waits: Type.Integer({ minimum: 0 }),
      waitedMs: Type.Integer({ minimum: 0 }),
      waitingSince: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    }),
  ),
});

export const WorktreesRecoverFileParamsSchema = closedObject({
  sessionKey: NonEmptyString,
  path: NonEmptyString,
  recoveryId: Type.String({ format: "uuid" }),
  expectedOwnerId: NonEmptyString,
});

export const WorktreesRecoverRemovalParamsSchema = closedObject({
  id: NonEmptyString,
  snapshot: WorktreeOidSchema,
  expectedOwnerId: NonEmptyString,
});
export const WorktreesRecoverRemovalResultSchema = closedObject({
  removed: Type.Literal(true),
  snapshotRef: Type.Optional(NonEmptyString),
});
export const WorktreesRetireSnapshotParamsSchema = closedObject({
  id: NonEmptyString,
  expectedSnapshotRef: NonEmptyString,
  expectedSnapshotOid: WorktreeOidSchema,
  expectedRemovedAt: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  retainedSourceRef: Type.String({ pattern: "^refs/(?:heads|remotes)/.+" }),
  expectedRetainedSourceOid: WorktreeOidSchema,
  expectedOwnerId: NonEmptyString,
});
export const WorktreesRetireSnapshotResultSchema = closedObject({
  retired: Type.Literal(true),
  id: NonEmptyString,
});

export type WorktreeRecord = Static<typeof WorktreeRecordSchema>;
export type WorktreesListParams = Static<typeof WorktreesListParamsSchema>;
export type WorktreesListResult = Static<typeof WorktreesListResultSchema>;
export type WorktreesSessionOwnersParams = Static<typeof WorktreesSessionOwnersParamsSchema>;
export type WorktreesSessionOwnersResult = Static<typeof WorktreesSessionOwnersResultSchema>;
export type WorktreesCreateParams = Static<typeof WorktreesCreateParamsSchema>;
export type WorktreesRemoveParams = Static<typeof WorktreesRemoveParamsSchema>;
export type WorktreesRemoveResult = Static<typeof WorktreesRemoveResultSchema>;
export type WorktreesRestoreParams = Static<typeof WorktreesRestoreParamsSchema>;
export type WorktreesGcParams = Static<typeof WorktreesGcParamsSchema>;
export type WorktreesGcResult = Static<typeof WorktreesGcResultSchema>;
export type WorktreesRecoverFileParams = Static<typeof WorktreesRecoverFileParamsSchema>;
export type WorktreesRecoverRemovalParams = Static<typeof WorktreesRecoverRemovalParamsSchema>;
export type WorktreesRecoverRemovalResult = Static<typeof WorktreesRecoverRemovalResultSchema>;
export type WorktreesRetireSnapshotParams = Static<typeof WorktreesRetireSnapshotParamsSchema>;
export type WorktreesRetireSnapshotResult = Static<typeof WorktreesRetireSnapshotResultSchema>;
export type WorktreeBranch = Static<typeof WorktreeBranchSchema>;
export type WorktreeRepositoryStatus = (typeof WORKTREE_REPOSITORY_STATUSES)[number];
export type WorktreesBranchesParams = Static<typeof WorktreesBranchesParamsSchema>;
export type WorktreesBranchesResult = Static<typeof WorktreesBranchesResultSchema>;
