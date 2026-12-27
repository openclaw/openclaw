import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { gitCommandArgv } from "./git-exec.js";
import { createUpdateFailureFact } from "./update-failure-facts.js";
import { isFailedUpdateStep } from "./update-run-step.js";
import { classifyPreflightFailure, type StepFactory } from "./update-runner-git-commands.js";
import {
  abortGitPreflightRebase,
  isInterruptedGitStep,
  runClassifiedGitStep,
} from "./update-runner-git-steps.js";
import type { CommandRunner } from "./update-runner-types.js";
import type { UpdateStepResult } from "./update-step-result.js";

export const DEV_UPDATE_CANDIDATE_LIMIT = 10;
const LOCAL_REPLAY_TIMEOUT_MS = 10 * 60_000;
export const LOCAL_REPLAY_CONFLICT_REASON = "preflight-local-replay-conflict";
const REPLAY_CONFLICT_COMPARE_MAX_PATHS = 64;

type ReplayConflictGit = { worktreeDir: string; runCommand: CommandRunner; timeoutMs: number };

type ReplayProbeResult = Awaited<ReturnType<CommandRunner>>;

const isInterruptedProbe = (result: ReplayProbeResult) =>
  result.termination === "signal" ||
  Boolean(result.signal) ||
  result.code === 130 ||
  result.code === 143;

async function readReplayConflictPaths(
  params: ReplayConflictGit,
  rebase: UpdateStepResult,
  localHead: "REBASE_HEAD" | "MERGE_HEAD",
): Promise<string[] | null> {
  const git = ["git", "-C", params.worktreeDir];
  const options = { cwd: params.worktreeDir, timeoutMs: params.timeoutMs };
  const unmerged = await params.runCommand(
    [...git, "diff", "--name-only", "--diff-filter=U", "-z"],
    options,
  );
  if (isInterruptedProbe(unmerged)) {
    return null;
  }
  const paths = unmerged.code === 0 ? unmerged.stdout.split("\0").filter(Boolean) : [];
  if (paths.length === 0) {
    return [];
  }
  const commit = await params.runCommand(
    [...git, "rev-parse", "--short", "--verify", "--quiet", localHead],
    options,
  );
  if (isInterruptedProbe(commit)) {
    return null;
  }
  const sha = commit.code === 0 ? commit.stdout.trim() : "";
  const check = rebase.name;
  rebase.failureFacts = [
    {
      check,
      code: LOCAL_REPLAY_CONFLICT_REASON,
      message: `${sha ? `Local commit ${sha}` : "A local commit"} conflicts with the update target in ${paths.length} path(s): ${paths.join(", ")}`,
    },
    ...paths
      .slice(0, 4)
      .map((affectedKey) => ({ check, code: LOCAL_REPLAY_CONFLICT_REASON, affectedKey })),
  ].map((fact) => createUpdateFailureFact(fact));
  return paths;
}

export async function hasSameReplayConflictObjects(
  params: ReplayConflictGit,
  conflict: { sha: string; paths: string[] },
  sha: string,
): Promise<boolean> {
  const { paths } = conflict;
  if (paths.length === 0 || paths.length > REPLAY_CONFLICT_COMPARE_MAX_PATHS) {
    return false;
  }
  const result = await params.runCommand(
    [
      "git",
      "-C",
      params.worktreeDir,
      "rev-parse",
      ...[conflict.sha, sha].flatMap((revision) => paths.map((file) => `${revision}:${file}`)),
    ],
    { cwd: params.worktreeDir, timeoutMs: params.timeoutMs },
  );
  if (isInterruptedProbe(result)) {
    throw new Error("Git was interrupted while comparing the conflicted update candidates.");
  }
  const objects = result.code === 0 ? result.stdout.trim().split(/\s+/u) : [];
  return (
    objects.length === paths.length * 2 &&
    paths.every((_, index) => {
      const object = objects[index];
      return Boolean(object) && object === objects[index + paths.length];
    })
  );
}

export async function replayLocalCommits(
  params: ReplayConflictGit & {
    sha: string;
    rebaseFrom: string;
    referenceSource?: unknown;
    mergeLocalHistory?: boolean;
    commitConfig?: string[];
    step: StepFactory;
    workStep: StepFactory;
  },
): Promise<{
  status: "failed" | "insufficient-space" | "stopped" | "replay-timeout";
  replayConflictPaths?: string[];
} | null> {
  const git = gitCommandArgv(params.worktreeDir, []);
  const replayStep = async (name: string, argv: string[]) => {
    const check = params.workStep(`preflight-${name}`, argv, params.worktreeDir);
    if (!params.referenceSource) {
      check.timeoutMs = Math.min(
        check.timeoutMs ?? Infinity,
        resolveTimeoutMs("infra.local-replay", LOCAL_REPLAY_TIMEOUT_MS),
      );
    }
    return runClassifiedGitStep(check, (result) => {
      const failed = isFailedUpdateStep(result);
      if (
        !params.referenceSource &&
        (result.termination === "timeout" || result.termination === "no-output-timeout")
      ) {
        result.advisory = {
          kind: "recoverable-maintenance",
          message:
            "Local commit replay exceeded its deadline; validating this candidate without replay.",
        };
      }
      return failed ? result : null;
    });
  };
  const source = await replayStep("local-checkout", [
    ...git,
    "checkout",
    "--detach",
    params.mergeLocalHistory ? params.sha : params.rebaseFrom,
  ]);
  const commitGit = gitCommandArgv(params.worktreeDir, [], params.commitConfig);
  const rebase =
    source ??
    (params.mergeLocalHistory
      ? await replayStep("merge", [
          ...commitGit,
          "merge",
          "--no-ff",
          "--no-edit",
          params.rebaseFrom,
        ])
      : await replayStep("rebase", [
          ...commitGit,
          "-c",
          "rebase.updateRefs=false",
          "rebase",
          ...(params.referenceSource ? ["--rebase-merges"] : []),
          params.sha,
        ]));
  if (!rebase) {
    return null;
  }
  const replayConflictPaths =
    !source &&
    !params.referenceSource &&
    !isInterruptedGitStep(rebase) &&
    !rebase.killed &&
    !rebase.outputLimitExceeded &&
    (!rebase.termination || rebase.termination === "exit")
      ? await readReplayConflictPaths(
          params,
          rebase,
          params.mergeLocalHistory ? "MERGE_HEAD" : "REBASE_HEAD",
        )
      : [];
  if (
    !replayConflictPaths ||
    isInterruptedGitStep(rebase) ||
    (!source &&
      (params.mergeLocalHistory
        ? await runClassifiedGitStep(
            params.step(
              "preflight-merge-reset",
              [...git, "reset", "--hard", params.sha],
              params.worktreeDir,
            ),
            isFailedUpdateStep,
          )
        : await abortGitPreflightRebase(
            params.step(
              "preflight-rebase-abort",
              [...git, "rebase", "--abort"],
              params.worktreeDir,
            ),
          )))
  ) {
    return { status: "stopped" };
  }
  const failure = classifyPreflightFailure(rebase);
  if (failure === "insufficient-space") {
    return { status: failure };
  }
  if (
    !params.referenceSource &&
    (rebase.termination === "timeout" || rebase.termination === "no-output-timeout")
  ) {
    return { status: "replay-timeout" };
  }
  return {
    status: failure,
    ...(replayConflictPaths.length > 0 ? { replayConflictPaths } : {}),
  };
}
