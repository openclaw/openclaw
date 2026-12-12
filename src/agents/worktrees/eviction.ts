import { randomUUID } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { runGitWorkerOperation } from "../../infra/git-worker.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runOutsideCommandProcessScope } from "../../process/exec-spawn.js";
import type { WorktreeAllocationGuard } from "./allocation.js";
import { withManagedWorktreeGit } from "./checkout-policy.js";
import { WorktreeRemovalContentionError } from "./errors.js";
import type { WorktreeEvictionReason } from "./git-worktree-operations.js";
import { prepareWorktreeRegistryGuard, readRegistryWorktrees } from "./registry-read.js";
import {
  deferFailedWorktreeRemoval,
  deferWorktreeCleanup,
  removalDeferralReason,
} from "./registry-retirement.js";
import {
  createWorktreeRemovalClaimsGuard,
  getRegistryWorktreeProvisionedPaths,
  updateRegistryWorktree,
} from "./registry.js";
import { captureWorktreeRunEndContext, withWorktreeRunEnd } from "./run-end-lifecycle.js";
import {
  abortWorktreeRemoval,
  claimWorktreeRemoval,
  finalizeWorktreeRemoval,
} from "./run-lease.js";
import { captureManagedWorktreeSnapshot } from "./snapshot-host.js";
import { worktreeSnapshotBase } from "./snapshot-ref.js";
import { worktreeGitRoot } from "./source-root.js";
import type {
  ManagedWorktreeRecord,
  WorktreeRegistryPredicate,
  WorktreeWorkerAuthority,
} from "./types.js";

const log = createSubsystemLogger("agents/worktrees");

/** Capacity eviction retains checkout custody and a complete recovery snapshot. */
export async function evictManagedWorktree(params: {
  env: NodeJS.ProcessEnv;
  record: ManagedWorktreeRecord;
  reason: WorktreeEvictionReason;
  retryDeferred?: boolean;
  foregroundEviction?: boolean;
  guard: WorktreeAllocationGuard;
  getConfig: () => OpenClawConfig;
}): Promise<WorktreeEvictionReason | "dirty-purged"> {
  return withWorktreeRunEnd(params.env, async () => {
    const { env, record, guard } = params;
    const authority = guard.workerAuthority;
    if (!authority?.leaseSet) {
      throw new Error("Worktree eviction requires retained checkout worker authority");
    }
    const token = randomUUID();
    const dependencies: string[] = [];
    const claimsPredicate = (): WorktreeRegistryPredicate => ({
      kind: "removal-claims",
      ids: [record.id, ...dependencies],
      token,
    });
    const workerAuthority: WorktreeWorkerAuthority = {
      ...authority,
      predicates: [...(authority.predicates ?? []), { kind: "binding", record }],
    };
    let assertClaims = createWorktreeRemovalClaimsGuard(env, [record.id], token);
    const assertBinding = await prepareWorktreeRegistryGuard(captureWorktreeRunEndContext(env), {
      predicates: [{ kind: "binding", record }],
    });
    const assertCurrent = () => {
      guard.commitGuard();
      assertBinding();
      assertClaims();
    };
    await claimWorktreeRemoval(env, {
      worktreeId: record.id,
      token,
      assertCurrent: guard.commitGuard,
      workerAuthority,
    });
    let outcome:
      | { ok: true; value: WorktreeEvictionReason | "dirty-purged" }
      | { ok: false; error: unknown };
    const started = performance.now();
    try {
      assertCurrent();
      if (params.retryDeferred && record.gcRetry) {
        await deferWorktreeCleanup(env, { observed: record, reason: null }, assertCurrent);
      }
      const { withSettledLocalWorkspace } =
        await import("../../gateway/worker-environments/local-workspace-projection.js");
      const value = await withSettledLocalWorkspace<WorktreeEvictionReason | "dirty-purged">(
        { worktree: record, env, assertCurrent, workerAuthority, retireRuntime: "archive" },
        async (accepted) => {
          const ownerAuthority = accepted?.workerAuthority ?? workerAuthority;
          const heldClaimsAuthority = (): WorktreeWorkerAuthority => ({
            ...ownerAuthority,
            predicates: [...(ownerAuthority.predicates ?? []), claimsPredicate()],
          });
          const beforeRun = () => {
            assertCurrent();
            accepted?.assertCurrent();
          };
          let snapshotRef: string | undefined;
          let dirty = false;
          await withManagedWorktreeGit(
            { record, env, getConfig: params.getConfig, signal: guard.signal, beforeRun },
            async (git) => {
              const provisionedPaths = await getRegistryWorktreeProvisionedPaths(env, record.id);
              if (!provisionedPaths) {
                throw new Error("provisioned path ledger is unavailable");
              }
              const snapshot = await captureManagedWorktreeSnapshot({
                record,
                env,
                reason: `capacity-${params.reason}`,
                provisionedPaths,
                foregroundEviction: params.foregroundEviction,
                git,
                signal: guard.signal,
                assertCurrent: beforeRun,
                workerAuthority: heldClaimsAuthority(),
                requireDiskSpace: guard.requireDiskSpace,
              });
              snapshotRef = snapshot.snapshotRef;
              beforeRun();
              await updateRegistryWorktree(
                env,
                record.id,
                { snapshotRef, provisionedState: snapshot.provisionedState },
                { assertCurrent: beforeRun, workerAuthority: heldClaimsAuthority() },
              );
              dirty = Boolean(
                await git.require(
                  worktreeGitRoot(record),
                  [
                    "diff-tree",
                    "--no-commit-id",
                    "--name-only",
                    "-r",
                    worktreeSnapshotBase(snapshotRef, snapshotRef),
                    snapshotRef,
                  ],
                  { signal: guard.signal, beforeRun },
                ),
              );
              if (accepted?.archiveSnapshot) {
                const snapshotCommit = await git.require(
                  worktreeGitRoot(record),
                  ["rev-parse", `${snapshotRef}^{commit}`],
                  { signal: guard.signal, beforeRun },
                );
                await accepted.archiveSnapshot(snapshotCommit);
              }
            },
          );
          beforeRun();
          const live = await readRegistryWorktrees(env, { liveOnly: true });
          const liveIds = new Set(live.map((candidate) => candidate.id));
          beforeRun();
          // Cancellation can stop preparation, but never abandon an admitted deletion.
          const settleGuard = () => {
            guard.rollbackGuard();
            assertClaims();
          };
          let deletionAdmitted = false;
          const assertEffectCurrent = () => (deletionAdmitted ? settleGuard() : beforeRun());
          const fenceDependencies = async (ids: string[], signal: AbortSignal) => {
            for (const id of ids) {
              if (id === record.id || !liveIds.has(id)) {
                throw new Error("Worktree dependency is outside the admitted inventory");
              }
              try {
                await claimWorktreeRemoval(env, {
                  worktreeId: id,
                  token,
                  assertCurrent: assertEffectCurrent,
                  workerAuthority: deletionAdmitted
                    ? {
                        leaseSet: authority.leaseSet,
                        predicates: [{ kind: "binding", record }, claimsPredicate()],
                        signal,
                      }
                    : { ...heldClaimsAuthority(), signal },
                });
              } catch (error) {
                if (error instanceof WorktreeRemovalContentionError && error.blockedByRun) {
                  log.warn(
                    `Worktree eviction live-refused: ${record.id}; dependency ${error.blockedByRun.worktreeId}; live pid ${error.blockedByRun.pid}`,
                  );
                }
                throw error;
              }
              dependencies.push(id);
              assertClaims = createWorktreeRemovalClaimsGuard(
                env,
                [record.id, ...dependencies],
                token,
              );
              if (dependencies.length % 8 === 0) {
                await yieldTurn();
              }
            }
            assertEffectCurrent();
          };
          await runOutsideCommandProcessScope(() =>
            runGitWorkerOperation(
              { type: "worktree.eviction-purge", input: { record, live } },
              {
                assertCurrent: assertEffectCurrent,
                foregroundWorktreeEviction: params.foregroundEviction,
                onEffect: async (effect, { signal }) => {
                  // Admitted deletion keeps the worker deadline while caller cancellation joins settlement.
                  const effectSignal =
                    !deletionAdmitted && guard.signal
                      ? AbortSignal.any([signal, guard.signal])
                      : signal;
                  if (!deletionAdmitted) {
                    effectSignal.throwIfAborted();
                  }
                  assertEffectCurrent();
                  if (effect.type === "worktree.eviction-fence") {
                    await fenceDependencies(effect.input.worktreeIds, effectSignal);
                  } else if (effect.type === "worktree.eviction-admit") {
                    deletionAdmitted = true;
                  }
                },
              },
            ),
          );
          settleGuard();
          const removedAt = Date.now();
          await updateRegistryWorktree(
            env,
            record.id,
            { removedAt, snapshotRef },
            {
              assertCurrent: settleGuard,
              removalToken: token,
              workerAuthority: {
                leaseSet: authority.leaseSet,
                predicates: [{ kind: "binding", record }, claimsPredicate()],
              },
            },
          );
          await finalizeWorktreeRemoval(
            env,
            { worktreeId: record.id, lastActiveAt: record.lastActiveAt, removedAt, token },
            // Deletion already holds custody; caller cancellation cannot abandon its settlement.
            { leaseSet: authority.leaseSet, predicates: [claimsPredicate()] },
          );
          const reason = dirty ? "dirty-purged" : params.reason;
          log.warn(
            `Worktree evicted: ${record.id}; reason ${reason}; selected ${params.reason}; ${snapshotRef ? `snapshot ${snapshotRef}` : "no recovery snapshot"}`,
          );
          return reason;
        },
      ).catch(async (error: unknown) => {
        const refusal = removalDeferralReason(error);
        if (refusal && !hasSqliteWorkerOutcomeUnknown(error)) {
          await deferFailedWorktreeRemoval({
            env,
            id: record.id,
            stage: "snapshot",
            ...refusal,
            elapsedMs: Math.round(performance.now() - started),
            now: Date.now(),
            previousAttempts: record.gcRetry?.attempts ?? 0,
            claimToken: token,
            assertCurrent,
          });
        }
        throw error;
      });
      outcome = { ok: true, value };
    } catch (error) {
      if (hasSqliteWorkerOutcomeUnknown(error)) {
        throw error;
      }
      outcome = { ok: false, error };
    }
    const errors: unknown[] = outcome.ok ? [] : [outcome.error];
    for (const [index, id] of [...dependencies, record.id].entries()) {
      try {
        await abortWorktreeRemoval(env, id, token);
      } catch (error) {
        errors.push(error);
        if (hasSqliteWorkerOutcomeUnknown(error)) {
          break;
        }
      }
      if ((index + 1) % 8 === 0) {
        await yieldTurn();
      }
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Worktree eviction or claim release failed", {
        cause: errors[0],
      });
    }
    if (!outcome.ok) {
      throw outcome.error;
    }
    if (errors.length > 0) {
      throw errors[0];
    }
    return outcome.value;
  });
}
