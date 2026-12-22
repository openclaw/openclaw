import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { runCiManifestFixture } from "./ci-workflow-manifest.test-support.js";
import {
  evaluateWorkflowCondition,
  evaluateWorkflowExpression,
  readCiWorkflow,
  readWorkflowOutputs,
  requiredWorkflowStep,
  runWorkflowShellScript,
  writeExecutable,
} from "./ci-workflow.test-support.js";

type Context = Parameters<typeof evaluateWorkflowExpression>[1];
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const compilerDir = useAutoCleanupTempDirTracker(afterAll).make("ci-shared-package-compiler-");
const sha = "a".repeat(40);

function context(overrides: Partial<Context> = {}): Context {
  return {
    eventName: "pull_request",
    repository: "openclaw/openclaw",
    headRepository: "openclaw/openclaw",
    sha,
    runAttempt: 1,
    preflightOutputs: {
      checkout_revision: sha,
      run_published_driver_update: "true",
      run_docker_seed_e2e: "true",
      frozen_target: "false",
      compatibility_target: "false",
      share_docker_package: "true",
    },
    ...overrides,
  };
}

describe("same-run Docker package reuse", () => {
  it.each<{ name: string; env: Record<string, string>; expected: boolean }>([
    { name: "matching PR", env: {}, expected: true },
    { name: "retry", env: { GITHUB_RUN_ATTEMPT: "2" }, expected: false },
    { name: "fork", env: { OPENCLAW_CI_HEAD_REPOSITORY: "someone/openclaw" }, expected: false },
    { name: "different checkout", env: { GITHUB_SHA: "b".repeat(40) }, expected: false },
    {
      name: "unknown checkout",
      env: { OPENCLAW_CI_CHECKOUT_REVISION: "unknown" },
      expected: false,
    },
    { name: "missing workflow SHA", env: { GITHUB_SHA: "" }, expected: false },
  ])("plans package sharing only for $name", ({ env, expected }) => {
    const result = runCiManifestFixture(
      {
        bundledPlanner: true,
        eventName: "pull_request",
        changedPaths: [".github/workflows/ci.yml"],
        scopeEnv: { GITHUB_SHA: sha, ...env },
      },
      compilerDir,
    );
    expect(result.status, result.output).toBe(0);
    expect(result.outputs.share_docker_package).toBe(String(expected));
  });

  it.each<{
    name: string;
    options: Partial<Parameters<typeof runCiManifestFixture>[0]>;
  }>([
    { name: "manual", options: { eventName: "workflow_dispatch", historicalCompatibility: false } },
    { name: "frozen", options: { eventName: "workflow_dispatch", historicalCompatibility: true } },
    { name: "missing published driver", options: { publishedDriverUpdateCapability: false } },
    {
      name: "missing Docker owner",
      options: {
        dockerSeedPlannerSource:
          "export const resolveDockerSeedLanes = () => []; export const resolveChangedDockerSeedLanes = () => [];",
      },
    },
  ])("retains independent preparation for $name", ({ options }) => {
    const result = runCiManifestFixture(
      {
        bundledPlanner: true,
        eventName: "pull_request",
        changedPaths: [".github/workflows/ci.yml"],
        scopeEnv: { GITHUB_SHA: sha },
        ...options,
      },
      compilerDir,
    );
    expect(result.status, result.output).toBe(0);
    expect(result.outputs.share_docker_package).toBe("false");
  });

  it.each(["true", "false", ""])("uses the planner's package decision (%s)", (decision) => {
    const build = requiredWorkflowStep(
      readCiWorkflow().jobs["build-artifacts"].steps,
      "Build dist",
    );
    const runContext = context();
    runContext.preflightOutputs = {
      ...runContext.preflightOutputs,
      share_docker_package: decision,
    };
    expect(evaluateWorkflowExpression(String(build.env?.BUILD_DOCKER_PACKAGE), runContext)).toBe(
      decision === "true",
    );
  });

  it.each([false, true])("marks only a successful package build (failed=%s)", (failed) => {
    const build = requiredWorkflowStep(
      readCiWorkflow().jobs["build-artifacts"].steps,
      "Build dist",
    );
    const root = tempDirs.make("ci-shared-package-build-");
    const bin = path.join(root, "bin");
    const commands = path.join(root, "commands");
    const output = path.join(root, "output");
    mkdirSync(bin);
    writeFileSync(commands, "");
    writeFileSync(output, "");
    writeExecutable(path.join(bin, "pnpm"), [
      "#!/bin/bash",
      'printf "%s:%s\\n" "$*" "${OPENCLAW_RUN_NODE_SKIP_DTS_BUILD:-}" >> "$COMMANDS"',
      '[[ "$FAIL_PACKAGE" != true ]] || exit 42',
    ]);
    writeExecutable(path.join(bin, "node"), [
      "#!/bin/bash",
      'printf "node:%s\\n" "$*" >> "$COMMANDS"',
    ]);
    const result = runWorkflowShellScript(String(build.run), {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        COMMANDS: commands,
        GITHUB_OUTPUT: output,
        FAIL_PACKAGE: String(failed),
        ...Object.fromEntries(
          Object.entries(build.env ?? {}).map(([key, value]) => [
            key,
            String(
              typeof value === "string" && value.startsWith("${{")
                ? evaluateWorkflowExpression(value, context())
                : value,
            ),
          ]),
        ),
      },
    });
    expect(result.status, result.stderr).toBe(failed ? 42 : 0);
    expect(readFileSync(commands, "utf8").trim().split("\n")).toEqual(["build:package:0"]);
    expect(readWorkflowOutputs(output)).toEqual(
      failed ? {} : { "docker-package-profile": "true", "public-declarations": "true" },
    );
  });

  it.each([false, true])("admits only matching package bytes (corrupt=%s)", (corrupt) => {
    const job = readCiWorkflow().jobs["docker-seed-e2e-shared"];
    const admit = requiredWorkflowStep(job.steps, "Admit shared Docker package");
    const fallback = requiredWorkflowStep(job.steps, "Prepare Docker smoke package");
    const root = tempDirs.make("ci-shared-package-admission-");
    const bin = path.join(root, "bin");
    const directory = path.join(root, "docker-seed-package");
    const output = path.join(root, "output");
    const envFile = path.join(root, "env");
    mkdirSync(bin);
    mkdirSync(directory);
    writeFileSync(output, "");
    writeFileSync(envFile, "");
    writeFileSync(path.join(directory, "openclaw-candidate.tgz"), corrupt ? "corrupt" : "package");
    writeExecutable(path.join(bin, "sha256sum"), ["#!/bin/bash", 'shasum -a 256 "$@"']);
    const runContext = context({
      additionalNeeds: {
        "build-artifacts": {
          result: "success",
          outputs: {
            published_driver_sha256: createHash("sha256").update("package").digest("hex"),
          },
        },
      },
    });
    runContext.env = Object.fromEntries(
      Object.entries(job.env).map(([key, value]) => [
        key,
        String(evaluateWorkflowExpression(String(value), runContext)),
      ]),
    );
    const result = runWorkflowShellScript(String(admit.run), {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        RUNNER_TEMP: root,
        GITHUB_OUTPUT: output,
        GITHUB_ENV: envFile,
        ...Object.fromEntries(
          Object.entries(admit.env ?? {}).map(([key, value]) => [
            key,
            String(
              typeof value === "string" && value.startsWith("${{")
                ? evaluateWorkflowExpression(value, runContext)
                : value,
            ),
          ]),
        ),
      },
    });
    const outputs = readWorkflowOutputs(output);
    expect(result.status === 0).toBe(!corrupt);
    expect(outputs.ready === "true").toBe(!corrupt);
    expect(readFileSync(envFile, "utf8").includes("OPENCLAW_CURRENT_PACKAGE_TGZ=")).toBe(!corrupt);
    expect(
      evaluateWorkflowCondition(fallback.if, context({ steps: { shared_package: { outputs } } })),
    ).toBe(corrupt);
  });

  it.each(["success", "failure", "skipped"] as const)(
    "retains Docker coverage when producer result is %s",
    (result) => {
      const job = readCiWorkflow().jobs["docker-seed-e2e-shared"];
      expect(job.needs).toContain("build-artifacts");
      const runContext = context({ jobResults: { "build-artifacts": result } });
      expect(evaluateWorkflowCondition(job.if, runContext)).toBe(true);
      expect(evaluateWorkflowCondition(job.if, { ...runContext, cancelled: true })).toBe(false);
    },
  );

  it.each([
    { profile: "true", artifact: "123", attempt: "1", runAttempt: 1, expected: true },
    { profile: "", artifact: "123", attempt: "1", runAttempt: 1, expected: false },
    { profile: "true", artifact: "", attempt: "1", runAttempt: 1, expected: false },
    { profile: "true", artifact: "123", attempt: "", runAttempt: 1, expected: false },
    { profile: "true", artifact: "123", attempt: "2", runAttempt: 1, expected: false },
    { profile: "true", artifact: "123", attempt: "1", runAttempt: 2, expected: false },
  ])(
    "downloads only the producing attempt: %j",
    ({ profile, artifact, attempt, runAttempt, expected }) => {
      const job = readCiWorkflow().jobs["docker-seed-e2e-shared"];
      const download = requiredWorkflowStep(job.steps, "Download shared Docker package");
      const runContext = context({
        runAttempt,
        additionalNeeds: {
          "build-artifacts": {
            result: "success",
            outputs: {
              docker_package_profile: profile,
              docker_package_attempt: attempt,
              published_driver_artifact_id: artifact,
            },
          },
        },
      });
      runContext.env = Object.fromEntries(
        Object.entries(job.env).map(([key, value]) => [
          key,
          String(evaluateWorkflowExpression(String(value), runContext)),
        ]),
      );
      expect(evaluateWorkflowCondition(download.if, runContext)).toBe(expected);
    },
  );

  it("keeps non-sharing Docker jobs independent of the artifact producer", () => {
    const workflow = readCiWorkflow();
    const independent = workflow.jobs["docker-seed-e2e"];
    const shared = workflow.jobs["docker-seed-e2e-shared"];
    const runContext = context();
    runContext.preflightOutputs = {
      ...runContext.preflightOutputs,
      share_docker_package: "false",
    };
    expect(independent.needs).toEqual(["preflight"]);
    expect(evaluateWorkflowCondition(independent.if, runContext)).toBe(true);
    expect(evaluateWorkflowCondition(shared.if, runContext)).toBe(false);
    expect(evaluateWorkflowCondition(independent.if, context())).toBe(false);
  });
});
