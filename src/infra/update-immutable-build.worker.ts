import fs from "node:fs/promises";
import path from "node:path";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { runCommandWithTimeout } from "../process/exec.js";
import { collectGitRuntimeErrors } from "./update-git-runtime.js";
import { UPDATE_NETWORK_TIMEOUT_MS } from "./update-network-budget.js";
import { runStep } from "./update-runner-command.js";
import type { StepFactory } from "./update-runner-git-commands.js";
import { runGitCandidatePreflight } from "./update-runner-git-preflight.js";
import type { CommandRunner } from "./update-runner-types.js";
import type { UpdateStepResult } from "./update-step-result.js";

async function build(): Promise<void> {
  if (process.geteuid?.() === 0) {
    throw new Error("Immutable builds require a non-root build account.");
  }
  const [stage, sha, deadline, workDeadline = "0", current, currentSha, networkDeadline] =
    process.argv.slice(2);
  if (
    !stage ||
    !current ||
    !currentSha ||
    !/^[a-f0-9]{40}$/u.test(currentSha) ||
    !sha ||
    !/^[a-f0-9]{40}$/u.test(sha)
  ) {
    throw new Error("Immutable builds require a private stage, exact SHA.");
  }
  const timeoutMs = Number(deadline);
  const workTimeoutMs = Number(workDeadline);
  const networkTimeoutMs =
    networkDeadline === undefined ? UPDATE_NETWORK_TIMEOUT_MS : Number(networkDeadline);
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    !Number.isSafeInteger(workTimeoutMs) ||
    workTimeoutMs < 0 ||
    !Number.isSafeInteger(networkTimeoutMs) ||
    networkTimeoutMs < 1 ||
    networkTimeoutMs > MAX_TIMER_TIMEOUT_MS
  ) {
    throw new Error("Invalid immutable build command deadline.");
  }
  await fs.access(stage, fs.constants.W_OK).catch((error: unknown) => {
    throw new Error(`Immutable build account cannot write private staging area ${stage}.`, {
      cause: error,
    });
  });
  const runCommand: CommandRunner = (argv, options) =>
    runCommandWithTimeout(argv, { ...options, killProcessTree: true });
  const steps: UpdateStepResult[] = [];
  const step: StepFactory = (name, argv, cwd, env) => ({
    name,
    argv,
    cwd,
    env,
    runCommand,
    timeoutMs,
    stepIndex: 0,
    totalSteps: 0,
    results: steps,
  });
  const command = async (name: string, argv: string[], cwd: string, fetch = false) => {
    for (let attempt = 0; ; attempt++) {
      const result = await runStep({
        ...step(name, argv, cwd),
        timeoutMs: fetch ? networkTimeoutMs : timeoutMs,
      });
      if (result.exitCode === 0 && (!result.termination || result.termination === "exit")) {
        return;
      }
      if (!fetch || attempt === 1 || result.termination === "signal") {
        throw new Error(`${name} failed: ${result.stderrTail ?? ""}`);
      }
      process.stderr.write(`${name} failed; retrying with retained local objects.\n`);
    }
  };
  const source = path.join(stage, "source");
  await command("immutable-init", ["git", "init", source], stage);
  const alternates = path.join(source, ".git", "objects", "info", "alternates");
  await fs.writeFile(alternates, `${current}/.git/objects\n`);
  await command(
    "immutable-seed",
    ["git", "-C", source, "update-ref", "refs/remotes/origin/main", currentSha],
    source,
  );
  await command(
    "immutable-origin",
    ["git", "-C", source, "remote", "add", "origin", "https://github.com/openclaw/openclaw.git"],
    source,
  );
  await command(
    "immutable-fetch",
    [
      "git",
      "-C",
      source,
      "fetch",
      "--no-tags",
      "origin",
      "+refs/heads/main:refs/remotes/origin/main",
    ],
    source,
    true,
  );
  await command(
    "immutable-official-ancestry",
    ["git", "-C", source, "merge-base", "--is-ancestor", sha, "refs/remotes/origin/main"],
    source,
  );
  await command("immutable-dissociate", ["git", "-C", source, "repack", "-a", "-d"], source);
  await fs.unlink(alternates);
  const preflight = await runGitCandidatePreflight({
    gitRoot: source,
    artifactRoot: stage,
    targetRevision: sha,
    refreshedRemotes: ["origin"],
    beforeRuntimeVerified: false,
    frozenLockfile: true,
    needsCheckoutMain: false,
    runCommand,
    timeoutMs,
    defaultCommandEnv: process.env,
    steps,
    step,
    workStep: step,
    workTimeoutMs: workTimeoutMs || undefined,
    beforeCandidate: async (selected) => {
      if (selected !== sha) {
        throw new Error("Immutable preparation cannot fall back to another commit.");
      }
    },
    validateCandidate: async (root) => {
      const errors = await collectGitRuntimeErrors({ root, sha });
      if (errors.length) {
        throw new Error(errors.join("; "));
      }
    },
    prepareCandidate: async (built) => {
      const candidate = path.join(stage, "generation");
      await command(
        "immutable-independent-git",
        ["git", "clone", "--no-hardlinks", "--no-checkout", source, candidate],
        stage,
      );
      await command(
        "immutable-exact-checkout",
        ["git", "-C", candidate, "checkout", "--detach", sha],
        candidate,
      );
      await fs.cp(built, candidate, {
        recursive: true,
        verbatimSymlinks: true,
        filter: (file) => file !== path.join(built, ".git"),
      });
    },
  });
  if (preflight.status !== "ok") {
    const failed = steps.findLast(
      (entry) => entry.exitCode !== 0 || (entry.termination && entry.termination !== "exit"),
    );
    throw new Error(
      `${preflight.reason}${failed ? `: ${failed.name}: ${failed.stderrTail ?? ""}` : ""}`,
    );
  }
}

void build().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : "Immutable build failed"}\n`);
  process.exitCode = 1;
});
