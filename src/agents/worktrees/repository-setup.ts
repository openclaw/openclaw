import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { runGitWorkerOperation } from "../../infra/git-worker.js";
import { createCommandError } from "../../process/command-error.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import type { WorktreeAllocationGuard } from "./allocation.js";
import { logWorktreeBase, resolveWorktreeCreationBase } from "./base-ref.js";
import {
  estimateWorktreeGitBytes,
  requireAllocationSpace,
  WORKTREE_SETUP_HEADROOM_BYTES,
} from "./capacity.js";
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
      runSetupScript(repository, worktreePath, params),
    );
  }
  return provisionedPaths;
}

async function runSetupScript(
  repository: ResolvedRepository,
  worktreePath: string,
  params: CreateManagedWorktreeParams & WorktreeAllocationGuard,
): Promise<void> {
  const repoRoot = repository.sourceRoot;
  const setupScript = path.join(repoRoot, ".openclaw", "worktree-setup.sh");
  const stat = await fs.stat(setupScript).catch(() => undefined);
  if (!stat?.isFile() || (stat.mode & 0o111) === 0) {
    return;
  }
  const timeoutMs = resolveTimeoutMs("agents.repository-setup.setup-script", 120_000);
  if (!params.canStartSetup) {
    params.onProgress?.("setup");
  }
  const runInCallerContext = AsyncLocalStorage.snapshot();
  const cancellation = new AbortController();
  const signal = params.signal
    ? AbortSignal.any([params.signal, cancellation.signal])
    : cancellation.signal;
  let pending: ReturnType<typeof runCommandWithTimeout> | undefined;
  let result: Awaited<ReturnType<typeof runCommandWithTimeout>>;
  try {
    const operation = await withWorktreeSource(params, async (current) => {
      if (
        params.canStartSetup &&
        !(await params.canStartSetup.matchesRepository(repository, worktreePath))
      ) {
        return undefined;
      }
      current.signal?.throwIfAborted();
      current.commitGuard?.();
      if (params.canStartSetup && !params.canStartSetup.allows()) {
        return undefined;
      }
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
    if (!operation) {
      return;
    }
    if (params.canStartSetup) {
      params.onProgress?.("setup");
    }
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

async function isPinnedRevision(
  repoRoot: string,
  ref: string,
  commit: string,
  params: Pick<CreateManagedWorktreeParams, "signal" | "commitGuard">,
): Promise<boolean> {
  const operand = ref.split(/[~^]/u, 1)[0];
  if (!operand || !/(?:^|-\d+-g)[a-f0-9]{4,64}$/iu.test(operand)) {
    return false;
  }
  if (commit.startsWith(operand.toLowerCase())) {
    return true;
  }
  // Git prints the ref name for a branch, but nothing for an object ID or a describe name.
  const root = await runGit(
    repoRoot,
    [
      "-c",
      "core.warnAmbiguousRefs=true",
      "-c",
      "core.disambiguate=committish",
      "rev-parse",
      "--symbolic-full-name",
      "--verify",
      "--end-of-options",
      operand,
    ],
    {
      signal: params.signal,
      beforeRun: params.commitGuard,
      env: { GIT_NO_LAZY_FETCH: "1" },
    },
  );
  params.signal?.throwIfAborted();
  params.commitGuard?.();
  return root.code === 0 && !root.stderr.trim() && !root.stdout.trim();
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
  const base = await timeWorktreePreparationPhase("base", () =>
    resolveWorktreeCreationBase(repository.repoRoot, params),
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
      prepareRecipe: async (recipe, commit) => {
        if (base.fetchSucceeded || base.noOrigin) {
          recipe.targetCommit = commit;
        } else if (
          base.fetchSucceeded === undefined &&
          commit === base.commit &&
          (await isPinnedRevision(
            repository.repoRoot,
            params.checkoutFromRef ? base.recordRef : (params.checkoutCommit ?? base.recordRef),
            commit,
            params,
          ))
        ) {
          recipe.pinnedCommit = commit;
        }
      },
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
