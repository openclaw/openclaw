import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { runGitWorkerOperation } from "../../infra/git-worker.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createCommandError } from "../../process/command-error.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import type { WorktreeAllocationGuard } from "./allocation.js";
import { logWorktreeBase, resolveTemplateBase, resolveWorktreeCreationBase } from "./base-ref.js";
import type { ResolvedWorktreeBase } from "./base-ref.types.js";
import {
  estimateWorktreeGitBytes,
  requireAllocationSpace,
  WORKTREE_SETUP_HEADROOM_BYTES,
} from "./capacity.js";
import { readCachedWorktreeAutoSetupMerge } from "./checkout-policy-key.js";
import { isSandboxWritableWorktreeSource } from "./checkout-policy.js";
import { resolveWorktreeSourceProfile } from "./checkout-profiles.js";
import {
  addManagedWorktree,
  prepareManagedWorktreeTemplate,
  readReadyManagedTemplate,
} from "./checkout.js";
import { commandError, runGit, worktreePathExists } from "./git.js";
import { timeWorktreePreparationPhase } from "./preparation-timing.js";
import { provisionIncludedFiles } from "./provisioned-files.js";
import type { ResolvedRepository } from "./repository-paths.js";
import { hasManagedTemplateRefreshOwner } from "./run-end-lifecycle.js";
import {
  withWorktreeSource,
  type RepositoryCreationParams,
  type prepareWorktreeDestination,
} from "./service-preparation.js";
import { readTemplateAsync } from "./template-registry-async.js";
import { worktreeTemplateMutationKey, type ManagedTemplateRequest } from "./template-registry.js";
import type { CreateManagedWorktreeParams } from "./types.js";

const log = createSubsystemLogger("agents/worktrees");

export type MaterializedRepositoryWorktree = {
  worktreePath: string;
  recordBase: string;
  provisionedBytes: number;
  setupBytes: number;
  runRepositorySetup: boolean;
};

export async function completeRepositoryWorktreeSetup(
  params: CreateManagedWorktreeParams & WorktreeAllocationGuard,
  env: NodeJS.ProcessEnv,
  repository: ResolvedRepository,
  materialized: MaterializedRepositoryWorktree,
): Promise<string[]> {
  const { worktreePath, provisionedBytes, setupBytes, runRepositorySetup } = materialized;
  const provisionedPaths =
    params.provisionIgnoredFiles === false
      ? []
      : await withWorktreeSource(params, async (current) => {
          current.signal?.throwIfAborted();
          current.commitGuard?.();
          await requireAllocationSpace(
            current,
            env,
            worktreePath,
            repository,
            2 * provisionedBytes + setupBytes,
          );
          return provisionIncludedFiles(repository.sourceRoot, worktreePath, {
            signal: current.signal,
            assertCurrent: current.commitGuard,
            workerAuthority: current.workerAuthority,
          });
        });
  const { prepareCheckout } = params;
  if (prepareCheckout) {
    await withWorktreeSource(params, (current) => prepareCheckout(worktreePath, current));
  }
  if (runRepositorySetup) {
    await requireAllocationSpace(params, env, worktreePath, repository, setupBytes);
    await timeWorktreePreparationPhase("setup", () =>
      runSetupScript(repository.sourceRoot, worktreePath, params),
    );
  }
  return provisionedPaths;
}

async function runSetupScript(
  repoRoot: string,
  worktreePath: string,
  params: CreateManagedWorktreeParams & WorktreeAllocationGuard,
): Promise<void> {
  const setupScript = path.join(repoRoot, ".openclaw", "worktree-setup.sh");
  const stat = await fs.stat(setupScript).catch(() => undefined);
  if (!stat?.isFile() || (stat.mode & 0o111) === 0) {
    return;
  }
  const timeoutMs = 120_000;
  params.onProgress?.("setup");
  const runInCallerContext = AsyncLocalStorage.snapshot();
  const cancellation = new AbortController();
  const signal = params.signal
    ? AbortSignal.any([params.signal, cancellation.signal])
    : cancellation.signal;
  let pending: ReturnType<typeof runCommandWithTimeout> | undefined;
  let result: Awaited<ReturnType<typeof runCommandWithTimeout>>;
  try {
    const operation = await withWorktreeSource(params, (current) => {
      current.signal?.throwIfAborted();
      current.commitGuard?.();
      pending = runInCallerContext(() =>
        runCommandWithTimeout([setupScript], {
          timeoutMs,
          cwd: worktreePath,
          signal,
          killProcessTree: true,
          env: {
            OPENCLAW_SOURCE_TREE_PATH: repoRoot,
            OPENCLAW_WORKTREE_PATH: worktreePath,
          },
        }),
      );
      void pending.catch(() => undefined);
      return { completion: pending };
    });
    result = await operation.completion;
  } catch (error) {
    if (pending) {
      cancellation.abort(error);
      await pending.catch(() => undefined);
    }
    throw error;
  }
  params.signal?.throwIfAborted();
  if (result.code !== 0) {
    throw createCommandError("worktree setup", result, { timeoutMs });
  }
}

export async function materializeRepositoryWorktree(
  params: Omit<RepositoryCreationParams, "gitInventory">,
  env: NodeJS.ProcessEnv,
  repository: ResolvedRepository,
  destination: Awaited<ReturnType<typeof prepareWorktreeDestination>>,
  worktreeId: string,
  reserveCheckout: () => Promise<void>,
  getConfig: () => OpenClawConfig,
): Promise<MaterializedRepositoryWorktree & { recipe?: ManagedTemplateRequest }> {
  const { root, worktreePath, branch } = destination;
  params.signal?.throwIfAborted();
  params.commitGuard?.();
  await requireAllocationSpace(params, env, worktreePath, repository);
  params.commitGuard?.();
  const commitGuard = () => params.commitGuard?.();
  const config = getConfig();
  const ready =
    config.worktreeAcceleration !== false && !params.profiles?.length
      ? await readReadyManagedTemplate({
          env,
          commonDir: repository.commonDir,
          worktreeRoot: path.dirname(root),
          sourceOnly: params.provisionIgnoredFiles === false,
          signal: params.signal,
          commitGuard,
        })
      : undefined;
  const base: ResolvedWorktreeBase & { upstream?: string } = await timeWorktreePreparationPhase(
    "base",
    async () => {
      // Background refresh skips sandbox-writable sources, so their templates would never
      // advance; those creates resolve the base and advance the clone instead.
      const templateBase =
        ready && !(await isSandboxWritableWorktreeSource(repository, config, env))
          ? await resolveTemplateBase(repository.repoRoot, params, ready.record, {
              // Without Gateway maintenance nothing refreshes the template, so only its exact
              // tip is used.
              allowStale: hasManagedTemplateRefreshOwner(env),
            })
          : undefined;
      return templateBase ?? (await resolveWorktreeCreationBase(repository.repoRoot, params));
    },
  );
  await reserveCheckout();
  params.onProgress?.("checkout");
  let gitBytes = 0;
  let deferredEstimate: string | undefined;
  const estimateGitBytes = (commit: string) =>
    estimateWorktreeGitBytes(repository.repoRoot, commit, {
      signal: params.signal,
      assertCurrent: params.commitGuard,
      preparationKey: base.preparationKey,
    });
  const provisionedBytes =
    params.provisionIgnoredFiles === false
      ? 0
      : (
          await timeWorktreePreparationPhase("provisionEstimate", () =>
            runGitWorkerOperation(
              {
                type: "worktree.provisioning-inspection",
                input: { sourceRoot: repository.sourceRoot },
              },
              { signal: params.signal, assertCurrent: params.commitGuard },
            ),
          )
        ).estimatedBytes;
  const setupStat =
    params.runSetupScript === false
      ? undefined
      : await fs
          .stat(path.join(repository.sourceRoot, ".openclaw", "worktree-setup.sh"))
          .catch(() => undefined);
  const runRepositorySetup = setupStat?.isFile() === true && (setupStat.mode & 0o111) !== 0;
  const onPromptReady =
    params.onPromptReady &&
    !runRepositorySetup &&
    !(await worktreePathExists(path.join(repository.sourceRoot, ".worktreeinclude")))
      ? params.onPromptReady
      : undefined;
  const setupBytes = () =>
    runRepositorySetup ? Math.max(WORKTREE_SETUP_HEADROOM_BYTES, gitBytes + provisionedBytes) : 0;
  params.signal?.throwIfAborted();
  params.commitGuard?.();
  const gitBase = params.profiles?.length ? base.commit : base.gitOperand;
  let coldTemplate: ManagedTemplateRequest | undefined;
  const addCheckout = async () => {
    const sourceProfile = params.profiles?.length
      ? await resolveWorktreeSourceProfile(repository.repoRoot, gitBase, params.profiles, {
          signal: params.signal,
          commitGuard: () => params.commitGuard?.(),
        })
      : undefined;
    params.signal?.throwIfAborted();
    params.commitGuard?.();
    await fs.mkdir(root, { recursive: true });
    return await addManagedWorktree({
      env,
      now: Date.now,
      waitBudget: params.waitBudget,
      enabled: config.worktreeAcceleration !== false,
      repoRoot: repository.repoRoot,
      commonDir: repository.commonDir,
      worktreeRoot: path.dirname(root),
      destination: worktreePath,
      sourceOnly: params.provisionIgnoredFiles === false,
      branch,
      base: sourceProfile?.commit ?? gitBase,
      sourceProfile,
      readyTemplate: ready,
      onColdTemplate:
        ready === null &&
        onPromptReady &&
        params.ownerKind === "session" &&
        !params.baseRef &&
        !params.checkoutCommit &&
        params.provisionIgnoredFiles !== false &&
        hasManagedTemplateRefreshOwner(env)
          ? async (request) => {
              if (await isSandboxWritableWorktreeSource(repository, config, env)) {
                return false;
              }
              coldTemplate = request;
              return true;
            }
          : undefined,
      ...(onPromptReady
        ? {
            onPromptReady: async (commit: string) =>
              onPromptReady({
                id: worktreeId,
                path: worktreePath,
                branch,
                repoRoot: repository.repoRoot,
                commit,
              }),
          }
        : {}),
      prepareCommit: async (commit) => {
        // The base log line only reports; it does not hold up the create.
        void logWorktreeBase(repository.repoRoot, base, commit, {
          worktreePath,
          ownerId: params.ownerId,
          now: Date.now(),
          signal: params.signal,
          assertCurrent: params.commitGuard,
        }).catch(() => undefined);
        // The template's own commit snapshots without a size estimate unless a setup script
        // needs its size; the statfs reserve covers it. If the snapshot cannot be used, requireSpace estimates the full checkout.
        if (commit === ready?.record.sourceCommit && !runRepositorySetup) {
          deferredEstimate = commit;
          return undefined;
        }
        return (gitBytes = await estimateGitBytes(commit));
      },
      requireSpace: async (cloneBytes) => {
        if (cloneBytes === undefined && deferredEstimate) {
          gitBytes = await estimateGitBytes(deferredEstimate);
          deferredEstimate = undefined;
        }
        await requireAllocationSpace(
          params,
          env,
          worktreePath,
          repository,
          (cloneBytes ?? 2 * gitBytes) + 2 * provisionedBytes + setupBytes(),
        );
      },
      signal: params.signal,
      commitGuard,
      rollbackGuard: params.rollbackGuard,
    });
  };
  const added = await timeWorktreePreparationPhase("checkout", addCheckout);
  params.signal?.throwIfAborted();
  params.commitGuard?.();
  if (added.code !== 0) {
    throw commandError("git worktree add", added);
  }
  const gitOptions = { signal: params.signal, beforeRun: commitGuard };
  // Git tracks a remote-tracking start point unless branch.autoSetupMerge disables it; "simple"
  // and "inherit" would not track origin's default from an openclaw/* branch either.
  const autoSetupMerge = base.upstream
    ? ((await readCachedWorktreeAutoSetupMerge(
        repository.commonDir,
        params.provisionIgnoredFiles === false,
      )) ??
      (await runGit(worktreePath, ["config", "--get", "branch.autoSetupMerge"], gitOptions)).stdout
        .trim()
        .toLowerCase())
    : undefined;
  if (base.upstream && ["", "true", "yes", "on", "1", "always"].includes(autoSetupMerge ?? "")) {
    // Best effort, like Git's own tracking setup: a missing upstream does not fail the create.
    const tracked = await runGit(
      worktreePath,
      ["branch", "--set-upstream-to", base.upstream, branch],
      gitOptions,
    );
    if (tracked.code !== 0) {
      log.warn(`worktree upstream not set for ${branch}: ${tracked.stderr.trim()}`);
    }
  }
  return {
    worktreePath,
    recordBase: base.recordRef,
    provisionedBytes,
    setupBytes: setupBytes(),
    runRepositorySetup,
    recipe: base.fetchSucceeded === false ? undefined : (added.recipe ?? coldTemplate),
  };
}

export async function advanceManagedTemplate(
  env: NodeJS.ProcessEnv,
  request: ManagedTemplateRequest & { targetCommit: string },
  guard: WorktreeAllocationGuard,
  requireSpace: (bytes?: number) => Promise<void>,
): Promise<void> {
  const { template, sourceOnly } = request;
  const current = await readTemplateAsync(
    env,
    worktreeTemplateMutationKey(template.cacheKey),
    guard.commitGuard,
    undefined,
    guard.workerAuthority,
  );
  if (current ? current.status !== "ready" : !request.initialBuild) {
    throw new Error("Managed template recipe is no longer ready");
  }
  const prepared = await prepareManagedWorktreeTemplate({
    ...guard,
    env,
    now: Date.now,
    enabled: true,
    repoRoot: template.repoRoot,
    commonDir: template.commonDir,
    worktreeRoot: template.worktreeRoot,
    destination: current?.path ?? template.repoRoot,
    base: request.targetCommit,
    sourceOnly,
    backgroundUsedAt: request.backgroundUsedAt,
    requireSpace,
  });
  if (!prepared) {
    throw new Error("Managed template checkout policy is unavailable");
  }
  await prepared.record.release();
}
