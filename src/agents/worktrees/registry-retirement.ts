import path from "node:path";
import {
  OVERSIZED_WORKSPACE_FILE_ERROR_CODE,
  WORKSPACE_INVENTORY_BYTE_LIMIT_CODE,
} from "../../gateway/worker-environments/workspace-inventory-limits.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { GitCommandTimeoutError } from "../../infra/git-exec.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import type { WorktreeWorkerOperations } from "./dispatch.worker.js";
import type { WorktreePreservationReason } from "./errors.js";
import { worktreePathExists } from "./git.js";
import { readRegistryWorktreeForMutation } from "./registry-read.js";
import { runWorktreeRegistryCommand } from "./registry-run-end.js";
import { createWorktreeRemovalClaimsGuard } from "./registry.js";
import { WorktreePendingMergeError, worktreePreservationReason } from "./removal-errors.js";
import {
  captureWorktreeRunEndContext,
  captureWorktreeRegistryMutation,
  retainWorktreeRunEndFailure,
  withWorktreeRunEnd,
} from "./run-end-lifecycle.js";
import type { ManagedWorktreeRecord, WorktreeRemovalDeferral } from "./types.js";

export const REJECTED_WORKSPACE_CHECKPOINT_STAGE = "rejected-workspace-checkpoint";
const CHECKPOINT_GC_RETRY = "After repair, run openclaw worktrees gc --retry-deferred";

export function worktreeCleanupProtection(
  record: ManagedWorktreeRecord,
  now: number,
  retryDeferred = false,
): string | undefined {
  const retry = record.gcRetry;
  const protection =
    retry && !retryDeferred && (retry.retryAt === null || now < retry.retryAt)
      ? record.gcProtection
      : undefined;
  // The same receipt also serves single-checkout removals. Only GC suggests a GC retry.
  return protection && retry?.stage === REJECTED_WORKSPACE_CHECKPOINT_STAGE
    ? `${protection}. ${CHECKPOINT_GC_RETRY}`
    : protection;
}

// A merge can finish between passes. Report the protection without persisting
// a retry hold that would outlive the merge.
export function workspaceGcProtection(
  error: unknown,
): { reason: string; detail?: string } | undefined {
  if (error instanceof WorktreePendingMergeError) {
    return { reason: "pending-merge", detail: error.message };
  }
  return workspaceByteLimitDeferral(error);
}

export function workspaceByteLimitDeferral(error: unknown) {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    // A failed claim release must still surface as a cleanup failure.
    if (cause instanceof AggregateError) {
      return undefined;
    }
    if (hasErrnoCode(cause, WORKSPACE_INVENTORY_BYTE_LIMIT_CODE)) {
      return {
        stage: "workspace-inventory-byte-limit" as const,
        reason:
          "The workspace exceeded the 4 GiB inventory limit. Files preserved. Reduce the workspace size, checkpoint it, then run openclaw worktrees gc --retry-deferred.",
      };
    }
    if (hasErrnoCode(cause, OVERSIZED_WORKSPACE_FILE_ERROR_CODE)) {
      return {
        stage: "oversized-workspace-file" as const,
        reason:
          "A workspace file exceeds the 64 MiB limit. Files preserved. Move or reduce the file, checkpoint the workspace, then run openclaw worktrees gc --retry-deferred.",
      };
    }
  }
  return undefined;
}

export async function rejectedWorkspaceCheckpointDeferral(
  error: unknown,
  recovery: "gc-report" | "lossless" | "preserve" = "preserve",
) {
  const { RejectedLocalWorkspaceResultError } =
    await import("../../gateway/worker-environments/local-workspace-checkpoint.js");
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof AggregateError) {
      return undefined;
    }
    if (cause instanceof RejectedLocalWorkspaceResultError) {
      const { isLocalWorkspaceBaseRefreshRef } =
        await import("../../gateway/worker-environments/workspace-result-inventory.js");
      let repair = "Reduce the changes and checkpoint the workspace.";
      if (isLocalWorkspaceBaseRefreshRef(cause.resultRef)) {
        repair = "The saved base refresh needs manual recovery. Editing files cannot replace it.";
      } else if (!cause.repairable) {
        repair = "Reduce the changes in the canonical workspace and retry workspace preparation.";
      }
      const next = {
        "gc-report": CHECKPOINT_GC_RETRY,
        lossless: "Lossless cleanup keeps the checkout protected",
        preserve: "The checkout remains preserved until an explicit retry",
      }[recovery];
      return {
        stage: REJECTED_WORKSPACE_CHECKPOINT_STAGE,
        reason: `The workspace checkpoint exceeded the result limit. Files preserved. ${repair} ${next}`,
      };
    }
  }
  return undefined;
}

export function removalDeferralReason(
  error: unknown,
): { reason: string; stage?: WorktreePreservationReason } | undefined {
  const stage = worktreePreservationReason(error);
  if (stage) {
    return {
      stage,
      reason: `Checkout preserved: ${stage}; repair the checkout, then run openclaw worktrees gc --retry-deferred`,
    };
  }
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof GitCommandTimeoutError) {
      return { reason: "Git removal timed out; cleanup deferred" };
    }
  }
  return undefined;
}

function removalRetryKind(stage: string) {
  // Git timeouts record the interrupted phase. A later timeout can happen further along.
  return ["preparation", "snapshot", "checkoutRemoval", "finalization"].includes(stage)
    ? "git-timeout"
    : stage;
}

export async function deferFailedWorktreeRemoval(params: {
  env: NodeJS.ProcessEnv;
  id: string;
  stage: string;
  reason: string;
  elapsedMs: number;
  now: number;
  previousRetry: ManagedWorktreeRecord["gcRetry"];
  observed?: ManagedWorktreeRecord;
  claimToken?: string;
  assertCurrent: () => void;
}): Promise<WorktreeRemovalDeferral | undefined> {
  const assertClaim = params.claimToken
    ? createWorktreeRemovalClaimsGuard(params.env, [params.id], params.claimToken)
    : undefined;
  const assertCurrent = () => {
    params.assertCurrent();
    assertClaim?.();
  };
  const observed =
    params.observed ??
    (await readRegistryWorktreeForMutation({
      env: params.env,
      id: params.id,
      commitGuard: assertCurrent,
    }));
  if (!observed || observed.removedAt !== undefined) {
    return undefined;
  }
  const { previousRetry } = params;
  const previousAttempts =
    previousRetry && removalRetryKind(previousRetry.stage) === removalRetryKind(params.stage)
      ? previousRetry.attempts
      : 0;
  const attempts = Math.min(previousAttempts + 1, Number.MAX_SAFE_INTEGER);
  const terminal =
    params.stage === "nested-repository" ||
    params.stage === "oversized-workspace-file" ||
    params.stage === "workspace-inventory-byte-limit" ||
    params.stage === REJECTED_WORKSPACE_CHECKPOINT_STAGE ||
    (attempts >= 3 &&
      (params.stage === "repository-corrupt" || params.stage === "permission-denied"));
  const retry: WorktreeRemovalDeferral = {
    stage: params.stage,
    elapsedMs: params.elapsedMs,
    attempts,
    retryAt: terminal ? null : params.now + Math.min(24, 2 ** Math.min(attempts, 5)) * 60 * 60_000,
  };
  const recorded = await deferWorktreeCleanup(
    params.env,
    {
      observed,
      reason: terminal
        ? `${params.reason}; automatic retries stopped after ${attempts} attempt(s)`
        : params.reason,
      retry,
      removalToken: params.claimToken,
    },
    assertCurrent,
  );
  return recorded ? retry : undefined;
}

type WorktreeRetirementOperations = Pick<
  WorktreeWorkerOperations,
  "worktrees.deferCleanup" | "worktrees.retireMissing"
>;

export async function deferWorktreeCleanup(
  env: NodeJS.ProcessEnv,
  input: WorktreeRetirementOperations["worktrees.deferCleanup"]["input"],
  assertCurrent?: () => void,
) {
  return await mutateCleanupRecord(env, { type: "worktrees.deferCleanup", input }, assertCurrent);
}

export async function isWorktreeStorageAvailable(
  observed: Pick<ManagedWorktreeRecord, "repoRoot" | "path">,
) {
  return (
    (await worktreePathExists(observed.repoRoot)) &&
    (await worktreePathExists(path.dirname(observed.path)))
  );
}

export async function retireMissingRegistryWorktree(
  env: NodeJS.ProcessEnv,
  observed: WorktreeRetirementOperations["worktrees.retireMissing"]["input"]["observed"],
  removedAt: number,
  assertCurrent?: () => void,
  missing: "checkout" | "gitdir" = "checkout",
) {
  const preserve = async (protection: "storage-unavailable" | "checkout-reappeared") => ({
    record: await readRegistryWorktreeForMutation({
      env,
      id: observed.id,
      commitGuard: assertCurrent,
    }),
    protection,
  });
  if (!(await isWorktreeStorageAvailable(observed))) {
    return await preserve("storage-unavailable");
  }
  if (missing === "checkout") {
    if (await worktreePathExists(observed.path)) {
      return await preserve("checkout-reappeared");
    }
    if (!(await isWorktreeStorageAvailable(observed))) {
      return await preserve("storage-unavailable");
    }
  }
  return await mutateCleanupRecord(
    env,
    {
      type: "worktrees.retireMissing",
      input: { observed, removedAt },
    },
    assertCurrent,
  );
}

async function mutateCleanupRecord<Key extends keyof WorktreeRetirementOperations>(
  env: NodeJS.ProcessEnv,
  command: { type: Key; input: WorktreeRetirementOperations[Key]["input"] },
  assertCurrent?: () => void,
) {
  const context = captureWorktreeRunEndContext(env);
  const mutation = captureWorktreeRegistryMutation(context, [
    {
      id: command.input.observed.id,
      fields: [command.type === "worktrees.retireMissing" ? "removal" : "cleanup"],
    },
  ]);
  return await withWorktreeRunEnd(env, async () => {
    try {
      return await runWorktreeRegistryCommand(context, (scope) => scope.execute(command), {
        assertCurrent: () => mutation.assertAuthority(() => assertCurrent?.()),
        mutation,
        unknownMessage: "Worktree retirement outcome is unknown",
        recover: (committed) => {
          if (committed.result.kind === "unknown") {
            throw new SqliteWorkerError(
              "Worktree retirement committed but its result is unavailable; reread the registry",
              "unavailable",
            );
          }
          // SAFETY: The retained admission owns this typed command and its worker's captured result.
          return { value: committed.result.value as WorktreeRetirementOperations[Key]["output"] };
        },
      });
    } catch (error) {
      retainWorktreeRunEndFailure(error);
      throw error;
    }
  });
}
