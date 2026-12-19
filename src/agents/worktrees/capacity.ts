import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { resolveStateDir } from "../../config/paths.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { formatDiskSpaceBytes } from "../../infra/disk-space.js";
import { hasErrnoCode } from "../../infra/errors.js";
import { readGatewayLockProcessNamespace } from "../../infra/gateway-lock-payload.js";
import { runGitWorkerOperation, type GitWorkerOperationOptions } from "../../infra/git-worker.js";
import { getFileLockProcessStartTime } from "../../shared/pid-alive.js";
import { releaseOpenClawStateLeaseBestEffort } from "../../state/openclaw-state-lease-storage.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import { WORKTREE_CAPACITY_RESERVATION_SCOPE, worktreeDiskReserve } from "./capacity-contract.js";
import { reserveWorktreeCapacity, releaseWorktreeCapacity } from "./capacity-store.js";
import type { GitWorktreeOperations } from "./git-worktree-operations.js";
import { timeWorktreePreparationPhase } from "./preparation-timing.js";
import { captureWorktreeRunEndContext } from "./run-end-lifecycle.js";
import type { WorktreeLeaseSet, WorktreeWorkerAuthority } from "./types.js";

export { WORKTREE_CAPACITY_RESERVATION_SCOPE } from "./capacity-contract.js";
export const WORKTREE_SETUP_HEADROOM_BYTES = 4 * 1024 ** 3;

type CapacityRelease = { context: OpenClawStateWorkerContext; retry: () => Promise<void> };
const pendingCapacityReleases = new Set<CapacityRelease>();

export async function retryWorktreeCapacityReleases(env: NodeJS.ProcessEnv): Promise<unknown[]> {
  if (pendingCapacityReleases.size === 0) {
    return [];
  }
  const failures: unknown[] = [];
  const current = captureOpenClawStateWorkerContext({ env }).admission;
  for (const cleanup of pendingCapacityReleases) {
    const original = cleanup.context.admission;
    if (
      original.databasePath !== current.databasePath ||
      original.identity.key !== current.identity.key
    ) {
      continue;
    }
    try {
      await cleanup.retry();
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

export class WorktreeCapacityContentionError extends Error {
  constructor(
    message: string,
    readonly reservationKey: string,
  ) {
    super(message);
    this.name = "WorktreeCapacityContentionError";
  }
}

export async function requireAllocationSpace(
  guard: Pick<ReturnType<typeof createWorktreeDiskAdmission>, "requireDiskSpace">,
  env: NodeJS.ProcessEnv,
  target: string,
  repository: { commonDir: string; sourceRoot: string },
  bytes = 0,
) {
  await timeWorktreePreparationPhase("diskAdmission", () =>
    guard.requireDiskSpace(
      [
        { path: target, bytes },
        { path: repository.commonDir, bytes: 0 },
        { path: repository.sourceRoot, bytes: 0 },
        { path: resolveStateDir(env), bytes: 0 },
      ],
      "worktree allocation",
    ),
  );
}

export function createWorktreeDiskAdmission(params: {
  env: NodeJS.ProcessEnv;
  workerAuthority: WorktreeWorkerAuthority & { leaseSet: WorktreeLeaseSet };
  assertCurrent: () => void;
}) {
  const key = randomUUID();
  const context = captureWorktreeRunEndContext(params.env);
  const { leaseSet, predicates, assertCurrent: assertWorkerCurrent } = params.workerAuthority;
  const owner = {
    pid: process.pid,
    host: hostname(),
    startedAt: getFileLockProcessStartTime(process.pid),
    processNamespace: readGatewayLockProcessNamespace(),
  };
  let reserved = false;
  let closed = false;
  let releasing: Promise<void> | undefined;
  const release = (): Promise<void> => {
    closed = true;
    if (!reserved) {
      return Promise.resolve();
    }
    return (releasing ??= (async () => {
      try {
        await releaseOpenClawStateLeaseBestEffort(
          {
            scope: WORKTREE_CAPACITY_RESERVATION_SCOPE,
            key,
            owner: key,
            database: {
              scope: "shared",
              options: { path: context.admission.databasePath, env: context.environment },
            },
            leaseLabel: "managed worktree capacity reservation",
            operationLabel: "agents.worktrees.capacity-release",
          },
          () =>
            releaseWorktreeCapacity({
              context,
              key,
              assertCurrent: () => {
                if (!closed || !reserved) {
                  throw new Error("Managed worktree reservation cleanup is no longer owned");
                }
              },
            }),
        );
        reserved = false;
        pendingCapacityReleases.delete(cleanup);
      } catch (cause) {
        pendingCapacityReleases.add(cleanup);
        throw new Error(
          "Managed worktree disk reservation cleanup failed; capacity release is unconfirmed",
          { cause },
        );
      } finally {
        releasing = undefined;
      }
    })());
  };
  const cleanup: CapacityRelease = { context, retry: release };
  return {
    requireDiskSpace: async (
      demands: readonly { path: string; bytes: number }[],
      purpose: string,
      snapshot = false,
      signal: AbortSignal | undefined = params.workerAuthority.signal,
    ): Promise<void> => {
      if (closed) {
        throw new Error("Managed worktree disk admission has closed");
      }
      signal?.throwIfAborted();
      params.assertCurrent();
      if (!reserved && demands.every((demand) => demand.bytes === 0)) {
        // Nothing to reserve or settle, so check headroom with statfs instead of a shared-state
        // write transaction; those queue behind each other during create bursts. Accepted:
        // other owners' pending bytes are not subtracted, and this owner records no reserve
        // claim for peers to wait on.
        await requireDiskHeadroom(demands, purpose, worktreeDiskReserve(snapshot));
        params.assertCurrent();
        return;
      }
      if (pendingCapacityReleases.size > 0) {
        await racePromiseWithAbortSignal(retryWorktreeCapacityReleases(params.env), signal);
        params.assertCurrent();
      }
      reserved = true;
      const result = await reserveWorktreeCapacity({
        leaseSet,
        request: { key, owner, demands, purpose, snapshot },
        predicates,
        signal,
        assertCurrent: () => {
          context.admission.assertCurrent();
          assertWorkerCurrent?.();
        },
      });
      params.assertCurrent();
      if (!result.admitted) {
        throw result.reservationKey
          ? new WorktreeCapacityContentionError(result.message, result.reservationKey)
          : new Error(result.message);
      }
    },
    release,
  };
}

async function requireDiskHeadroom(
  demands: readonly { path: string }[],
  purpose: string,
  reserve: number,
): Promise<void> {
  for (const demand of demands) {
    let checked = path.resolve(demand.path);
    let stats: Awaited<ReturnType<typeof fs.statfs>>;
    for (;;) {
      try {
        stats = await fs.statfs(checked);
        break;
      } catch (error) {
        if (!hasErrnoCode(error, "ENOENT") || path.dirname(checked) === checked) {
          throw new Error(
            `Cannot determine disk space near ${demand.path}; check the volume and retry worktree allocation.`,
            { cause: error },
          );
        }
        checked = path.dirname(checked);
      }
    }
    const available = stats.bavail * stats.bsize;
    if (available < reserve) {
      throw new Error(
        `Insufficient disk space near ${checked} for ${purpose}: ${formatDiskSpaceBytes(available)} available; approximately ${formatDiskSpaceBytes(reserve)} required as safety reserve. Wait for cleanup or free caches, then retry.`,
      );
    }
  }
}

export async function estimateWorktreeGitBytes(
  repoRoot: string,
  ref: string,
  options: Pick<
    GitWorkerOperationOptions,
    "signal" | "assertCurrent" | "git" | "idleIoPriority"
  > & {
    preparationKey?: string;
  } = {},
): Promise<number> {
  return await runGitWorkerOperation(
    {
      type: "worktree.git-size",
      input: {
        repoRoot,
        ref,
        replacementRefBase: process.env.GIT_REPLACE_REF_BASE ?? "refs/replace/",
        preparationKey: options.preparationKey,
      },
    },
    options,
  );
}

export async function estimateWorktreeCheckoutTransitionBytes(
  repoRoot: string,
  baseRef: string,
  targetRef: string,
  options: Pick<GitWorkerOperationOptions, "signal" | "assertCurrent"> = {},
): Promise<GitWorktreeOperations["worktree.checkout-transition-size"]["output"]> {
  return await runGitWorkerOperation(
    {
      type: "worktree.checkout-transition-size",
      input: {
        repoRoot,
        baseRef,
        targetRef,
        replacementRefBase: process.env.GIT_REPLACE_REF_BASE ?? "refs/replace/",
      },
    },
    options,
  );
}
