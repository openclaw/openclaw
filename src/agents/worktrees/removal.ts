import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { OpenClawConfig } from "../../config/config.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type { startGitOperationTiming } from "../../infra/git-operation-timing.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { runOutsideCommandProcessScope } from "../../process/exec-spawn.js";
import type { WorktreeAllocationGuard } from "./allocation.js";
import { inspectManagedWorktreeCheckout } from "./checkout-inspection.js";
import { withManagedWorktreeGit } from "./checkout-policy.js";
import { hasWorktreeUnknownOutcome } from "./errors.js";
import { lockState } from "./git-lock.js";
import { commandError, requireGit, runGit, worktreePathExists } from "./git.js";
import { createManagedWorktreeOwnerPolicy } from "./owner-protection.js";
import {
  captureWorktreeRegistryReadGuard,
  readRegistryWorktree,
  readRegistryWorktreeForMutation,
  requireActiveWorktreeRecord,
} from "./registry-read.js";
import {
  deferFailedWorktreeRemoval,
  removalDeferralReason,
  workspaceByteLimitDeferral,
} from "./registry-retirement.js";
import {
  clearRegistryWorktreeProvisionedChunks,
  createWorktreeRemovalClaimsGuard,
  finalizeWorktreeRemovalRows,
  getRegistryWorktreeProvisionedPaths,
  updateRegistryWorktree,
} from "./registry.js";
import {
  WorktreeSnapshotError,
  WorktreeRemovalLockError,
  worktreePreservationReason,
} from "./removal-errors.js";
import {
  assertExactStateOwner,
  prepareSnapshotBranchDeletion,
  removeManagedCheckout,
  removeOrphanedCheckout,
  requireExactManagedWorktreeHead,
  requireManagedWorktreeHead,
  retireExactWorktree,
} from "./removal-git.js";
import { WorktreeMetadataUnavailableError } from "./repository-errors.js";
import { captureWorktreeRunEndContext } from "./run-end-lifecycle.js";
import { abortWorktreeRemoval, claimWorktreeRemoval } from "./run-lease.js";
import { rebindLiveWorktreeRepository } from "./service-preparation.js";
import type { ExactStateRetirement } from "./snapshot-exact-state-contract.js";
import {
  captureManagedWorktreeSnapshot,
  verifyManagedWorktreeExactSnapshot,
} from "./snapshot-host.js";
import { worktreeSnapshotBase } from "./snapshot-ref.js";
import type {
  CreateManagedWorktreeParams,
  ManagedWorktreeRunEndCleanup,
  ManagedWorktreeRecord,
  RemoveManagedWorktreeResult,
  WorktreeCleanupMutation,
  WorktreeWorkerAuthority,
  WorktreeRemovalDeferral,
} from "./types.js";

export async function claimManagedRemoval(
  env: NodeJS.ProcessEnv,
  record: ManagedWorktreeRecord,
  params: RemoveWorktreeParams,
): Promise<string> {
  const token = params.claimToken ?? randomUUID();
  const claim = () =>
    claimWorktreeRemoval(env, {
      worktreeId: record.id,
      token,
      assertCurrent: params.commitGuard,
      workerAuthority: {
        ...params.workerAuthority,
        assertCurrent: params.workerAuthority
          ? params.workerAuthority.assertCurrent
          : params.commitGuard,
        predicates: [...(params.workerAuthority?.predicates ?? []), { kind: "binding", record }],
      },
    });
  await (params.withOwnerMutation ? params.withOwnerMutation(claim) : claim());
  return token;
}

export type RemoveWorktreeParams = Pick<CreateManagedWorktreeParams, "signal" | "commitGuard"> & {
  workerAuthority?: WorktreeWorkerAuthority;
  id: string;
  reason: string;
  allowSnapshotLoss?: boolean;
  retryPreserved?: boolean;
  previousRetry?: ManagedWorktreeRecord["gcRetry"];
  exactState?: ExactStateRetirement;
  requireLossless?: boolean;
  /** Conditional owner cleanup also refuses files outside ordinary snapshot custody. */
  requireIgnoredCustody?: boolean;
  inspectedHead?: string;
  claimToken?: string;
  rollbackGuard?: () => void;
  runEndCleanup?: ManagedWorktreeRunEndCleanup;
  withOwnerMutation?: WorktreeCleanupMutation;
  onRemovalRecorded?: () => void;
  admitRepositoryBinding?: (record: ManagedWorktreeRecord) => Promise<void>;
};

export async function removeManagedWorktreeWithAllocation(
  params: RemoveWorktreeParams & WorktreeAllocationGuard,
  context: Parameters<typeof removeSettledManagedWorktree>[1] & { callerSignal?: AbortSignal },
  timing: ReturnType<typeof startGitOperationTiming>,
  onDeferred?: (value: WorktreeRemovalDeferral | undefined) => void,
): Promise<RemoveManagedWorktreeResult> {
  timing?.markRemovalStage("preparation");
  params.signal?.throwIfAborted();
  params.commitGuard?.();
  const record = requireActiveWorktreeRecord(
    params.id,
    await readRegistryWorktreeForMutation({ ...params, env: context.env }),
  );
  if (params.exactState) {
    assertExactStateOwner(record, params.exactState);
    const pending = await runGit(
      record.repoRoot,
      ["show-ref", "--verify", "--quiet", `refs/openclaw/removals/${record.id}`],
      { signal: params.signal, beforeRun: params.commitGuard },
    );
    if (pending.code === 0) {
      throw new Error(
        "Previous worktree removal may be incomplete; source and recovery snapshot preserved",
      );
    }
    if (pending.code !== 1) {
      throw commandError("git show-ref", pending);
    }
  }
  const claimToken = params.claimToken ?? (await claimManagedRemoval(context.env, record, params));
  createWorktreeRemovalClaimsGuard(context.env, [record.id], claimToken)();
  try {
    timing?.markRemovalStage("preparation", "workspace");
    const { withSettledLocalWorkspace } =
      await import("../../gateway/worker-environments/local-workspace-projection.js");
    return await withSettledLocalWorkspace(
      {
        worktree: record,
        env: context.env,
        assertCurrent: params.commitGuard,
        workerAuthority: params.workerAuthority,
        retireRuntime: "archive",
      },
      (accepted) =>
        removeSettledManagedWorktree(
          {
            ...params,
            claimToken,
            workerAuthority: {
              ...params.workerAuthority,
              ...accepted?.workerAuthority,
              leaseSet: accepted?.workerAuthority.leaseSet ?? params.workerAuthority.leaseSet,
            },
            commitGuard: () => {
              params.commitGuard?.();
              accepted?.assertCurrent();
            },
          },
          context,
          timing,
          accepted?.archiveSnapshot,
        ),
    );
  } catch (error) {
    timing?.markRemovalFailure(error, context.callerSignal, params.signal);
    timing?.markRemovalStage("finalization");
    if (hasWorktreeUnknownOutcome(error)) {
      throw error;
    }
    let failure = error;
    try {
      const byteLimit = workspaceByteLimitDeferral(error);
      const reason = byteLimit ?? removalDeferralReason(error);
      if (timing && reason) {
        const defer = () =>
          deferFailedWorktreeRemoval({
            env: context.env,
            id: record.id,
            ...timing.removalProgress(),
            ...reason,
            now: Date.now(),
            // Explicit GC clears the old receipt before it retries removal.
            previousRetry: record.gcRetry ?? params.previousRetry,
            claimToken,
            assertCurrent: byteLimit ? params.commitGuard : params.rollbackGuard,
          });
        const deferred = await (byteLimit && params.withOwnerMutation
          ? params.withOwnerMutation(defer)
          : defer());
        onDeferred?.(deferred);
      }
    } catch (deferralError) {
      if (hasWorktreeUnknownOutcome(deferralError)) {
        throw deferralError;
      }
      failure = new AggregateError(
        [error, deferralError],
        "Worktree removal and deferral recording failed",
        { cause: deferralError },
      );
    }
    await abortWorktreeRemoval(context.env, record.id, claimToken);
    throw failure;
  }
}

async function removeSettledManagedWorktree(
  input: RemoveWorktreeParams & WorktreeAllocationGuard & { claimToken: string },
  context: {
    env: NodeJS.ProcessEnv;
    getConfig: () => OpenClawConfig;
    snapshotRetentionMs: number;
  },
  timing: ReturnType<typeof startGitOperationTiming>,
  archiveSnapshot?: (snapshot: string) => Promise<void>,
): Promise<RemoveManagedWorktreeResult> {
  const { env, getConfig, snapshotRetentionMs } = context;
  let params = input;
  timing?.markRemovalStage("preparation", "registry");
  params.signal?.throwIfAborted();
  params.commitGuard?.();
  const registryContext = captureWorktreeRunEndContext(env);
  const accept = captureWorktreeRegistryReadGuard(registryContext, "exact-owner");
  let record = requireActiveWorktreeRecord(
    params.id,
    await readRegistryWorktree(registryContext, params.id),
  );
  const assertRecordCurrent = accept(record);
  params.commitGuard?.();
  const claimToken = params.claimToken;
  const assertClaim = createWorktreeRemovalClaimsGuard(env, [record.id], claimToken);
  const allocationGuard = params.commitGuard;
  let exactFinalized = false;
  if (params.exactState) {
    const expected = params.exactState;
    const original = record;
    assertExactStateOwner(original, expected);
    params = {
      ...params,
      workerAuthority: {
        ...params.workerAuthority,
        predicates: [
          ...(params.workerAuthority?.predicates ?? []),
          { kind: "exact-owner", record: original },
        ],
      },
      commitGuard: () => {
        allocationGuard?.();
        if (exactFinalized) {
          return;
        }
        assertRecordCurrent();
        assertClaim();
      },
    };
  }
  timing?.markRemovalStage("preparation", "repository");
  const workerAuthority: WorktreeWorkerAuthority = {
    leaseSet: params.workerAuthority.leaseSet,
    predicates: [{ kind: "removal-claim", id: record.id, token: claimToken }],
  };
  const assertSettlement = () => {
    params.rollbackGuard();
    assertClaim();
  };
  const finalizeRows = (removedAt: number) =>
    finalizeWorktreeRemovalRows(
      env,
      { worktreeId: record.id, lastActiveAt: record.lastActiveAt, removedAt, token: claimToken },
      workerAuthority,
    );
  if (
    !params.exactState &&
    params.reason === "manual-delete" &&
    !(await worktreePathExists(record.repoRoot))
  ) {
    if (!params.allowSnapshotLoss || params.requireLossless) {
      throw new WorktreeMetadataUnavailableError(
        `Repository root is missing; checkout preserved. Restore the repository or, only if permanently deleted, run openclaw worktrees remove --force ${record.id} to discard the checkout without a snapshot.`,
      );
    }
    const config = getConfig();
    const policy = createManagedWorktreeOwnerPolicy(config, undefined, env);
    const assertCheckoutCurrent = () => {
      params.signal?.throwIfAborted();
      params.commitGuard?.();
      assertRecordCurrent();
      assertClaim();
      if (
        record.ownerKind === "session" &&
        record.ownerId &&
        policy.readOwnerState(record.ownerKind, record.ownerId) === "active"
      ) {
        throw new WorktreeRemovalLockError(
          "busy",
          "worktree owner is active; end the session before retrying removal",
        );
      }
    };
    const settle = async () => {
      timing?.markRemovalStage("finalization");
      assertSettlement();
      const removedAt = Date.now();
      await updateRegistryWorktree(
        env,
        record.id,
        { removedAt, snapshotRef: undefined },
        {
          assertCurrent: assertSettlement,
          removalToken: claimToken,
          workerAuthority: { ...workerAuthority, assertCurrent: assertSettlement },
        },
      );
      params.onRemovalRecorded?.();
      assertSettlement();
      await fs.rmdir(path.dirname(record.path)).catch(() => undefined);
      await finalizeRows(removedAt);
      return { removed: true, snapshotError: "repository root is missing" };
    };
    return policy.withOwnerCleanup(
      record,
      async (mutate) => {
        assertCheckoutCurrent();
        timing?.markRemovalStage("checkoutRemoval");
        await removeOrphanedCheckout(record, env, config.worktreeRoot, assertCheckoutCurrent);
        return runOutsideCommandProcessScope(() => mutate(settle, { settle: true }));
      },
      params.signal,
    );
  }
  record = await rebindLiveWorktreeRepository(env, record, params);
  const gitOptions = {
    signal: params.signal,
    beforeRun: params.commitGuard,
    killProcessTree: true,
  };
  timing?.markRemovalStage("preparation", "git");
  return await withManagedWorktreeGit({ record, env, getConfig, ...gitOptions }, async (git) => {
    const pendingRef = `refs/openclaw/removals/${record.id}`;
    const pending = await git.run(
      record.repoRoot,
      ["show-ref", "--verify", "--quiet", pendingRef],
      gitOptions,
    );
    if (pending.code !== 1) {
      if (pending.code !== 0) {
        throw commandError("git show-ref --verify", pending);
      }
      throw new Error(
        `Previous worktree removal may be incomplete; inspect ${record.path} before cleanup. Recovery snapshot preserved at ${pendingRef}.`,
      );
    }
    const checkHead = () =>
      params.exactState
        ? requireExactManagedWorktreeHead(record, params.exactState, gitOptions)
        : requireManagedWorktreeHead(record, gitOptions);
    const head = await checkHead();
    if (params.inspectedHead && params.inspectedHead !== head) {
      throw new Error("Worktree HEAD changed after lossless inspection; checkout preserved.");
    }
    timing?.markRemovalStage("preparation", "lock");
    const state = await lockState(record);
    if (state.kind === "live" || state.kind === "foreign") {
      throw new WorktreeRemovalLockError(
        state.kind === "live" ? "busy" : "foreign-lock",
        state.kind === "live"
          ? `worktree is locked by live OpenClaw pid ${state.pid}`
          : `worktree has a foreign lock${state.reason ? `: ${state.reason}` : ""}`,
      );
    }
    if (state.kind !== "none") {
      params.commitGuard?.();
      await git.require(record.repoRoot, ["worktree", "unlock", record.path], {
        signal: params.signal,
        beforeRun: params.commitGuard,
        killProcessTree: true,
      });
    }
    timing?.markRemovalStage("snapshot");
    const retirementName = params.exactState ? `.openclaw-retiring-${randomUUID()}` : undefined;
    let snapshotRef: string | undefined;
    let snapshotError: string | undefined;
    let exactStateDigest: string | undefined;
    let capturedProvisionedPaths: readonly string[] = [];
    try {
      const provisionedPaths = await getRegistryWorktreeProvisionedPaths(env, record.id);
      params.commitGuard?.();
      if (provisionedPaths === undefined) {
        throw new Error("provisioned path ledger is unavailable");
      }
      capturedProvisionedPaths = provisionedPaths;
      const snapshot = await captureManagedWorktreeSnapshot({
        record,
        env,
        reason: params.reason,
        exactState: params.exactState,
        retirementName,
        provisionedPaths,
        git,
        signal: params.signal,
        assertCurrent: params.commitGuard,
        workerAuthority: {
          ...params.workerAuthority,
          predicates: [
            ...(params.workerAuthority?.predicates ?? []),
            { kind: "removal-claim", id: record.id, token: claimToken },
          ],
        },
        requireDiskSpace: params.requireDiskSpace,
        onInventory: (counts) => timing?.recordInventory(counts),
      });
      snapshotRef = snapshot.snapshotRef;
      exactStateDigest = snapshot.exactStateDigest;
      params.commitGuard?.();
      await updateRegistryWorktree(
        env,
        record.id,
        { snapshotRef, provisionedState: snapshot.provisionedState },
        {
          workerAuthority: {
            ...params.workerAuthority,
            predicates: [
              ...(params.workerAuthority.predicates ?? []),
              { kind: "removal-claim", id: record.id, token: claimToken },
            ],
          },
        },
      );
    } catch (error) {
      if (hasSqliteWorkerOutcomeUnknown(error)) {
        throw error;
      }
      snapshotError = error instanceof Error ? error.message : String(error);
      try {
        params.rollbackGuard();
        await clearRegistryWorktreeProvisionedChunks(env, record.id, {
          leaseSet: params.workerAuthority.leaseSet,
          predicates: [{ kind: "removal-claim", id: record.id, token: claimToken }],
        });
      } catch (cleanupError) {
        throw new WorktreeSnapshotError(
          `${snapshotError}; provisioned snapshot cleanup failed: ${String(cleanupError)}`,
          { cause: cleanupError },
        );
      }
      if (!params.allowSnapshotLoss || worktreePreservationReason(error)) {
        throw new WorktreeSnapshotError(snapshotError, { cause: error });
      }
      snapshotRef = undefined;
    }
    const snapshot =
      snapshotError || !snapshotRef
        ? undefined
        : await git.require(
            record.repoRoot,
            ["rev-parse", "--verify", `${snapshotRef}^{commit}`],
            gitOptions,
          );
    const branchRef = `refs/heads/${record.branch}`;
    const deletionOptions =
      snapshot &&
      snapshotRef &&
      !params.exactState &&
      (await git.require(
        record.repoRoot,
        ["for-each-ref", `--merged=${snapshot}`, "--format=%(refname)", branchRef],
        gitOptions,
      )) === branchRef
        ? await prepareSnapshotBranchDeletion(record, snapshotRef, snapshot, gitOptions)
        : undefined;
    if (
      (await checkHead()) !== head ||
      (snapshot &&
        (await git.require(
          record.repoRoot,
          ["rev-parse", worktreeSnapshotBase(snapshotRef!, snapshot)],
          gitOptions,
        )) !== head)
    ) {
      throw new Error(
        "Worktree HEAD changed after snapshot preparation; checkout and branch preserved.",
      );
    }
    timing?.markRemovalStage("checkoutRemoval");
    params.signal?.throwIfAborted();
    params.commitGuard?.();
    if (params.requireLossless && snapshot) {
      const changed = await git.require(
        record.repoRoot,
        ["diff-tree", "--no-commit-id", "--name-only", "-r", head, snapshot],
        gitOptions,
      );
      if (changed) {
        const cleanup = { outcome: "retained-dirty" as const, at: Date.now() };
        await abortWorktreeRemoval(env, record.id, claimToken);
        await updateRegistryWorktree(
          env,
          record.id,
          {
            runEndCleanup: cleanup,
          },
          {
            onlyIfLive: true,
            onlyIfActiveAt: record.lastActiveAt,
            workerAuthority: params.workerAuthority,
          },
        );
        return { removed: false, cleanup };
      }
    }
    if (snapshot) {
      await archiveSnapshot?.(snapshot);
    }
    const pinRecovery = () =>
      git.require(record.repoRoot, ["update-ref", pendingRef, snapshot ?? head, ""], gitOptions);
    if (!params.requireIgnoredCustody) {
      await pinRecovery();
    }
    const finalize = async (recoveryPath?: string): Promise<RemoveManagedWorktreeResult> => {
      timing?.markRemovalStage("finalization");
      const runEndCleanup = params.runEndCleanup;
      const finalizeGit = params.exactState ? git.require : requireGit;
      const options = params.exactState
        ? gitOptions
        : {
            ...gitOptions,
            signal: undefined,
            beforeRun: assertSettlement,
          };
      const withOwnerMutation = params.withOwnerMutation;
      options.beforeRun();
      const removedAt = Date.now();
      const update = (patch: Parameters<typeof updateRegistryWorktree>[2]) =>
        updateRegistryWorktree(env, record.id, patch, {
          assertCurrent: options.beforeRun,
          removalToken: claimToken,
          workerAuthority,
        });
      const publish = () =>
        update({
          removedAt,
          snapshotRef,
          ...(runEndCleanup ? { runEndCleanup } : {}),
        });
      await (withOwnerMutation && !params.requireIgnoredCustody
        ? withOwnerMutation(publish, { settle: true })
        : publish());
      exactFinalized = true;
      params.onRemovalRecorded?.();
      try {
        if (deletionOptions) {
          await finalizeGit(record.repoRoot, ["branch", "-d", "--", record.branch], {
            ...deletionOptions,
            ...options,
          });
        }
        options.beforeRun();
        await fs.rmdir(path.dirname(record.path)).catch(() => undefined);
        await finalizeGit(
          record.repoRoot,
          ["update-ref", "-d", `refs/openclaw/removals/${record.id}`, snapshot ?? head],
          options,
        );
        options.beforeRun();
        await finalizeRows(removedAt);
      } catch (error) {
        if (hasSqliteWorkerOutcomeUnknown(error)) {
          throw error;
        }
        if (runEndCleanup) {
          try {
            await update({
              runEndCleanup: {
                outcome: "failed",
                at: Date.now(),
                reason: truncateUtf16Safe(formatErrorMessage(error), 500),
              },
            });
          } catch (outcomeError) {
            if (hasSqliteWorkerOutcomeUnknown(outcomeError)) {
              throw outcomeError;
            }
          }
        }
        throw error;
      }
      timing?.recordRecovery(snapshotRef);
      return {
        removed: true,
        ...(snapshotRef ? { snapshotRef } : {}),
        ...(snapshotError ? { snapshotError } : {}),
        ...(recoveryPath
          ? { recoveryPath, recoveryRetainedUntil: removedAt + snapshotRetentionMs }
          : {}),
      };
    };
    const expected = params.exactState;
    if (expected) {
      const digest = exactStateDigest;
      const rollbackGuard = params.rollbackGuard;
      if (!retirementName || !snapshot || !digest || !rollbackGuard) {
        throw new Error(
          "Exact-state snapshot or retirement custody is incomplete; source preserved",
        );
      }
      return await retireExactWorktree({
        record,
        retirementName,
        snapshot,
        git,
        signal: params.signal,
        assertCurrent: () => params.commitGuard?.(),
        assertRollbackCurrent: rollbackGuard,
        finalize,
        verify: async (quarantined) => {
          await verifyManagedWorktreeExactSnapshot({
            record: quarantined,
            expected,
            retirementName,
            expectedDigest: digest,
            provisionedPaths: capturedProvisionedPaths,
            git,
            signal: params.signal,
            assertCurrent: () => params.commitGuard?.(),
          });
          await requireExactManagedWorktreeHead(quarantined, expected, gitOptions);
        },
      });
    }
    const removeAndFinalize = async () => {
      if (params.requireIgnoredCustody) {
        const custody = await inspectManagedWorktreeCheckout(record, "custody", {
          env,
          getConfig,
          signal: params.signal,
          beforeRun: params.commitGuard,
        });
        if (custody.retainedReason) {
          throw new WorktreeRemovalLockError(
            "busy",
            "ignored-files: checkout contains files or nested filesystems outside snapshot custody",
          );
        }
        await pinRecovery();
      }
      await removeManagedCheckout(
        record,
        git,
        params.requireLossless,
        "bounded",
        params.commitGuard,
        params.signal,
        env,
      );
      return await runOutsideCommandProcessScope(() => finalize());
    };
    return await (params.requireIgnoredCustody && params.withOwnerMutation
      ? params.withOwnerMutation(removeAndFinalize)
      : removeAndFinalize());
  });
}
