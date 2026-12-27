import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getRuntimeConfig, type OpenClawConfig } from "../../config/config.js";
import { lstatIfExists } from "../../infra/path-existence.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import type { WorktreeAllocationGuard } from "./allocation.js";
import { estimateWorktreeCheckoutTransitionBytes, requireAllocationSpace } from "./capacity.js";
import { materializeManagedWorktree } from "./checkout-materialize.js";
import { usesSourceOnlyWorktreeGit } from "./checkout-policy.js";
import { addManagedWorktree } from "./checkout.js";
import {
  hasWorktreeUnknownOutcome,
  WorktreeRecordNotFoundError,
  WorktreeRestoreError,
} from "./errors.js";
import { splitNullBuffer } from "./git-path-inventory.js";
import {
  requireGitBuffer,
  requireGit,
  worktreePathExists,
  commandError,
  listGitWorktrees,
  runGit,
  WORKTREE_CHECKOUT_TIMEOUT_MS,
} from "./git.js";
import { withManagedWorktreeOwnerGit } from "./owner.js";
import { releasePendingWorktree, reservePendingWorktree } from "./pending-slots.js";
import { restoreProvisionedFiles } from "./provisioned-files.js";
import { SNAPSHOT_CHUNK_BYTES } from "./provisioned-snapshot.js";
import { captureWorktreeRegistryReadGuard, readRegistryWorktree } from "./registry-read.js";
import { retireMissingRegistryWorktree } from "./registry-retirement.js";
import {
  createWorktreeRemovalClaimsGuard,
  getRegistryWorktreeProvisionedState,
} from "./registry.js";
import {
  assertExactStateOwner,
  assertExactStateSourceIdentity,
  restoreRetiredExactWorktree,
  requireExactWorktreeRepository,
} from "./removal-git.js";
import { resolveRegisteredRepository, type ResolvedRepository } from "./repository-paths.js";
import { captureWorktreeRunEndContext } from "./run-end-lifecycle.js";
import { abortWorktreeRemoval, claimWorktreeRemoval } from "./run-lease.js";
import { removeFailedWorktree, withWorktreeSources } from "./service-preparation.js";
import {
  recoverSessionWorktreeRecord,
  type SessionWorktreeRecoveryTarget,
} from "./session-recovery.js";
import {
  exactStateRetirementSchema,
  type ExactStateRetirement,
} from "./snapshot-exact-state-contract.js";
import { readExactStateSnapshot, type ExactStateSnapshot } from "./snapshot-exact-state.js";
import { gitlinkSnapshotPrefix, worktreeSnapshotBase } from "./snapshot-ref.js";
import {
  clearCompletedExactRestoreReceipt,
  readExactRestoreReceipt,
  restoreExactSnapshotFallback,
} from "./snapshot-restore-exact.js";
import { finishRestoredSnapshot, settleRestoredProjection } from "./snapshot-restore-settlement.js";
import type { ManagedWorktreeRecord } from "./types.js";

function requireManagedWorktreeRestoreRecord(
  id: string,
  record: ManagedWorktreeRecord | undefined,
): ManagedWorktreeRecord {
  if (!record) {
    throw new WorktreeRecordNotFoundError(`worktree ${id} is not restorable`);
  }
  return record;
}

export type WorktreeRestoreRequest = {
  id: string;
  recoverExactState?: ExactStateRetirement;
  sessionRecovery?: SessionWorktreeRecoveryTarget;
};
type RestoreInput = WorktreeRestoreRequest & WorktreeAllocationGuard;
type RestoreDependencies = {
  env: NodeJS.ProcessEnv;
  getConfig?: () => OpenClawConfig;
  admitCapacity: (reserve: (guard: WorktreeAllocationGuard) => Promise<void>) => Promise<void>;
};
type RestoreContext = Omit<RestoreDependencies, "admitCapacity"> & {
  registryContext: OpenClawStateWorkerContext;
  repository: ResolvedRepository;
  admitCapacity: (requiredPaths: readonly string[], alreadyCounted: boolean) => Promise<void>;
  requireSpace: (target: string, repository: ResolvedRepository, bytes?: number) => Promise<void>;
  recoveryClaim?: string;
  pendingId?: string;
};

async function restoreSnapshotGitlinksToIndex(
  input: { checkoutPath: string; repoRoot: string; parent: string; snapshot: string },
  options: Parameters<typeof runGit>[2],
): Promise<void> {
  const changes = splitNullBuffer(
    await requireGitBuffer(
      input.repoRoot,
      [
        "diff-tree",
        "--raw",
        "--no-commit-id",
        "--no-renames",
        "--ignore-submodules=none",
        "-r",
        "-z",
        input.parent,
        input.snapshot,
      ],
      options,
    ),
  );
  if (changes.length % 2 !== 0) {
    throw new Error("Git snapshot diff contains an invalid raw entry");
  }
  const changedGitlinks: { mode: string; oid: string; path: Buffer }[] = [];
  const deletedGitlinks: Buffer[] = [];
  for (let index = 0; index < changes.length; index += 2) {
    const metadata = /^:(\d{6}) (\d{6}) [a-f0-9]+ ([a-f0-9]+) [A-Z][0-9]*$/u.exec(
      changes[index]!.toString("ascii"),
    );
    if (!metadata) {
      throw new Error("Git snapshot diff contains an invalid raw entry");
    }
    const [, oldMode, mode, oid] = metadata;
    if (mode === "160000") {
      if (!oid) {
        throw new Error("Git snapshot diff contains a gitlink without an object ID");
      }
      changedGitlinks.push({ mode, oid, path: changes[index + 1]! });
    } else if (oldMode === "160000" && mode === "000000") {
      deletedGitlinks.push(changes[index + 1]!);
    }
  }
  if (deletedGitlinks.length > 0) {
    await requireGit(input.checkoutPath, ["update-index", "--force-remove", "-z", "--stdin"], {
      ...options,
      input: Buffer.concat(deletedGitlinks.flatMap((entry) => [entry, Buffer.from([0])])),
    });
  }
  if (changedGitlinks.length === 0) {
    return;
  }
  const indexInfo = Buffer.concat(
    changedGitlinks.map((entry) =>
      Buffer.concat([Buffer.from(`${entry.mode} ${entry.oid} 0\t`), entry.path, Buffer.from([0])]),
    ),
  );
  await requireGit(input.checkoutPath, ["update-index", "--add", "-z", "--index-info"], {
    ...options,
    input: indexInfo,
  });
}

export async function restoreManagedWorktreeSnapshot(
  input: RestoreInput,
  dependencies: RestoreDependencies,
): Promise<ManagedWorktreeRecord> {
  const { env } = dependencies;
  const registryContext = captureWorktreeRunEndContext(env);
  let accept = captureWorktreeRegistryReadGuard(registryContext, "exact-owner");
  let existingRecord = await readRegistryWorktree(registryContext, input.id);
  if (
    !existingRecord &&
    input.sessionRecovery?.binding.id === input.id &&
    !input.recoverExactState
  ) {
    input.commitGuard();
    existingRecord = await recoverSessionWorktreeRecord(
      input.sessionRecovery,
      env,
      input,
      true,
      dependencies.getConfig?.().worktreeRoot,
    );
    accept = captureWorktreeRegistryReadGuard(registryContext, "exact-owner", existingRecord);
  }
  let preparedRecord = requireManagedWorktreeRestoreRecord(input.id, existingRecord);
  let assertRecordCurrent = accept(preparedRecord);
  input.commitGuard();
  if (
    preparedRecord.removedAt === undefined &&
    !input.recoverExactState &&
    !preparedRecord.snapshotRef?.startsWith("refs/openclaw/snapshots/exact-")
  ) {
    if (await worktreePathExists(preparedRecord.path)) {
      return preparedRecord;
    }
    const retirement = await retireMissingRegistryWorktree(
      env,
      preparedRecord,
      Date.now(),
      input.commitGuard,
    );
    if (retirement.protection === "storage-unavailable") {
      throw new WorktreeRestoreError(
        "conflict",
        "Worktree storage is temporarily unavailable. Reconnect or mount the original storage, then retry.",
      );
    }
    preparedRecord = requireManagedWorktreeRestoreRecord(input.id, retirement.record);
    if (retirement.protection === "checkout-reappeared" && preparedRecord.removedAt === undefined) {
      return preparedRecord;
    }
    if (preparedRecord.removedAt === undefined) {
      throw new WorktreeRestoreError(
        "conflict",
        "Worktree recovery is held by its local workspace projection; snapshot preserved",
      );
    }
    assertRecordCurrent = captureWorktreeRegistryReadGuard(
      registryContext,
      "exact-owner",
      preparedRecord,
    )(preparedRecord);
  }
  return await withManagedWorktreeOwnerGit(preparedRecord, async () => {
    if (!(await worktreePathExists(preparedRecord.repoRoot))) {
      throw new Error(`source repository no longer exists: ${preparedRecord.repoRoot}`);
    }
    const repository = await resolveRegisteredRepository(preparedRecord.repoRoot);
    return await withWorktreeSources(env, async (retainRepository) => {
      const retainSources = await retainRepository({
        ...input,
        repository,
        requiredPaths: [preparedRecord.path],
        restoringId: preparedRecord.id,
      });
      const context: RestoreContext = {
        env,
        registryContext,
        getConfig: dependencies.getConfig,
        repository,
        admitCapacity: async (requiredPaths, alreadyCounted) => {
          await retainSources(requiredPaths);
          if (!alreadyCounted) {
            await dependencies.admitCapacity(async (allocation) => {
              input.commitGuard();
              allocation.commitGuard();
              await reservePendingWorktree(
                env,
                { ...preparedRecord, removedAt: undefined },
                {
                  ...allocation.workerAuthority,
                  predicates: [
                    ...(allocation.workerAuthority.predicates ?? []),
                    { kind: "exact-snapshot", record: preparedRecord },
                  ],
                },
              );
              context.pendingId = preparedRecord.id;
            });
          }
        },
        requireSpace: (target, sourceRepository, bytes) =>
          requireAllocationSpace(input, env, target, sourceRepository, bytes),
      };
      const record = preparedRecord;
      input.commitGuard();
      assertRecordCurrent();
      if (!input.recoverExactState || record.removedAt !== undefined) {
        try {
          return await restoreSnapshot(input, context);
        } catch (error) {
          if (context.pendingId && !hasWorktreeUnknownOutcome(error)) {
            await releasePendingWorktree(env, context.pendingId, {
              leaseSet: input.workerAuthority.leaseSet,
            });
          }
          throw error;
        }
      }
      const expected = exactStateRetirementSchema.parse(input.recoverExactState);
      assertExactStateOwner(record, expected);
      const assertOwner = () => {
        input.signal?.throwIfAborted();
        input.commitGuard?.();
        assertRecordCurrent();
      };
      const token = randomUUID();
      const assertClaim = createWorktreeRemovalClaimsGuard(context.env, [record.id], token);
      await claimWorktreeRemoval(context.env, {
        worktreeId: record.id,
        token,
        assertCurrent: assertOwner,
        workerAuthority: {
          ...input.workerAuthority,
          predicates: [
            ...(input.workerAuthority.predicates ?? []),
            { kind: "exact-owner", record },
          ],
        },
      });
      try {
        return await restoreSnapshot(
          {
            ...input,
            workerAuthority: {
              ...input.workerAuthority,
              predicates: [
                ...(input.workerAuthority.predicates ?? []),
                { kind: "removal-claim", id: record.id, token },
              ],
            },
            commitGuard: () => {
              input.commitGuard?.();
              assertClaim();
            },
          },
          { ...context, recoveryClaim: token },
        );
      } finally {
        await abortWorktreeRemoval(context.env, record.id, token);
      }
    });
  });
}

async function restoreSnapshot(
  input: RestoreInput,
  context: RestoreContext,
): Promise<ManagedWorktreeRecord> {
  const { env, getConfig, requireSpace, repository } = context;
  let params = input;
  let finalized = false;
  const onFinalized = () => {
    finalized = true;
  };
  params.signal?.throwIfAborted();
  params.commitGuard?.();
  const accept = captureWorktreeRegistryReadGuard(context.registryContext, "exact-snapshot");
  let record = requireManagedWorktreeRestoreRecord(
    params.id,
    await readRegistryWorktree(context.registryContext, params.id),
  );
  const assertSnapshotCurrent = accept(record);
  params.commitGuard();
  let capacityAdmitted = record.removedAt === undefined;
  const callerGuard = params.commitGuard;
  params = {
    ...params,
    commitGuard: () => {
      callerGuard();
      if (!finalized) {
        assertSnapshotCurrent();
      }
    },
  };
  if (record?.snapshotRef?.startsWith("refs/openclaw/snapshots/exact-")) {
    const original = record;
    params = {
      ...params,
      workerAuthority: {
        ...params.workerAuthority,
        predicates: [
          ...(params.workerAuthority?.predicates ?? []),
          { kind: "exact-snapshot", record: original },
        ],
      },
    };
  }
  if (
    !params.recoverExactState &&
    record?.snapshotRef?.startsWith("refs/openclaw/snapshots/exact-v1/") &&
    record.removedAt === undefined
  ) {
    const live = record;
    const options = { signal: params.signal, beforeRun: params.commitGuard };
    const pending = await runGit(
      live.repoRoot,
      ["show-ref", "--verify", "--quiet", `refs/openclaw/removals/${live.id}`],
      options,
    );
    if (pending.code === 0) {
      throw new Error(
        "Exact retirement recovery is unfinished; retry restore with the original recover-exact-state request",
      );
    }
    if (pending.code !== 1) {
      throw commandError("git show-ref exact recovery", pending);
    }
    await requireExactWorktreeRepository(live, live.path, options);
    await clearCompletedExactRestoreReceipt(live, options);
    params.commitGuard?.();
    return live;
  }
  if (record?.snapshotRef && params.recoverExactState) {
    const expected = exactStateRetirementSchema.parse(params.recoverExactState);
    assertExactStateOwner({ ...record, removedAt: undefined }, expected);
    if (record.removedAt === undefined) {
      const pending = await runGit(
        record.repoRoot,
        ["rev-parse", "--verify", "--quiet", `refs/openclaw/removals/${record.id}^{commit}`],
        { signal: params.signal, beforeRun: params.commitGuard },
      );
      if (pending.code !== 0 && pending.code !== 1) {
        throw commandError("git rev-parse exact recovery", pending);
      }
      const captured = await requireGit(
        record.repoRoot,
        ["rev-parse", `${record.snapshotRef}^{commit}`],
        { signal: params.signal, beforeRun: params.commitGuard },
      );
      const exact = await readExactStateSnapshot(record.repoRoot, captured, record.snapshotRef, {
        signal: params.signal,
        beforeRun: params.commitGuard,
      });
      if (
        !exact ||
        (pending.code === 0 && pending.stdout.trim() !== captured) ||
        exact.head !== expected.head ||
        exact.branchHead !== expected.branchHead ||
        exact.indexSha256 !== expected.indexSha256
      ) {
        throw new Error("Incomplete retirement recovery does not match the exact-state request");
      }
      if (
        pending.code === 1 &&
        (!(await worktreePathExists(record.path)) ||
          !(await listGitWorktrees(record.repoRoot)).some((entry) => entry.path === record!.path))
      ) {
        throw new Error(
          "Incomplete exact-state recovery lacks its source and retirement marker; snapshot preserved",
        );
      }
      const quarantine = path.join(path.dirname(record.path), exact.retirementName);
      const retainedSource = await worktreePathExists(quarantine);
      const retainedRegistration = (await listGitWorktrees(record.repoRoot)).some(
        (entry) => entry.path === quarantine,
      );
      if (retainedSource !== retainedRegistration) {
        throw new Error("Incomplete exact-state retirement; source and snapshot preserved");
      }
      params.commitGuard?.();
      assertSnapshotCurrent();
      assertExactStateOwner(record, expected);
      record = { ...record, removedAt: Date.now() };
    }
  }
  if (record.removedAt === undefined) {
    throw new Error(`worktree ${params.id} is not restorable`);
  }
  const admitCapacity = async (requiredPaths: readonly string[]) => {
    await context.admitCapacity(requiredPaths, capacityAdmitted);
    params.commitGuard?.();
    capacityAdmitted = true;
  };
  await requireSpace(record.path, repository);
  const provisionedState = record.snapshotRef
    ? await getRegistryWorktreeProvisionedState(env, record.id)
    : [];
  params.commitGuard?.();
  if (provisionedState === undefined) {
    throw new Error(`worktree ${record.id} snapshot lacks provisioned file metadata`);
  }
  const provisionedBytes = provisionedState.reduce(
    (sum, entry) => sum + entry.chunks * SNAPSHOT_CHUNK_BYTES,
    0,
  );
  const gitOptions = {
    signal: params.signal,
    beforeRun: params.commitGuard,
    killProcessTree: true,
  };
  const registrationOptions = {
    env,
    now: Date.now,
    repoRoot: record.repoRoot,
    commonDir: repository.commonDir,
    worktreeRoot: path.dirname(path.dirname(record.path)),
    destination: record.path,
    deferGitCheckout: true,
    signal: params.signal,
    rollbackGuard: params.rollbackGuard,
  };
  const branchRef = `refs/heads/${record.branch}`;
  const retainedBranch =
    !record.snapshotRef &&
    (await runGit(record.repoRoot, ["show-ref", "--verify", "--quiet", branchRef], gitOptions));
  if (retainedBranch && retainedBranch.code !== 0 && retainedBranch.code !== 1) {
    throw commandError("git show-ref retained worktree branch", retainedBranch);
  }
  const targetRef =
    record.snapshotRef ??
    (retainedBranch && retainedBranch.code === 0 ? branchRef : record.baseRef);
  const snapshotResult = await runGit(
    record.repoRoot,
    ["rev-parse", "--verify", `${targetRef}^{commit}`],
    gitOptions,
  );
  if (snapshotResult.code !== 0) {
    throw new WorktreeRestoreError(
      record.snapshotRef ? "snapshot-invalid" : "base-invalid",
      record.snapshotRef
        ? "Worktree snapshot is missing or invalid; restore the source repository snapshot before retrying"
        : "Recorded branch and base are unavailable; restore the source repository or start a new conversation",
      { cause: commandError("git rev-parse restore target", snapshotResult) },
    );
  }
  const snapshot = snapshotResult.stdout.trim();
  const exact = record.snapshotRef
    ? await readExactStateSnapshot(record.repoRoot, snapshot, record.snapshotRef, gitOptions)
    : undefined;
  if (
    exact &&
    (exact.branch !== record.branch ||
      (await requireGit(
        record.repoRoot,
        ["rev-parse", `refs/heads/${record.branch}^{commit}`],
        gitOptions,
      )) !== exact.branchHead)
  ) {
    throw new WorktreeRestoreError(
      "conflict",
      "Recorded branch changed after exact-state retirement; snapshot preserved",
    );
  }
  if (exact) {
    const restoreRecord = record;
    const finalize = async (identity: ExactStateSnapshot) => {
      const finalizeGuard = params.commitGuard;
      const workerAuthority = params.workerAuthority;
      params = {
        ...params,
        workerAuthority: {
          ...workerAuthority,
          assertCurrent: () => {
            workerAuthority.assertCurrent?.();
            assertExactStateSourceIdentity(restoreRecord.path, identity);
          },
        },
        commitGuard: () => {
          finalizeGuard?.();
          assertExactStateSourceIdentity(restoreRecord.path, identity);
        },
      };
      await settleRestoredProjection(
        restoreRecord,
        env,
        params.commitGuard,
        params.workerAuthority,
      );
      return await finishRestoredSnapshot(
        params,
        context,
        restoreRecord,
        provisionedState.map((entry) => entry.path),
        onFinalized,
        true,
      );
    };
    if (!(await readExactRestoreReceipt(restoreRecord, gitOptions))) {
      const restored = await restoreRetiredExactWorktree({
        record: restoreRecord,
        metadata: exact,
        options: gitOptions,
        assertCurrent: () => params.commitGuard?.(),
        admitCapacity,
        finalize: () => finalize(exact),
      });
      if (restored) {
        return restored;
      }
    }
    const { targetBytes } = await estimateWorktreeCheckoutTransitionBytes(
      record.repoRoot,
      exact.head,
      snapshot,
      {
        signal: params.signal,
        assertCurrent: params.commitGuard,
      },
    );
    return await restoreExactSnapshotFallback({
      record: restoreRecord,
      snapshot,
      metadata: exact,
      env,
      states: provisionedState,
      options: gitOptions,
      assertCurrent: () => params.commitGuard?.(),
      admitCapacity,
      finalize,
      add: async (assertCurrent) => {
        const added = await addManagedWorktree({
          ...registrationOptions,
          sourceOnly: true,
          enabled: false,
          base: exact.head,
          requireSpace: () =>
            requireSpace(restoreRecord.path, repository, 2 * targetBytes + 2 * provisionedBytes),
          commitGuard: assertCurrent,
        });
        if (added.code !== 0) {
          throw commandError("git worktree add", added);
        }
      },
    });
  }
  let parent: string;
  try {
    parent = await requireGit(
      record.repoRoot,
      [
        "rev-parse",
        record.snapshotRef ? worktreeSnapshotBase(record.snapshotRef, snapshot) : snapshot,
      ],
      gitOptions,
    );
  } catch (error) {
    const shallow = await runGit(
      record.repoRoot,
      ["rev-parse", "--is-shallow-repository"],
      gitOptions,
    );
    if (shallow.code !== 0 || shallow.stdout.trim() !== "true") {
      throw error;
    }
    throw new Error(
      `Cannot restore snapshot ${snapshot} in ${record.repoRoot}: shallow clone boundary; run \`git fetch --unshallow\` in ${record.repoRoot}. If the snapshot remains shallow, recover its parent from the original repository before retrying.`,
      { cause: error },
    );
  }
  const { targetBytes, changedBytes, requiresFullCheckout } =
    await estimateWorktreeCheckoutTransitionBytes(record.repoRoot, parent, snapshot, {
      signal: params.signal,
      assertCurrent: params.commitGuard,
    });
  const target = await lstatIfExists(record.path, "ENOENT");
  let registrations = await listGitWorktrees(record.repoRoot, gitOptions);
  const missingRegistration = registrations.find((entry) => entry.path === record.path);
  if (
    !target &&
    missingRegistration &&
    !missingRegistration.lockedReason &&
    missingRegistration.branch === `refs/heads/${record.branch}`
  ) {
    await requireGit(record.repoRoot, ["worktree", "remove", "--", record.path], gitOptions);
    registrations = registrations.filter((entry) => entry !== missingRegistration);
  }
  if (
    (target && (!target.isDirectory() || (await fs.readdir(record.path)).length > 0)) ||
    registrations.some(
      (entry) => entry.path === record.path || entry.branch === `refs/heads/${record.branch}`,
    )
  ) {
    throw new WorktreeRestoreError(
      "conflict",
      "Worktree restore destination or branch is occupied; existing checkouts preserved",
    );
  }
  let branch: Parameters<typeof addManagedWorktree>[0]["branch"] = record.branch || undefined;
  if (record.branch) {
    const ref = `refs/heads/${record.branch}`;
    const retained = await runGit(
      record.repoRoot,
      ["show-ref", "--quiet", "--verify", ref],
      gitOptions,
    );
    if (retained.code === 0) {
      if (
        (await requireGit(
          record.repoRoot,
          ["rev-parse", "--verify", `${ref}^{commit}`],
          gitOptions,
        )) !== parent
      ) {
        throw new WorktreeRestoreError(
          "conflict",
          "Recorded branch moved after worktree removal; branch and existing checkouts preserved",
        );
      }
      branch = { mode: "existing", name: record.branch };
    } else if (retained.code !== 1) {
      throw commandError("git show-ref retained worktree branch", retained);
    }
  }
  const sourceOnly = await usesSourceOnlyWorktreeGit(record, env, getConfig ?? getRuntimeConfig);
  await admitCapacity([record.repoRoot, record.path]);
  params.commitGuard?.();
  await fs.mkdir(path.dirname(record.path), { recursive: true });
  params.commitGuard?.();
  const added = await addManagedWorktree({
    ...registrationOptions,
    sourceOnly,
    enabled: getConfig?.().worktreeAcceleration !== false,
    base: parent,
    branch,
    requireSpace: (cloneBytes) =>
      requireSpace(
        record.path,
        repository,
        (cloneBytes === undefined ? 2 * targetBytes : cloneBytes + 2 * changedBytes) +
          2 * provisionedBytes,
      ),
    commitGuard: () => params.commitGuard?.(),
  });
  if (added.code !== 0) {
    throw commandError("git worktree add", added);
  }
  let restoredProvisionedPaths: string[];
  try {
    const materializationBytes = added.templateCloned ? changedBytes : targetBytes;
    const checkoutOptions = {
      ...gitOptions,
      startRun: async <T>(run: () => T): Promise<Awaited<T>> => {
        params.commitGuard?.();
        await requireSpace(
          record.path,
          repository,
          2 * materializationBytes + 2 * provisionedBytes,
        );
        params.commitGuard?.();
        return await run();
      },
      timeoutMs: WORKTREE_CHECKOUT_TIMEOUT_MS,
    };
    const materialized = await materializeManagedWorktree(
      {
        destination: record.path,
        commit: snapshot,
        sourceOnly,
        resetIndexTo: parent,
        removeExisting: requiresFullCheckout && added.templateCloned === true,
      },
      checkoutOptions,
      gitOptions,
    );
    if (materialized.code !== 0) {
      throw commandError("git read-tree", materialized);
    }
    if (record.snapshotRef?.startsWith(gitlinkSnapshotPrefix)) {
      await restoreSnapshotGitlinksToIndex(
        { checkoutPath: record.path, repoRoot: record.repoRoot, parent, snapshot },
        gitOptions,
      );
    }

    params.commitGuard?.();
    await requireSpace(record.path, repository, 2 * provisionedBytes);
    await restoreProvisionedFiles(
      env,
      record.id,
      record.path,
      provisionedState,
      params.commitGuard,
    );
    params.commitGuard?.();
    await settleRestoredProjection(record, env, params.commitGuard, params.workerAuthority);
    await requireSpace(record.path, repository);
    restoredProvisionedPaths = provisionedState.map((state) => state.path);
  } catch (error) {
    const failure = await removeFailedWorktree(
      record.repoRoot,
      record.path,
      typeof branch === "string" ? branch : undefined,
      params.rollbackGuard,
    );
    if (failure) {
      throw new Error(`${String(error)}\nrestore cleanup failed: ${failure.message}`, {
        cause: error,
      });
    }
    throw error;
  }
  return await finishRestoredSnapshot(
    params,
    context,
    record,
    restoredProvisionedPaths,
    onFinalized,
  );
}
