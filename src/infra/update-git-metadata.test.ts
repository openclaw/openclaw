import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  CommandProcessCleanupError,
  readCommandProcessFailure,
  recordCommandProcessCleanup,
  recordCommandProcessFailure,
} from "../process/exec-result.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { createDeferredCore } from "../shared/deferred.js";
import * as gitExec from "./git-exec.js";
import { gitNullConfigPath } from "./git-exec.js";
import type { UpdateCheckResult } from "./update-check.js";
import {
  assertCompleteGitResult,
  ignoreUnavailableGitObservation,
  readGitUpdateFetchTarget,
  settleGitObservations,
} from "./update-git-metadata.js";
import { MAX_LOG_CHARS } from "./update-runner-command.js";
import { createGitStepFactory } from "./update-runner-git-commands.js";
import { readGitTargetSchemaVersions } from "./update-runner-git-schema.js";
import { runClassifiedGitStep, runGitMetadataStep } from "./update-runner-git-steps.js";
import { readGitReleaseSource } from "./update-runner-git-target.js";
import type { CommandRunner, RunStepOptions, UpdateStepProgress } from "./update-runner-types.js";
import { resolveDevGitUpdate } from "./update-startup-refresh.js";
import type { UpdateStepResult } from "./update-step-result.js";

const directories = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());
const result = (overrides: Partial<Awaited<ReturnType<CommandRunner>>> = {}) => ({
  code: 0,
  stdout: "",
  stderr: "",
  termination: "exit" as const,
  ...overrides,
});
const options = (runCommand: CommandRunner): RunStepOptions => ({
  name: "git-observation",
  argv: ["git", "config", "--get", "branch.main.remote"],
  cwd: "/fixture",
  timeoutMs: 1000,
  stepIndex: 0,
  totalSteps: 1,
  runCommand,
});

it("selects a real preferred remote before the diagnostic tail and preserves NUL config values", async () => {
  const root = await fs.realpath(directories.make("git-observation-"));
  const runCommand: CommandRunner = (argv, commandOptions) =>
    runCommandWithTimeout(argv, {
      ...commandOptions,
      env: {
        ...commandOptions.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: gitNullConfigPath(),
        GIT_CONFIG_COUNT: "0",
      },
    });
  expect((await runCommand(["git", "init", root], { timeoutMs: 5000 })).code).toBe(0);
  const remotes = [
    "aa-preferred",
    "origin",
    ...Array.from(
      { length: 400 },
      (_, i) => `zz-remote-${i.toString().padStart(4, "0")}-long-name`,
    ),
  ];
  await fs.appendFile(
    path.join(root, ".git", "config"),
    '[branch "main"]\nremote = aa-preferred\n' +
      remotes.map((remote) => `[remote "${remote}"]\nurl = ./unused\n`).join("") +
      '[fixture]\nmultiline = "first\\nsecond"\n',
  );
  const steps: UpdateStepResult[] = [];
  const step = createGitStepFactory(root, (name, argv, cwd) => ({
    ...options(runCommand),
    name,
    argv,
    cwd,
    results: steps,
  }));
  const source = await readGitReleaseSource(step);
  expect(source).toEqual({ remote: "aa-preferred", remotes });
  expect(steps[0]?.stdoutTail).not.toContain("aa-preferred");
  expect(steps[0]?.stdoutTail?.length).toBeLessThanOrEqual(MAX_LOG_CHARS + 1);
  expect(steps[0]).not.toHaveProperty("stdout");
  const config = await runGitMetadataStep(
    step("git-config", "config", "--null", "--get-regexp", "^fixture\\."),
  );
  expect(config.stdout).toBe("fixture.multiline\nfirst\nsecond\0");
});

it.each([
  { name: "unset", raw: result({ code: 1 }), expected: 0 },
  {
    name: "invalid key",
    raw: result({ code: 1, stderr: "error: key does not contain a section" }),
    expected: 1,
  },
  { name: "whitespace diagnostic", raw: result({ code: 1, stderr: "\n" }), expected: 1 },
  { name: "multiline value", raw: result({ stdout: "first\nsecond\0" }), expected: 0 },
])("classifies raw config output before completion: $name", async ({ raw, expected }) => {
  const completed = vi.fn();
  const observed = await runGitMetadataStep({
    ...options(async () => raw),
    progress: { onStepComplete: completed },
  });
  expect(observed.exitCode).toBe(expected);
  expect(observed.stdout).toBe(raw.stdout);
  expect(completed).toHaveBeenCalledTimes(1);
  expect(completed.mock.calls[0]?.[0].exitCode).toBe(expected);
  expect(Boolean(completed.mock.calls[0]?.[0].failureFacts?.length)).toBe(expected !== 0);
});

it.each([
  { raw: result({ stdout: "valid tail", stdoutTruncatedBytes: 1 }), facts: 1 },
  { raw: result({ stderrTruncatedBytes: 1 }), facts: 1 },
  { raw: result({ outputLimitExceeded: true }), facts: 2 },
  { raw: result({ code: 1, signal: "SIGTERM", termination: "signal" }), facts: 2 },
])(
  "rejects incomplete observations and reports one failed completion %#",
  async ({ raw, facts }) => {
    const completed = vi.fn();
    const steps: UpdateStepResult[] = [];
    await expect(
      runGitMetadataStep({
        ...options(async () => raw),
        results: steps,
        progress: { onStepComplete: completed },
      }),
    ).rejects.toThrow("did not complete");
    expect(completed).toHaveBeenCalledTimes(1);
    expect(steps).toHaveLength(1);
    expect(steps[0]?.exitCode).toBe(raw.code);
    expect(steps[0]?.failureFacts).toHaveLength(facts);
  },
);

it("reports a classifier failure once with its original cause", async () => {
  const failure = new Error("classification failed");
  const completed = vi.fn();
  await expect(
    runClassifiedGitStep(
      { ...options(async () => result()), progress: { onStepComplete: completed } },
      () => {
        throw failure;
      },
    ),
  ).rejects.toBe(failure);
  expect(completed).toHaveBeenCalledTimes(1);
  expect(completed.mock.calls[0]?.[0]).toMatchObject({
    exitCode: 0,
    failureFacts: [expect.any(Object)],
  });
});

it("retains a command rejection through exactly one completion", async () => {
  const failure = new CommandProcessCleanupError();
  const completed = vi.fn();
  const classify = vi.fn();
  await expect(
    runClassifiedGitStep(
      {
        ...options(async () => {
          throw failure;
        }),
        progress: { onStepComplete: completed },
      },
      classify,
    ),
  ).rejects.toBe(failure);
  expect(classify).not.toHaveBeenCalled();
  expect(completed).toHaveBeenCalledTimes(1);
});

it.each(["cleanup", "signal", "abort"] as const)(
  "joins siblings before prioritizing late %s over an early ordinary failure",
  async (kind) => {
    const late = createDeferredCore<string>();
    const failure =
      kind === "cleanup"
        ? new CommandProcessCleanupError()
        : kind === "abort"
          ? new DOMException("cancelled", "AbortError")
          : recordCommandProcessFailure(new Error("native signal"), {
              code: 143,
              termination: "signal",
              cleanup: "normal",
            });
    let settled = false;
    const pending = readGitUpdateFetchTarget(async (...args) => {
      if (args.includes("--get")) {
        throw new Error("first failed");
      }
      return late.promise;
    }, "main").finally(() => {
      settled = true;
    });
    const checked = expect(pending).rejects.toBe(failure);
    await Promise.resolve();
    expect(settled).toBe(false);
    late.reject(failure);
    await checked;
  },
);

it("preserves partial ordinary status observations while native signals remain fatal", async () => {
  expect(
    await settleGitObservations([
      Promise.resolve("main"),
      Promise.reject(new Error("missing tag")).catch(ignoreUnavailableGitObservation),
    ]),
  ).toEqual(["main", null]);
  const signal = recordCommandProcessFailure(new Error("interrupted"), {
    code: 143,
    termination: "signal",
    cleanup: "normal",
  });
  await expect(
    settleGitObservations([
      Promise.resolve("main"),
      Promise.reject(signal).catch(ignoreUnavailableGitObservation),
    ]),
  ).rejects.toBe(signal);
});

it.each(["normal", "cooperative", "forced"] as const)(
  "joins confirmed %s cleanup before retaining an ordinary timeout",
  async (finalCleanup) => {
    const cleanup = createDeferredCore<typeof finalCleanup>();
    let settled = false;
    const raw = recordCommandProcessCleanup(
      result({ code: 124, killed: true, termination: "timeout", cleanup: "uncertain" }),
      cleanup.promise,
    );
    const pending = runGitMetadataStep(options(async () => raw)).then((step) => {
      settled = true;
      return step;
    });
    await setImmediate();
    expect(settled).toBe(false);
    cleanup.resolve(finalCleanup);
    await expect(pending).resolves.toMatchObject({
      exitCode: 124,
      termination: "timeout",
      stdout: "",
    });
    expect(settled).toBe(true);
  },
);

it.each(["uncertain", "rejected"] as const)("refuses %s deferred cleanup", async (outcome) => {
  const cleanup = createDeferredCore<"uncertain">();
  const raw = recordCommandProcessCleanup(
    result({ code: 124, killed: true, termination: "timeout", cleanup: "uncertain" }),
    cleanup.promise,
  );
  const pending = runGitMetadataStep(options(async () => raw));
  const checked = expect(pending).rejects.toBeInstanceOf(CommandProcessCleanupError);
  if (outcome === "rejected") {
    cleanup.reject(new Error("cleanup failed"));
  } else {
    cleanup.resolve("uncertain");
  }
  await checked;
});

it.each(["timeout", "no-output-timeout"] as const)(
  "keeps ordinary %s observations unavailable",
  async (termination) => {
    const raw = result({ code: 124, killed: true, signal: "SIGTERM", termination });
    const step = await runGitMetadataStep(options(async () => raw));
    expect(step).toMatchObject({ exitCode: 124, termination, stdout: "" });
    const schema = await readGitTargetSchemaVersions({
      runCommand: async () => raw,
      root: "/fixture",
      revision: "HEAD",
      timeoutMs: 1000,
    });
    expect(schema.status).toBe("unreadable");
  },
);

it("rejects valid-looking truncated schema JSON and preserves interruption identity", async () => {
  const schema = { root: "/fixture", revision: "HEAD", timeoutMs: 1000 };
  await expect(
    readGitTargetSchemaVersions({
      ...schema,
      runCommand: async () => result({ stdout: '{"version":"1.0.0"}', stdoutTruncatedBytes: 1 }),
    }),
  ).rejects.toThrow("did not complete");
  const failure = await assertCompleteGitResult(result({ code: 143 })).catch(
    (error: unknown) => error,
  );
  expect(readCommandProcessFailure(failure)?.termination).toBe("signal");
  await expect(
    readGitTargetSchemaVersions({
      ...schema,
      runCommand: async () => {
        throw failure;
      },
    }),
  ).rejects.toBe(failure);
});

it("keeps classifier and reporting failures with native status intact", async () => {
  const classification = new CommandProcessCleanupError();
  const reporting = new Error("report failed");
  const complete = vi.fn<NonNullable<UpdateStepProgress["onStepComplete"]>>(() => {
    throw reporting;
  });
  const failure = await runClassifiedGitStep(
    { ...options(async () => result({ code: 17 })), progress: { onStepComplete: complete } },
    () => {
      throw classification;
    },
  ).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).errors).toEqual([classification, reporting]);
  expect(complete).toHaveBeenCalledTimes(1);
  expect(complete.mock.calls[0]?.[0]).toMatchObject({ exitCode: 17 });
  expect(complete.mock.calls[0]?.[0].failureFacts).toHaveLength(2);
  expect(complete.mock.calls[0]?.[0]).not.toHaveProperty("cwd");
});

it("preserves a caller's custom abort reason without accepting metadata", async () => {
  const controller = new AbortController();
  const reason = new Error("operator stopped observation");
  controller.abort(reason);
  await expect(
    runGitMetadataStep({ ...options(async () => result()), signal: controller.signal }),
  ).rejects.toBe(reason);
});

function devStatus(root: string, sha: string, upstreamSha: string): UpdateCheckResult {
  return {
    root,
    installKind: "git",
    packageManager: "pnpm",
    git: {
      root,
      sha,
      upstreamSha,
      branch: "main",
      tag: null,
      upstream: "origin/main",
      dirty: false,
      ahead: 0,
      behind: 1,
      fetchOk: true,
    },
  };
}

it("retains an available Dev target when a real commit subject exceeds the optional log cap", async () => {
  const root = await fs.realpath(directories.make("git-subject-cap-"));
  const git = async (...args: string[]) => {
    const commandResult = await runCommandWithTimeout(["git", "-C", root, ...args], {
      timeoutMs: 5000,
      env: {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: gitNullConfigPath(),
        GIT_CONFIG_COUNT: "0",
      },
    });
    expect(commandResult.code, commandResult.stderr).toBe(0);
    return commandResult.stdout.trim();
  };
  await git("init");
  await git("config", "user.name", "OpenClaw Test");
  await git("config", "user.email", "openclaw@example.com");
  await git("config", "commit.gpgsign", "false");
  await git("commit", "--allow-empty", "-m", "base");
  const sha = await git("rev-parse", "HEAD");
  await git("commit", "--allow-empty", "-m", "long subject ".repeat(1000));
  const upstreamSha = await git("rev-parse", "HEAD");
  const observed = vi.spyOn(gitExec, "executeGitCommand");
  const update = await resolveDevGitUpdate(
    devStatus(root, sha, upstreamSha),
    new AbortController().signal,
  );
  expect(update?.target).toEqual({
    kind: "git",
    upstreamRef: "origin/main",
    upstreamSha,
    commitsBehind: 1,
  });
  expect(update?.available.commits).toEqual([]);
  expect(observed).toHaveBeenCalledTimes(1);
  const native = await observed.mock.results[0]?.value;
  expect(native).toMatchObject({ code: 0, termination: "exit" });
  expect(native?.stdoutTruncatedBytes).toBeGreaterThan(0);
});

it.each(["cleanup", "signal"] as const)(
  "propagates %s failure from optional Dev summaries",
  async (kind) => {
    const failure =
      kind === "cleanup"
        ? new CommandProcessCleanupError()
        : recordCommandProcessFailure(new Error("native signal"), {
            code: 143,
            termination: "signal",
            cleanup: "normal",
          });
    vi.spyOn(gitExec, "executeGitCommand").mockRejectedValue(failure);
    await expect(
      resolveDevGitUpdate(
        devStatus("/fixture", "a".repeat(40), "b".repeat(40)),
        new AbortController().signal,
      ),
    ).rejects.toBe(failure);
  },
);
