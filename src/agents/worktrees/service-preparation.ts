import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { runGitWorkerOperation } from "../../infra/git-worker.js";
import { resolveIdentityPathViaExistingAncestor } from "../../infra/path-existence.js";
import { ProjectCheckoutBusyError } from "../../projects/project-checkout.js";
import { formatRunFailurePresentationText } from "../../shared/run-failure-notice.js";
import { OpenClawStateLeaseError } from "../../state/openclaw-state-lease-error.js";
import { createCrustaceanSlug } from "../session-slug.js";
import {
  withWorktreeAllocationLease,
  withWorktreeMutationLease,
  withWorktreeSourceWait,
  waitForWorktreeCapacity,
  WORKTREE_CREATE_LEASE_WAIT_MS,
  type WorktreeAllocationGuard,
} from "./allocation.js";
import type { WorktreeBasePreparation } from "./base-ref.js";
import { WorktreeCapacityContentionError } from "./capacity.js";
import {
  hasWorktreeUnknownOutcome,
  WorktreePendingContentionError,
  WorktreeRepositoryError,
  WorktreeSlotLimitError,
} from "./errors.js";
import { commandError, readGitWorktreePathInventory, worktreePathExists, runGit } from "./git.js";
import { appendWorktreeIdSuffix, validateName } from "./name.js";
import {
  admitWorktreeCreation,
  assertOwnerWorktreeReuse,
  withManagedWorktreeOwnerGit,
  worktreeOwnerMatches,
} from "./owner.js";
import {
  readPendingWorktrees,
  readWorktreeSlotCount,
  releasePendingWorktree,
} from "./pending-slots.js";
import {
  startWorktreePreparationPhase,
  timeWorktreePreparationPhase,
} from "./preparation-timing.js";
import {
  prepareWorktreeRegistryGuard,
  readRegistryWorktrees,
  readLiveRegistryWorktreeByOwner,
} from "./registry-read.js";
import { updateRegistryWorktree } from "./registry.js";
import { WorktreeMetadataUnavailableError } from "./repository-errors.js";
import {
  resolveRegisteredRepository,
  resolveRepository,
  resolveRepositoryFromRealPath,
  type ResolvedRepository,
} from "./repository-paths.js";
import {
  captureWorktreeRunEndContext,
  prepareWorktreeSourcePaths,
  withWorktreeRunEnd,
} from "./run-end-lifecycle.js";
import { acquireWorktreeRunLease } from "./run-lease.js";
import { worktreeSourceFailures } from "./source-inspection-failures.js";
import { resolveManagedWorktreeRoot } from "./storage-root.js";
import type {
  CreateManagedWorktreeParams,
  ManagedWorktreeCreationOutcome,
  ManagedWorktreeRecord,
  WorktreeWorkerAuthority,
  WorktreeCreationPublication,
} from "./types.js";

export type RepositoryCreationParams = CreateManagedWorktreeParams &
  WorktreeAllocationGuard &
  WorktreeSourceCustody & {
    prepareBase?: WorktreeBasePreparation;
    gitInventory: Awaited<ReturnType<typeof readWorktreeGitInventory>>;
  };

export async function prepareWorktreeRepository(
  params: Pick<CreateManagedWorktreeParams, "repoRoot" | "signal">,
  env: NodeJS.ProcessEnv,
): Promise<ResolvedRepository> {
  params.signal?.throwIfAborted();
  const repository = await resolveRepository(params.repoRoot);
  const { warnIfProjectCloneShallow } =
    await import("../../projects/project-clone-preparation.runtime.js");
  await warnIfProjectCloneShallow(repository.repoRoot, { env, commonDir: repository.commonDir });
  return repository;
}

export async function readWorktreeGitInventory(repoRoot: string, suppliedName?: string) {
  const checkedBranches = new Map<string, boolean>();
  const paths =
    suppliedName === undefined ? await readGitWorktreePathInventory(repoRoot) : undefined;
  return {
    hasBranch: async (ref: string): Promise<boolean> => {
      const cached = checkedBranches.get(ref);
      if (cached !== undefined) {
        return cached;
      }
      const result = await runGit(repoRoot, ["show-ref", "--verify", "--quiet", ref]);
      if (result.code !== 0 && result.code !== 1) {
        throw commandError("git show-ref", result);
      }
      const exists = result.code === 0;
      checkedBranches.set(ref, exists);
      return exists;
    },
    paths,
  };
}

export async function prepareWorktreeDestination(params: {
  env: NodeJS.ProcessEnv;
  configuredRoot?: string;
  repository: ResolvedRepository;
  gitInventory: Awaited<ReturnType<typeof readWorktreeGitInventory>>;
  pendingSlots?: Awaited<ReturnType<typeof readPendingWorktrees>>;
  suppliedName?: string;
  suggestedName: string;
  worktreeId: string;
}) {
  const { env, repository } = params;
  const configuredRoot = resolveManagedWorktreeRoot(env, params.configuredRoot);
  const root = path.join(
    await resolveIdentityPathViaExistingAncestor(configuredRoot),
    repository.fingerprint,
  );
  const name = await resolveWorktreeName(
    env,
    params.gitInventory,
    repository.fingerprint,
    root,
    params.suggestedName,
    params.worktreeId,
    params.suppliedName,
    params.pendingSlots,
  );
  return { root, name, worktreePath: path.join(root, name), branch: `openclaw/${name}` };
}

export async function createWithWorktreeAllocation(
  input: Pick<
    CreateManagedWorktreeParams,
    "signal" | "commitGuard" | "withSource" | "waitBudget"
  > & {
    env: NodeJS.ProcessEnv;
    workerAuthority?: WorktreeWorkerAuthority;
  },
  run: (
    guard: WorktreeAllocationGuard,
    publication: WorktreeCreationPublication,
  ) => Promise<ManagedWorktreeCreationOutcome>,
  rollbackPublished: (record: ManagedWorktreeRecord) => Promise<void>,
): Promise<ManagedWorktreeCreationOutcome> {
  const params = {
    ...input,
    waitBudget: input.waitBudget ?? {
      remainingMs: resolveTimeoutMs(
        "agents.worktree-create-lease-wait",
        WORKTREE_CREATE_LEASE_WAIT_MS,
      ),
    },
  };
  for (;;) {
    const publication: WorktreeCreationPublication = { id: randomUUID() };
    try {
      const allocated = startWorktreePreparationPhase("allocate");
      try {
        return await withWorktreeMutationLease({ ...params, id: publication.id }, async (guard) => {
          allocated();
          try {
            return await run(guard, publication);
          } catch (error) {
            if (
              !hasWorktreeUnknownOutcome(error) &&
              !(
                error instanceof OpenClawStateLeaseError &&
                error.code === "OPENCLAW_STATE_LEASE_LOST"
              ) &&
              publication.pending
            ) {
              try {
                await releasePendingWorktree(
                  params.env,
                  publication.id,
                  { leaseSet: guard.workerAuthority.leaseSet },
                  await worktreePathExists(publication.pending.path),
                );
                publication.pending = undefined;
              } catch (cleanupError) {
                throw new AggregateError([error, cleanupError], "Worktree slot rollback failed", {
                  cause: cleanupError,
                });
              }
            }
            throw error;
          }
        });
      } finally {
        allocated();
      }
    } catch (error) {
      if (hasWorktreeUnknownOutcome(error)) {
        throw error;
      }
      const failures = [error];
      if (publication.pending) {
        try {
          await withWorktreeMutationLease(
            { env: params.env, id: publication.id },
            async (allocation) => {
              if (publication.pending && !(await worktreePathExists(publication.pending.path))) {
                await releasePendingWorktree(
                  params.env,
                  publication.id,
                  allocation.workerAuthority,
                );
              }
            },
          );
        } catch (cleanupError) {
          failures.push(cleanupError);
        }
      }
      if (params.withSource && publication.record) {
        try {
          await rollbackPublished(publication.record);
        } catch (cleanupError) {
          failures.push(cleanupError);
        }
      }
      if (failures.length > 1) {
        throw new AggregateError(failures, failures.map(String).join("\n"), { cause: error });
      }
      if (
        error instanceof ProjectCheckoutBusyError &&
        !publication.pending &&
        !publication.record &&
        params.withSource
      ) {
        params.signal?.throwIfAborted();
        params.commitGuard?.();
        await withWorktreeSourceWait(params.withSource, params.waitBudget, (source) => {
          params.signal?.throwIfAborted();
          params.commitGuard?.();
          source.assertCurrent();
        });
        continue;
      }
      if (error instanceof WorktreePendingContentionError && !publication.record) {
        await withWorktreeMutationLease({ ...params, id: error.worktreeId }, async () => {});
        await withWorktreeAllocationLease(params, async () => {
          if (
            !(await readPendingWorktrees(params.env)).some(
              ({ record, state }) => record.id === error.worktreeId && state === "pending",
            )
          ) {
            return;
          }
          if (!error.capacityLimit) {
            throw error;
          }
          const limit = error.capacityLimit();
          if ((await readWorktreeSlotCount(params.env)) >= limit) {
            throw new WorktreeSlotLimitError(
              `Managed worktree cap ${limit} reached; an unfinished checkout still occupies a slot. Wait for a slot to open and try again.`,
              "capacity-pending",
              { cause: error },
            );
          }
        });
        continue;
      }
      if (error instanceof WorktreeCapacityContentionError && !publication.record) {
        await waitForWorktreeCapacity(error, params);
        continue;
      }
      throw error;
    }
  }
}

export type WorktreeSourceCustody = {
  retainSources: (requiredPaths: readonly string[]) => Promise<void>;
};

type WorktreeSourceRepository = Pick<
  CreateManagedWorktreeParams,
  "signal" | "ownerKind" | "ownerId" | "name"
> & {
  repository: ResolvedRepository;
  commitGuard: () => void;
  requiredPaths?: readonly string[];
  restoringId?: string;
};

export async function withWorktreeSources<T>(
  env: NodeJS.ProcessEnv,
  run: (
    retainRepository: (
      params: WorktreeSourceRepository,
    ) => Promise<WorktreeSourceCustody["retainSources"]>,
  ) => Promise<T>,
): Promise<T> {
  const context = captureWorktreeRunEndContext(env);
  const held = new Map<string, Awaited<ReturnType<typeof acquireWorktreeRunLease>>>();
  const retainRepository = async (params: WorktreeSourceRepository) =>
    timeWorktreePreparationPhase("sources", async () => {
      const records = (await readRegistryWorktrees(env, { liveOnly: true })).filter(
        (record) => record.id !== params.restoringId,
      );
      const { repository } = params;
      const source = await runGitWorkerOperation(
        {
          type: "worktree.eviction-source",
          input: {
            sourceRoot: repository.sourceRoot,
            commonDir: repository.commonDir,
            requiredPaths: [repository.repoRoot, ...(params.requiredPaths ?? [])],
            records: records.map(({ id, path: checkoutPath, repoRoot }) => ({
              id,
              path: checkoutPath,
              repoRoot,
            })),
          },
        },
        { signal: params.signal, assertCurrent: params.commitGuard },
      );
      if (!source.complete) {
        throw new WorktreeMetadataUnavailableError(
          formatRunFailurePresentationText(worktreeSourceFailures.unavailableMetadata),
        );
      }
      const ancestors = prepareWorktreeSourcePaths(context, source.ownedPaths);
      const reuseTargets = records.filter(
        (record) =>
          (params.ownerId && worktreeOwnerMatches(record, params)) ||
          (params.name === record.name && record.repoFingerprint === repository.fingerprint),
      );
      const retainSources = async (paths: readonly string[]) => {
        const needed = new Set([
          ...source.worktreeIds,
          ...reuseTargets.map(({ id }) => id),
          ...paths.flatMap((required) => [...ancestors(required)]),
        ]);
        for (const record of records) {
          if (!needed.has(record.id) || held.has(record.id)) {
            continue;
          }
          params.commitGuard();
          const missing = !(await worktreePathExists(record.path));
          params.commitGuard();
          held.set(
            record.id,
            await acquireWorktreeRunLease(record.id, {
              env,
              source: { context, record },
              ...(missing ? { allowMissingCheckout: true } : {}),
            }),
          );
          if (held.size % 8 === 0) {
            await yieldTurn();
          }
        }
        params.commitGuard();
      };
      await retainSources([]);
      params.commitGuard();
      return retainSources;
    });
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    outcome = { ok: true, value: await run(retainRepository) };
  } catch (error) {
    outcome = { ok: false, error };
  }
  if (outcome.ok || !hasWorktreeUnknownOutcome(outcome.error)) {
    const released = await timeWorktreePreparationPhase("sourceRelease", () =>
      Promise.allSettled([...held.values()].map(async (lease) => await lease.release())),
    );
    const cleanupErrors = released.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [...(outcome.ok ? [] : [outcome.error]), ...cleanupErrors],
        "Worktree source custody could not settle",
      );
    }
  }
  if (!outcome.ok) {
    throw outcome.error;
  }
  return outcome.value;
}

export async function withWorktreeSource<T>(
  params: CreateManagedWorktreeParams & WorktreeAllocationGuard,
  run: (current: CreateManagedWorktreeParams & WorktreeAllocationGuard) => T | Promise<T>,
  acquisition?: { waitMs?: number },
): Promise<T> {
  const { withSource, ...operation } = params;
  params.commitGuard?.();
  if (!withSource) {
    return await run(operation);
  }
  return await withWorktreeSourceWait(
    withSource,
    params.waitBudget,
    (source) => {
      const commitGuard = composeSessionSourceAssertion(
        [params.commitGuard, source.assertCurrent].filter((assertion) => assertion !== undefined),
        (assertSources) => assertSources(),
      );
      commitGuard();
      const signal =
        params.signal && source.signal
          ? AbortSignal.any([params.signal, source.signal])
          : (source.signal ?? params.signal);
      const rollbackGuard = () => {
        params.rollbackGuard();
        source.assertCheckoutCurrent?.();
      };
      const workerAuthority = {
        ...params.workerAuthority,
        workspaceEvidence: [
          ...(params.workerAuthority?.workspaceEvidence ?? []),
          ...(source.workerAuthority?.workspaceEvidence ?? []),
        ],
        stateOwnerPath:
          source.workerAuthority?.stateOwnerPath ?? params.workerAuthority?.stateOwnerPath,
        assertCurrent: () => {
          signal?.throwIfAborted();
          (params.workerAuthority ? params.workerAuthority.assertCurrent : params.commitGuard)?.();
          (source.workerAuthority
            ? source.workerAuthority.assertCurrent
            : source.assertCurrent)?.();
        },
        predicates: [
          ...(params.workerAuthority?.predicates ?? []),
          ...(source.workerAuthority?.predicates ?? []),
        ],
      };
      return run({ ...operation, signal, commitGuard, rollbackGuard, workerAuthority });
    },
    acquisition,
  );
}

export async function findWorktreeByName(
  env: NodeJS.ProcessEnv,
  fingerprint: string,
  name: string,
) {
  return (await readRegistryWorktrees(env)).find(
    (record) => record.repoFingerprint === fingerprint && record.name === name,
  );
}

async function resolveWorktreeName(
  env: NodeJS.ProcessEnv,
  gitInventory: Awaited<ReturnType<typeof readWorktreeGitInventory>>,
  fingerprint: string,
  root: string,
  suggestedName: string,
  worktreeId: string,
  suppliedName?: string,
  pendingSlots?: Awaited<ReturnType<typeof readPendingWorktrees>>,
): Promise<string> {
  if (suppliedName !== undefined) {
    if (await gitInventory.hasBranch(`refs/heads/openclaw/${suppliedName}`)) {
      throw new Error(
        `branch already exists: openclaw/${suppliedName}. Choose an unused worktree name or omit the name to generate one.`,
      );
    }
    return suppliedName;
  }
  validateName(suggestedName);
  const slots = pendingSlots ?? (await readPendingWorktrees(env));
  const records = await readRegistryWorktrees(env);
  const usedNames = new Set<string>();
  for (const record of records) {
    if (record.repoFingerprint === fingerprint) {
      usedNames.add(record.name);
    }
  }
  for (const { record } of slots) {
    if (record.repoFingerprint === fingerprint) {
      usedNames.add(record.name);
    }
  }
  for (let ordinal = 1; ordinal <= 1_000; ordinal += 1) {
    const candidate = appendWorktreeIdSuffix(suggestedName, worktreeId, ordinal);
    if (usedNames.has(candidate)) {
      continue;
    }
    const worktreePath = path.join(root, candidate);
    if (gitInventory.paths?.has(path.resolve(worktreePath))) {
      continue;
    }
    const [pathExists, branchExists] = await Promise.all([
      worktreePathExists(worktreePath),
      gitInventory.hasBranch(`refs/heads/openclaw/${candidate}`),
    ]);
    if (!pathExists && !branchExists) {
      return candidate;
    }
  }
  throw new Error(`no available worktree name for ${suggestedName}`);
}

export async function rebindLiveWorktreeRepository(
  env: NodeJS.ProcessEnv,
  record: ManagedWorktreeRecord,
  guard: Pick<CreateManagedWorktreeParams, "signal" | "commitGuard" | "admitCreation"> & {
    workerAuthority?: WorktreeWorkerAuthority;
    admitRepositoryBinding?: (record: ManagedWorktreeRecord) => Promise<void>;
  } = {},
): Promise<ManagedWorktreeRecord> {
  return withManagedWorktreeOwnerGit(record, () =>
    withWorktreeRunEnd(env, async () => {
      const worktreePath = await fs.realpath(record.path);
      const repository = await resolveRepositoryFromRealPath(worktreePath, record.path);
      if (repository.sourceRoot !== worktreePath) {
        throw new WorktreeRepositoryError(`repository does not own worktree: ${record.path}`);
      }
      const registeredRepository = await resolveRegisteredRepository(record.repoRoot);
      if (registeredRepository.originUrl !== repository.originUrl) {
        throw new WorktreeRepositoryError(`repository origin does not match: ${record.path}`);
      }
      guard.signal?.throwIfAborted();
      guard.commitGuard?.();
      const authority = {
        ...guard.workerAuthority,
        assertCurrent: guard.workerAuthority?.assertCurrent ?? guard.commitGuard,
        predicates: [
          ...(guard.workerAuthority?.predicates ?? []),
          { kind: "binding" as const, record },
        ],
      };
      const rebound = {
        ...record,
        repoRoot: repository.repoRoot,
        repoFingerprint: repository.fingerprint,
      };
      await guard.admitRepositoryBinding?.(rebound);
      await admitWorktreeCreation(guard, rebound);
      if (
        record.repoRoot === repository.repoRoot &&
        record.repoFingerprint === repository.fingerprint
      ) {
        await prepareWorktreeRegistryGuard(captureWorktreeRunEndContext(env), authority);
        guard.signal?.throwIfAborted();
        return record;
      }
      const rebind = (workerAuthority: WorktreeWorkerAuthority) =>
        updateRegistryWorktree(
          env,
          record.id,
          {
            repositoryIdentity: {
              repoRoot: repository.repoRoot,
              repoFingerprint: repository.fingerprint,
            },
          },
          { workerAuthority },
        );
      if (authority.leaseSet?.mutationWorktreeIds?.includes(record.id)) {
        await rebind(authority);
      } else {
        await withWorktreeMutationLease(
          { env, id: record.id, ...guard, workerAuthority: authority },
          (held) => rebind(held.workerAuthority),
        );
      }
      guard.signal?.throwIfAborted();
      guard.commitGuard?.();
      return rebound;
    }),
  );
}

export async function removeFailedWorktree(
  repoRoot: string,
  worktreePath: string,
  branch: string | undefined,
  rollbackGuard: () => void,
): Promise<Error | undefined> {
  const options = { beforeRun: rollbackGuard, killProcessTree: true };
  const removed = await runGit(repoRoot, ["worktree", "remove", "--force", worktreePath], options);
  const deletedBranch = branch
    ? await runGit(repoRoot, ["branch", "-D", branch], options)
    : undefined;
  if (removed.code !== 0) {
    return commandError("git worktree remove", removed);
  }
  if (deletedBranch && deletedBranch.code !== 0) {
    return commandError("git branch -D", deletedBranch);
  }
  return undefined;
}

export async function reserveOwnedWorktree<T>(
  params: RepositoryCreationParams,
  repository: ResolvedRepository,
  env: NodeJS.ProcessEnv,
  reserve: (
    current: CreateManagedWorktreeParams & WorktreeAllocationGuard,
    name: string,
    slots: Awaited<ReturnType<typeof readPendingWorktrees>>,
  ) => Promise<T>,
): Promise<ManagedWorktreeCreationOutcome | T> {
  return await withWorktreeSource(
    params,
    async (current) => {
      const slots = await readPendingWorktrees(env);
      return await createOwnedWorktree(
        { ...current, retainSources: params.retainSources },
        repository,
        env,
        (name) => reserve(current, name, slots),
      );
    },
    { waitMs: 0 },
  );
}

async function createOwnedWorktree<T>(
  params: CreateManagedWorktreeParams & WorktreeAllocationGuard & WorktreeSourceCustody,
  repository: ResolvedRepository,
  env: NodeJS.ProcessEnv,
  create: (name: string) => Promise<T>,
): Promise<ManagedWorktreeCreationOutcome | T> {
  if (params.ownerId) {
    const existing = await readLiveRegistryWorktreeByOwner(
      captureWorktreeRunEndContext(env),
      params.ownerKind ?? "manual",
      params.ownerId,
    );
    if (existing && params.profiles?.length) {
      throw new Error("Source profiles require a new worktree; use a new owner and name.");
    }
    if (existing && (await worktreePathExists(existing.path))) {
      return await withWorktreeSource(params, async (current) => {
        const validated = await rebindLiveWorktreeRepository(env, existing, current);
        assertOwnerWorktreeReuse(validated, current, repository.repoRoot);
        current.commitGuard?.();
        return { record: validated, materialized: false };
      });
    }
    if (existing) {
      await withWorktreeSource(params, async (current) => {
        current.commitGuard?.();
        await updateRegistryWorktree(
          env,
          existing.id,
          { removedAt: Date.now() },
          {
            workerAuthority: {
              ...current.workerAuthority,
              predicates: [
                ...(current.workerAuthority.predicates ?? []),
                { kind: "binding", record: existing },
              ],
            },
          },
        );
      });
    }
  }
  return await create(params.name ?? params.suggestedName ?? createCrustaceanSlug());
}
