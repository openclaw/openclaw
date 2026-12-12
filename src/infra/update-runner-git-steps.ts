import fs from "node:fs/promises";
import path from "node:path";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { ignoreMissingPath } from "./errno.js";
import { normalizeGitPathForFilesystem } from "./git-exec.js";
import { gitCommandName } from "./git-network-retry.js";
import { createUpdateErrorFact } from "./update-failure-facts.js";
import { assertCompleteGitCommand, isUnsetGitConfigRead } from "./update-git-metadata.js";
import { isFailedUpdateStep } from "./update-run-step.js";
import { reportUpdateStepCompletion, runStep } from "./update-runner-command.js";
import {
  buildDevTargetRefResolutionCandidates,
  createGitStepFactory,
  resolveTagFetchRef,
  type StepFactory,
} from "./update-runner-git-commands.js";
import type { RunStepOptions } from "./update-runner-types.js";
import type { UpdateStepResult } from "./update-step-result.js";

/** Preserve full bounded machine output locally; history and progress retain diagnostic tails. */
export function runGitMetadataStep<T>(
  options: RunStepOptions,
  classify: (result: UpdateStepResult, stdout: string) => T,
): Promise<T> {
  let stdout = "";
  const metadata = {
    ...options,
    runCommand: async (...args: Parameters<RunStepOptions["runCommand"]>) => {
      const result = await options.runCommand(args[0], {
        ...args[1],
        terminateOnOutputLimit: true,
      });
      options.signal?.throwIfAborted();
      assertCompleteGitCommand(result);
      stdout = result.stdout;
      return result;
    },
  };
  const project = (result: UpdateStepResult) => classify(result, stdout);
  return gitCommandName(options.argv.slice(1)) === "config"
    ? runGitConfigReadStep(metadata, project)
    : runClassifiedGitStep(metadata, project);
}

export function isInterruptedGitStep(step: UpdateStepResult): boolean {
  return (
    step.termination !== "timeout" &&
    step.termination !== "no-output-timeout" &&
    (step.termination === "signal" ||
      Boolean(step.signal) ||
      step.exitCode === 130 ||
      step.exitCode === 143)
  );
}

/** Git can time out during history inspection, before it has a rebase to abort. */
export async function abortGitPreflightRebase(
  options: RunStepOptions,
): Promise<UpdateStepResult | null> {
  const { state, stdout } = await runGitMetadataStep(
    {
      ...options,
      name: "preflight-rebase-state",
      argv: ["git", "-C", options.cwd, "rev-parse", "--absolute-git-dir"],
    },
    (result, output) => ({ state: result, stdout: output }),
  );
  const gitDir = stdout.trim();
  if (isFailedUpdateStep(state) || !gitDir) {
    return state;
  }
  const active = await Promise.all(
    ["rebase-merge", "rebase-apply"].map((name) =>
      fs.stat(path.join(normalizeGitPathForFilesystem(gitDir), name)).catch(ignoreMissingPath),
    ),
  );
  // Permission and other inspection errors propagate; only ENOENT certifies absence.
  if (!active.some(Boolean)) {
    return null;
  }
  const aborted = await runStep(options);
  return isFailedUpdateStep(aborted) ? aborted : null;
}

export async function resolveExplicitGitPreflightTarget(params: {
  devTargetRef: string;
  refreshedRemotes: readonly string[];
  gitRoot: string;
  step: StepFactory;
  workStep: StepFactory;
}): Promise<string | null> {
  const step = createGitStepFactory(params.gitRoot, params.step);
  const workStep = createGitStepFactory(params.gitRoot, params.workStep);
  const warnings: string[] = [];
  for (const candidate of buildDevTargetRefResolutionCandidates(params.devTargetRef)) {
    if (
      candidate.startsWith("refs/remotes/") &&
      !params.refreshedRemotes.some((remote) => candidate.startsWith(`refs/remotes/${remote}/`))
    ) {
      continue;
    }
    const tagFetchRef = resolveTagFetchRef(candidate);
    if (tagFetchRef) {
      const remotes = await runGitMetadataStep(step("git-remote", "remote"), (result, stdout) =>
        isFailedUpdateStep(result) ? null : normalizeStringEntries(stdout.split("\n")),
      );
      if (!remotes) {
        return null;
      }
      let fetchedTag = false;
      for (const remote of remotes) {
        const options = workStep(
          "git-fetch-target-tag",
          "fetch",
          remote,
          `+${tagFetchRef}:${tagFetchRef}`,
        );
        const fetchOutcome = await runClassifiedGitStep(options, (fetchStep) => {
          const interrupted =
            fetchStep.termination === "signal" ||
            fetchStep.exitCode === 130 ||
            fetchStep.exitCode === 143;
          const fetchedSuccessfully = fetchStep.exitCode === 0 && !isFailedUpdateStep(fetchStep);
          if (!fetchedSuccessfully && !interrupted) {
            fetchStep.advisory = {
              kind: "recoverable-maintenance",
              message: `Could not fetch the requested tag from ${remote}; trying another remote. ${fetchStep.stderrTail ?? ""}`,
            };
            warnings.push(fetchStep.advisory.message);
          }
          if (warnings.length > 0) {
            fetchStep.warnings = [...warnings];
          }
          return { interrupted, fetchedSuccessfully };
        });
        if (fetchOutcome.interrupted) {
          return null;
        }
        if (fetchOutcome.fetchedSuccessfully) {
          fetchedTag = true;
          break;
        }
      }
      if (remotes.length > 0 && !fetchedTag) {
        continue;
      }
    }
    const shaStep = await runStep(step("git-resolve-target", "rev-parse", candidate));
    const sha = shaStep.stdoutTail?.trim();
    if (!isFailedUpdateStep(shaStep) && sha) {
      return sha;
    }
  }
  return null;
}

/** Publish completion only after the Git owner classifies its result. */
export async function runClassifiedGitStep<T>(
  options: RunStepOptions,
  classify: (result: UpdateStepResult) => T,
): Promise<T> {
  let completed: Parameters<typeof reportUpdateStepCompletion>[1] | undefined;
  let result: UpdateStepResult | undefined;
  let classified: T;
  try {
    result = await runStep({
      ...options,
      progress: {
        ...options.progress,
        onStepComplete: (step) => {
          completed = step;
        },
      },
    });
    classified = classify(result);
  } catch (error) {
    if (result) {
      // Native exit status remains intact; failure facts record the classifier's refusal.
      result.failureFacts = [
        createUpdateErrorFact(options.name, error, options.env),
        ...(result.failureFacts ?? []),
      ].slice(0, 5);
      delete result.advisory;
    }
    // Command and classification failures still owe the completion already recorded by runStep.
    if (completed) {
      await reportUpdateStepCompletion(
        options.progress,
        result
          ? {
              ...result,
              index: options.stepIndex,
              total: options.totalSteps,
            }
          : completed,
        { cause: error },
      );
    }
    throw error;
  }
  await reportUpdateStepCompletion(options.progress, {
    ...result!,
    index: options.stepIndex,
    total: options.totalSteps,
  });
  return classified;
}

/** Git config exits 1 without output for an unset key: a complete answer, not a failed read. */
export function runGitConfigReadStep(options: RunStepOptions): Promise<UpdateStepResult>;
export function runGitConfigReadStep<T>(
  options: RunStepOptions,
  classify: (result: UpdateStepResult) => T,
): Promise<T>;
export function runGitConfigReadStep<T>(
  options: RunStepOptions,
  classify?: (result: UpdateStepResult) => T,
) {
  return runClassifiedGitStep(options, (result) => {
    if (
      isUnsetGitConfigRead({
        code: result.exitCode,
        termination: result.termination,
        killed: result.killed,
        outputLimitExceeded: result.outputLimitExceeded,
        stdout: result.stdoutTail ?? "",
        stderr: result.stderrTail ?? "",
      })
    ) {
      result.exitCode = 0;
      delete result.failureFacts;
    }
    return classify ? classify(result) : result;
  });
}

// A successful Git status command does not imply a clean checkout.
export function runGitCleanCheckStep(options: RunStepOptions) {
  return runClassifiedGitStep(options, (result) => {
    const dirty = !isFailedUpdateStep(result) && Boolean(result.stdoutTail?.trim());
    if (dirty) {
      result.exitCode = 1;
      result.stderrTail = "This checkout has local changes. Installation has not started.";
    }
    return { result, dirty };
  });
}
