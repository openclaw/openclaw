import { createHash } from "node:crypto";
import path from "node:path";
import { getRuntimeConfig, type OpenClawConfig } from "../../config/config.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { startGitOperationTiming } from "../../infra/git-operation-timing.js";
import { runGitReadOperation } from "../../infra/git-read-cache.js";
import type { GitReadOptions } from "../../infra/git-read-operations.js";
import { findGitRootAsync } from "../../infra/git-root.js";
import { runGitWorkerOperation } from "../../infra/git-worker.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import { resolveDefaultAgentId, resolveSessionAgentId } from "../agent-scope.js";
import { acquireManagedWorktree } from "./activity.js";
import { withWorktreeMutationLease, type WorktreeAllocationGuard } from "./allocation.js";
import { withWorktreeBasePreparation } from "./base-ref.js";
import { createWorktreeCapacityOwner } from "./capacity-owner.js";
import {
  estimateWorktreeGitBytes,
  requireAllocationSpace,
  retryWorktreeCapacityReleases,
} from "./capacity.js";
import { ensureEmptyWorktreeSource, removeUnusedEmptyWorktreeSource } from "./empty-source.js";
import {
  hasWorktreeUnknownOutcome,
  WorktreePendingContentionError,
  WorktreeRepositoryError,
} from "./errors.js";
import type { WorktreeOrphanFailures } from "./gc-artifacts.js";
import { collectRetiredWorktreeArtifacts } from "./gc-artifacts.js";
import { WorktreeGcProgress } from "./gc-progress.js";
import { autoRemovalProtectionReason, type WorktreeCleanupDeferrals } from "./gc-protection.js";
import {
  createWorktreeGcRemoval,
  removeWorktreeIfLossless,
  type ManagedWorktreeGcParams,
} from "./gc-removal.js";
import { createWorktreeGcPrefilter, lockState, unlockWorktree } from "./git-lock.js";
import { createWorktreeGitMaintenance } from "./git-maintenance.js";
import { worktreePathExists } from "./git.js";
import { validateName } from "./name.js";
import { worktreeOwnerMatches } from "./owner.js";
import { readPendingWorktrees, reservePendingWorktree } from "./pending-slots.js";
import {
  timeWorktreePreparationPhase,
  withWorktreePreparationTiming,
} from "./preparation-timing.js";
import {
  readRegistryWorktrees,
  readRegistryWorktreeForMutation,
  requireActiveWorktreeRecord,
  readWorktreeCleanupState,
  readLiveRegistryWorktreeByPath,
  readLiveRegistryWorktreeByOwner,
} from "./registry-read.js";
import {
  assertWorktreeRemovalAvailable,
  insertRegistryWorktree,
  updateRegistryWorktree,
} from "./registry.js";
import {
  claimManagedRemoval,
  removeManagedWorktreeWithAllocation,
  type RemoveWorktreeParams,
} from "./removal.js";
import {
  resolveRegisteredRepository,
  resolveRepository,
  resolveRepositoryIdentity,
  type ResolvedRepository,
} from "./repository-paths.js";
import {
  completeRepositoryWorktreeSetup,
  materializeRepositoryWorktree,
  prepareWarmWorktree,
} from "./repository-setup.js";
import { IDLE_GC_MS } from "./retention.js";
import {
  captureWorktreeRunEndContext,
  withWorktreeRunEnd,
  onWorktreeWarmPoolNeeded,
  requestWorktreeWarmPool,
} from "./run-end-lifecycle.js";
import { worktreeRunLeaseScope } from "./run-lease-owner.js";
import { reapWorktreeRunLeases } from "./run-lease-store.js";
import { abortWorktreeRemoval } from "./run-lease.js";
import { reconcileListedWorktrees } from "./service-list.js";
import {
  removeFailedWorktree,
  createWithWorktreeAllocation,
  reserveOwnedWorktree,
  prepareWorktreeDestination,
  prepareWorktreeRepository,
  readWorktreeGitInventory,
  findWorktreeByName,
  rebindLiveWorktreeRepository,
  withWorktreeSource,
  withWorktreeSources,
  type RepositoryCreationParams,
} from "./service-preparation.js";
import { exactStateRetirementSchema } from "./snapshot-exact-state-contract.js";
import { retireManagedWorktreeSnapshotById } from "./snapshot-host.js";
import { restoreManagedWorktreeSnapshot, type WorktreeRestoreRequest } from "./snapshot-restore.js";
import {
  WorktreeSourceCaptureRequiredError,
  withOwnedWorktreeSource,
  withWorktreeSourceAtPath,
} from "./source-access.js";
import {
  isManagedWorktreeSourcePath,
  readRawWorktreeSourceBranches,
  registerAuthorizedHostWorktreeSource,
  resolveWorktreeSourceRequestRoot,
  resolveWorktreeSourceCheckoutRoot,
  withManagedWorktreeRecord,
  withManagedWorktreeSource,
  withSessionWorktreeSource,
} from "./source-owner.js";
import { findWorktreeSource } from "./source-store.js";
import { collectWorktreeTemplates } from "./template-cache.js";
import { hasTemplatesAsync } from "./template-registry-async.js";
import type { WorktreeWarmPoolRequest } from "./template-registry.js";
import type {
  CreateEmptyManagedWorktreeParams,
  CreateManagedWorktreeParams,
  ManagedWorktreeBranchesResult,
  ManagedWorktreeCreationOutcome,
  ManagedWorktreeGcResult,
  ManagedWorktreeOwnerKind,
  ManagedWorktreeRecord,
  ManagedWorktreeSource,
  RemoveManagedWorktreeResult,
  RetireManagedWorktreeSnapshotParams,
  WorktreeMutationGuard,
  WorktreeCreationPublication,
  WorktreeRemovalDeferral,
} from "./types.js";

export {
  WorktreeSnapshotError,
  WorktreeRemovalLockError,
  classifyWorktreeRemovalError,
  type WorktreeRemovalFailureReason,
} from "./removal-errors.js";

export const SNAPSHOT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // Snapshot refs expire with their registry affordance.
export const WORKTREE_GC_INTERVAL_MS = 60 * 60 * 1000;

export { WorktreeRepositoryError } from "./errors.js";
const log = createSubsystemLogger("agents/worktrees");

type ServiceOptions = {
  env?: NodeJS.ProcessEnv;
  getConfig?: () => OpenClawConfig;
};

type WorktreeCreation =
  | ManagedWorktreeCreationOutcome
  | (() => Promise<ManagedWorktreeCreationOutcome>);

export class ManagedWorktreeService {
  private readonly envOverride: NodeJS.ProcessEnv | undefined;
  private readonly getConfig: ServiceOptions["getConfig"];
  private readonly capacity: ReturnType<typeof createWorktreeCapacityOwner>;
  private readonly cleanupDeferrals: WorktreeCleanupDeferrals = new Map();
  private readonly orphanCleanupFailures: WorktreeOrphanFailures = new Map();
  readonly maintainGit: ReturnType<typeof createWorktreeGitMaintenance>;

  constructor(options: ServiceOptions = {}) {
    this.envOverride = options.env;
    this.getConfig = options.getConfig;
    this.maintainGit = createWorktreeGitMaintenance(this.envOverride);
    this.capacity = createWorktreeCapacityOwner({
      env: this.envOverride,
      getConfig: this.getConfig,
    });
  }

  private get env(): NodeJS.ProcessEnv {
    // Workers can replace process.env; only explicit overrides retain their identity.
    return this.envOverride ?? process.env;
  }

  onWarmPoolNeeded(listener: (request: WorktreeWarmPoolRequest) => void): () => void {
    return onWorktreeWarmPoolNeeded(this.env, listener);
  }

  /** Maintenance reacquires source and disk custody; request authority never escapes. */
  async prewarm(request: WorktreeWarmPoolRequest, params: WorktreeMutationGuard): Promise<void> {
    if (this.getConfig?.().worktreeAcceleration === false) {
      return;
    }
    await withWorktreeRunEnd(this.env, () =>
      withWorktreeSourceAtPath(
        { env: this.env, storagePath: request.template.repoRoot, ...params },
        (source) =>
          withWorktreeMutationLease(
            {
              ...params,
              env: this.env,
              signal: source.guard.signal,
              commitGuard: source.guard.commitGuard,
              id: `prewarm:${request.template.cacheKey}`,
            },
            (guard) =>
              withWorktreeSources(this.env, async (retainRepository) => {
                const repository = await resolveRegisteredRepository(request.template.repoRoot);
                if (repository.commonDir !== request.template.commonDir) {
                  return;
                }
                await retainRepository({ ...guard, repository });
                const commit = request.targetCommit ?? request.template.sourceCommit;
                const bytes = await estimateWorktreeGitBytes(repository.repoRoot, commit, {
                  signal: guard.signal,
                  assertCurrent: guard.commitGuard,
                  preparationKey: commit,
                  idleIoPriority: guard.idleIoPriority,
                });
                await prepareWarmWorktree(this.env, request, guard, (cloneBytes) =>
                  requireAllocationSpace(
                    guard,
                    this.env,
                    request.template.worktreeRoot,
                    repository,
                    cloneBytes ?? 2 * bytes,
                  ),
                );
              }),
          ),
      ),
    );
  }

  async create(params: CreateManagedWorktreeParams): Promise<ManagedWorktreeRecord> {
    return (await this.createWithOutcome(params)).record;
  }

  async createWithOutcome(
    params: CreateManagedWorktreeParams,
  ): Promise<ManagedWorktreeCreationOutcome & { sourceRoot: string }> {
    return withWorktreeRunEnd(this.env, () => this.createSelected(params));
  }

  private async createSelected(
    params: CreateManagedWorktreeParams,
  ): Promise<ManagedWorktreeCreationOutcome & { sourceRoot: string }> {
    if (!params.source) {
      const cfg = this.getConfig?.() ?? getRuntimeConfig();
      const assertCurrent = () => {
        params.signal?.throwIfAborted();
        params.commitGuard?.();
      };
      const existing = params.ownerId
        ? await this.findLiveByOwner(params.ownerKind ?? "manual", params.ownerId)
        : undefined;
      if (existing && (await isManagedWorktreeSourcePath(this.env, existing, params.repoRoot))) {
        return withManagedWorktreeSource(
          {
            env: this.env,
            cfg,
            record: existing,
            signal: params.signal,
            commitGuard: assertCurrent,
          },
          (record, current) =>
            this.createWithOutcome({ ...params, source: record.source, commitGuard: current }),
        );
      }
      if (existing) {
        throw new WorktreeRepositoryError("worktree owner is already bound to another repository");
      }
      if (params.ownerKind !== "session") {
        try {
          const source = await registerAuthorizedHostWorktreeSource({
            env: this.env,
            cfg,
            repoRoot: params.repoRoot,
            signal: params.signal,
            assertCurrent,
          });
          return this.createWithOutcome({ ...params, source });
        } catch (error) {
          if (!(error instanceof WorktreeSourceCaptureRequiredError)) {
            throw error;
          }
        }
      }
      const agentId =
        params.ownerKind === "session" && params.ownerId
          ? resolveSessionAgentId({ config: cfg, sessionKey: params.ownerId })
          : resolveDefaultAgentId(cfg);
      return withSessionWorktreeSource(
        {
          env: this.env,
          cfg,
          agentId,
          sessionKey:
            params.ownerKind === "session" && params.ownerId
              ? params.ownerId
              : `agent:${agentId}:worktree-source`,
          repoRoot: params.repoRoot,
          ...(params.ownerKind !== "session"
            ? { sourceBoundary: path.parse(path.resolve(params.repoRoot)).root }
            : {}),
          baseRef: params.baseRef,
          checkoutCommit: params.checkoutCommit,
          signal: params.signal,
          assertCurrent,
        },
        (current) =>
          this.createWithOutcome({
            ...params,
            source: current.source,
            baseRef: params.baseRef ?? current.baseRef,
            checkoutCommit: current.commit,
            commitGuard: current.assertCurrent,
          }),
      );
    }
    return withOwnedWorktreeSource(
      {
        env: this.env,
        source: params.source,
        signal: params.signal,
        commitGuard: params.commitGuard,
      },
      (access) =>
        this.createAdmitted({
          ...params,
          source: access.source,
          signal: access.guard.signal,
          commitGuard: access.guard.commitGuard,
        }),
    );
  }

  private async createAdmitted(
    params: CreateManagedWorktreeParams,
  ): Promise<ManagedWorktreeCreationOutcome & { sourceRoot: string }> {
    return withWorktreePreparationTiming("managed", () =>
      withWorktreeRunEnd(this.env, async () => {
        const repository = await prepareWorktreeRepository(params, this.env);
        const outcome = await withWorktreeBasePreparation(repository, async (prepareBase) =>
          createWithWorktreeAllocation(
            { ...params, env: this.env },
            async (guard, publication) =>
              await withWorktreeSources(this.env, async (retainRepository) => {
                const retainSources = await retainRepository({
                  ...params,
                  ...guard,
                  repository,
                  sourceRoots: [params.repoRoot],
                });
                const gitInventory = await readWorktreeGitInventory(
                  repository.repoRoot,
                  params.name,
                );
                const owned = { ...params, ...guard, retainSources, prepareBase, gitInventory };
                const creation = await reserveOwnedWorktree(
                  owned,
                  repository,
                  this.env,
                  (current, name, slots) =>
                    this.reserveForRepository(owned, current, repository, name, publication, slots),
                );
                return typeof creation === "function" ? await creation() : creation;
              }),
            (record) => this.rollbackPreparation(record, params.withRollback),
          ),
        );
        return {
          ...outcome,
          sourceRoot: await resolveWorktreeSourceCheckoutRoot(
            this.env,
            params.repoRoot,
            params.source?.originPath ?? repository.sourceRoot,
          ),
        };
      }),
    );
  }

  async createEmpty(params: CreateEmptyManagedWorktreeParams): Promise<ManagedWorktreeRecord> {
    return (await this.createEmptyWithOutcome(params)).record;
  }

  async createEmptyWithOutcome(
    params: CreateEmptyManagedWorktreeParams,
  ): Promise<ManagedWorktreeCreationOutcome> {
    return withWorktreeRunEnd(this.env, async () => {
      let sourceRoot: string | undefined;
      try {
        return await withWorktreeMutationLease(
          { ...params, env: this.env, id: `empty-source:${params.ownerId}` },
          async (guard) => {
            const cfg = this.getConfig?.() ?? getRuntimeConfig();
            const repoRoot = await ensureEmptyWorktreeSource({
              env: this.env,
              ownerId: params.ownerId,
              signal: guard.signal,
              commitGuard: guard.commitGuard,
            });
            sourceRoot = repoRoot;
            let source;
            try {
              source = await registerAuthorizedHostWorktreeSource({
                env: this.env,
                repoRoot,
                signal: guard.signal,
                assertCurrent: guard.commitGuard,
              });
            } catch (error) {
              if (!(error instanceof WorktreeSourceCaptureRequiredError)) {
                throw error;
              }
              const agentId = resolveSessionAgentId({ config: cfg, sessionKey: params.ownerId });
              source = await withSessionWorktreeSource(
                {
                  env: this.env,
                  cfg,
                  agentId,
                  sessionKey: params.ownerId,
                  repoRoot,
                  baseRef: "main",
                  signal: guard.signal,
                  assertCurrent: guard.commitGuard,
                },
                async (current) => current.source,
              );
            }
            return this.createWithOutcome({
              ...params,
              repoRoot,
              source,
              baseRef: "main",
              runSetupScript: false,
              signal: guard.signal,
              commitGuard: guard.commitGuard,
            });
          },
        );
      } catch (error) {
        if (sourceRoot) {
          try {
            await removeUnusedEmptyWorktreeSource({
              env: this.env,
              record: { repoRoot: sourceRoot, ownerKind: "session", ownerId: params.ownerId },
              commitGuard: () => {},
            });
          } catch (cleanupError) {
            throw new AggregateError(
              [error, cleanupError],
              `${String(error)}\nEmpty workspace cleanup failed: ${String(cleanupError)}`,
              { cause: cleanupError },
            );
          }
        }
        throw error;
      }
    });
  }

  async rollbackPreparation(
    prepared: ManagedWorktreeRecord,
    withRollback?: CreateManagedWorktreeParams["withRollback"],
  ): Promise<void> {
    return withWorktreeRunEnd(this.env, () =>
      withManagedWorktreeRecord(
        { env: this.env, cfg: this.getConfig ?? getRuntimeConfig, id: prepared.id },
        (record) =>
          record ? this.rollbackAdmittedPreparation(record, withRollback) : Promise.resolve(),
      ),
    );
  }

  private async rollbackAdmittedPreparation(
    prepared: ManagedWorktreeRecord,
    withRollback?: CreateManagedWorktreeParams["withRollback"],
  ): Promise<void> {
    return withWorktreeRunEnd(this.env, async () => {
      // Registered rollback changes only its checkout, like ordinary removal.
      await withWorktreeMutationLease({ id: prepared.id, env: this.env }, async (allocation) => {
        const remove = async (assertCheckoutCurrent?: () => void) => {
          const commitGuard = () => {
            allocation.commitGuard?.();
            assertCheckoutCurrent?.();
          };
          commitGuard();
          const current = await readRegistryWorktreeForMutation({
            env: this.env,
            id: prepared.id,
            commitGuard,
          });
          if (
            !current ||
            current.removedAt !== undefined ||
            current.path !== prepared.path ||
            current.repoRoot !== prepared.repoRoot ||
            current.repoFingerprint !== prepared.repoFingerprint ||
            current.branch !== prepared.branch ||
            current.baseRef !== prepared.baseRef ||
            current.ownerKind !== prepared.ownerKind ||
            current.ownerId !== prepared.ownerId ||
            current.createdAt !== prepared.createdAt ||
            current.lastActiveAt !== prepared.lastActiveAt
          ) {
            throw new Error("Worktree changed before preparation rollback; checkout preserved.");
          }
          // The existing removal claim owns later changes, including its recovery snapshot.
          await removeManagedWorktreeWithAllocation(
            {
              id: prepared.id,
              reason: "session-create-failed",
              // Restored data requires a fresh recovery snapshot before checkout deletion.
              allowSnapshotLoss: prepared.snapshotRef === undefined,
              signal: allocation.signal,
              commitGuard,
              workerAuthority: {
                ...allocation.workerAuthority,
                assertCurrent: () => {
                  allocation.workerAuthority?.assertCurrent?.();
                  assertCheckoutCurrent?.();
                },
              },
              rollbackGuard: allocation.rollbackGuard,
              requireDiskSpace: allocation.requireDiskSpace,
            },
            {
              env: this.env,
              getConfig: this.getConfig ?? getRuntimeConfig,
              snapshotRetentionMs: SNAPSHOT_RETENTION_MS,
            },
            undefined,
          );
        };
        await (withRollback ? withRollback(remove) : remove());
      });
    });
  }

  private async reserveForRepository(
    params: RepositoryCreationParams,
    allocation: WorktreeAllocationGuard,
    repository: Awaited<ReturnType<typeof resolveRepository>>,
    inferredName: string,
    publication: WorktreeCreationPublication,
    slots: Awaited<ReturnType<typeof readPendingWorktrees>>,
  ): Promise<WorktreeCreation> {
    params.signal?.throwIfAborted();
    const collision = slots.find(
      ({ record, state }) =>
        (params.name &&
          record.repoFingerprint === repository.fingerprint &&
          record.name === params.name) ||
        (state === "pending" && params.ownerId && worktreeOwnerMatches(record, params)),
    );
    if (collision) {
      if (collision.state === "pending" && worktreeOwnerMatches(collision.record, params)) {
        throw new WorktreePendingContentionError(collision.record.id);
      }
      const conflict = params.gitInventory.branches.has(`refs/heads/${collision.record.branch}`)
        ? `branch already exists: ${collision.record.branch}. `
        : "";
      throw new Error(
        `${conflict}Interrupted worktree creation retained at ${collision.record.path}; inspect its Git registration and choose an unused name before retrying.`,
      );
    }
    const suppliedName = params.name === undefined ? undefined : validateName(params.name);
    // Names belong to the repository across storage roots. Reuse and restore must
    // keep their recorded paths even when the new allocation volume is unavailable.
    const existing = suppliedName
      ? await findWorktreeByName(this.env, repository.fingerprint, suppliedName)
      : undefined;
    if (existing && params.profiles?.length) {
      throw new Error("Source profiles require a new worktree; choose an unused --name.");
    }
    // Name reuse only ever adopts the caller's own record. Without this guard a
    // caller-chosen name could bind a new owner to another session's or a
    // manual checkout and run inside it.
    if (
      existing &&
      (!existing.removedAt || existing.snapshotRef) &&
      !worktreeOwnerMatches(existing, params)
    ) {
      throw new Error(
        `worktree name is already in use by ${existing.ownerKind}${existing.ownerId ? ` ${existing.ownerId}` : ""}: ${suppliedName}; choose an unused name, or omit it to generate one.`,
      );
    }
    if (existing && existing.removedAt === undefined) {
      if (await worktreePathExists(existing.path)) {
        return {
          record: await rebindLiveWorktreeRepository(this.env, existing, allocation),
          materialized: false,
        };
      }
      await updateRegistryWorktree(
        this.env,
        existing.id,
        { removedAt: Date.now() },
        {
          workerAuthority: {
            ...allocation.workerAuthority,
            predicates: [
              ...(allocation.workerAuthority.predicates ?? []),
              { kind: "binding", record: existing },
            ],
          },
        },
      );
    }
    if (existing && existing.removedAt !== undefined && existing.snapshotRef) {
      const record = await this.restore({ ...allocation, id: existing.id });
      publication.record = record;
      return { record, materialized: true };
    }
    const destination = await prepareWorktreeDestination({
      env: this.env,
      configuredRoot: this.getConfig?.().worktreeRoot,
      repository,
      gitInventory: params.gitInventory,
      suppliedName,
      suggestedName: params.suggestedName ?? inferredName,
      worktreeId: publication.id,
    });
    await params.retainSources([destination.worktreePath]);
    const createdAt = Date.now();
    const pending: ManagedWorktreeRecord = {
      id: publication.id,
      name: destination.name,
      repoFingerprint: params.source?.repoFingerprint ?? repository.fingerprint,
      repoRoot: params.source?.repoRoot ?? repository.repoRoot,
      ...(params.source ? { source: params.source } : {}),
      path: destination.worktreePath,
      branch: destination.branch,
      baseRef: params.baseRef ?? "HEAD",
      ownerKind: params.ownerKind ?? "manual",
      ...(params.ownerId ? { ownerId: params.ownerId } : {}),
      createdAt,
      lastActiveAt: createdAt,
    };
    await this.capacity.withAllocation(
      { ...params, env: this.env, id: `branches:${repository.repoRoot}` },
      async (admission) => {
        const currentSlots = await readPendingWorktrees(this.env);
        const currentRecords = await readRegistryWorktrees(this.env, { liveOnly: true });
        const currentCollision =
          currentRecords.find(
            (record) =>
              (params.ownerId && worktreeOwnerMatches(record, params)) ||
              (record.repoFingerprint === repository.fingerprint &&
                record.name === destination.name),
          ) ??
          currentSlots.find(
            ({ record, state }) =>
              (state === "pending" && params.ownerId && worktreeOwnerMatches(record, params)) ||
              (record.repoFingerprint === repository.fingerprint &&
                record.name === destination.name),
          )?.record;
        if (currentCollision) {
          throw new WorktreePendingContentionError(currentCollision.id);
        }
        await this.capacity.admit(admission);
        publication.pending = pending;
        await reservePendingWorktree(this.env, pending, admission.workerAuthority);
      },
    );
    return () =>
      this.createReservedRepository(params, repository, destination, pending, publication);
  }

  private async createReservedRepository(
    params: RepositoryCreationParams,
    repository: ResolvedRepository,
    destination: Awaited<ReturnType<typeof prepareWorktreeDestination>>,
    pending: ManagedWorktreeRecord,
    publication: WorktreeCreationPublication,
  ): Promise<ManagedWorktreeCreationOutcome> {
    let prepared = false;
    try {
      const materialized = await withWorktreeSource(params, async (current) => {
        const created = await materializeRepositoryWorktree(
          { ...current, retainSources: params.retainSources, prepareBase: params.prepareBase },
          this.env,
          repository,
          destination,
          publication.id,
          () => this.getConfig?.().worktreeAcceleration !== false,
        );
        prepared = true;
        return created;
      });
      const provisionedPaths = await timeWorktreePreparationPhase("provision", () =>
        completeRepositoryWorktreeSetup(params, this.env, repository, materialized),
      );
      // Pending → live preserves the slot count; retained checkout custody owns publication.
      const result = await timeWorktreePreparationPhase("publication", () =>
        withWorktreeSource(params, async (current) => {
          current.signal?.throwIfAborted();
          current.commitGuard?.();
          await requireAllocationSpace(current, this.env, materialized.worktreePath, repository);
          current.commitGuard();
          const record = { ...pending, baseRef: materialized.recordBase };
          await insertRegistryWorktree(this.env, record, {
            pendingId: pending.id,
            provisionedPaths,
            workerAuthority: current.workerAuthority,
          });
          publication.pending = undefined;
          publication.record = { ...record };
          current.commitGuard();
          return { record, materialized: true };
        }),
      );
      if (materialized.warmPool) {
        try {
          requestWorktreeWarmPool(this.env, materialized.warmPool);
        } catch (error) {
          log.warn(`worktree warm refill unavailable: ${String(error)}`);
        }
      }
      return result;
    } catch (error) {
      const failures = [error];
      if (prepared && !publication.record && !hasWorktreeUnknownOutcome(error)) {
        try {
          const { worktreePath, branch } = destination;
          const cleanup = async (assertCheckoutCurrent?: () => void) => {
            const commitGuard = () => {
              params.rollbackGuard();
              assertCheckoutCurrent?.();
            };
            const published = await readRegistryWorktreeForMutation({
              env: this.env,
              id: pending.id,
              commitGuard,
            });
            if (published) {
              publication.record = published;
              return;
            }
            const failure = await removeFailedWorktree(
              repository.repoRoot,
              worktreePath,
              branch,
              commitGuard,
            );
            if (failure) {
              throw failure;
            }
          };
          await (params.withRollback ? params.withRollback(cleanup) : cleanup());
        } catch (cleanupError) {
          failures.push(
            new Error(`failed to clean up worktree creation: ${String(cleanupError)}`, {
              cause: cleanupError,
            }),
          );
        }
      }
      if (failures.length > 1) {
        throw new AggregateError(failures, failures.map(String).join("\n"), { cause: error });
      }
      throw error;
    }
  }

  async list(): Promise<ManagedWorktreeRecord[]> {
    return await withWorktreeRunEnd(this.env, async () =>
      reconcileListedWorktrees(this.env, await readRegistryWorktrees(this.env)),
    );
  }

  /** Returns persisted worktree facts without probing paths or mutating lifecycle state. */
  listRegistryRecords = (): Promise<ManagedWorktreeRecord[]> => readRegistryWorktrees(this.env);

  async findLiveByOwner(
    ownerKind: ManagedWorktreeOwnerKind,
    ownerId: string,
  ): Promise<ManagedWorktreeRecord | undefined> {
    return await readLiveRegistryWorktreeByOwner(
      captureWorktreeRunEndContext(this.env),
      ownerKind,
      ownerId,
    );
  }

  private async withRepositorySource<T>(
    repoRoot: string,
    run: (source: ManagedWorktreeSource, root: string) => Promise<T>,
    options: {
      cfg?: OpenClawConfig;
      signal?: AbortSignal;
      env?: NodeJS.ProcessEnv;
      sourceAdmission?: "existing-or-capture";
    } = {},
  ): Promise<T> {
    const env = options.env ?? this.env;
    const assertCurrent = () => options.signal?.throwIfAborted();
    assertCurrent();
    const requested = await resolveWorktreeSourceRequestRoot(env, repoRoot);
    const root = (await findGitRootAsync(requested)) ?? requested;
    const records = await readRegistryWorktrees(env);
    const selected =
      records.find((record) => record.removedAt === undefined && record.path === root) ??
      records.find((record) => record.repoRoot === root);
    if (selected) {
      return withWorktreeRunEnd(env, () =>
        withManagedWorktreeSource(
          {
            env,
            cfg: options.cfg ?? this.getConfig ?? getRuntimeConfig,
            record: selected,
            signal: options.signal,
          },
          async (record, commitGuard, signal) => {
            const current =
              record.path === root && record.removedAt === undefined
                ? await rebindLiveWorktreeRepository(env, record, { commitGuard, signal })
                : record;
            return run(current.source!, root);
          },
        ),
      );
    }
    const cfg = options.cfg ?? this.getConfig?.() ?? getRuntimeConfig();
    try {
      const source =
        (await findWorktreeSource(env, root)) ??
        (options.sourceAdmission === "existing-or-capture"
          ? undefined
          : await registerAuthorizedHostWorktreeSource({
              env,
              cfg,
              repoRoot: root,
              signal: options.signal,
              assertCurrent,
            }));
      if (source) {
        return await withOwnedWorktreeSource(
          { env, source, signal: options.signal },
          ({ source: current }) => run(current, root),
        );
      }
    } catch (error) {
      if (!(error instanceof WorktreeSourceCaptureRequiredError)) {
        throw error;
      }
    }
    const agentId = resolveDefaultAgentId(cfg);
    return withSessionWorktreeSource(
      {
        env,
        cfg,
        agentId,
        sessionKey: `agent:${agentId}:worktree-source`,
        repoRoot: root,
        sourceBoundary: path.parse(root).root,
        baseRef: "HEAD",
        signal: options.signal,
        assertCurrent,
      },
      ({ source: captured }) => run(captured, root),
    );
  }

  async resolveRepositoryIdentity(
    repoRoot: string,
    options: {
      cfg?: OpenClawConfig;
      signal?: AbortSignal;
      env?: NodeJS.ProcessEnv;
      sourceAdmission?: "existing-or-capture";
    } = {},
  ) {
    return this.withRepositorySource(
      repoRoot,
      async (source, root) => {
        if (source.ownership !== "captured") {
          return resolveRepositoryIdentity(root);
        }
        const current = await resolveRepositoryIdentity(source.storagePath);
        return {
          checkoutRoot: root,
          repoRoot: source.repoRoot,
          originUrl: current.originUrl,
          fingerprint: source.repoFingerprint,
        };
      },
      options,
    );
  }

  private repositoryReadContext() {
    const cfg = this.getConfig?.() ?? getRuntimeConfig();
    const context = captureWorktreeRunEndContext(this.env);
    const env = { ...this.env, ...context.environment };
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          context.admission.coordinationKey,
          cfg,
          Object.entries(env)
            .filter(([name]) =>
              /^(GIT_|OPENCLAW_(?:STATE_DIR|CONFIG_PATH|PROFILE)$|HOME$|XDG_CONFIG_HOME$|PATH$|SUDO_UID$|DOCKER_HOST$|CONTAINER_HOST$)/iu.test(
                name,
              ),
            )
            .toSorted(([left], [right]) => left.localeCompare(right)),
        ]),
      )
      .digest("hex");
    return { cfg, context, env, key };
  }

  async resolveRepositoryIdentities(roots: string[]) {
    const { cfg, context, env, key } = this.repositoryReadContext();
    return runGitReadOperation(
      { type: "repository.identities", input: { roots } },
      {
        repositoryIdentityOwner: {
          key,
          read: async (selected, signal) => {
            context.admission.assertCurrent();
            const { results } = await runTasksWithConcurrency({
              tasks: selected.map((root) => async () => {
                try {
                  return await this.resolveRepositoryIdentity(root, {
                    cfg,
                    signal,
                    env,
                    sourceAdmission: "existing-or-capture",
                  });
                } catch {
                  signal.throwIfAborted();
                  return undefined;
                }
              }),
              limit: 4,
              errorMode: "stop",
            });
            signal.throwIfAborted();
            context.admission.assertCurrent();
            return results;
          },
        },
      },
    );
  }

  /**
   * Lists selectable base refs for a repository without touching the network.
   * Base-ref pickers must stay snappy; resolveWorktreeBase() still fetches on create
   * when no explicit ref is chosen.
   */
  async listRepositoryBranches(
    repoRoot: string,
    options: { includeRepositoryStatus?: boolean } & Pick<
      GitReadOptions,
      "snapshot" | "signal" | "onRefresh"
    > = {},
  ): Promise<ManagedWorktreeBranchesResult> {
    const { cfg, context, env, key } = this.repositoryReadContext();
    return runGitReadOperation(
      {
        type: "repository.branches",
        input: { repoRoot, includeRepositoryStatus: options.includeRepositoryStatus },
      },
      {
        ...options,
        repositoryBranchOwner: {
          key,
          read: async (input, signal) => {
            context.admission.assertCurrent();
            const root = await resolveWorktreeSourceRequestRoot(env, input.repoRoot).catch(
              (error: unknown) => {
                if (hasErrnoCode(error, "ENOENT")) {
                  return undefined;
                }
                throw error;
              },
            );
            const unavailable = (repositoryStatus: "not_git" | "unavailable") => ({
              branches: [],
              ...(input.includeRepositoryStatus ? { repositoryStatus } : {}),
            });
            if (!root) {
              if (!input.includeRepositoryStatus) {
                throw new Error(`repository does not exist: ${input.repoRoot}`);
              }
              return unavailable("unavailable");
            }
            if (!(await findGitRootAsync(root)) && !(await findWorktreeSource(env, root))) {
              if (!input.includeRepositoryStatus) {
                throw new WorktreeRepositoryError(`not a git checkout: ${input.repoRoot}`);
              }
              return unavailable("not_git");
            }
            const result = await this.withRepositorySource(
              input.repoRoot,
              (source, selectedRoot) =>
                withOwnedWorktreeSource(
                  { env, source, signal },
                  async ({ source: current, guard }) => {
                    if (
                      current.ownership === "captured" &&
                      current.originPath !== current.storagePath &&
                      (selectedRoot === current.originPath ||
                        (await findGitRootAsync(selectedRoot)) === current.originPath)
                    ) {
                      return {
                        ...(await readRawWorktreeSourceBranches({
                          env,
                          cfg,
                          source: current,
                          includeRepositoryStatus: input.includeRepositoryStatus,
                          signal: guard.signal,
                          assertCurrent: guard.commitGuard,
                        })),
                        refreshAfterMs: 5_000,
                      };
                    }
                    return runGitWorkerOperation(
                      {
                        type: "repository.branches",
                        input: {
                          ...input,
                          repoRoot: selectedRoot,
                        },
                      },
                      { signal: guard.signal },
                    );
                  },
                ),
              { cfg, env, signal, sourceAdmission: "existing-or-capture" },
            ).catch((error: unknown) => {
              if (!input.includeRepositoryStatus) {
                throw error;
              }
              signal?.throwIfAborted();
              return unavailable(
                error instanceof WorktreeRepositoryError && error.reason === "unborn"
                  ? "not_git"
                  : "unavailable",
              );
            });
            context.admission.assertCurrent();
            return result;
          },
        },
      },
    );
  }

  async acquire(id: string, guard: WorktreeMutationGuard = {}): Promise<ManagedWorktreeRecord> {
    return withWorktreeRunEnd(this.env, () =>
      withManagedWorktreeRecord(
        { ...guard, env: this.env, cfg: this.getConfig ?? getRuntimeConfig, id },
        (_record, commitGuard, signal) =>
          acquireManagedWorktree(this.env, id, { ...guard, commitGuard, signal }),
      ),
    );
  }

  async release(id: string, guard: WorktreeMutationGuard = {}): Promise<void> {
    return withWorktreeRunEnd(this.env, () =>
      withManagedWorktreeRecord(
        { ...guard, env: this.env, cfg: this.getConfig ?? getRuntimeConfig, id },
        (record, commitGuard, signal) =>
          this.releaseAdmitted(record, { ...guard, commitGuard, signal }),
      ),
    );
  }

  private async releaseAdmitted(
    record: ManagedWorktreeRecord | undefined,
    guard: WorktreeMutationGuard,
  ): Promise<void> {
    if (!record || record.removedAt !== undefined || !(await worktreePathExists(record.path))) {
      return;
    }
    const state = await lockState(record);
    if (state.kind === "foreign" || (state.kind === "live" && state.pid !== process.pid)) {
      return;
    }
    if (state.kind !== "none") {
      guard.signal?.throwIfAborted();
      guard.commitGuard?.();
      await unlockWorktree(record, { signal: guard.signal, beforeRun: guard.commitGuard });
    }
  }

  async remove(input: RemoveWorktreeParams): Promise<RemoveManagedWorktreeResult> {
    return withWorktreeRunEnd(this.env, () =>
      withManagedWorktreeRecord(
        { ...input, env: this.env, cfg: this.getConfig ?? getRuntimeConfig },
        (_record, commitGuard, signal) => this.removeAdmitted({ ...input, commitGuard, signal }),
      ),
    );
  }

  private async removeAdmitted(input: RemoveWorktreeParams): Promise<RemoveManagedWorktreeResult> {
    return withWorktreeRunEnd(this.env, async () => {
      let params = input;
      if (params.exactState) {
        if (params.allowSnapshotLoss || params.requireLossless) {
          throw new Error(
            "Exact-state retirement cannot permit snapshot loss or select clean-only removal",
          );
        }
        params = { ...params, exactState: exactStateRetirementSchema.parse(params.exactState) };
      }
      let removalError: unknown;
      let deferral: WorktreeRemovalDeferral | undefined;
      const timing = startGitOperationTiming("worktree-removal", log, () => ({
        id: params.id,
        deferred: deferral ?? false,
      }));
      let outcome: "returned" | "threw" = "threw";
      try {
        const record = requireActiveWorktreeRecord(
          params.id,
          await readRegistryWorktreeForMutation({ ...params, env: this.env }),
        );
        if (record.cleanup?.state === "preserved" && !params.retryPreserved) {
          outcome = "returned";
          return { removed: false, preserved: record.cleanup };
        }
        // A session mutation must not wait on a remover that needs its final publication fence.
        assertWorktreeRemovalAvailable(this.env, record.id, params.claimToken);
        if (params.withOwnerMutation && !params.claimToken) {
          // Publish custody before taking the checkout lease: a session delete/restore
          // must reject this claim instead of holding the lifecycle while awaiting us.
          params = { ...params, claimToken: await claimManagedRemoval(this.env, record, params) };
        }
        const result = await withWorktreeMutationLease(
          { ...params, id: record.id, env: this.env },
          async (guard) => {
            timing?.markPhase();
            try {
              return await removeManagedWorktreeWithAllocation(
                { ...params, ...guard },
                {
                  env: this.env,
                  getConfig: this.getConfig ?? getRuntimeConfig,
                  snapshotRetentionMs: SNAPSHOT_RETENTION_MS,
                },
                timing,
                (value) => {
                  deferral = value;
                },
              );
            } finally {
              timing?.markRemovalStage();
              timing?.markPhase();
            }
          },
        );
        outcome = "returned";
        return result;
      } catch (error) {
        removalError = error;
        if (params.withOwnerMutation && params.claimToken && !hasWorktreeUnknownOutcome(error)) {
          await abortWorktreeRemoval(this.env, params.id, params.claimToken);
        }
        throw error;
      } finally {
        timing?.finish(outcome, removalError);
      }
    });
  }

  async recoverRemoval(params: { id: string; snapshot: string } & WorktreeMutationGuard) {
    return withWorktreeRunEnd(this.env, async () => {
      const { recoverManagedWorktreeRemoval } = await import("./removal-recovery.js");
      return withManagedWorktreeRecord(
        { ...params, env: this.env, cfg: this.getConfig ?? getRuntimeConfig },
        (_record, commitGuard, signal) =>
          recoverManagedWorktreeRemoval({ ...params, commitGuard, signal }, { env: this.env }),
      );
    });
  }

  async retireSnapshot(params: RetireManagedWorktreeSnapshotParams) {
    return withWorktreeRunEnd(this.env, () =>
      withManagedWorktreeRecord(
        { ...params, env: this.env, cfg: this.getConfig ?? getRuntimeConfig },
        (_record, commitGuard, signal) =>
          retireManagedWorktreeSnapshotById({ ...params, commitGuard, signal }, this.env),
      ),
    );
  }

  async restore(
    params: WorktreeRestoreRequest & WorktreeMutationGuard,
  ): Promise<ManagedWorktreeRecord> {
    return withWorktreeRunEnd(this.env, () =>
      withManagedWorktreeRecord(
        { ...params, env: this.env, cfg: this.getConfig ?? getRuntimeConfig },
        (_record, commitGuard, signal) => this.restoreAdmitted({ ...params, commitGuard, signal }),
      ),
    );
  }

  private async restoreAdmitted(
    params: WorktreeRestoreRequest & WorktreeMutationGuard,
  ): Promise<ManagedWorktreeRecord> {
    return await withWorktreeRunEnd(this.env, async () => {
      return await withWorktreeMutationLease({ ...params, env: this.env }, async (guard) => {
        return await restoreManagedWorktreeSnapshot(
          { ...params, ...guard },
          {
            env: this.env,
            getConfig: this.getConfig,
            admitCapacity: (reserve) =>
              this.capacity.withAllocation(
                { ...params, ...guard, env: this.env },
                async (allocation) => {
                  await this.capacity.admit(allocation);
                  await reserve(allocation);
                },
              ),
          },
        );
      });
    });
  }

  async removeIfLossless(
    id: string,
    guard: WorktreeMutationGuard & Pick<RemoveWorktreeParams, "onRemovalRecorded"> = {},
  ): Promise<boolean> {
    return withWorktreeRunEnd(this.env, () =>
      withManagedWorktreeRecord(
        { ...guard, env: this.env, cfg: this.getConfig ?? getRuntimeConfig, id },
        (_record, commitGuard, signal) =>
          this.removeIfLosslessAdmitted(id, { ...guard, commitGuard, signal }),
      ),
    );
  }

  private async removeIfLosslessAdmitted(
    id: string,
    guard: WorktreeMutationGuard & Pick<RemoveWorktreeParams, "onRemovalRecorded">,
  ): Promise<boolean> {
    return withWorktreeRunEnd(this.env, async () => {
      guard.signal?.throwIfAborted();
      guard.commitGuard?.();
      return await removeWorktreeIfLossless({
        ...guard,
        record: requireActiveWorktreeRecord(
          id,
          await readRegistryWorktreeForMutation({ ...guard, env: this.env, id }),
        ),
        env: this.env,
        getConfig: this.getConfig ?? getRuntimeConfig,
        prepareRecord: (record) => rebindLiveWorktreeRepository(this.env, record, guard),
        remove: async (params) => {
          await this.release(id, guard);
          return await this.remove({
            ...guard,
            ...params,
            reason: "run-end",
            requireLossless: true,
            runEndCleanup: { outcome: "removed-lossless", at: Date.now() },
          });
        },
      });
    });
  }

  async removeIfLosslessByPath(
    worktreePath: string,
    owner: Pick<CreateManagedWorktreeParams, "ownerKind" | "ownerId">,
    guard: WorktreeMutationGuard = {},
  ): Promise<boolean> {
    const record = await readLiveRegistryWorktreeByPath(
      captureWorktreeRunEndContext(this.env),
      worktreePath,
    );
    if (!record || !worktreeOwnerMatches(record, owner)) {
      return false;
    }
    return await this.removeIfLossless(record.id, guard);
  }

  async releaseByPath(worktreePath: string, guard: WorktreeMutationGuard = {}): Promise<void> {
    const record = await readLiveRegistryWorktreeByPath(
      captureWorktreeRunEndContext(this.env),
      worktreePath,
    );
    if (record) {
      await this.release(record.id, guard);
    }
  }

  async gc(params: ManagedWorktreeGcParams = {}): Promise<ManagedWorktreeGcResult> {
    return withWorktreeRunEnd(this.env, async () => {
      const assertCurrent = () => {
        params.signal?.throwIfAborted();
        params.commitGuard?.();
      };
      assertCurrent();
      const now = Date.now();
      const prefilter = createWorktreeGcPrefilter();
      const progress = new WorktreeGcProgress();
      for (const error of await retryWorktreeCapacityReleases(this.env)) {
        progress.error("limits", error);
      }
      assertCurrent();
      if (params.retryDeferred) {
        // Repair before cleanup can defer the repository for those same missing objects.
        await this.maintainGit({ ...params, progress });
        assertCurrent();
        this.orphanCleanupFailures.clear();
      }
      const { records, leases } = await readWorktreeCleanupState(this.env);
      const classification = { ...params, ...(await params.prepareOwners?.(records)) };
      assertCurrent();
      const liveIds = new Set(
        records.filter((record) => record.removedAt === undefined).map((record) => record.id),
      );
      for (const id of this.cleanupDeferrals.keys()) {
        if (!liveIds.has(id)) {
          this.cleanupDeferrals.delete(id);
        }
      }
      const liveLeaseScopes = new Set(leases.liveScopes);
      const hasLiveLease = (id: string) => liveLeaseScopes.has(worktreeRunLeaseScope(id));
      const protect = (record: ManagedWorktreeRecord) =>
        autoRemovalProtectionReason(
          record,
          prefilter,
          hasLiveLease,
          {
            env: this.env,
            getConfig: this.getConfig ?? getRuntimeConfig,
            signal: params.signal,
            beforeRun: assertCurrent,
            deferrals: this.cleanupDeferrals,
            now,
          },
          classification,
        );
      const { collect } = createWorktreeGcRemoval({
        env: this.env,
        records,
        now,
        progress,
        policy: params,
        expiresBefore: now - IDLE_GC_MS,
        ownerCensus: classification,
        signal: params.signal,
        assertCurrent,
        remove: (input) => this.remove({ ...input, retryPreserved: params.retryDeferred }),
      });
      await this.capacity.cleanup({
        records,
        hasLiveLease,
        progress,
        guard: params,
        checkpoint: () => params.checkpoint?.(progress.result) ?? Promise.resolve(),
      });
      await collect(protect, () => params.checkpoint?.(progress.result));
      try {
        if (await hasTemplatesAsync(this.env)) {
          await collectWorktreeTemplates(
            this.env,
            now - IDLE_GC_MS,
            {
              signal: params.signal,
              commitGuard: assertCurrent,
              beforeRemoval: params.beforeTemplateRemoval,
            },
            (error, id) => progress.error("templates", error, id),
          );
        }
      } catch (error) {
        assertCurrent();
        progress.error("templates", error);
        log.warn(`worktree template cleanup deferred: ${String(error)}`);
      }
      const { orphansDeleted, snapshotsPruned } = await collectRetiredWorktreeArtifacts({
        env: this.env,
        getConfig: this.getConfig,
        records,
        expiresBefore: now - SNAPSHOT_RETENTION_MS,
        retryDeferred: params.retryDeferred,
        beforeOrphanRemoval: params.beforeOrphanRemoval,
        progress,
        orphanFailures: this.orphanCleanupFailures,
        guard: params,
      });
      try {
        await reapWorktreeRunLeases(this.env, leases.staleScopes, assertCurrent);
      } catch (error) {
        progress.error("idle", error);
      }
      progress.result.orphansDeleted = orphansDeleted;
      progress.result.snapshotsPruned = snapshotsPruned;
      assertCurrent();
      if (!params.retryDeferred) {
        // Cleanup has released allocation ownership and retired its refs before maintenance.
        await this.maintainGit({ ...params, progress });
      }
      assertCurrent();
      return progress.result;
    });
  }
}

export const managedWorktrees = new ManagedWorktreeService({ getConfig: getRuntimeConfig });

export type {
  CreateManagedWorktreeParams,
  ManagedWorktreeGcResult,
  ManagedWorktreeRecord,
  RemoveManagedWorktreeResult,
} from "./types.js";
