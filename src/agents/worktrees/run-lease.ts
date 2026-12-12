import { randomUUID } from "node:crypto";
import path from "node:path";
import { getRuntimeConfig } from "../../config/config.js";
import { materializeErrorStack } from "../../infra/error-graph-internal.js";
import { formatErrorMessage as errorMessage, toErrorObject } from "../../infra/errors.js";
import { realpathOrResolve } from "../../infra/path-existence.js";
import { registerProcessExitCleanup } from "../../infra/process-exit-cleanup.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { enqueueKeyedTask } from "../../plugin-sdk/keyed-async-queue.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { getFileLockProcessStartTime } from "../../shared/pid-alive.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import { sleep } from "../../utils/sleep.js";
import {
  assertManagedWorktreeRemovalComplete,
  lockState,
  lockWorktreeForProcess,
  unlockWorktree,
} from "./git-lock.js";
import { worktreePathExists } from "./git.js";
import { readRegistryWorktree, readRegistryWorktrees } from "./registry-read.js";
import {
  claimWorktreeRemovalRow,
  recordRegistryWorktreeActivity,
  releaseWorktreeRunLeaseRow,
} from "./registry.js";
import { setWorktreeRunEndCleanupFailure, withWorktreeRunEnd } from "./run-end-lifecycle.js";
import {
  admitWorktreeRunLeaseRowAsync,
  releaseWorktreeRunLeaseRowAsync,
} from "./run-lease-store.js";
import { withOwnedWorktreeSource, WorktreeSourceCaptureRequiredError } from "./source-access.js";
import { withManagedWorktreeSource } from "./source-owner.js";
import { readWorktreeSource } from "./source-store.js";
import type { ManagedWorktreeRecord, WorktreeWorkerAuthority } from "./types.js";

export {
  abortWorktreeRemovalRow as abortWorktreeRemoval,
  finalizeWorktreeRemovalRows as finalizeWorktreeRemoval,
} from "./registry.js";

const log = createSubsystemLogger("agents/worktrees");

const RELEASE_MAX_ATTEMPTS = 3;

type WorktreeRunLease = {
  id: string;
  token: string;
  release: () => Promise<void>;
};

type WorktreeRunSource = {
  context: OpenClawStateWorkerContext;
  record: ManagedWorktreeRecord;
};

type HeldWorktreeLock = { refcount: number; gitLocked: boolean };

// The git lock is a per-process single-holder resource; a parent and a same-process
// child that share one worktree refcount it here so a child release does not unlock
// the parent's still-live checkout.
const heldGitLocks = new Map<string, HeldWorktreeLock>();
const gitLockTransitionTails = new Map<string, Promise<void>>();

// A cleanup that could not finish (persistent state-database delete or git unlock
// failure) is retained here for lifecycle retries. Unknown native admission stays
// fenced until process death permits stale-owner reaping; deletion could race a late insert.
type LeaseCleanup = {
  env: NodeJS.ProcessEnv;
  context: OpenClawStateWorkerContext;
  id: string;
  token: string;
  rowDeleted: boolean;
  admissionSettled: boolean;
  gitRetained: boolean;
  refcountReleased: boolean;
  failure?: unknown;
};
const pendingLeaseCleanups = new Set<LeaseCleanup>();
let exitCleanupRegistered = false;

export function withGitLockTransition<T>(id: string, task: () => Promise<T>): Promise<T> {
  return enqueueKeyedTask({ tails: gitLockTransitionTails, key: id, task });
}

async function retainGitLock(context: OpenClawStateWorkerContext, id: string): Promise<void> {
  await withGitLockTransition(id, async () => {
    const held = heldGitLocks.get(id) ?? { refcount: 0, gitLocked: false };
    const needsLock = held.refcount === 0 && !held.gitLocked;
    held.refcount += 1;
    heldGitLocks.set(id, held);
    if (!needsLock) {
      return;
    }
    let record: ManagedWorktreeRecord | undefined;
    try {
      record = await readRegistryWorktree(context, id);
      if (!record) {
        return;
      }
      await withManagedWorktreeSource(
        {
          env: context.environment,
          cfg: getRuntimeConfig,
          record,
          commitGuard: () => context.admission.assertCurrent(),
        },
        async (current, beforeRun, signal) => {
          record = current;
          const options = { beforeRun, signal };
          await assertManagedWorktreeRemovalComplete(current, options);
          await recordRegistryWorktreeActivity(context.environment, current, beforeRun);
          await lockWorktreeForProcess(current, options);
        },
      );
      held.gitLocked = true;
    } catch (error) {
      heldGitLocks.delete(id);
      throw new Error(
        `managed worktree is unusable because its Git removal guard could not be acquired: ${record?.path ?? id}; checkout preserved. Repair its Git metadata or create a new worktree before retrying: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  });
}

async function releaseGitLock(cleanup: LeaseCleanup): Promise<boolean> {
  return await withGitLockTransition(cleanup.id, async () => {
    const held = heldGitLocks.get(cleanup.id);
    if (!cleanup.refcountReleased) {
      cleanup.refcountReleased = true;
      if (held) {
        held.refcount -= 1;
      }
    }
    if (!held) {
      return true;
    }
    if (held.refcount > 0) {
      // A newer holder adopted a guard whose prior unlock failed. Its own final
      // release now owns the unlock; stale cleanup must not drop that generation.
      return true;
    }
    if (!held.gitLocked) {
      heldGitLocks.delete(cleanup.id);
      return true;
    }
    try {
      const record = await readRegistryWorktree(cleanup.context, cleanup.id);
      if (record) {
        await recordRegistryWorktreeActivity(cleanup.context.environment, record);
        if (record.source && record.source.exposedAt === undefined) {
          await withOwnedWorktreeSource(
            { env: cleanup.context.environment, source: record.source, newAdmission: true },
            async ({ source, guard }) => {
              const current = { ...record, source };
              const lock = await lockState(current);
              if (lock.kind === "live" && lock.pid === process.pid) {
                await unlockWorktree(current, {
                  signal: guard.signal,
                  beforeRun: guard.commitGuard,
                });
              }
            },
          );
        }
      }
    } catch (error) {
      const record =
        error instanceof WorktreeSourceCaptureRequiredError
          ? await readRegistryWorktree(cleanup.context, cleanup.id)
          : undefined;
      const source =
        record?.source && (await readWorktreeSource(cleanup.context.environment, record.source.id));
      if (source?.exposedAt === undefined) {
        log.warn(`failed to unlock worktree ${cleanup.id}: ${errorMessage(error)}`);
        return false;
      }
      log.warn(
        `retained native removal guard for worktree ${cleanup.id}; its source requires capture`,
      );
    }
    heldGitLocks.delete(cleanup.id);
    return true;
  });
}

export async function resolveWorktreeForPath(params: {
  sessionEntry?: { worktree?: { id: string } };
  candidatePaths: Array<string | undefined>;
}): Promise<WorktreeRunSource | undefined> {
  const context = captureOpenClawStateWorkerContext({ env: process.env });
  const boundId = params.sessionEntry?.worktree?.id;
  if (boundId !== undefined) {
    // The session's stored binding is authoritative: if that worktree is gone the
    // run must fail closed rather than silently continue as an unmanaged directory.
    const record = await readRegistryWorktree(context, boundId);
    if (!record || record.removedAt !== undefined) {
      throw new Error(`managed worktree was removed: ${record?.path ?? boundId}`);
    }
    return { context, record };
  }
  const records = await readRegistryWorktrees(context.environment, { liveOnly: true });
  context.admission.assertCurrent();
  if (records.length === 0) {
    return undefined;
  }
  // Paths are canonical at creation/migration; keep registry order for overlapping roots.
  const bases = new Map(records.map((record, index) => [record.path, index] as const).toReversed());
  for (const candidate of new Set(params.candidatePaths)) {
    if (!candidate) {
      continue;
    }
    let first = records.length;
    for (let current = await realpathOrResolve(candidate); ; current = path.dirname(current)) {
      first = Math.min(first, bases.get(current) ?? records.length);
      if (path.dirname(current) === current) {
        break;
      }
    }
    const record = records[first];
    if (record) {
      context.admission.assertCurrent();
      return { context, record };
    }
  }
  context.admission.assertCurrent();
  return undefined;
}

async function deleteRunLeaseRowWithRetries(cleanup: LeaseCleanup): Promise<boolean> {
  for (let attempt = 1; attempt <= RELEASE_MAX_ATTEMPTS; attempt += 1) {
    try {
      await releaseWorktreeRunLeaseRowAsync(
        cleanup.env,
        cleanup.id,
        cleanup.token,
        cleanup.context,
      );
      return true;
    } catch (error) {
      if (hasSqliteWorkerOutcomeUnknown(error)) {
        // Neither lifecycle retry nor process exit may replay an uncertain release.
        cleanup.admissionSettled = false;
        throw error;
      }
      log.warn(
        `failed to release worktree run lease for ${cleanup.id} (attempt ${attempt}): ${errorMessage(error)}`,
      );
      if (attempt < RELEASE_MAX_ATTEMPTS) {
        await sleep(25 * attempt);
      }
    }
  }
  return false;
}

// Drives a lease cleanup as far as it can and returns true only once both the token
// row and the git guard are released. Keeps everything until each step succeeds so a
// removal stays correctly blocked while cleanup is still owed.
async function runLeaseCleanup(cleanup: LeaseCleanup): Promise<boolean> {
  if (!cleanup.admissionSettled) {
    return false;
  }
  try {
    if (!cleanup.rowDeleted) {
      cleanup.rowDeleted = await deleteRunLeaseRowWithRetries(cleanup);
    }
    if (cleanup.rowDeleted && (!cleanup.gitRetained || (await releaseGitLock(cleanup)))) {
      setWorktreeRunEndCleanupFailure(cleanup.context, cleanup);
      cleanup.failure = undefined;
      pendingLeaseCleanups.delete(cleanup);
      return true;
    }
    retainCleanupFailure(
      cleanup,
      new Error("Managed worktree run lease cleanup did not settle; custody retained"),
    );
    return false;
  } catch (error) {
    retainCleanupFailure(cleanup, error);
    throw error;
  }
}

function retainCleanupFailure(cleanup: LeaseCleanup, error: unknown): void {
  materializeErrorStack(error);
  cleanup.failure = error;
  pendingLeaseCleanups.add(cleanup);
  setWorktreeRunEndCleanupFailure(cleanup.context, cleanup, { error });
}

async function drainPendingLeaseCleanups(): Promise<void> {
  for (const cleanup of pendingLeaseCleanups) {
    if (await runLeaseCleanup(cleanup)) {
      pendingLeaseCleanups.delete(cleanup);
    }
  }
}

function ensureExitCleanupRegistered(): void {
  if (exitCleanupRegistered) {
    return;
  }
  exitCleanupRegistered = true;
  // Only settled admissions can be deleted synchronously; unknown writers may still insert.
  registerProcessExitCleanup(() => {
    for (const cleanup of pendingLeaseCleanups) {
      if (cleanup.admissionSettled && !cleanup.rowDeleted) {
        try {
          cleanup.context.admission.assertCurrent();
          releaseWorktreeRunLeaseRow(cleanup.context.environment, cleanup.id, cleanup.token);
        } catch {
          // Best effort at exit; the dead pid also lets a later process prune it.
        }
      }
    }
  });
}

export async function acquireWorktreeRunLease(
  id: string,
  opts: {
    env?: NodeJS.ProcessEnv;
    exclusive?: true;
    /** Creation can reconcile a missing checkout while retaining exclusive registry custody. */
    allowMissingCheckout?: true;
    registryCustodyOnly?: true;
    source?: WorktreeRunSource;
  } = {},
): Promise<WorktreeRunLease> {
  const ready = createDeferredCore<WorktreeRunLease>();
  const releaseRequested = createDeferredCore();
  const settled = withWorktreeRunEnd(
    opts.source?.context.environment ?? opts.env ?? process.env,
    async () => {
      const lease = await acquireWorktreeRunLeaseInScope(id, opts);
      ready.resolve({
        id: lease.id,
        token: lease.token,
        release() {
          releaseRequested.resolve();
          return settled;
        },
      });
      await releaseRequested.promise;
      await lease.release();
    },
    { independent: true },
  );
  // Publishing the handle never waits for release; the existing owner still joins its cleanup.
  void settled.catch(ready.reject);
  return ready.promise;
}

async function acquireWorktreeRunLeaseInScope(
  id: string,
  opts: NonNullable<Parameters<typeof acquireWorktreeRunLease>[1]>,
): Promise<WorktreeRunLease> {
  const env = opts.env ?? process.env;
  const context = opts.source?.context ?? captureOpenClawStateWorkerContext({ env });
  const observed = opts.source?.record;
  if (observed && observed.id !== id) {
    throw new Error("Worktree run source belongs to another worktree");
  }
  ensureExitCleanupRegistered();
  // Retry any cleanup a prior run could not finish before starting a new one.
  await drainPendingLeaseCleanups();
  const token = randomUUID();
  const pid = process.pid;
  const startTime = getFileLockProcessStartTime(pid);
  const cleanup: LeaseCleanup = {
    env,
    context,
    id,
    token,
    rowDeleted: false,
    admissionSettled: false,
    gitRetained: false,
    refcountReleased: true,
  };
  // Serialize refcount and Git transitions so a cleanup retry cannot unlock a
  // newer same-process holder after a prior generation's unlock failed.
  try {
    await admitWorktreeRunLeaseRowAsync(
      context,
      {
        worktreeId: id,
        token,
        pid,
        startTime,
        now: Date.now(),
        observed,
        ...(opts.exclusive || opts.allowMissingCheckout ? { exclusive: true } : {}),
      },
      (kind) => {
        cleanup.admissionSettled = kind !== "unknown";
        cleanup.rowDeleted = kind === "not-entered";
      },
    );
    const record = opts.allowMissingCheckout ? await readRegistryWorktree(context, id) : undefined;
    if (!opts.registryCustodyOnly && (!record || (await worktreePathExists(record.path)))) {
      await retainGitLock(context, id);
      cleanup.gitRetained = true;
      cleanup.refcountReleased = false;
    }
    context.admission.assertCurrent();
  } catch (error) {
    if (!(await runLeaseCleanup(cleanup))) {
      retainCleanupFailure(cleanup, error);
    }
    throw error;
  }
  let release: Promise<void> | undefined;
  return {
    id,
    token,
    release: () =>
      (release ??= runLeaseCleanup(cleanup).then((complete) => {
        if (!complete) {
          throw toErrorObject(
            cleanup.failure,
            "Managed worktree run lease cleanup remains unsettled",
          );
        }
      })),
  };
}

export function claimWorktreeRemoval(
  env: NodeJS.ProcessEnv,
  params: {
    worktreeId: string;
    token: string;
    retiredExact?: true;
    retiredRemoval?: true;
    assertCurrent?: () => void;
    workerAuthority?: WorktreeWorkerAuthority;
  },
): Promise<void> {
  const pid = process.pid;
  return claimWorktreeRemovalRow(env, {
    ...params,
    pid,
    startTime: getFileLockProcessStartTime(pid),
    now: Date.now(),
  });
}

const testing = {
  drainPendingCleanupsForTest: drainPendingLeaseCleanups,
  resetForTest(): void {
    for (const cleanup of pendingLeaseCleanups) {
      setWorktreeRunEndCleanupFailure(cleanup.context, cleanup);
    }
    heldGitLocks.clear();
    gitLockTransitionTails.clear();
    pendingLeaseCleanups.clear();
  },
};

if (process.env.VITEST || process.env.NODE_ENV === "test") {
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for("openclaw.worktreeRunLeaseTestApi")] = {
    testing,
  };
}
