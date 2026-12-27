import { getRuntimeConfig, type OpenClawConfig } from "../../config/config.js";
import { startGitOperationTiming } from "../../infra/git-operation-timing.js";
import { runGitReadOperation } from "../../infra/git-read-cache.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { acquireManagedWorktree } from "./activity.js";
import { withWorktreeMutationLease, type WorktreeAllocationGuard } from "./allocation.js";
import { withWorktreeBasePreparation } from "./base-ref.js";
import { createWorktreeCapacityOwner } from "./capacity-owner.js";
import {
  estimateWorktreeGitBytes,
  requireAllocationSpace,
  retryWorktreeCapacityReleases,
} from "./capacity.js";
import { isSandboxWritableWorktreeSource } from "./checkout-policy.js";
import { ensureEmptyWorktreeSource, removeUnusedEmptyWorktreeSource } from "./empty-source.js";
import {
  hasWorktreeUnknownOutcome,
  WorktreePendingContentionError,
  WorktreeRemovalLockError,
} from "./errors.js";
import { collectRetiredWorktreeArtifacts, type WorktreeOrphanCleanup } from "./gc-artifacts.js";
import { WorktreeGcProgress } from "./gc-progress.js";
import { autoRemovalProtectionReason, type WorktreeCleanupDeferrals } from "./gc-protection.js";
import {
  createWorktreeGcRemoval,
  removeWorktreeIfLossless,
  type ManagedWorktreeGcParams,
  type WorktreeLosslessRemovalOptions,
} from "./gc-removal.js";
import { createWorktreeGcPrefilter, lockState, unlockWorktree } from "./git-lock.js";
import { createWorktreeGitMaintenance } from "./git-maintenance.js";
import { worktreePathExists } from "./git.js";
import { validateName } from "./name.js";
import {
  admitWorktreeCreation,
  isCliNativeWorktreeOwner,
  withManagedWorktreeOwnerGit,
  worktreeOwnerMatches,
} from "./owner.js";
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
import { readRetiredCheckoutBacklog } from "./removal-git.js";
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
  advanceManagedTemplate,
  completeRepositoryWorktreeSetup,
  materializeRepositoryWorktree,
} from "./repository-setup.js";
import { IDLE_GC_MS } from "./retention.js";
import {
  captureWorktreeRunEndContext,
  withWorktreeRunEnd,
  onManagedTemplateUsed,
  recordManagedTemplateUse,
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
import { resolveManagedWorktreeRoot } from "./storage-root.js";
import {
  collectRetiredWorktreeTemplates,
  collectWorktreeTemplates,
  type RetiredWorktreeTemplateCursor,
} from "./template-cache.js";
import { hasTemplatesAsync } from "./template-registry-async.js";
import type { ManagedTemplateRequest } from "./template-registry.js";
import type {
  CreateEmptyManagedWorktreeParams,
  CreateManagedWorktreeParams,
  ManagedWorktreeBranchesResult,
  ManagedWorktreeCreationOutcome,
  ManagedWorktreeGcResult,
  ManagedWorktreeOwnerKind,
  ManagedWorktreeRecord,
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

export const SNAPSHOT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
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

async function runTemplateCleanup(
  {
    progress,
    checkpoint,
    assertCurrent,
    retired,
  }: {
    progress: WorktreeGcProgress;
    checkpoint: ManagedWorktreeGcParams["checkpoint"];
    assertCurrent: () => void;
    retired?: boolean;
  },
  collect: (onError: (error: unknown, id: string) => Promise<void>) => Promise<void>,
): Promise<void> {
  let checkpointing = false;
  try {
    await collect(async (error, id) => {
      progress.error("templates", error, id);
      checkpointing = true;
      await checkpoint?.(progress.result);
      assertCurrent();
      checkpointing = false;
    });
  } catch (error) {
    // A failed checkpoint belongs to the job, not to the removal that just finished.
    if (checkpointing) {
      throw error;
    }
    assertCurrent();
    progress.error("templates", error);
    log.warn(`${retired ? "retired " : ""}worktree template cleanup deferred: ${String(error)}`);
  }
}

export class ManagedWorktreeService {
  private readonly envOverride: NodeJS.ProcessEnv | undefined;
  private readonly getConfig: ServiceOptions["getConfig"];
  private readonly capacity: ReturnType<typeof createWorktreeCapacityOwner>;
  private readonly cleanupDeferrals: WorktreeCleanupDeferrals = new Map();
  private readonly orphanCleanup: WorktreeOrphanCleanup = { failures: new Map() };
  private readonly retiredTemplateCursor: RetiredWorktreeTemplateCursor = {};
  private artifactSweeps = 0;
  readonly maintainGit: ReturnType<typeof createWorktreeGitMaintenance>;

  constructor(options: ServiceOptions = {}) {
    this.envOverride = options.env;
    this.getConfig = options.getConfig;
    this.maintainGit = createWorktreeGitMaintenance(this.envOverride, () =>
      (this.getConfig ?? getRuntimeConfig)(),
    );
    this.capacity = createWorktreeCapacityOwner({
      env: this.envOverride,
      getConfig: this.getConfig,
    });
  }

  private get env(): NodeJS.ProcessEnv {
    return this.envOverride ?? process.env;
  }

  onTemplateUsed(listener: (repoRoot: string) => void): () => void {
    return onManagedTemplateUsed(this.env, listener);
  }

  async prewarm(
    request: ManagedTemplateRequest & { targetCommit: string },
    params: WorktreeMutationGuard,
  ): Promise<boolean> {
    const config = this.getConfig?.();
    if (
      config?.worktreeAcceleration === false ||
      (await isSandboxWritableWorktreeSource(
        request.template,
        config ?? getRuntimeConfig(),
        this.env,
      ))
    ) {
      return false;
    }
    return await withWorktreeRunEnd(this.env, () =>
      withWorktreeMutationLease(
        { ...params, env: this.env, id: `prewarm:${request.template.cacheKey}` },
        (guard) =>
          withWorktreeSources(this.env, async (retainRepository) => {
            const repository = await resolveRegisteredRepository(request.template.repoRoot);
            if (repository.commonDir !== request.template.commonDir) {
              return false;
            }
            await retainRepository({ ...guard, repository });
            const commit = request.targetCommit;
            const bytes = await estimateWorktreeGitBytes(repository.repoRoot, commit, {
              signal: guard.signal,
              assertCurrent: guard.commitGuard,
              preparationKey: commit,
              idleIoPriority: guard.idleIoPriority,
            });
            await advanceManagedTemplate(this.env, request, guard, (cloneBytes) =>
              requireAllocationSpace(
                guard,
                this.env,
                request.template.worktreeRoot,
                repository,
                cloneBytes ?? 2 * bytes,
              ),
            );
            return true;
          }),
      ),
    );
  }

  async create(params: CreateManagedWorktreeParams): Promise<ManagedWorktreeRecord> {
    return (await this.createWithOutcome(params)).record;
  }

  async createWithOutcome(
    params: CreateManagedWorktreeParams,
  ): Promise<ManagedWorktreeCreationOutcome & { sourceRoot: string }> {
    return withManagedWorktreeOwnerGit(params, () =>
      withWorktreePreparationTiming("managed", () =>
        withWorktreeRunEnd(this.env, async () => {
          const repository = await prepareWorktreeRepository(params, this.env);
          const outcome = await withWorktreeBasePreparation(repository, async (prepareBase) =>
            createWithWorktreeAllocation(
              { ...params, env: this.env },
              async (guard, publication) =>
                await withWorktreeSources(this.env, async (retainRepository) => {
                  const retainSources = await retainRepository({ ...params, ...guard, repository });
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
                      this.reserveForRepository(
                        owned,
                        current,
                        repository,
                        name,
                        publication,
                        slots,
                      ),
                  );
                  return typeof creation === "function" ? await creation() : creation;
                }),
              (record) => this.rollbackPreparation(record, params.withRollback),
            ),
          );
          return { ...outcome, sourceRoot: repository.sourceRoot };
        }),
      ),
    );
  }

  async createEmpty(params: CreateEmptyManagedWorktreeParams): Promise<ManagedWorktreeRecord> {
    return (await this.createEmptyWithOutcome(params)).record;
  }

  async createEmptyWithOutcome(
    params: CreateEmptyManagedWorktreeParams,
  ): Promise<ManagedWorktreeCreationOutcome> {
    return withWorktreePreparationTiming("managed", () =>
      withWorktreeRunEnd(this.env, async () => {
        let sourceRoot: string | undefined;
        try {
          return await withWorktreeMutationLease(
            { ...params, env: this.env, id: `empty-source:${params.ownerId}` },
            (source) =>
              createWithWorktreeAllocation(
                { ...params, ...source, env: this.env },
                async (guard, publication) =>
                  withWorktreeSources(this.env, async (retainRepository) => {
                    const repoRoot = await ensureEmptyWorktreeSource({
                      env: this.env,
                      ownerId: params.ownerId,
                      signal: guard.signal,
                      commitGuard: guard.commitGuard,
                    });
                    sourceRoot = repoRoot;
                    const repository = await resolveRepository(repoRoot);
                    const gitInventory = await readWorktreeGitInventory(repoRoot, params.name);
                    const prepared = {
                      ...params,
                      ...guard,
                      repoRoot,
                      baseRef: "main",
                      runSetupScript: false,
                      gitInventory,
                    };
                    const retainSources = await retainRepository({ ...prepared, repository });
                    const creation = await reserveOwnedWorktree(
                      { ...prepared, retainSources },
                      repository,
                      this.env,
                      (current, name, slots) =>
                        this.reserveForRepository(
                          { ...prepared, retainSources },
                          current,
                          repository,
                          name,
                          publication,
                          slots,
                        ),
                    );
                    return typeof creation === "function" ? await creation() : creation;
                  }),
                (record) => this.rollbackPreparation(record, params.withRollback),
              ),
          );
        } catch (error) {
          if (sourceRoot) {
            const repoRoot = sourceRoot;
            try {
              await removeUnusedEmptyWorktreeSource({
                env: this.env,
                record: { repoRoot, ownerKind: "session", ownerId: params.ownerId },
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
      }),
    );
  }

  async rollbackPreparation(
    prepared: ManagedWorktreeRecord,
    withRollback?: CreateManagedWorktreeParams["withRollback"],
  ): Promise<void> {
    return withWorktreeRunEnd(this.env, async () => {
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
          await removeManagedWorktreeWithAllocation(
            {
              id: prepared.id,
              reason: "session-create-failed",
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
      const conflict = (await params.gitInventory.hasBranch(
        `refs/heads/${collision.record.branch}`,
      ))
        ? `branch already exists: ${collision.record.branch}. `
        : "";
      throw new Error(
        `${conflict}Interrupted worktree creation retained at ${collision.record.path}; inspect its Git registration and choose an unused name before retrying.`,
      );
    }
    const suppliedName = params.name === undefined ? undefined : validateName(params.name);
    const existing = suppliedName
      ? await findWorktreeByName(this.env, repository.fingerprint, suppliedName)
      : undefined;
    if (existing && params.profiles?.length) {
      throw new Error("Source profiles require a new worktree; choose an unused --name.");
    }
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
        const record = await rebindLiveWorktreeRepository(this.env, existing, {
          ...allocation,
          admitCreation: params.admitCreation,
        });
        return {
          record,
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
      await admitWorktreeCreation(params, existing);
      const record = await this.restore({ ...allocation, id: existing.id });
      publication.record = record;
      return { record, materialized: true };
    }
    const destination = await prepareWorktreeDestination({
      env: this.env,
      configuredRoot: this.getConfig?.().worktreeRoot,
      repository,
      gitInventory: params.gitInventory,
      pendingSlots: slots,
      suppliedName,
      suggestedName: params.suggestedName ?? inferredName,
      worktreeId: publication.id,
    });
    await params.retainSources([destination.worktreePath]);
    const createdAt = Date.now();
    const pending: ManagedWorktreeRecord = {
      id: publication.id,
      name: destination.name,
      repoFingerprint: repository.fingerprint,
      repoRoot: repository.repoRoot,
      path: destination.worktreePath,
      branch: destination.branch,
      baseRef: params.baseRef ?? "HEAD",
      ownerKind: params.ownerKind ?? "manual",
      ...(params.ownerId ? { ownerId: params.ownerId } : {}),
      createdAt,
      lastActiveAt: createdAt,
    };
    await admitWorktreeCreation(params, pending);
    return () =>
      this.createRepositoryWorktree(params, repository, destination, pending, publication);
  }

  private async reserveRepositorySlot(
    params: WorktreeAllocationGuard,
    pending: ManagedWorktreeRecord,
    publication: WorktreeCreationPublication,
  ): Promise<void> {
    await this.capacity.withAllocation(
      { ...params, env: this.env, id: `branches:${pending.repoRoot}` },
      async (admission) => {
        const currentSlots = await readPendingWorktrees(this.env);
        const currentRecords = await readRegistryWorktrees(this.env, {
          liveOnly: true,
          reservationCandidatesFor: pending,
        });
        const currentCollision =
          currentRecords.find(
            (record) =>
              (pending.ownerId && worktreeOwnerMatches(record, pending)) ||
              (record.repoFingerprint === pending.repoFingerprint && record.name === pending.name),
          ) ??
          currentSlots.find(
            ({ record, state }) =>
              (state === "pending" && pending.ownerId && worktreeOwnerMatches(record, pending)) ||
              (record.repoFingerprint === pending.repoFingerprint && record.name === pending.name),
          )?.record;
        if (currentCollision) {
          throw new WorktreePendingContentionError(currentCollision.id);
        }
        await this.capacity.admit(admission);
        publication.pending = pending;
        await reservePendingWorktree(this.env, pending, admission.workerAuthority);
      },
    );
  }

  private async createRepositoryWorktree(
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
          () => this.reserveRepositorySlot(current, pending, publication),
          () => (this.getConfig ?? getRuntimeConfig)(),
        );
        prepared = true;
        return created;
      });
      const provisionedPaths = await timeWorktreePreparationPhase("provision", () =>
        completeRepositoryWorktreeSetup(params, this.env, repository, materialized),
      );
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
      if (materialized.recipe && !isCliNativeWorktreeOwner(params)) {
        try {
          recordManagedTemplateUse(this.env, materialized.recipe);
        } catch (error) {
          log.warn(`worktree template refresh unavailable: ${String(error)}`);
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

  async resolveRepositoryIdentity(repoRoot: string) {
    return await resolveRepositoryIdentity(repoRoot);
  }

  async resolveRepositoryIdentities(roots: string[]) {
    return await runGitReadOperation({ type: "repository.identities", input: { roots } });
  }

  async listRepositoryBranches(
    repoRoot: string,
    options: { includeRepositoryStatus?: boolean } = {},
  ): Promise<ManagedWorktreeBranchesResult> {
    return await runGitReadOperation({
      type: "repository.branches",
      input: { repoRoot, ...options },
    });
  }

  async acquire(id: string, guard: WorktreeMutationGuard = {}): Promise<ManagedWorktreeRecord> {
    return await acquireManagedWorktree(this.env, id, guard);
  }

  async release(id: string, guard: WorktreeMutationGuard = {}): Promise<void> {
    const record = await readRegistryWorktreeForMutation({ ...guard, env: this.env, id });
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
        assertWorktreeRemovalAvailable(this.env, record.id, params.claimToken);
        if (params.withOwnerMutation && !params.claimToken) {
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
                  callerSignal: params.signal,
                },
                timing,
                (value) => {
                  deferral = value;
                },
              );
            } catch (error) {
              timing?.markRemovalFailure(error, params.signal, guard.signal);
              throw error;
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
      return await recoverManagedWorktreeRemoval(params, { env: this.env });
    });
  }

  async retireSnapshot(params: RetireManagedWorktreeSnapshotParams) {
    return withWorktreeRunEnd(this.env, () => retireManagedWorktreeSnapshotById(params, this.env));
  }

  async restore(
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
    guard: WorktreeLosslessRemovalOptions &
      Pick<RemoveWorktreeParams, "onRemovalRecorded" | "admitRepositoryBinding"> = {},
  ): Promise<boolean> {
    return withWorktreeRunEnd(this.env, async () => {
      guard.signal?.throwIfAborted();
      guard.commitGuard?.();
      const record = requireActiveWorktreeRecord(
        id,
        await readRegistryWorktreeForMutation({ ...guard, env: this.env, id }),
      );
      const admitRepositoryBinding = guard.ownerCleanup
        ? async (target: ManagedWorktreeRecord) => {
            if (target.repoRoot !== record.repoRoot) {
              throw new WorktreeRemovalLockError("busy", "session repository binding changed");
            }
            await guard.admitRepositoryBinding?.(target);
          }
        : guard.admitRepositoryBinding;
      return await removeWorktreeIfLossless({
        ...guard,
        record,
        env: this.env,
        getConfig: this.getConfig ?? getRuntimeConfig,
        prepareRecord: (current, commitGuard) =>
          rebindLiveWorktreeRepository(this.env, current, {
            ...guard,
            commitGuard,
            admitRepositoryBinding,
          }),
        remove: async (params) => {
          await this.release(id, { ...guard, commitGuard: params.commitGuard });
          return await this.remove({
            ...guard,
            ...params,
            admitRepositoryBinding,
            reason: "run-end",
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

  async collectArtifacts(
    params: Pick<ManagedWorktreeGcParams, "admitOrphanRemoval" | "signal" | "commitGuard"> &
      Pick<ServiceOptions, "getConfig">,
  ): Promise<ManagedWorktreeGcResult> {
    return withWorktreeRunEnd(this.env, async () => {
      const progress = new WorktreeGcProgress();
      const records = await readRegistryWorktrees(this.env);
      await this.collectArtifactsInto(
        { ...params, automatic: true },
        records,
        progress,
        Date.now(),
      );
      return progress.result;
    });
  }

  private async collectArtifactsInto(
    params: ManagedWorktreeGcParams & Pick<ServiceOptions, "getConfig">,
    records: readonly ManagedWorktreeRecord[],
    progress: WorktreeGcProgress,
    now: number,
  ): Promise<void> {
    const commitGuard = () => {
      params.signal?.throwIfAborted();
      params.commitGuard?.();
    };
    const phase = params.admitOrphanRemoval ? this.artifactSweeps++ % 4 : 0;
    const templatesFirst = phase === 0 || phase === 2;
    const collectTemplates = () =>
      runTemplateCleanup(
        { progress, checkpoint: params.checkpoint, assertCurrent: commitGuard, retired: true },
        (onError) =>
          collectRetiredWorktreeTemplates(
            this.env,
            {
              signal: params.signal,
              commitGuard,
              admitRemoval: params.admitOrphanRemoval,
              beforeRemoval: params.beforeOrphanRemoval,
              cursor: this.retiredTemplateCursor,
              presentFirst: phase === 2,
            },
            onError,
          ),
      );
    if (templatesFirst) {
      await collectTemplates();
    }
    const result = await collectRetiredWorktreeArtifacts({
      env: this.env,
      getConfig: params.getConfig ?? this.getConfig,
      records,
      expiresBefore: now - SNAPSHOT_RETENTION_MS,
      retryDeferred: params.retryDeferred,
      beforeOrphanRemoval: params.beforeOrphanRemoval,
      admitOrphanRemoval: params.admitOrphanRemoval,
      progress,
      orphanCleanup: this.orphanCleanup,
      reserveForSnapshots: phase === 3 && this.orphanCleanup.nextSnapshotId !== undefined,
      guard: params,
      beforeRemoval: params.beforeArtifactRemoval,
      automatic: params.automatic,
    });
    Object.assign(progress.result, result);
    if (!templatesFirst) {
      await collectTemplates();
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
      const backlog = await readRetiredCheckoutBacklog(
        resolveManagedWorktreeRoot(this.env),
        this.getConfig?.().worktreeRoot,
        params.signal,
      );
      assertCurrent();
      if (backlog) {
        progress.result.retiredCheckoutBacklog = backlog;
        if (backlog.directories > 0 || !backlog.directoriesComplete) {
          await params.checkpoint?.(progress.result);
          assertCurrent();
        }
      }
      for (const error of await retryWorktreeCapacityReleases(this.env)) {
        progress.error("limits", error);
      }
      assertCurrent();
      if (params.retryDeferred) {
        await this.maintainGit({ ...params, progress });
        assertCurrent();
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
      await runTemplateCleanup(
        { progress, checkpoint: params.checkpoint, assertCurrent },
        async (onError) => {
          if (await hasTemplatesAsync(this.env)) {
            await collectWorktreeTemplates(
              this.env,
              now - IDLE_GC_MS,
              {
                signal: params.signal,
                commitGuard: assertCurrent,
                beforeRemoval: params.beforeTemplateRemoval,
                excludeRetired: true,
              },
              onError,
            );
          }
        },
      );
      await params.checkpoint?.(progress.result);
      assertCurrent();
      if (!params.deferArtifacts) {
        await this.collectArtifactsInto(params, records, progress, now);
      }
      try {
        await reapWorktreeRunLeases(this.env, leases.staleScopes, assertCurrent);
      } catch (error) {
        progress.error("idle", error);
      }
      assertCurrent();
      if (!params.retryDeferred) {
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
