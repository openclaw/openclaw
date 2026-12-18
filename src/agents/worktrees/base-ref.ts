import fs from "node:fs/promises";
import path from "node:path";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { ignoreMissingPath } from "../../infra/errno.js";
import {
  enqueueGitRefMutation,
  executeGitCommand,
  requireGitCommandOutput,
} from "../../infra/git-exec.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { pathEntryExists } from "../../infra/path-existence.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  CommandProcessCleanupError,
  readCommandProcessFailure,
} from "../../process/exec-result.js";
import { resolveGlobalMap, resolveGlobalSet } from "../../shared/global-singleton.js";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import { startWorktreeWait } from "./allocation.js";
import { fetchRemoteDefault } from "./base-fetch.js";
import type { ResolvedWorktreeBase } from "./base-ref.types.js";
import { estimateWorktreeGitBytes } from "./capacity.js";
import { withWorktreeGitConfig, worktreeHasGitlinks } from "./checkout-git-config.js";
import { resolveWorktreeCheckoutKey } from "./checkout-policy-key.js";
import { hasWorktreeUnknownOutcome } from "./errors.js";
import { commandError, listGitWorktrees, requireGit, requireGitPath, runGit } from "./git.js";
import { timeWorktreePreparationPhase } from "./preparation-timing.js";
import type { WorktreeTemplateRecord } from "./template-registry.js";
import type { CreateManagedWorktreeParams, WorktreeWaitBudget } from "./types.js";

const log = createSubsystemLogger("agents/worktrees");

type RemoteDefaultAttempt = {
  pending: Promise<ResolvedWorktreeBase & { branch?: string }>;
  forwarded?: boolean;
  refreshedAt?: number;
  retired?: true;
};
type RemoteDefaultPreparation = { borrowers: number; attempt?: RemoteDefaultAttempt };
export type WorktreeBasePreparation = (options: {
  idleIoPriority?: boolean;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  localDefault?: "preserve" | "fast-forward";
  waitBudget?: WorktreeWaitBudget;
}) => Promise<ResolvedWorktreeBase>;

const remoteDefaults = resolveGlobalMap<string, RemoteDefaultPreparation>(
  Symbol.for("openclaw.worktreeRemoteDefaults"),
);
const BASE_FRESHNESS_MS = 30_000;
const baseObservers = resolveGlobalSet<(repoRoot: string, commit: string) => void>(
  Symbol.for("openclaw.worktreeBaseObservers"),
  "shared-state",
);

export function observeWorktreeBase(observer: (repoRoot: string, commit: string) => void) {
  baseObservers.add(observer);
  return { [Symbol.dispose]: () => baseObservers.delete(observer) };
}

export class InvalidWorktreeBaseRefError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      "Worktree base ref does not resolve to a commit. Choose a local or remote branch and retry.",
      options,
    );
    this.name = "InvalidWorktreeBaseRefError";
  }
}

export async function resolveWorktreeCreationBase(
  repoRoot: string,
  params: Pick<
    CreateManagedWorktreeParams,
    "baseRef" | "checkoutCommit" | "signal" | "commitGuard" | "onProgress"
  > & {
    prepareBase?: WorktreeBasePreparation;
    waitBudget?: WorktreeWaitBudget;
  },
): Promise<ResolvedWorktreeBase> {
  if (params.checkoutCommit) {
    if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(params.checkoutCommit)) {
      throw new Error("Worktree checkout commit is invalid");
    }
    return {
      commit: params.checkoutCommit,
      gitOperand: params.checkoutCommit,
      recordRef: params.baseRef ?? params.checkoutCommit,
      fetchSucceeded: undefined,
      warning: undefined,
    };
  }
  const { prepareBase, waitBudget, signal, commitGuard } = params;
  return await resolveWorktreeBase(
    repoRoot,
    params.baseRef,
    signal,
    commitGuard,
    "fast-forward",
    undefined,
    async () => {
      params.onProgress?.("base");
      return prepareBase
        ? await prepareBase({
            signal,
            assertCurrent: commitGuard,
            localDefault: "fast-forward",
            waitBudget,
          })
        : await prepareLocalDefault(repoRoot, signal, commitGuard, "fast-forward");
    },
  );
}

// A ready template satisfies a default-branch create when its commit is on that branch, so the
// create starts there without fetching even when origin is ahead; background refresh advances
// the template. Explicit refs keep the resolving path; a pinned commit uses the template only
// when it names that commit. A stale start keeps the default branch as its upstream, as Git's tracking would.
export async function resolveTemplateBase(
  repoRoot: string,
  params: Pick<
    CreateManagedWorktreeParams,
    "baseRef" | "checkoutCommit" | "signal" | "commitGuard" | "provisionIgnoredFiles"
  >,
  { commonDir, sourceCommit: commit }: Pick<WorktreeTemplateRecord, "commonDir" | "sourceCommit">,
  { allowStale }: { allowStale: boolean },
): Promise<(ResolvedWorktreeBase & { upstream?: string }) | undefined> {
  if (params.checkoutCommit !== undefined) {
    return params.checkoutCommit === commit
      ? { commit, gitOperand: commit, recordRef: params.baseRef ?? commit }
      : undefined;
  }
  // An explicit ref keeps the resolving path, which owns its fetch and freshness.
  if (params.baseRef !== undefined) {
    return undefined;
  }
  const options = { signal: params.signal, beforeRun: params.commitGuard };
  const head = await runGit(
    repoRoot,
    ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    options,
  );
  const remoteRef = head.termination === "exit" && head.code === 0 ? head.stdout.trim() : "";
  // Without a refresh owner nothing fetches for the template, so a remote default takes the
  // ordinary path, which fetches it.
  if (remoteRef && !allowStale) {
    return undefined;
  }
  const defaultRef = remoteRef.replace(/^refs\/remotes\//u, "");
  // Without origin/HEAD the default is known only when there is no origin remote at all.
  if (!remoteRef && (await runGit(repoRoot, ["remote", "get-url", "origin"], options)).code === 0) {
    return undefined;
  }
  const tips = await runGit(
    repoRoot,
    ["rev-parse", "--verify", "--end-of-options", `${remoteRef || "HEAD"}^{commit}`],
    options,
  );
  if (tips.termination !== "exit" || tips.code !== 0) {
    return undefined;
  }
  const tip = tips.stdout.trim();
  // Only a repository with origin may start behind: background refresh advances that
  // template. A local-only HEAD must match exactly.
  if (
    tip !== commit &&
    (!remoteRef ||
      (await runGit(repoRoot, ["merge-base", "--is-ancestor", commit, tip], options)).code !== 0)
  ) {
    return undefined;
  }
  if (!remoteRef) {
    return { commit, gitOperand: commit, recordRef: "HEAD", noOrigin: true };
  }
  if (tip === commit) {
    return { commit, gitOperand: remoteRef, recordRef: defaultRef };
  }
  if (params.provisionIgnoredFiles !== false) {
    const canAdvance = await withWorktreeGitConfig(repoRoot, false, options, (git) =>
      resolveWorktreeCheckoutKey({
        commonDir,
        destination: repoRoot,
        commit: tip,
        git,
        gitOptions: options,
      }),
    ).catch((error: unknown) => {
      if (hasWorktreeUnknownOutcome(error)) {
        throw error;
      }
      options.signal?.throwIfAborted();
      options.beforeRun?.();
      return undefined;
    });
    if (!canAdvance) {
      return undefined;
    }
  }
  return { commit, gitOperand: commit, recordRef: defaultRef, upstream: defaultRef };
}

export async function resolveWorktreeBase(
  repoRoot: string,
  baseRef?: string,
  signal?: AbortSignal,
  assertCurrent?: () => void,
  localDefault: "preserve" | "fast-forward" = "preserve",
  idleIoPriority?: boolean,
  prepareDefault = () =>
    prepareLocalDefault(repoRoot, signal, assertCurrent, localDefault, idleIoPriority),
): Promise<ResolvedWorktreeBase> {
  if (!baseRef) {
    return await prepareDefault();
  }
  return (
    (await resolveDefaultBranchBase(repoRoot, baseRef, prepareDefault, signal, assertCurrent)) ??
    (await resolveNamedBase(repoRoot, baseRef, signal, assertCurrent))
  );
}

async function prepareLocalDefault(
  repoRoot: string,
  signal: AbortSignal | undefined,
  assertCurrent: (() => void) | undefined,
  localDefault: "preserve" | "fast-forward",
  idleIoPriority?: boolean,
): Promise<ResolvedWorktreeBase> {
  const options = {
    idleIoPriority,
    signal,
    beforeRun: composeSessionSourceAssertion(
      assertCurrent ? [assertCurrent] : [],
      (assertSource) => {
        signal?.throwIfAborted();
        assertSource();
      },
    ),
    env: { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  };
  const commonDir = await fs.realpath(
    path.resolve(
      repoRoot,
      await requireGitPath(repoRoot, ["rev-parse", "--git-common-dir"], options),
    ),
  );
  const checkout = await fs.realpath(repoRoot);
  return await withWorktreeBasePreparation({ repoRoot: checkout, commonDir }, (resolve) =>
    resolve({ signal, assertCurrent, localDefault, idleIoPriority }),
  );
}

export async function namesRemoteDefault(
  repoRoot: string,
  baseRef: string,
  signal?: AbortSignal,
  assertCurrent?: () => void,
): Promise<string | undefined> {
  const head = await runGit(repoRoot, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], {
    signal,
    beforeRun: assertCurrent,
  });
  signal?.throwIfAborted();
  const branch =
    head.termination === "exit" && head.code !== 0
      ? undefined
      : requireGitCommandOutput("git symbolic-ref", head)
          .trim()
          .replace(/^refs\/remotes\/origin\//u, "");
  return branch && [branch, `origin/${branch}`, `refs/remotes/origin/${branch}`].includes(baseRef)
    ? `origin/${branch}`
    : undefined;
}

export async function resolveDefaultBranchBase(
  repoRoot: string,
  baseRef: string,
  prepareDefault: () => Promise<ResolvedWorktreeBase>,
  signal?: AbortSignal,
  assertCurrent?: () => void,
): Promise<ResolvedWorktreeBase | undefined> {
  const defaultRef = await namesRemoteDefault(repoRoot, baseRef, signal, assertCurrent);
  if (!defaultRef) {
    return undefined;
  }
  const base = await prepareDefault();
  if (base.recordRef !== defaultRef) {
    return undefined;
  }
  const tip = await resolveNamedBase(repoRoot, `refs/remotes/${defaultRef}`, signal, assertCurrent);
  if (`origin/${baseRef}` === defaultRef) {
    const local = await runGit(
      repoRoot,
      ["merge-base", "--is-ancestor", `refs/heads/${baseRef}`, tip.commit],
      { signal, beforeRun: assertCurrent },
    );
    signal?.throwIfAborted();
    if (local.termination === "exit" && local.code === 1) {
      return undefined;
    }
  }
  return tip.commit === base.commit
    ? base
    : { ...tip, recordRef: defaultRef, fetchSucceeded: base.fetchSucceeded, warning: base.warning };
}

async function resolveNamedBase(
  repoRoot: string,
  baseRef: string,
  signal?: AbortSignal,
  assertCurrent?: () => void,
): Promise<ResolvedWorktreeBase> {
  const verified = await runGit(
    repoRoot,
    [
      "-c",
      "core.warnAmbiguousRefs=true",
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${baseRef === "-" ? "@{-1}" : baseRef}^{commit}`,
    ],
    { signal, beforeRun: assertCurrent },
  );
  signal?.throwIfAborted();
  if (verified.termination === "exit" && typeof verified.code === "number" && verified.code !== 0) {
    throw new InvalidWorktreeBaseRefError({
      cause: commandError("git rev-parse --verify", verified),
    });
  }
  const commit = requireGitCommandOutput("git rev-parse --verify", verified).trim();
  if (!commit || commit.includes("\n") || verified.stderr.trim()) {
    throw new InvalidWorktreeBaseRefError({
      cause: commandError("git rev-parse --verify", verified),
    });
  }
  const gitOperand = baseRef !== "-" && baseRef.startsWith("-") ? commit : baseRef;
  return { commit, gitOperand, recordRef: baseRef };
}

export async function withWorktreeBasePreparation<T>(
  repository: { repoRoot: string; commonDir: string },
  run: (resolve: WorktreeBasePreparation) => Promise<T>,
): Promise<T> {
  const key = JSON.stringify(
    [repository.commonDir, repository.repoRoot].map((directory) =>
      process.platform === "win32" ? directory.toLowerCase() : directory,
    ),
  );
  const cached = remoteDefaults.get(key);
  const shared: RemoteDefaultPreparation =
    cached &&
    ((cached.borrowers > 0 && cached.attempt?.refreshedAt === undefined) ||
      Date.now() - (cached.attempt?.refreshedAt ?? -Infinity) < BASE_FRESHNESS_MS)
      ? cached
      : { borrowers: 0 };
  shared.borrowers++;
  remoteDefaults.set(key, shared);
  pruneMapToMaxSize(remoteDefaults, 32);
  let active = true;
  const resolutions: Promise<ResolvedWorktreeBase>[] = [];
  const resolve: WorktreeBasePreparation = async ({
    signal,
    assertCurrent,
    localDefault = "preserve",
    waitBudget,
    idleIoPriority,
  }) => {
    let retirement: { error: unknown } | undefined;
    let waiting: ReturnType<typeof startWorktreeWait> | undefined;
    const options = {
      idleIoPriority,
      signal,
      beforeRun: composeSessionSourceAssertion(
        assertCurrent ? [assertCurrent] : [],
        (assertSource) => {
          try {
            if (!active) {
              throw new Error("Worktree base preparation is closed");
            }
            options.signal?.throwIfAborted();
            assertSource();
          } catch (error) {
            retirement = { error };
            throw error;
          }
        },
      ),
      env: { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    };
    const settled = (attempt: RemoteDefaultAttempt, pending: RemoteDefaultAttempt["pending"]) =>
      pending.catch((error: unknown) => {
        attempt.refreshedAt = undefined;
        if (hasWorktreeUnknownOutcome(error)) {
          throw error;
        }
        const outcome = readCommandProcessFailure(error);
        if (outcome?.cleanup === "uncertain") {
          throw new CommandProcessCleanupError({ cause: error });
        }
        if (
          (retirement && retirement.error === error) ||
          (options.signal?.aborted &&
            (error === options.signal.reason ||
              (outcome?.termination === "signal" &&
                !outcome.outputLimitExceeded &&
                (outcome.cleanup === "normal" ||
                  (outcome.killIssuedByAbort === true &&
                    (outcome.cleanup === "cooperative" || outcome.cleanup === "forced"))))))
        ) {
          attempt.retired = true;
        }
        throw error;
      });
    try {
      for (;;) {
        options.beforeRun();
        let attempt = shared.attempt;
        let ownsAttempt = false;
        if (!attempt) {
          ownsAttempt = true;
          const started: RemoteDefaultAttempt = {
            pending: timeWorktreePreparationPhase("baseRefresh", () =>
              prepareDefaultBase(repository, options),
            ).then(async (base) => {
              const preparationKey = base.commit;
              await timeWorktreePreparationPhase("baseHydration", () =>
                estimateWorktreeGitBytes(repository.repoRoot, base.commit, {
                  signal: options.signal,
                  assertCurrent: options.beforeRun,
                  preparationKey,
                  idleIoPriority,
                }),
              );
              base.preparationKey = preparationKey;
              options.beforeRun();
              if (base.fetchSucceeded) {
                started.refreshedAt = Date.now();
              }
              for (const observer of baseObservers) {
                observer(repository.repoRoot, base.commit);
              }
              return base;
            }),
          };
          started.pending = settled(started, started.pending);
          attempt = shared.attempt = started;
        }
        if (localDefault === "fast-forward" && !attempt.forwarded) {
          ownsAttempt = true;
          attempt.forwarded = true;
          attempt.pending = settled(
            attempt,
            attempt.pending.then(async (base) => {
              const { branch } = base;
              const warning = branch
                ? await timeWorktreePreparationPhase("baseFastForward", () =>
                    fastForwardLocalDefault(repository, branch, base.commit, options),
                  )
                : undefined;
              return warning
                ? {
                    ...base,
                    warning: [base.warning, redactSensitiveText(warning)]
                      .filter(Boolean)
                      .join("\n"),
                  }
                : base;
            }),
          );
        }
        try {
          const selected = await timeWorktreePreparationPhase("baseWait", () =>
            waiting && !ownsAttempt
              ? racePromiseWithAbortSignal(
                  attempt.pending,
                  options.signal,
                  (aborted) => aborted.reason,
                )
              : attempt.pending,
          );
          options.beforeRun();
          const { branch: _branch, ...base } = selected;
          return base;
        } catch (error) {
          if (!attempt.retired || hasWorktreeUnknownOutcome(error)) {
            throw error;
          }
          options.beforeRun();
          if (!waiting) {
            waiting = startWorktreeWait(waitBudget);
            if (waiting.waitMs === 0) {
              throw new Error(
                "Workspace creation timed out waiting for repository preparation. Retry creating the workspace.",
                { cause: error },
              );
            }
            const deadline = AbortSignal.timeout(waiting.waitMs);
            options.signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
          }
          if (shared.attempt === attempt) {
            shared.attempt = undefined;
          }
        }
      }
    } finally {
      waiting?.end();
    }
  };
  try {
    return await run((options) => {
      const pending = resolve(options);
      resolutions.push(pending);
      return pending;
    });
  } finally {
    active = false;
    await Promise.allSettled(resolutions);
    if (
      --shared.borrowers === 0 &&
      !shared.attempt?.refreshedAt &&
      remoteDefaults.get(key) === shared
    ) {
      remoteDefaults.delete(key);
    }
  }
}

async function hasOriginDestination(
  { repoRoot, commonDir }: { repoRoot: string; commonDir: string },
  options: NonNullable<Parameters<typeof runGit>[2]>,
): Promise<boolean> {
  const configured = await runGit(
    repoRoot,
    ["config", "--name-only", "--get-regexp", "^remote\\.origin\\.(url|pushurl|vcs)$"],
    options,
  );
  if (configured.cleanup === "uncertain") {
    throw new CommandProcessCleanupError();
  }
  if (configured.termination !== "exit" || configured.code !== 1) {
    requireGitCommandOutput("git config origin destination", configured);
    return true;
  }
  const destination = await runGit(repoRoot, ["ls-remote", "--get-url", "origin"], options);
  if (destination.cleanup === "uncertain") {
    throw new CommandProcessCleanupError();
  }
  const resolved = requireGitCommandOutput("git ls-remote --get-url origin", destination);
  if (resolved !== "origin\n" && resolved !== "origin\r\n") {
    return true;
  }
  for (const target of [
    path.join(repoRoot, "origin"),
    path.join(commonDir, "remotes", "origin"),
    path.join(commonDir, "branches", "origin"),
  ]) {
    if (await pathEntryExists(target)) {
      return true;
    }
  }
  return false;
}

async function prepareDefaultBase(
  repository: { repoRoot: string; commonDir: string },
  options: NonNullable<Parameters<typeof runGit>[2]>,
): Promise<ResolvedWorktreeBase & { branch?: string }> {
  const { repoRoot } = repository;
  const remotes = await requireGit(repoRoot, ["remote"], options);
  if (remotes.split("\n").includes("origin") && (await hasOriginDestination(repository, options))) {
    return await fetchRemoteDefault(repoRoot, options);
  }
  const primary = (await listGitWorktrees(repoRoot, options))[0]?.path ?? repoRoot;
  const commit = await requireGit(primary, ["rev-parse", "--verify", "HEAD^{commit}"], options);
  return { commit, gitOperand: commit, recordRef: "HEAD", noOrigin: true };
}

class LocalDefaultBusyError extends Error {}

async function assertWorktreeGitOperationsIdle(
  commonDir: string,
  localRef: string,
  options: NonNullable<Parameters<typeof runGit>[2]>,
): Promise<void> {
  try {
    const worktreesDir = path.join(commonDir, "worktrees");
    const worktrees = await fs
      .readdir(worktreesDir)
      .catch((error: unknown) => ignoreMissingPath(error) ?? []);
    const busy = () =>
      new LocalDefaultBusyError(
        "Local default retained: finish or abort the Git rebase, am, or bisect operation reserving it before advancing it.",
      );
    const primary = await fs.readdir(commonDir);
    if (primary.some((name) => ["rebase-merge", "rebase-apply", "BISECT_LOG"].includes(name))) {
      throw busy();
    }
    const read = (directory: string, file: string) =>
      fs.readFile(path.join(directory, file), "utf8").catch(ignoreMissingPath);
    const rebaseReservations = [
      ["rebase-merge", "rebase-merge/head-name"],
      ["rebase-apply", "rebase-apply/head-name"],
      ["rebase-merge", "rebase-merge/update-refs"],
    ] as const;
    const checked = await runTasksWithConcurrency({
      limit: 16,
      errorMode: "stop",
      tasks: worktrees.map((name) => async () => {
        options.signal?.throwIfAborted();
        options.beforeRun?.();
        const directory = path.join(worktreesDir, name);
        const names = (await fs.readdir(directory).catch(ignoreMissingPath)) ?? [];
        for (const [state, file] of rebaseReservations) {
          if (
            names.includes(state) &&
            (await read(directory, file))?.trim().split("\n").includes(localRef)
          ) {
            throw busy();
          }
        }
        const bisect = names.includes("BISECT_START")
          ? (await read(directory, "BISECT_START"))?.trim()
          : undefined;
        if (
          (bisect === localRef || bisect === localRef.slice("refs/heads/".length)) &&
          (await read(directory, "BISECT_LOG")) !== undefined
        ) {
          throw busy();
        }
      }),
    });
    if (checked.hasError) {
      throw checked.firstError;
    }
  } catch (error) {
    options.signal?.throwIfAborted();
    options.beforeRun?.();
    if (error instanceof LocalDefaultBusyError) {
      throw error;
    }
    throw new LocalDefaultBusyError(
      "Local default retained: Git worktree operation state could not be checked. Inspect Git worktree metadata before retrying.",
      { cause: error },
    );
  }
}

async function fastForwardLocalDefault(
  { repoRoot, commonDir }: { repoRoot: string; commonDir: string },
  branch: string,
  commit: string,
  options: NonNullable<Parameters<typeof runGit>[2]>,
): Promise<string | undefined> {
  const localRef = `refs/heads/${branch}`;
  const local = await runGit(repoRoot, ["rev-parse", "--verify", localRef], options);
  if (local.termination !== "exit" || local.code !== 0 || local.stdout.trim() === commit) {
    return undefined;
  }
  const previous = local.stdout.trim();
  const ancestor = await runGit(
    repoRoot,
    ["merge-base", "--is-ancestor", previous, commit],
    options,
  );
  if (ancestor.termination !== "exit" || ancestor.code !== 0) {
    return undefined;
  }
  const primary = await runGit(repoRoot, ["symbolic-ref", "--quiet", "HEAD"], options);
  if (primary.termination !== "exit" || primary.code !== 0 || primary.stdout.trim() !== localRef) {
    return undefined;
  }
  const advanced = await enqueueGitRefMutation(
    repoRoot,
    commonDir,
    () =>
      withWorktreeGitConfig(repoRoot, true, options, async (git) => {
        try {
          const checkouts = (await listGitWorktrees(repoRoot, options)).filter(
            (entry) => entry.branch === localRef,
          );
          const checkout = checkouts[0];
          if (
            !checkout ||
            checkouts.length > 1 ||
            path.resolve(checkout.path) !== path.resolve(repoRoot) ||
            checkout.lockedReason !== undefined
          ) {
            throw new LocalDefaultBusyError();
          }
          const sparse = await runGit(
            repoRoot,
            ["config", "--bool", "core.sparseCheckout"],
            options,
          );
          if (
            sparse.termination !== "exit" ||
            (sparse.code !== 0 && sparse.code !== 1) ||
            sparse.stdout.trim() === "true"
          ) {
            throw new LocalDefaultBusyError();
          }
          if (await worktreeHasGitlinks(git, repoRoot, options)) {
            throw new LocalDefaultBusyError(
              "Local default retained: this checkout contains submodules. Update it through your normal Git workflow; the child uses the fetched base.",
            );
          }
          const dirty = await git.run(
            repoRoot,
            ["status", "--porcelain", "--untracked-files=all"],
            options,
          );
          if (dirty.termination !== "exit" || dirty.code !== 0 || dirty.stdout.trim()) {
            throw new LocalDefaultBusyError();
          }
          await assertWorktreeGitOperationsIdle(commonDir, localRef, options);
          const current = await runGit(repoRoot, ["symbolic-ref", "--quiet", "HEAD"], options);
          if (
            current.termination !== "exit" ||
            current.code !== 0 ||
            current.stdout.trim() !== localRef
          ) {
            throw new LocalDefaultBusyError();
          }
          return await git.withContentEnvironment((env) =>
            executeGitCommand(
              repoRoot,
              ["merge", "--ff-only", "--no-edit", "--no-stat", "--no-overwrite-ignore", commit],
              { ...options, env, killProcessTree: true },
            ),
          );
        } catch (error) {
          if (error instanceof LocalDefaultBusyError) {
            return error;
          }
          throw error;
        }
      }),
    options.signal,
  );
  if (advanced instanceof LocalDefaultBusyError) {
    return advanced.message || undefined;
  }
  if (advanced.termination !== "exit" || advanced.code !== 0) {
    return commandError("git fast-forward local default", advanced).message;
  }
  return undefined;
}

export async function logWorktreeBase(
  repoRoot: string,
  base: ResolvedWorktreeBase,
  commit: string,
  context: {
    worktreePath: string;
    ownerId?: string;
    now: number;
    signal?: AbortSignal;
    assertCurrent?: () => void;
  },
): Promise<void> {
  const committedAt = Number(
    await requireGit(
      repoRoot,
      ["show", "-s", "--no-show-signature", "--no-notes", "--format=%ct", commit],
      {
        signal: context.signal,
        beforeRun: context.assertCurrent,
        env: { GIT_NO_LAZY_FETCH: "1" },
      },
    ),
  );
  const ageDays =
    committedAt === 0 ? undefined : Math.max(0, (context.now / 1000 - committedAt) / 86_400);
  const stale = ageDays !== undefined && ageDays > 7;
  const label = base.noOrigin ? "local HEAD (no origin remote)" : base.recordRef;
  const staleHint = `; base is older than 7 days. Check ${base.noOrigin ? "local HEAD" : "origin"} before starting work.`;
  const message = `worktree base ${label} at ${commit} (commit age ${ageDays === undefined ? "unspecified" : `${ageDays.toFixed(1)} days`}; fetch ${base.fetchSucceeded === undefined ? "not requested" : base.fetchSucceeded ? "succeeded" : "failed"})${base.warning ? `: ${base.warning}` : ""}${stale ? staleHint : ""}`;
  const metadata = {
    worktreePath: context.worktreePath,
    ownerId: context.ownerId,
    baseRef: base.recordRef,
    baseCommit: commit,
    ageDays,
    fetchSucceeded: base.fetchSucceeded,
  };
  if (base.warning || stale) {
    log.warn(message, metadata);
  } else {
    log.info(message, metadata);
  }
}
