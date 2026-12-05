import path from "node:path";
import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { resolveControlUiAssetHealth } from "./control-ui-assets.js";
import { hasErrnoCode } from "./errno.js";
import { readPackageManagerSpec } from "./package-json.js";
import { DEV_BRANCH } from "./update-channels.js";
import {
  DEV_UPDATE_CANDIDATE_LIMIT,
  resolveDevUpdateTargetRevision,
  type DevUpdateTarget,
  type DevUpdateWalk,
} from "./update-dev-target.js";
import { resolveGitUpdateTrackingRef, type GitFetchTarget } from "./update-git-metadata.js";
import { warnOnUpdateCleanupFailure } from "./update-maintenance.js";
import {
  parsePnpmPackageManagerVersion,
  resolveUpdateBuildManager,
} from "./update-package-manager.js";
import { isFailedUpdateStep } from "./update-run-step.js";
import { runStep } from "./update-runner-command.js";
import { cleanupGitPreflight } from "./update-runner-git-cleanup.js";
import {
  gitCandidateWorktreeArgv,
  classifyPreflightFailure,
  createGitStepFactory,
  createPreflightRoot,
  gitCleanCheckArgs,
  prepareCandidateCommandEnv,
  resolveBuildEnv,
  resolveDevPreflightLintEnv,
  resolveGitNoLazyFetchArgs,
  resetPreflightCandidateWorktree,
  type StepFactory,
  shouldInstallWithoutScriptsOnWindows,
  shouldRunDevPreflightLint,
} from "./update-runner-git-commands.js";
import { prepareGitCandidateNodeRuntime } from "./update-runner-git-node-preflight.js";
import {
  hasSameReplayConflictObjects,
  LOCAL_REPLAY_CONFLICT_REASON,
  replayLocalCommits,
} from "./update-runner-git-replay.js";
import { readGitTargetSchemaVersions } from "./update-runner-git-schema.js";
import {
  createGitCandidateReader,
  isInterruptedGitStep,
  resolveExplicitGitPreflightTarget,
  runClassifiedGitStep,
  runGitCleanCheckStep,
} from "./update-runner-git-steps.js";
import type { CommandRunner, UpdateRunResult, UpdateRunnerOptions } from "./update-runner-types.js";
import type { UpdateStepResult } from "./update-step-result.js";

const PREFLIGHT_WORKTREE_DIRNAME = process.platform === "win32" ? "wt" : "worktree";

type GitCandidatePreflightResult =
  | {
      status: "ok";
      candidateSha: string;
      replayedRoot?: string;
      walk?: DevUpdateWalk;
    }
  | { status: "error" | "skipped"; reason: NonNullable<UpdateRunResult["reason"]> };

type PreflightCandidateResult =
  | { status: "ok"; candidateSha: string; inPlace?: true }
  | { status: "manager-unavailable"; reason: string }
  | {
      status:
        | "failed"
        | "insufficient-space"
        | "node-runtime-incompatible"
        | "stopped"
        | "replay-timeout";
      /** Paths Git left unmerged when replaying local commits onto this candidate. */
      replayConflictPaths?: string[];
    };

async function testPreflightCandidate(
  params: (GitBuildOptions | GitCandidateSelection) & {
    worktreeDir: string;
    preflightRoot: string;
    sha: string;
    rebaseFrom?: string;
    runLint: boolean;
    commitConfig: string[];
    mergeLocalHistory: boolean;
  },
): Promise<PreflightCandidateResult> {
  const handedOffWalk = params.devTarget?.mode === "detached" && params.devTarget.walk;
  const structuralFailure = (step?: UpdateStepResult): PreflightCandidateResult => ({
    status:
      step && classifyPreflightFailure(step) === "insufficient-space"
        ? "insufficient-space"
        : "selection" in params || handedOffWalk
          ? "stopped"
          : "failed",
  });
  if (!(await resetPreflightCandidateWorktree(params.worktreeDir, params.workStep))) {
    return structuralFailure(params.steps.at(-1));
  }
  const runCandidateCheck = async (
    name: string,
    argv: string[],
    env?: NodeJS.ProcessEnv,
    factory = params.workStep,
  ) => {
    const check = factory(`preflight-${name}`, argv, params.worktreeDir, env);
    return runClassifiedGitStep(check, (result) => (isFailedUpdateStep(result) ? result : null));
  };
  const checkout = await runCandidateCheck("checkout", [
    "git",
    "-C",
    params.worktreeDir,
    "checkout",
    "--detach",
    params.sha,
  ]);
  if (checkout) {
    return structuralFailure(checkout);
  }
  if (params.rebaseFrom) {
    const rebaseFrom = params.rebaseFrom;
    const replay = await replayLocalCommits({ ...params, rebaseFrom });
    if (replay) {
      return replay.status === "failed" && !replay.replayConflictPaths?.length
        ? structuralFailure()
        : replay;
    }
  }
  const candidateHead = await params.runCommand(
    ["git", "-C", params.worktreeDir, "rev-parse", "HEAD"],
    {
      cwd: params.worktreeDir,
      timeoutMs: params.timeoutMs,
    },
  );
  if (candidateHead.code !== 0 || !candidateHead.stdout.trim()) {
    return structuralFailure();
  }
  const candidateSha = candidateHead.stdout.trim();
  // A local rebase can change package metadata from the fetched base revision.
  await params.beforeCandidate?.(candidateSha);
  await params.referenceSource?.copyBuildInputs(params.worktreeDir);
  const nodeRuntime = await prepareGitCandidateNodeRuntime(
    params.worktreeDir,
    params.defaultCommandEnv,
  );
  if (nodeRuntime.step) {
    params.steps.push(nodeRuntime.step);
    return { status: "node-runtime-incompatible" };
  }
  const release = "selection" in params ? params.selection.release : undefined;
  if ("selection" in params && (!release || !(await release.admit(candidateSha)))) {
    return { status: "ok", candidateSha, ...(release ? { inPlace: true } : {}) };
  }
  if (
    params.frozenLockfile &&
    !parsePnpmPackageManagerVersion(await readPackageManagerSpec(params.worktreeDir))
  ) {
    return { status: "manager-unavailable", reason: "immutable-pnpm-pin-required" };
  }
  if (release) {
    nodeRuntime.env.GIT_COMMIT = candidateSha;
  }
  if (params.referenceSource) {
    const version = parsePnpmPackageManagerVersion(
      await readPackageManagerSpec(params.worktreeDir),
    );
    const probe = await runStep({
      ...params.step(
        "preflight-package-manager",
        ["pnpm", "--version"],
        params.worktreeDir,
        nodeRuntime.env,
      ),
      runCommand: async (argv, options) => {
        const result = version
          ? await params.runCommand(argv, options)
          : { code: 1, stdout: "", stderr: "" };
        return version && result.stdout.trim() === version
          ? result
          : {
              ...result,
              code: 1,
              stderr:
                "Reference source updates require an exact pnpm packageManager pin supported by the scoped Corepack shim. Repair Corepack or the candidate pin, then retry.",
            };
      },
    });
    if (isFailedUpdateStep(probe)) {
      return { status: "manager-unavailable", reason: "reference-source-pnpm-unavailable" };
    }
  }
  const manager: Awaited<ReturnType<typeof resolveUpdateBuildManager>> = params.referenceSource
    ? { kind: "resolved", manager: "pnpm", fallback: false }
    : await resolveUpdateBuildManager(
        params.runCommand,
        params.worktreeDir,
        params.timeoutMs,
        nodeRuntime.env,
        { timeoutMs: params.workTimeoutMs },
      );
  if (manager.kind === "missing-required") {
    params.steps.push({
      name: "preflight-package-manager",
      command: `resolve ${manager.preferred} package manager`,
      cwd: params.worktreeDir,
      durationMs: 0,
      exitCode: 1,
      stderrTail: manager.reason,
    });
    return { status: "manager-unavailable", reason: manager.reason };
  }
  let restoreWorkspace: (() => Promise<void>) | undefined;
  try {
    const preferIgnoreScripts =
      !params.referenceSource && shouldInstallWithoutScriptsOnWindows(manager.manager);
    const installArgv = [
      manager.manager,
      "install",
      ...(preferIgnoreScripts
        ? ["--ignore-scripts"]
        : manager.fallback && manager.manager === "npm"
          ? ["--no-package-lock", "--legacy-peer-deps"]
          : []),
    ];
    const installName = preferIgnoreScripts ? "deps-install-ignore-scripts" : "deps-install";
    if (params.referenceSource || params.frozenLockfile) {
      installArgv.push("--frozen-lockfile");
    }
    const candidateCommand = await prepareCandidateCommandEnv(
      manager.manager,
      manager.env ?? nodeRuntime.env,
      params.worktreeDir,
      params.runCommand,
      params.timeoutMs,
    );
    restoreWorkspace = candidateCommand.restoreWorkspace;
    const scriptArgs = (script: string) =>
      manager.manager === "pnpm" ? ["pnpm", script] : [manager.manager, "run", script];
    const buildEnv = resolveBuildEnv(
      candidateCommand.env,
      path.join(params.artifactRoot, ".artifacts", "build-all-cache"),
    );
    buildEnv.sourceRuntimePrepared = params.sourceRuntimePrepared?.toString();
    let failure =
      (await runCandidateCheck(installName, installArgv, candidateCommand.env)) ??
      (await runCandidateCheck("build", scriptArgs("build"), buildEnv));
    if (
      !failure &&
      (await resolveControlUiAssetHealth({ root: params.worktreeDir })).kind !== "ready"
    ) {
      failure = await runCandidateCheck("ui-build", scriptArgs("ui:build"), candidateCommand.env);
    }
    if (
      !failure &&
      (await resolveControlUiAssetHealth({ root: params.worktreeDir })).kind !== "ready"
    ) {
      params.steps.push({
        name: "preflight-ui-assets-verify",
        command: "verify startup assets",
        cwd: params.worktreeDir,
        durationMs: 0,
        exitCode: 1,
        stderrTail: "Update Control UI startup assets are missing or incomplete",
      });
      return { status: "failed" };
    }
    if (!failure && params.runLint) {
      failure = await runCandidateCheck(
        "lint",
        scriptArgs("lint"),
        resolveDevPreflightLintEnv(candidateCommand.env),
      );
    }
    if (failure) {
      if (
        (release || handedOffWalk) &&
        (failure.exitCode === null ||
          isInterruptedGitStep(failure) ||
          failure.killed ||
          failure.outputLimitExceeded ||
          (failure.termination && failure.termination !== "exit"))
      ) {
        return structuralFailure(failure);
      }
      return { status: classifyPreflightFailure(failure) };
    }
    await release?.finish(candidateSha, params.worktreeDir, candidateCommand.env);
    if (restoreWorkspace) {
      const restore = restoreWorkspace;
      restoreWorkspace = undefined;
      await restore();
    }
    params.steps.push(...((await params.validateCandidate?.(params.worktreeDir)) ?? []));
    // Verify repairs preserve the selected source before publishing the release.
    const { result: cleanCheck } = await runGitCleanCheckStep(
      params.step(
        "preflight-update-clean-check",
        params.referenceSource
          ? ["git", "-C", params.worktreeDir, "status", "--porcelain", "--untracked-files=no"]
          : gitCleanCheckArgs(params.worktreeDir),
        params.worktreeDir,
      ),
    );
    if (isFailedUpdateStep(cleanCheck)) {
      return structuralFailure(cleanCheck);
    }
    const sourceCheck = await runCandidateCheck(
      "update-source-check",
      ["git", "-C", params.worktreeDir, "diff", "--quiet", candidateSha, "--"],
      undefined,
      params.step,
    );
    if (sourceCheck) {
      sourceCheck.stderrTail =
        "Update source differs from the selected commit. Repair the source revision before retrying the update.";
      return structuralFailure(sourceCheck);
    }
    await params.prepareCandidate?.(params.worktreeDir, params.preflightRoot);
    return { status: "ok", candidateSha };
  } finally {
    try {
      await restoreWorkspace?.();
    } finally {
      await manager.cleanup?.();
    }
  }
}

type GitBuildOptions = {
  gitRoot: string;
  artifactRoot: string;
  devTarget?: DevUpdateTarget;
  refreshedRemotes: readonly string[];
  devSource?: GitFetchTarget & { revision?: string };
  targetRevision?: string;
  beforeSha?: string | null;
  referenceSource?: {
    branch: string;
    copyBuildInputs: (candidateRoot: string) => Promise<void>;
  };
  beforeRuntimeVerified: boolean;
  sourceRuntimePrepared?: boolean;
  /** Immutable releases must build exactly the candidate's recorded dependency graph. */
  frozenLockfile?: boolean;
  /** Build in this release worktree, under `prefix`, instead of a temporary one. */
  release?: { prefix: string; worktreeDir: string };
  validateCandidate: UpdateRunnerOptions["validateCandidate"];
  prepareCandidate?: (root: string, cleanupRoot: string) => Promise<void>;
  retainCleanup?: (cleanup: () => Promise<boolean>) => boolean;
  needsCheckoutMain: boolean;
  runCommand: CommandRunner;
  timeoutMs: number;
  defaultCommandEnv: NodeJS.ProcessEnv | undefined;
  steps: UpdateStepResult[];
  step: StepFactory;
  workStep: StepFactory;
  workTimeoutMs?: number;
  beforeCandidate: (revision: string) => Promise<void>;
};

type GitCandidateSelection = Omit<GitBuildOptions, "beforeCandidate" | "validateCandidate"> & {
  /** Release staging belongs to its publisher, including cleanup on refusal. */
  selection: {
    staging?: string;
    release?: {
      admit: (sha: string) => Promise<boolean>;
      finish: (sha: string, root: string, env: NodeJS.ProcessEnv) => Promise<void>;
    };
    onReplaySkipped?: (message: string) => Promise<void>;
  };
  beforeCandidate?: never;
  validateCandidate?: never;
};

export function runGitCandidatePreflight(params: GitBuildOptions) {
  return selectGitCandidate(params);
}

export async function selectGitCandidate(
  params: GitBuildOptions | GitCandidateSelection,
): Promise<GitCandidatePreflightResult> {
  const selection = "selection" in params ? params.selection : undefined;
  const walk = params.devTarget?.mode === "detached" ? params.devTarget.walk : undefined;
  const git = createGitCandidateReader(params.gitRoot, params.runCommand, params.timeoutMs);
  const step = createGitStepFactory(params.gitRoot, params.step);
  if (params.referenceSource) {
    if (!params.targetRevision || !params.beforeSha) {
      throw new Error("Reference source preparation requires the original HEAD and pinned target.");
    }
    if (params.referenceSource.branch === DEV_BRANCH) {
      const ancestry = await runStep(
        step(
          "reference-source-fast-forward",
          "merge-base",
          "--is-ancestor",
          params.beforeSha,
          params.targetRevision,
        ),
      );
      if (isFailedUpdateStep(ancestry)) {
        return { status: "error", reason: "reference-source-not-fast-forward" };
      }
    }
  }
  const devTargetRef = params.devTarget
    ? normalizeNullableString(resolveDevUpdateTargetRevision(params.devTarget))
    : null;
  let candidates: string[];
  let localDevBranchSha: string | undefined;
  if (params.targetRevision) {
    const result = await params.runCommand(
      ["git", "-C", params.gitRoot, "rev-parse", `${params.targetRevision}^{commit}`],
      {
        cwd: params.gitRoot,
        timeoutMs: params.timeoutMs,
      },
    );
    if (result.code !== 0 || !result.stdout.trim()) {
      return { status: "error", reason: "no-target-sha" };
    }
    candidates = [result.stdout.trim()];
  } else if (devTargetRef) {
    const targetSha = await resolveExplicitGitPreflightTarget({ ...params, devTargetRef });
    if (!targetSha) {
      return { status: "error", reason: "no-target-sha" };
    }
    candidates = [targetSha, ...(walk?.older ?? [])];
    if (params.devTarget?.mode === "tracked") {
      const ancestryStep = await runStep(
        step(
          "tracked-target-ancestry",
          "merge-base",
          "--is-ancestor",
          targetSha,
          `${params.devSource?.revision ?? params.devTarget.upstreamRef}^{commit}`,
        ),
      );
      if (isFailedUpdateStep(ancestryStep)) {
        return { status: "error", reason: "tracked-upstream-invalid" };
      }
    }
  } else {
    if (selection) {
      localDevBranchSha =
        (await git(
          ["rev-parse", "--verify", "--quiet", `refs/heads/${DEV_BRANCH}^{commit}`],
          true,
        )) || undefined;
    } else if (params.needsCheckoutMain) {
      const localMainStep = await runStep(
        step("git-show-branch", "show-ref", "--verify", `refs/heads/${DEV_BRANCH}`),
      );
      if (isInterruptedGitStep(localMainStep)) {
        return { status: "error", reason: "preflight-no-good-commit" };
      }
      if (localMainStep.exitCode === 0) {
        localDevBranchSha = localMainStep.stdoutTail?.trim().split(" ")[0];
      }
    }
    const readGit = async (...args: string[]) => {
      const result = await runStep(step("upstream-check", ...args));
      return !isFailedUpdateStep(result) ? result.stdoutTail?.trim() || null : null;
    };
    const source = params.devSource;
    if (!source || (source.remote !== "." && !params.refreshedRemotes.includes(source.remote))) {
      return { status: "skipped", reason: "no-upstream" };
    }
    const revision = await resolveGitUpdateTrackingRef(readGit, DEV_BRANCH, source);
    if (!revision) {
      return { status: "skipped", reason: "no-upstream" };
    }
    const upstreamSha = await readGit("rev-parse", "--verify", `${revision}^{commit}`);
    if (!upstreamSha) {
      return { status: "error", reason: "no-upstream-sha" };
    }
    const revListStep = await runStep(
      step("git-rev-list", "rev-list", `--max-count=${DEV_UPDATE_CANDIDATE_LIMIT}`, upstreamSha),
    );
    if (isFailedUpdateStep(revListStep)) {
      return { status: "error", reason: "preflight-revlist-failed" };
    }
    candidates = normalizeStringEntries((revListStep.stdoutTail ?? "").split("\n"));
    if (candidates.length === 0) {
      return { status: "error", reason: "preflight-no-candidates" };
    }
  }

  // Reference builds must consume operator inputs even when their Git HEAD is current.
  // Source identity alone cannot prove the installed build is complete.
  const canSkipActivation = !params.referenceSource && params.beforeRuntimeVerified;
  let noLazyFetchArgs: string[] = [];
  let rebaseFrom = params.referenceSource
    ? params.referenceSource.branch === DEV_BRANCH
      ? undefined
      : (params.beforeSha ?? undefined)
    : !params.targetRevision && !params.devTarget
      ? params.needsCheckoutMain
        ? localDevBranchSha
        : (params.beforeSha ?? undefined)
      : undefined;

  if (rebaseFrom && !params.referenceSource) {
    noLazyFetchArgs = await resolveGitNoLazyFetchArgs(params.runCommand, {
      cwd: params.gitRoot,
      timeoutMs: params.timeoutMs,
    });
    const relation = await runClassifiedGitStep(
      step("preflight-local-history", ...noLazyFetchArgs, "merge-base", rebaseFrom, candidates[0]!),
      (result) => {
        if (
          result.exitCode === 1 &&
          !isInterruptedGitStep(result) &&
          !result.killed &&
          !result.outputLimitExceeded &&
          (!result.termination || result.termination === "exit")
        ) {
          rebaseFrom = undefined;
          result.advisory = {
            kind: "recoverable-maintenance",
            message: selection
              ? "Local main has no visible shared history with the update target; preparing upstream. Local branches are unchanged."
              : "Local main has no visible shared history with the update target (shallow or unrelated history); validating upstream without replay. Excluded commits are preserved before main moves.",
          };
        }
        return result;
      },
    );
    if (relation.advisory) {
      await selection?.onReplaySkipped?.(relation.advisory.message);
    }
    if (selection && relation.stdoutTail?.trim() === rebaseFrom) {
      // Local main is already upstream. Do not replay its incompatible tip onto a fallback.
      rebaseFrom = undefined;
    } else if (selection && relation.stdoutTail?.trim() === candidates[0] && rebaseFrom) {
      candidates = [rebaseFrom]; // The local commit already contains upstream.
      rebaseFrom = undefined;
    }
    if (isFailedUpdateStep(relation)) {
      return { status: "error", reason: "preflight-no-good-commit" };
    }
  }

  const checkNodeRuntime = async (sha: string) => {
    if (params.referenceSource || (canSkipActivation && sha === params.beforeSha)) {
      return true;
    }
    // A local rebase can change the manifest; its final runtime check owns that result.
    if (
      rebaseFrom &&
      (
        await params.runCommand(
          ["git", "-C", params.gitRoot, "merge-base", "--is-ancestor", rebaseFrom, sha],
          { cwd: params.gitRoot, timeoutMs: params.timeoutMs },
        )
      ).code !== 0
    ) {
      return true;
    }
    const target = await readGitTargetSchemaVersions({
      ...params,
      root: params.gitRoot,
      revision: sha,
    });
    if (target.status !== "ok") {
      return true;
    }
    const runtime = await prepareGitCandidateNodeRuntime(
      params.artifactRoot,
      params.defaultCommandEnv,
      "package-tooling",
      target.nodeEngine,
    );
    if (!runtime.step) {
      return true;
    }
    params.steps.push(runtime.step);
    return false;
  };
  while (candidates.length > 0 && !(await checkNodeRuntime(candidates[0]!))) {
    candidates.shift();
  }
  if (candidates.length === 0) {
    return { status: "error", reason: "preflight-node-runtime-incompatible" };
  }
  const preflightBaseSha = candidates[0]!;
  if (canSkipActivation && preflightBaseSha === params.beforeSha) {
    return { status: "skipped", reason: "already-current" };
  }

  const handoff = (candidateSha: string, index: number): GitCandidatePreflightResult => {
    const older = candidates.slice(index + 1);
    return {
      status: "ok",
      candidateSha,
      ...(selection?.release && older.length ? { walk: { older, replayFrom: rebaseFrom } } : {}),
    };
  };
  const selectWithoutBuild = async (sha: string) =>
    selection && !rebaseFrom && !(await selection.release?.admit(sha));
  if (await selectWithoutBuild(preflightBaseSha)) {
    return handoff(preflightBaseSha, 0);
  }
  if (selection && !selection.staging) {
    throw new Error("Replaying local main requires a candidate worktree.");
  }
  // Worktree checkout can execute filters, and subsequent checks run target code.
  // Admit its metadata before either operation, then admit each distinct fallback.
  await params.beforeCandidate?.(preflightBaseSha);
  let preflightRoot: string;
  try {
    preflightRoot =
      selection?.staging ??
      params.release?.prefix ??
      (await createPreflightRoot(params.artifactRoot));
  } catch (error) {
    return {
      status: "error",
      reason: hasErrnoCode(error, "ENOSPC")
        ? "preflight-insufficient-space"
        : "preflight-worktree-failed",
    };
  }
  const worktreeDir =
    params.release?.worktreeDir ??
    path.join(preflightRoot, selection ? "openclaw" : PREFLIGHT_WORKTREE_DIRNAME);
  let tested: PreflightCandidateResult | undefined;
  let replayConflict: { sha: string; paths: string[]; base?: string } | undefined;
  // Stays true only while every candidate was rejected by a local replay conflict.
  let onlyReplayConflicts = true;
  let cleanupUncertain = false;
  try {
    const argv = gitCandidateWorktreeArgv(params.gitRoot, worktreeDir, preflightBaseSha);
    const worktreeStep = await runStep(params.workStep("preflight-worktree", argv, params.gitRoot));
    if (isFailedUpdateStep(worktreeStep)) {
      return {
        status: "error",
        reason:
          classifyPreflightFailure(worktreeStep) === "insufficient-space"
            ? "preflight-insufficient-space"
            : "preflight-worktree-failed",
      };
    }
    const commitConfig: string[] = [];
    if (selection || walk?.replayFrom) {
      for (const [key, fallback] of Object.entries({
        "user.name": "OpenClaw",
        "user.email": "openclaw@localhost",
      })) {
        if (!(await git(["-C", worktreeDir, "config", "--get", key], true))) {
          commitConfig.push(`${key}=${fallback}`);
        }
      }
    }
    for (const [index, sha] of candidates.entries()) {
      if (index === 1 && walk?.replayFrom) {
        rebaseFrom = walk.replayFrom;
        noLazyFetchArgs = await resolveGitNoLazyFetchArgs(params.runCommand, {
          cwd: params.gitRoot,
          timeoutMs: params.timeoutMs,
        });
      }
      if (canSkipActivation && sha === params.beforeSha) {
        return { status: "skipped", reason: "already-current" };
      }
      let replayBase: string | undefined;
      let mergeLocalHistory = false;
      if ((selection || walk) && rebaseFrom) {
        replayBase = await git([...noLazyFetchArgs, "merge-base", rebaseFrom, sha], true);
        if (!replayBase) {
          continue;
        }
        mergeLocalHistory = Boolean(
          await git(["rev-list", "--merges", "-1", `${sha}..${rebaseFrom}`]),
        );
      }
      if (
        rebaseFrom &&
        !mergeLocalHistory &&
        replayConflict &&
        replayConflict.base === replayBase &&
        (await hasSameReplayConflictObjects({ ...params, worktreeDir }, replayConflict, sha))
      ) {
        // Replaying here would stop on the same conflict; keep walking back.
        continue;
      }
      if (sha !== preflightBaseSha) {
        if (!(await checkNodeRuntime(sha))) {
          onlyReplayConflicts = false;
          continue;
        }
        if (await selectWithoutBuild(sha)) {
          return handoff(sha, index);
        }
        await params.beforeCandidate?.(sha);
      }
      const testCandidate = () =>
        testPreflightCandidate({
          ...params,
          worktreeDir,
          commitConfig,
          mergeLocalHistory,
          preflightRoot,
          sha,
          rebaseFrom,
          runLint: !params.targetRevision && shouldRunDevPreflightLint(),
        });
      let candidate = await testCandidate();
      if (candidate.status === "replay-timeout") {
        await selection?.onReplaySkipped?.(
          "Local commit replay timed out; preparing upstream. Local branches are unchanged.",
        );
        // Retry only this candidate clean, then keep the original walk-back order.
        rebaseFrom = undefined;
        candidate = await testCandidate();
      }
      if (candidate.status === "ok" && candidate.inPlace) {
        return handoff(candidate.candidateSha, index);
      }
      if (
        candidate.status === "stopped" ||
        (selection?.release &&
          candidate.status === "manager-unavailable" &&
          candidate.reason !== "immutable-pnpm-pin-required")
      ) {
        onlyReplayConflicts = false;
        tested = candidate;
        break;
      }
      if (candidate.status === "failed" && candidate.replayConflictPaths) {
        replayConflict = mergeLocalHistory
          ? undefined
          : { sha, paths: candidate.replayConflictPaths, base: replayBase };
      } else {
        onlyReplayConflicts = false;
      }
      // Node requirements and package managers can differ across older revisions.
      if (candidate.status === "ok" || candidate.status === "insufficient-space") {
        tested = candidate;
        break;
      }
      // Preserve build failures over manager failures, and manager failures over
      // runtime-only rejection when a compatible candidate was attempted.
      const runtimeMismatch = candidate.status === "node-runtime-incompatible";
      if (tested?.status !== "failed" && (!runtimeMismatch || !tested)) {
        tested = candidate;
      }
    }
  } catch (error) {
    cleanupUncertain = hasCommandProcessCleanupError(error);
    throw error;
  } finally {
    if (!selection && !cleanupUncertain) {
      const cleanup = () =>
        cleanupGitPreflight(params, worktreeDir, preflightRoot).catch(async (error: unknown) => {
          await warnOnUpdateCleanupFailure(error, preflightRoot, async (message) => {
            const warning = params.steps.findLast((entry) => entry.name === "preflight-cleanup");
            if (!warning) {
              return console.warn(message);
            }
            warning.advisory = { kind: "recoverable-maintenance", message };
            const { progress, stepIndex: index, totalSteps: total } = step(warning.name);
            await progress?.onStepComplete?.({ ...warning, index, total });
          });
          return false;
        });
      // Failed candidates still need their private Git repository until cleanup settles.
      if (!params.retainCleanup?.(cleanup)) {
        await cleanup();
      }
    }
  }
  if (tested?.status !== "ok") {
    return {
      status: "error",
      reason:
        tested?.status === "insufficient-space"
          ? "preflight-insufficient-space"
          : tested?.status === "manager-unavailable"
            ? tested.reason
            : tested?.status === "node-runtime-incompatible"
              ? "preflight-node-runtime-incompatible"
              : replayConflict && onlyReplayConflicts
                ? LOCAL_REPLAY_CONFLICT_REASON
                : "preflight-no-good-commit",
    };
  }
  return {
    status: "ok",
    candidateSha: tested.candidateSha,
    ...(selection ? { replayedRoot: worktreeDir } : {}),
  };
}
