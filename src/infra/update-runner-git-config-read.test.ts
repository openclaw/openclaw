import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { CommandProcessCleanupError, readCommandProcessFailure } from "../process/exec-result.js";
import { createCommandResult } from "../test-utils/process-result.js";
import { readGitUpdateFetchTarget, readGitRefFetchTarget } from "./update-git-metadata.js";
import { isFailedUpdateStep } from "./update-run-step.js";
import { MAX_LOG_CHARS } from "./update-runner-command.js";
import {
  createGitUpdateFixture,
  runFixtureGit as git,
} from "./update-runner-git-candidate.test-support.js";
import { createGitStepFactory } from "./update-runner-git-commands.js";
import {
  runGitMetadataStep,
  abortGitPreflightRebase,
  runClassifiedGitStep,
} from "./update-runner-git-steps.js";
import { readGitReleaseSource } from "./update-runner-git-target.js";
import type { RunStepOptions } from "./update-runner-types.js";
import type { UpdateStepResult } from "./update-step-result.js";

const directories = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

it("selects an early preferred remote from complete metadata while keeping bounded diagnostics", async () => {
  const remotes = ["preferred", ...Array.from({ length: 1200 }, (_, i) => `remote-${i}`), "origin"];
  const results: UpdateStepResult[] = [];
  const runCommand = vi.fn(async (argv: string[]) =>
    createCommandResult({
      stdout: argv.includes("--show-prefix")
        ? `${path.resolve("fixture/.git")}\nfalse\ntrue\n\n`
        : argv.includes("--git-common-dir")
          ? path.resolve("fixture/.git")
          : argv.includes("remote")
            ? remotes.join("\n")
            : "preferred\n",
    }),
  );
  const step = createGitStepFactory("/fixture", (name, argv, cwd) => ({
    name,
    argv,
    cwd,
    timeoutMs: 1000,
    runCommand,
    stepIndex: 0,
    totalSteps: 1,
    results,
  }));
  await expect(
    readGitReleaseSource({ root: "/fixture", channel: "stable", step }),
  ).resolves.toMatchObject({ remote: "preferred", remotes });
  const tail = results.find(({ name }) => name === "git-remote")?.stdoutTail;
  expect(tail).toHaveLength(MAX_LOG_CHARS + 1);
  expect(tail?.startsWith("…")).toBe(true);
});

it("joins sibling metadata reads before propagating an incomplete read", async () => {
  const sibling = Promise.withResolvers<string | null>();
  const failure = new Error("incomplete metadata");
  let settled = false;
  const read = readGitUpdateFetchTarget(async (...args) => {
    if (args.at(-1) === "branch.main.remote") {
      throw failure;
    }
    return sibling.promise;
  }, "main").then(
    () => {
      settled = true;
      return undefined;
    },
    (error: unknown) => {
      settled = true;
      return error;
    },
  );
  await setImmediate();
  expect(settled).toBe(false);
  sibling.resolve(null);
  expect(await read).toBe(failure);
});

it.each(["branch", "ref"] as const)(
  "prioritizes late cleanup after a failed %s metadata sibling",
  async (scope) => {
    const sibling = Promise.withResolvers<void>();
    const ordinary = new Error("first metadata read failed");
    const cleanup = new CommandProcessCleanupError();
    let calls = 0;
    let settled = false;
    const readGit = async (...args: string[]) => {
      if (scope === "ref" && args[0] === "rev-parse") {
        return null;
      }
      calls += 1;
      if (calls === 1) {
        throw ordinary;
      }
      if (calls === 2) {
        await sibling.promise;
        throw cleanup;
      }
      return null;
    };
    const work = (
      scope === "branch"
        ? readGitUpdateFetchTarget(readGit, "main")
        : readGitRefFetchTarget(readGit, "topic", false)
    )
      .then(
        () => undefined,
        (error: unknown) => error,
      )
      .finally(() => {
        settled = true;
      });
    try {
      await setImmediate();
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(settled).toBe(false);
      sibling.resolve();
      expect(await work).toBe(cleanup);
    } finally {
      sibling.resolve();
      await work;
    }
  },
);

it.each([{ outputLimitExceeded: true }, { stdoutTruncatedBytes: 1 }, { stderrTruncatedBytes: 1 }])(
  "refuses incomplete metadata before classification (%j)",
  async (incomplete) => {
    const classify = vi.fn();
    const complete = vi.fn();
    const results: UpdateStepResult[] = [];
    const options: RunStepOptions = {
      name: "metadata",
      argv: ["git", "config", "--get-all", "remote.origin.fetch"],
      cwd: "/fixture",
      timeoutMs: 1000,
      runCommand: async () => createCommandResult({ stdout: "partial", ...incomplete }),
      progress: { onStepComplete: complete },
      stepIndex: 0,
      totalSteps: 1,
      results,
    };
    await expect(runGitMetadataStep(options, classify)).rejects.toMatchObject({
      reason: "git-target-lookup-failed",
    });
    expect(classify).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledOnce();
    expect(results[0] && isFailedUpdateStep(results[0])).toBe(true);
  },
);

it.each([false, true])(
  "reports a throwing classifier exactly once (report failure=%s)",
  async (reportFailure) => {
    const failure = new Error("classifier failed");
    const reporting = new Error("completion failed");
    const complete = vi.fn<NonNullable<NonNullable<RunStepOptions["progress"]>["onStepComplete"]>>(
      async () => {
        if (reportFailure) {
          throw reporting;
        }
      },
    );
    const results: UpdateStepResult[] = [];
    const outcome = runClassifiedGitStep(
      {
        name: "metadata",
        argv: ["git", "remote"],
        cwd: "/fixture",
        timeoutMs: 1000,
        runCommand: async () => createCommandResult({ stdout: "origin\n" }),
        progress: { onStepComplete: complete },
        results,
        stepIndex: 0,
        totalSteps: 1,
      },
      () => {
        throw failure;
      },
    );
    if (reportFailure) {
      await expect(outcome).rejects.toMatchObject({ errors: [failure, reporting], cause: failure });
    } else {
      await expect(outcome).rejects.toBe(failure);
    }
    expect(complete).toHaveBeenCalledOnce();
    const completion = complete.mock.calls[0]?.[0];
    expect(completion).toMatchObject({
      exitCode: 0,
      failureFacts: [{ message: "classifier failed" }],
    });
    expect(completion && isFailedUpdateStep(completion)).toBe(true);
    expect(results[0]?.failureFacts).toEqual(completion?.failureFacts);
  },
);

it("does not invent completion after a step-start failure", async () => {
  const failure = new Error("start failed");
  const complete = vi.fn();
  const runCommand = vi.fn(async () => createCommandResult());
  await expect(
    runClassifiedGitStep(
      {
        name: "metadata",
        argv: ["git", "remote"],
        cwd: "/fixture",
        timeoutMs: 1000,
        runCommand,
        progress: {
          onStepStart: () => {
            throw failure;
          },
          onStepComplete: complete,
        },
        stepIndex: 0,
        totalSteps: 1,
      },
      () => undefined,
    ),
  ).rejects.toBe(failure);
  expect(runCommand).not.toHaveBeenCalled();
  expect(complete).not.toHaveBeenCalled();
});

it("keeps complete multiline config and NUL metadata outside diagnostic tails", async () => {
  const stdout = `^refs/heads/private/*\n${"refs/heads/main:refs/status/main\n".repeat(1000)}\0`;
  const result = await runGitMetadataStep(
    {
      name: "metadata",
      argv: ["git", "config", "--get-all", "remote.origin.fetch"],
      cwd: "/fixture",
      timeoutMs: 1000,
      runCommand: async () => createCommandResult({ stdout }),
      stepIndex: 0,
      totalSteps: 1,
    },
    (_result, output) => output,
  );
  expect(result).toBe(stdout);
});

it("uses the complete long Git directory when checking for an interrupted rebase", async () => {
  const gitDir = path.resolve("fixture", "segment/".repeat(1100), ".git");
  const stat = vi
    .spyOn(fs, "stat")
    .mockRejectedValue(Object.assign(new Error("absent"), { code: "ENOENT" }));
  await expect(
    abortGitPreflightRebase({
      name: "abort",
      argv: ["git", "rebase", "--abort"],
      cwd: "/fixture",
      timeoutMs: 1000,
      runCommand: async () => createCommandResult({ stdout: gitDir }),
      stepIndex: 0,
      totalSteps: 1,
    }),
  ).resolves.toBeNull();
  expect(stat.mock.calls.map(([file]) => file)).toEqual([
    path.join(gitDir, "rebase-merge"),
    path.join(gitDir, "rebase-apply"),
  ]);
});

it("records an unset upstream config key as a completed read, not a failing check", async () => {
  const directory = await fs.realpath(directories.make("openclaw-git-config-read-"));
  const fixture = await createGitUpdateFixture(directory);
  await fixture.advanceRemote();
  await git(fixture.root, "checkout", "-b", "feature");
  await git(fixture.root, "config", "--unset", "branch.main.remote");

  const result = await fixture.update();

  expect(result).toMatchObject({ status: "skipped", reason: "no-upstream" });
  const reads = result.steps.filter((step) => step.name === "git-config-update-upstream");
  expect(reads.map((step) => step.command)).toContainEqual(
    expect.stringContaining("config --get branch.main.remote"),
  );
  expect(reads.filter(isFailedUpdateStep)).toEqual([]);
  expect(reads.flatMap((step) => step.failureFacts ?? [])).toEqual([]);
});

it.each(["remote", "config"])(
  "preserves a resolved native signal before %s metadata classification",
  async (command) => {
    const classify = vi.fn();
    const complete =
      vi.fn<NonNullable<NonNullable<RunStepOptions["progress"]>["onStepComplete"]>>();
    const result = runGitMetadataStep(
      {
        name: "metadata",
        argv: ["git", command],
        cwd: "/fixture",
        timeoutMs: 1000,
        runCommand: async () =>
          createCommandResult({
            code: null,
            signal: "SIGTERM",
            killed: true,
            termination: "signal",
            stdout: "private-placeholder",
          }),
        progress: { onStepComplete: complete },
        stepIndex: 0,
        totalSteps: 1,
      },
      classify,
    ).catch((error: unknown) => error);
    const failure = await result;
    expect(readCommandProcessFailure(failure)?.termination).toBe("signal");
    expect(String(failure)).not.toContain("private-placeholder");
    expect(classify).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledOnce();
    expect(complete.mock.calls[0]?.[0] && isFailedUpdateStep(complete.mock.calls[0]![0])).toBe(
      true,
    );
  },
);
