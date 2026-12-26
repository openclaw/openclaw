import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  evaluateWorkflowCondition,
  runWorkflowCommand,
  runWorkflowShellScript,
} from "./ci-workflow.test-support.js";

const FULL_RELEASE = ".github/workflows/full-release-validation.yml";
const FULL_RELEASE_ARTIFACTS = ".github/workflows/full-release-artifacts.yml";
const RELEASE_CHECKS = ".github/workflows/openclaw-release-checks.yml";
const PACKAGE_ACCEPTANCE = ".github/workflows/package-acceptance.yml";
const PLUGIN_PRERELEASE = ".github/workflows/plugin-prerelease.yml";
const LIVE_E2E = ".github/workflows/openclaw-live-and-e2e-checks-reusable.yml";
const INSTALL_SMOKE = ".github/workflows/install-smoke.yml";
const SHARED_IMAGE_PUBLISHER = ".github/workflows/openclaw-shared-image-publish-reusable.yml";
const SCHEDULED_LIVE = ".github/workflows/openclaw-scheduled-live-checks.yml";
const DOCKER_RELEASE = ".github/workflows/docker-release.yml";
const DOCKER_PREPARE = ".github/workflows/docker-release-prepare.yml";
const UPDATE_MIGRATION = ".github/workflows/update-migration.yml";
const PERFORMANCE = ".github/workflows/openclaw-performance.yml";
const LIVE_BUILD = "scripts/test-live-build-docker.sh";
const DOCKER_E2E_IMAGE_HELPER = "scripts/lib/docker-e2e-image.sh";
const RELEASE_FILTER_VALIDATOR = resolve("scripts/github/validate-release-suite-filters.sh");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let toolingRoot = "";
let toolingSha = "";

beforeAll(() => {
  toolingRoot = mkdtempSync(join(tmpdir(), "openclaw-release-tooling-"));
  const tooling = join(toolingRoot, "workflow");
  for (const file of [
    "scripts/preflight-frozen-target-contracts.mjs",
    "scripts/lib/frozen-target-source.mjs",
    "scripts/lib/frozen-target-workflow-request.mjs",
    "scripts/lib/release-upgrade-baseline.mjs",
    "scripts/lib/canonical-json.mjs",
    "scripts/lib/docker-e2e-plan.mts",
    "scripts/lib/docker-e2e-scenarios.mts",
    "scripts/lib/official-external-channel-catalog.json",
    "scripts/lib/official-external-provider-catalog.json",
    "scripts/lib/record-shared.mjs",
    "scripts/lib/update-compat-inventory.json",
    "scripts/lib/update-first-hop-lanes.mjs",
    "scripts/lib/upgrade-survivor-policy.mjs",
    "scripts/lib/upgrade-survivor-scenarios.json",
    "scripts/lib/release-version.mjs",
    "scripts/lib/frozen-target-compat.sh",
    "scripts/lib/trusted-native-typescript.mjs",
    "scripts/lib/native-typescript.mts",
    "scripts/lib/local-check-runtime.mts",
    "scripts/resolve-frozen-codex-live-suite.mjs",
    "scripts/resolve-fs-safe-native-contract.mjs",
    "scripts/e2e/lib/upgrade-survivor/config-recipe.mts",
    "scripts/windows-cmd-helpers.mjs",
    "package.json",
    "pnpm-lock.yaml",
    "scripts/plan-release-workflow-matrix.mjs",
    "scripts/lib/direct-run.mjs",
    "scripts/lib/plugin-prerelease-test-plan.mts",
    "scripts/plan-targeted-docker-lane-groups.mjs",
    "scripts/lib/update-compat-contract.mjs",
    "scripts/lib/numeric-options.mjs",
    "scripts/e2e/lib/upgrade-survivor/config-recipe",
    "scripts/github/validate-release-suite-filters.sh",
    "scripts/lib/cross-os-release-checks/suite-filter.mjs",
  ]) {
    mkdirSync(dirname(join(tooling, file)), { recursive: true });
    cpSync(file, join(tooling, file), { recursive: true });
  }
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "-C",
        tooling,
        ...args,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "candidate tooling fixture");
  toolingSha = git("rev-parse", "HEAD");
});

afterAll(() => {
  if (toolingRoot) {
    rmSync(toolingRoot, { recursive: true, force: true });
  }
});

type WorkflowInput = {
  default?: boolean | number | string;
  options?: string[];
  required?: boolean;
  type?: string;
};

type WorkflowStep = {
  env?: Record<string, string>;
  id?: string;
  if?: string;
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, boolean | number | string>;
};

type WorkflowJob = {
  "continue-on-error"?: boolean | string;
  "runs-on"?: string;
  environment?: string;
  env?: Record<string, string>;
  if?: string;
  needs?: string | string[];
  outputs?: Record<string, string>;
  permissions?: PermissionMap;
  secrets?: Record<string, string> | "inherit";
  steps?: WorkflowStep[];
  uses?: string;
  with?: Record<string, boolean | number | string>;
};

type Workflow = {
  jobs?: Record<string, WorkflowJob>;
  on?: {
    push?: unknown;
    workflow_call?: {
      inputs?: Record<string, WorkflowInput>;
      outputs?: Record<string, { description?: string; value?: string }>;
      secrets?: Record<string, { required?: boolean }>;
    };
    workflow_dispatch?: { inputs?: Record<string, WorkflowInput> };
  };
  permissions?: PermissionMap;
};

type PermissionLevel = "none" | "read" | "write";
type PermissionMap = "read-all" | "write-all" | Record<string, PermissionLevel>;

const PERMISSION_RANK: Record<PermissionLevel, number> = { none: 0, read: 1, write: 2 };

function permissionAt(
  permissions: PermissionMap | undefined,
  scope: string,
  inherited: PermissionLevel,
): PermissionLevel {
  if (permissions === undefined) {
    return inherited;
  }
  if (permissions === "read-all") {
    return "read";
  }
  if (permissions === "write-all") {
    return "write";
  }
  return permissions[scope] ?? "none";
}

function permissionScopes(...permissions: Array<PermissionMap | undefined>): string[] {
  const scopes = new Set(["actions", "contents", "packages", "pull-requests"]);
  for (const value of permissions) {
    if (value && typeof value === "object") {
      for (const scope of Object.keys(value)) {
        scopes.add(scope);
      }
    }
  }
  return [...scopes].toSorted();
}

function reusablePermissionViolations(
  callerPath: string,
  callerJobName: string,
  seen = new Set<string>(),
): string[] {
  const caller = readWorkflow(callerPath);
  const callerJob = job(caller, callerJobName);
  if (!callerJob.uses?.startsWith("./.github/workflows/")) {
    throw new Error(`${callerPath}:${callerJobName} is not a local reusable-workflow call`);
  }
  const ceiling = callerJob.permissions ?? caller.permissions;
  return workflowPermissionViolations(
    callerJob.uses.slice(2),
    Object.fromEntries(
      permissionScopes(ceiling).map((scope) => [scope, permissionAt(ceiling, scope, "none")]),
    ),
    `${callerPath}:${callerJobName}`,
    seen,
  );
}

function workflowPermissionViolations(
  workflowPath: string,
  ceiling: Record<string, PermissionLevel>,
  chain: string,
  seen: Set<string>,
): string[] {
  const visitKey = `${chain}->${workflowPath}`;
  if (seen.has(visitKey)) {
    return [];
  }
  seen.add(visitKey);
  const workflow = readWorkflow(workflowPath);
  const violations: string[] = [];
  for (const [jobName, workflowJob] of Object.entries(workflow.jobs ?? {})) {
    const requested = workflowJob.permissions ?? workflow.permissions;
    const scopes = permissionScopes(requested, ceiling);
    const effective: Record<string, PermissionLevel> = {};
    for (const scope of scopes) {
      const cap = ceiling[scope] ?? "none";
      const level = permissionAt(requested, scope, cap);
      effective[scope] = level;
      if (PERMISSION_RANK[level] > PERMISSION_RANK[cap]) {
        violations.push(
          `${chain} -> ${workflowPath}:${jobName} requests ${scope}:${level} above caller ${scope}:${cap}`,
        );
      }
    }
    if (workflowJob.uses?.startsWith("./.github/workflows/")) {
      violations.push(
        ...workflowPermissionViolations(
          workflowJob.uses.slice(2),
          effective,
          `${chain} -> ${workflowPath}:${jobName}`,
          seen,
        ),
      );
    }
  }
  return violations;
}

function readWorkflow(path: string): Workflow {
  return parse(readFileSync(path, "utf8")) as Workflow;
}

function job(workflow: Workflow, name: string): WorkflowJob {
  const value = workflow.jobs?.[name];
  if (!value) {
    throw new Error(`missing workflow job ${name}`);
  }
  return value;
}

function step(workflowJob: WorkflowJob, name: string): WorkflowStep {
  const value = workflowJob.steps?.find((candidate) => candidate.name === name);
  if (!value) {
    throw new Error(`missing workflow step ${name}`);
  }
  return value;
}

function expectReadOnlyPackagePermission(workflowJob: WorkflowJob): void {
  expect(permissionAt(workflowJob.permissions, "packages", "none")).toBe("read");
}

function expectText(value: string | undefined, included: string[], excluded: string[] = []) {
  for (const text of included) {
    expect(value).toContain(text);
  }
  for (const text of excluded) {
    expect(value).not.toContain(text);
  }
}

function outputRefs(owner: string, fields: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(fields).map(([key, output]) => [key, `\${{ ${owner}.outputs.${output} }}`]),
  );
}

function executeReleaseGroupCapture(
  group: string,
  runReleaseSoak = false,
  liveSuiteFilter = "",
  crossOsSuiteFilter = "",
  phase = "all",
  candidateArtifactJson = "",
  releaseProfile = "beta",
  captureScript?: string,
) {
  const root = tempDirs.make("openclaw-release-groups-");
  const output = join(root, "github-output");
  writeFileSync(output, "");
  const capture = step(
    job(readWorkflow(RELEASE_CHECKS), "resolve_target"),
    "Capture selected inputs",
  );
  const result = runWorkflowShellScript(captureScript ?? capture.run ?? "", {
    linuxWorkflow: true,
    cwd: toolingRoot,
    env: {
      ...process.env,
      ADMISSION_TOOLING_ROOT: join(toolingRoot, "workflow"),
      ADMISSION_TOOLING_SHA: toolingSha,
      CANDIDATE_ARTIFACT_JSON_INPUT: candidateArtifactJson,
      GITHUB_OUTPUT: output,
      RELEASE_ALLOW_UNRELEASED_CHANGELOG_INPUT: "false",
      RELEASE_CODEX_PLUGIN_SPEC_INPUT: "",
      RELEASE_CROSS_OS_SUITE_FILTER_INPUT: crossOsSuiteFilter,
      RELEASE_FAIL_FAST_INPUT: "false",
      RELEASE_FILTER_VALIDATOR: join(
        toolingRoot,
        "workflow/scripts/github/validate-release-suite-filters.sh",
      ),
      RELEASE_LIVE_SUITE_FILTER_INPUT: liveSuiteFilter,
      RELEASE_MODE_INPUT: "both",
      RELEASE_PHASE_INPUT: phase,
      RELEASE_PACKAGE_ACCEPTANCE_PACKAGE_SPEC_INPUT: "",
      RELEASE_PACKAGE_SPEC_INPUT: "",
      RELEASE_PROFILE_INPUT: releaseProfile,
      RELEASE_PROVIDER_INPUT: "openai",
      RELEASE_QA_DISCORD_LIVE_CI_ENABLED: "false",
      RELEASE_QA_SLACK_LIVE_CI_ENABLED: "false",
      RELEASE_QA_WHATSAPP_LIVE_CI_ENABLED: "false",
      RELEASE_REF_INPUT: "main",
      RELEASE_RERUN_GROUP_INPUT: group,
      RELEASE_RUN_MATURITY_SCORECARD_INPUT: "false",
      RELEASE_RUN_RELEASE_SOAK_INPUT: String(runReleaseSoak),
      RELEASE_SKIP_PACKAGE_TELEGRAM_E2E_INPUT: "false",
    },
  });
  const outputText = readFileSync(output, "utf8").trim();
  const outputs = outputText
    ? Object.fromEntries(
        outputText.split("\n").map((line) => {
          const separator = line.indexOf("=");
          return [line.slice(0, separator), line.slice(separator + 1)];
        }),
      )
    : {};
  return { outputs, result };
}

function runReleaseGroupCapture(
  group: string,
  runReleaseSoak = false,
  liveSuiteFilter = "",
  crossOsSuiteFilter = "",
  phase = "all",
  candidateArtifactJson = "",
  releaseProfile = "beta",
): Record<string, string> {
  const execution = executeReleaseGroupCapture(
    group,
    runReleaseSoak,
    liveSuiteFilter,
    crossOsSuiteFilter,
    phase,
    candidateArtifactJson,
    releaseProfile,
  );
  expect(execution.result.status, `${group}: ${execution.result.stderr}`).toBe(0);
  return execution.outputs;
}

function executeParentFilterValidation(
  group: string,
  liveSuiteFilter = "",
  crossOsSuiteFilter = "",
) {
  const root = tempDirs.make("openclaw-parent-filter-normalization-");
  const output = join(root, "github-output");
  writeFileSync(output, "");
  const normalize = step(
    job(readWorkflow(FULL_RELEASE), "resolve_target"),
    "Validate suite filters",
  );
  const result = runWorkflowShellScript(normalize.run ?? "", {
    linuxWorkflow: true,
    env: {
      ...process.env,
      GITHUB_OUTPUT: output,
      RAW_CROSS_OS_SUITE_FILTER: crossOsSuiteFilter,
      RAW_LIVE_SUITE_FILTER: liveSuiteFilter,
      RELEASE_FILTER_VALIDATOR,
      RERUN_GROUP: group,
    },
  });
  return { output: readFileSync(output, "utf8"), result };
}

function runnerSandbox(context: Record<string, unknown>) {
  return {
    fromJSON: JSON.parse,
    toJSON: JSON.stringify,
    format: (template: string, ...args: unknown[]) =>
      template
        .replaceAll(/\{(\d+)\}/gu, (_match, index: string) => String(args[Number(index)]))
        .replaceAll("{{", "{")
        .replaceAll("}}", "}"),
    ...context,
    vars: { OPENCLAW_RELEASE_RUNNER_GROUP: "", ...(context.vars as object | undefined) },
    inputs: { runner_group: "", ...(context.inputs as object | undefined) },
  };
}

describe("release validation no-push transport", () => {
  it.each(["github", "hybrid", ""])(
    "keeps the QA Lab runtime-pair lane on Blacksmith when the backend is %j",
    (backend) => {
      const release = readWorkflow(RELEASE_CHECKS);
      const runner = String(job(release, "qa_lab_runtime_pair_lane_release_checks")["runs-on"]);
      const runsOn = (vars: Record<string, string>) =>
        runInNewContext(
          runner.slice(3, -2),
          runnerSandbox({ vars, needs: { resolve_target: { outputs: {} } } }),
        );
      expect(runsOn({ OPENCLAW_CI_RUNNER_BACKEND: backend })).toBe("blacksmith-2vcpu-ubuntu-2404");
      expect(
        runsOn({
          OPENCLAW_CI_RUNNER_BACKEND: backend,
          OPENCLAW_RELEASE_RUNNER_GROUP: "release",
        }),
      ).toEqual({ group: "release", labels: "blacksmith-2vcpu-ubuntu-2404" });
      const notice = job(release, "resolve_target").steps?.find(
        (candidate) => candidate.name === "Report release runner routing",
      );
      expect(notice?.if).toBe("vars.OPENCLAW_CI_RUNNER_BACKEND == 'github'");
      expect(notice?.run).toContain("QA Lab runtime-pair stays on its dedicated runtime backend");
    },
  );

  it("scopes release Gateway capacity to the existing repo E2E runner input", () => {
    const live = readWorkflow(LIVE_E2E);
    for (const entry of [live.on?.workflow_call, live.on?.workflow_dispatch]) {
      expect(entry?.inputs?.gateway_repo_e2e_use_github_hosted_runners).toMatchObject({
        type: "boolean",
        default: true,
        required: false,
      });
    }
    const release = readWorkflow(RELEASE_CHECKS);
    expect(
      job(release, "live_repo_e2e_release_checks").with?.gateway_repo_e2e_use_github_hosted_runners,
    ).toBe("${{ needs.resolve_target.outputs.beta2_hosted == 'true' }}");
    expect(
      job(release, "docker_e2e_release_checks").with?.gateway_repo_e2e_use_github_hosted_runners,
    ).toBeUndefined();
    expect(
      job(release, "live_repo_e2e_release_checks").with?.use_github_hosted_runners,
    ).toBeUndefined();
  });

  it("limits 2026.12.21 stable, beta.2 and beta.3 hosted routing to self-contained FRV across replacement SHAs", () => {
    const release = readWorkflow(RELEASE_CHECKS);
    const scope = step(
      job(release, "resolve_target"),
      "Select hosted lanes for self-contained 2026.12.21 stable, beta.2 and beta.3 qualification",
    );
    const direct = step(
      job(readWorkflow(FULL_RELEASE), "npm_telegram"),
      "Dispatch npm Telegram E2E",
    );
    const hostedExpression = direct.env?.BETA2_HOSTED;
    if (!hostedExpression) {
      throw new Error("Dispatch npm Telegram E2E must declare BETA2_HOSTED");
    }
    expect(scope.env?.RELEASE_PROFILE).toBe("${{ inputs.release_profile }}");
    const root = tempDirs.make("beta2-routing-");
    mkdirSync(join(root, "source"));
    const output = join(root, "output");
    for (const [digit, version, profile, ref, hosted] of [
      ["4", "2026.12.21", "stable", "release/2026.12.21", true],
      ["5", "2026.12.21", "stable", "refs/heads/release/2026.12.21", true],
      ["6", "2026.12.22", "stable", "release/2026.12.21", false],
      ["7", "2026.12.21", "beta", "release/2026.12.21", false],
      ["8", "2026.12.21", "full", "release/2026.12.21", false],
      ["9", "2026.12.21", "stable", "release/2026.12.22", false],
      ["a", "2026.12.21-beta.2", "beta", "release/2026.12.21", true],
      ["b", "2026.12.21-beta.2", "beta", "refs/heads/release/2026.12.21", true],
      ["c", "2026.12.21-beta.3", "beta", "release/2026.12.21", true],
      ["f", "2026.12.21-beta.3", "beta", "refs/heads/release/2026.12.21", true],
      ["1", "2026.12.21-beta.4", "beta", "release/2026.12.21", false],
      ["2", "2026.12.21-beta.3", "stable", "release/2026.12.21", false],
      ["3", "2026.12.21-beta.3", "beta", "release/2026.12.22", false],
      ["d", "2026.12.21-beta.2", "stable", "release/2026.12.21", false],
      ["e", "2026.12.21-beta.2", "beta", "release/2026.12.22", false],
    ] as const) {
      const sha = digit.repeat(40);
      const context = {
        github: {
          repository: "openclaw/openclaw",
          event_name: "workflow_dispatch",
          ref: `refs/heads/release-ci/${sha.slice(0, 12)}-1`,
          sha,
        },
        inputs: {
          expected_sha: sha,
          target_context_ref: ref,
          release_profile: profile,
          dispatch_id: "full-release-validation-123-1-release-checks-independent",
        },
        steps: { ref: { outputs: { sha } } },
        needs: { resolve_target: { outputs: { sha, target_version: version } } },
        startsWith: (value: string, prefix: string) => value.startsWith(prefix),
      };
      expect(runInNewContext(hostedExpression.slice(3, -2), context)).toBe(hosted);
      writeFileSync(output, "");
      writeFileSync(join(root, "source/package.json"), JSON.stringify({ version }));
      if (runInNewContext(scope.if!, context)) {
        const result = runWorkflowShellScript(scope.run!, {
          cwd: root,
          linuxWorkflow: true,
          env: { ...process.env, GITHUB_OUTPUT: output, RELEASE_PROFILE: profile },
        });
        expect(result.status, result.stderr).toBe(0);
      }
      expect(readFileSync(output, "utf8")).toBe(hosted ? "hosted=true\n" : "");
      const split = { ...context, github: { ...context.github, sha: "0".repeat(40) } };
      expect(runInNewContext(hostedExpression.slice(3, -2), split)).toBe(false);
      expect(runInNewContext(scope.if!, split)).toBe(false);
      context.inputs.dispatch_id = "manual";
      expect(runInNewContext(scope.if!, context)).toBe(false);
    }
  });

  it("uploads only public repo E2E timeout diagnostics after failure", () => {
    const repo = readWorkflow(".github/workflows/openclaw-repo-e2e-reusable.yml");
    const test = job(repo, "test");
    const run = step(test, "Run repo E2E suite");
    const directory =
      ".artifacts/control-ui-e2e-timeouts/repo-e2e-${{ strategy.job-index }}-attempt-${{ github.run_attempt }}";
    expect(run.env?.OPENCLAW_UI_E2E_DIAGNOSTIC_DIR).toBe(directory);
    const upload = step(test, "Upload public repo E2E timeout diagnostics");
    expect(upload.with).toMatchObject({
      path: `${directory}/failure-*/failure.public.json`,
      "include-hidden-files": true,
      "if-no-files-found": "ignore",
      "retention-days": 7,
    });
    for (const failed of [false, true]) {
      expect(
        evaluateWorkflowCondition(upload.if ?? "true", {
          eventName: "workflow_dispatch",
          repository: "openclaw/openclaw",
          runAttempt: 1,
          failed,
        }),
      ).toBe(failed);
    }
  });

  it("builds the sandbox image only for repo E2E consumers that require it", () => {
    const live = readWorkflow(LIVE_E2E);
    const repo = readWorkflow(".github/workflows/openclaw-repo-e2e-reusable.yml");
    const input = repo.on?.workflow_call?.inputs?.requires_sandbox_image;
    const image = step(job(repo, "test"), "Build sandbox image");
    const admitted = (required: unknown, matrix: Record<string, unknown>) =>
      evaluateWorkflowCondition(image.if ?? "true", {
        eventName: "workflow_dispatch",
        repository: "openclaw/openclaw",
        runAttempt: 1,
        inputs: { requires_sandbox_image: required ?? input?.default ?? false },
        matrix,
      });
    for (const [name, expected] of [
      ["validate_repo_e2e_gateway", [true, true, true, true]],
      ["validate_repo_e2e_runtime", [false, false, false, false, false]],
    ] as const) {
      const caller = job(live, name);
      const suites = JSON.parse(String(caller.with?.suites)) as Record<string, unknown>[];
      expect(
        suites.map((suite) => admitted(caller.with?.requires_sandbox_image, suite)),
        name,
      ).toEqual(expected);
    }
    expect(input).toMatchObject({ type: "boolean", required: false, default: true });
    for (const [required, expected] of [
      [undefined, true],
      [true, true],
      [false, false],
    ] as const) {
      expect(
        admitted(required, {
          name: "Custom",
          command: "custom-e2e",
          requires_sandbox_image: false,
        }),
      ).toBe(expected);
    }
  });

  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])(
    "routes Gateway capacity without changing runtime routing (hosted=%s, gatewayHosted=%s)",
    (hosted, gatewayHosted) => {
      const live = readWorkflow(LIVE_E2E);
      const repo = readWorkflow(".github/workflows/openclaw-repo-e2e-reusable.yml");
      const inputs = {
        use_github_hosted_runners: hosted,
        gateway_repo_e2e_use_github_hosted_runners: gatewayHosted,
      };
      for (const [pipeline, expected] of [
        ["validate_repo_e2e_gateway", hosted && gatewayHosted],
        ["validate_repo_e2e_runtime", hosted],
      ] as const) {
        const caller = job(live, pipeline).with;
        const expression = String(caller?.use_github_hosted_runners);
        const resolved = runInNewContext(expression.slice(3, -2), { inputs });
        expect(resolved).toBe(expected);
        for (const phase of ["build", "test"]) {
          const runner = job(repo, phase)["runs-on"]!;
          const select = (backend: string, runtime: string, group = "") =>
            runInNewContext(
              runner.slice(3, -2),
              runnerSandbox({
                inputs: {
                  build_profile: caller?.build_profile,
                  runner_group: group,
                  test_runtime: runtime,
                  use_github_hosted_runners: resolved,
                },
                vars: { OPENCLAW_CI_RUNNER_BACKEND: backend },
              }),
            );
          expect(select("blacksmith", "node")).toBe(
            expected ? "ubuntu-24.04" : "blacksmith-8vcpu-ubuntu-2404",
          );
          for (const runtime of ["node", "bun"]) {
            const smaller =
              pipeline === "validate_repo_e2e_gateway" && phase === "build" && runtime === "node";
            const labels = expected ? "ubuntu-24.04" : smaller ? "boat-large" : "boat-xlarge";
            expect(select("boat", runtime)).toBe(labels);
            expect(select("boat", runtime, "release")).toEqual({ group: "release", labels });
          }
        }
      }
    },
  );

  it.each([
    { name: "local validated package", imported: false, status: 0, calls: 0 },
    { name: "imported package", imported: true, status: 0, calls: 1 },
    { name: "imported validator failure", imported: true, checkExit: 7, status: 7, calls: 1 },
    {
      name: "local source mismatch",
      imported: false,
      wrongSource: true,
      status: 1,
      calls: 0,
      error: "Exact-target package build commit differs from the selected SHA.",
    },
    {
      name: "imported digest mismatch",
      imported: true,
      wrongDigest: true,
      status: 1,
      calls: 0,
      error: "Declared package tarball SHA-256 differs from package_sha256.",
    },
    {
      name: "imported version mismatch",
      imported: true,
      wrongVersion: true,
      status: 1,
      calls: 1,
      error: "Resolved package identity differs from the declared immutable tuple.",
    },
    {
      name: "local metadata mismatch",
      imported: false,
      wrongMetadata: true,
      status: 1,
      calls: 0,
      error: "Exact-target package metadata does not bind the selected SHA and tarball.",
    },
  ])("validates package identity without repeating local pack checks: $name", (fixture) => {
    const validate = step(
      job(readWorkflow(LIVE_E2E), "prepare_docker_e2e_image"),
      "Validate OpenClaw Docker E2E package",
    );
    const root = tempDirs.make("release package identity-");
    const artifacts = join(root, ".artifacts/docker-e2e-package");
    const bin = join(root, "bin");
    const calls = join(root, "validator-calls");
    const output = join(root, "github-output");
    const source = "a".repeat(40);
    const version = "2026.8.1";
    for (const directory of [
      artifacts,
      bin,
      "package/dist",
      "scripts",
      ".release-harness/scripts",
    ]) {
      mkdirSync(resolve(root, directory), { recursive: true });
    }
    writeFileSync(
      join(root, "package/package.json"),
      JSON.stringify({ name: "openclaw", version }),
    );
    writeFileSync(
      join(root, "package/dist/build-info.json"),
      JSON.stringify({ commit: fixture.wrongSource ? "b".repeat(40) : source }),
    );
    const fileName = fixture.imported ? "provided package.tgz" : "openclaw-current.tgz";
    const tarball = join(artifacts, fileName);
    const pack = spawnSync("tar", ["-czf", tarball, "-C", root, "package"], { encoding: "utf8" });
    expect(pack.status, pack.stderr).toBe(0);
    const digest = createHash("sha256").update(readFileSync(tarball)).digest("hex");
    if (fixture.wrongMetadata) {
      writeFileSync(
        join(artifacts, "package-candidate.json"),
        JSON.stringify({
          name: "openclaw",
          packageSourceSha: source,
          sha256: "b".repeat(64),
          version,
        }),
      );
    }
    writeFileSync(output, "");
    writeFileSync(calls, "");
    writeFileSync(
      join(root, "scripts/check-openclaw-package-tarball.mjs"),
      'throw new Error("local pack already validated this package");\n',
    );
    writeFileSync(
      join(root, ".release-harness/scripts/check-openclaw-package-tarball.mjs"),
      'import fs from "node:fs"; fs.appendFileSync(process.env.VALIDATOR_CALLS, JSON.stringify(process.argv.slice(2)) + "\\n"); process.exit(Number(process.env.CHECK_EXIT));\n',
    );
    writeFileSync(
      join(bin, "pnpm"),
      '#!/usr/bin/env bash\n[[ "$1" == exec ]] || exit 98\nshift\nexec "$@"\n',
    );
    chmodSync(join(bin, "pnpm"), 0o755);
    const result = runWorkflowShellScript(validate.run ?? "", {
      linuxWorkflow: true,
      cwd: root,
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        CHECK_EXIT: String(fixture.checkExit ?? 0),
        EXPECTED_PACKAGE_FILE_NAME: fixture.imported ? fileName : "",
        EXPECTED_PACKAGE_SHA256: fixture.imported
          ? fixture.wrongDigest
            ? "b".repeat(64)
            : digest
          : "",
        EXPECTED_PACKAGE_SOURCE_SHA: fixture.imported ? source : "",
        EXPECTED_PACKAGE_VERSION: fixture.imported
          ? fixture.wrongVersion
            ? "2026.7.1"
            : version
          : "",
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: join(root, "summary"),
        GITHUB_WORKSPACE: root,
        SELECTED_SHA: source,
        SHARED_IMAGE_POLICY: "no-push-artifact",
        VALIDATOR_CALLS: calls,
      },
    });
    expect(result.status, result.stderr).toBe(fixture.status);
    if (fixture.error) {
      expect(result.stderr).toContain(fixture.error);
    }
    expect(readFileSync(calls, "utf8")).toBe(
      fixture.calls ? `${JSON.stringify([join(artifacts, "openclaw-current.tgz")])}\n` : "",
    );
    expect(readFileSync(output, "utf8")).toBe(
      fixture.status === 0
        ? `sha256=${digest}\nversion=${version}\nfile_name=openclaw-current.tgz\nsource_sha=${source}\ntag=pkg-${digest.slice(0, 32)}\n`
        : "",
    );
  });

  it("routes release retries through explicit concrete groups and resource gates", () => {
    const full = readWorkflow(FULL_RELEASE);
    const release = readWorkflow(RELEASE_CHECKS);
    const umbrellaGroups = full.on?.workflow_dispatch?.inputs?.rerun_group?.options ?? [];
    const releaseGroups = release.on?.workflow_dispatch?.inputs?.rerun_group?.options ?? [];
    const releasePhases = release.on?.workflow_dispatch?.inputs?.phase?.options ?? [];
    const independentDispatch = step(
      job(full, "release_checks_independent"),
      "Dispatch release checks independent phase",
    );
    const candidateDispatch = step(
      job(full, "release_checks_candidate"),
      "Dispatch release checks candidate phase",
    );
    const capture = step(job(release, "resolve_target"), "Capture selected inputs");
    const parentFilters = step(job(full, "resolve_target"), "Validate suite filters");
    const candidateRequest = step(
      job(full, "resolve_target"),
      "Build canonical release candidate request",
    );

    expect(umbrellaGroups).toEqual([
      "all",
      "build-only",
      "ci",
      "plugin-prerelease",
      "install-smoke",
      "cross-os",
      "windows-node",
      "live-e2e",
      "package",
      "qualified-package",
      "qa-parity",
      "qa-live",
      "npm-telegram",
      "performance",
    ]);
    expect(umbrellaGroups).not.toContain("release-checks");
    expect(umbrellaGroups).not.toContain("qa");
    expect(releaseGroups).not.toContain("release-checks");
    expect(releaseGroups).toContain("qa");
    expect(releasePhases).toEqual(["all", "independent", "candidate"]);
    expect(parentFilters.env?.RELEASE_FILTER_VALIDATOR).toBe(
      "workflow/scripts/github/validate-release-suite-filters.sh",
    );
    expect(capture.env?.RELEASE_FILTER_VALIDATOR).toBe(
      "workflow/scripts/github/validate-release-suite-filters.sh",
    );
    for (const [dispatch, phase] of [
      [independentDispatch, "independent"],
      [candidateDispatch, "candidate"],
    ] as const) {
      expect(dispatch.env?.PHASE).toBe(phase);
      expect(dispatch.run).toContain('-f rerun_group="$RERUN_GROUP"');
      expect(dispatch.run).toContain('-f phase="$PHASE"');
      expect(dispatch.run).not.toContain("child_rerun_group");
    }
    expect(candidateRequest.run).toContain(
      '[[ "$RERUN_GROUP" =~ ^(all|plugin-prerelease)$ ]] && plugin_required=true',
    );
    expect(candidateRequest.run).toContain('[[ "$RERUN_GROUP" =~ ^(all|cross-os|windows-node)$ &&');
    expect(candidateRequest.run).toContain(
      'elif [[ "$RERUN_GROUP" =~ ^(all|package|qualified-package)$ &&',
    );
    expect(candidateRequest.run).toContain('elif [[ "$RERUN_GROUP" == "live-e2e" &&');
    const candidateAcquisition = job(full, "candidate_acquisition");
    expect(candidateAcquisition.if).toContain(
      "needs.resolve_target.outputs.candidate_required == 'true'",
    );
    expect(candidateAcquisition.env?.ARTIFACT_STAGE).toBe("candidate");
    expect(job(readWorkflow(FULL_RELEASE_ARTIFACTS), "candidate").uses).toBe(
      "./.github/workflows/full-release-candidate.yml",
    );
    expect(capture.run).toContain(
      "import { createReleaseCheckSelection } from './workflow/scripts/plan-release-workflow-matrix.mjs'",
    );
    expect(job(release, "prepare_release_package").if).toBe(
      "needs.resolve_target.outputs.package_required == 'true'",
    );
    expect(job(release, "docker_e2e_release_checks").if).toBe(
      "needs.resolve_target.outputs.docker_required == 'true'",
    );
    expect(job(release, "install_smoke_release_checks").if).toBe(
      "needs.resolve_target.outputs.install_smoke_scheduled == 'true'",
    );
    expect(job(release, "qa_lab_parity_lane_release_checks").if).toBe(
      "needs.resolve_target.outputs.qa_parity_scheduled == 'true'",
    );
    expect(job(release, "qa_live_release_checks").if).toContain(
      "needs.resolve_target.outputs.qa_live_scheduled == 'true'",
    );
  });

  it("does not publish selected resources when the selector fails after emitting them", () => {
    const capture = step(
      job(readWorkflow(RELEASE_CHECKS), "resolve_target"),
      "Capture selected inputs",
    );
    const { result, outputs } = executeReleaseGroupCapture(
      "install-smoke",
      false,
      "",
      "",
      "all",
      "",
      "beta",
      capture.run?.replace("\nNODE\n", "\nprocess.exitCode = 23;\nNODE\n"),
    );
    expect(result.status).toBe(23);
    expect(outputs).toEqual({});
  });

  it.each([
    ["install-smoke", ["install-smoke"], "false", "false"],
    ["qa", ["qa-parity", "qa-live"], "false", "false"],
    ["qa-parity", ["qa-parity"], "false", "false"],
    ["qa-live", ["qa-live"], "false", "false"],
    ["cross-os", ["cross-os"], "true", "false"],
    ["package", ["package"], "true", "false"],
    ["qualified-package", ["qualified-package"], "true", "false"],
    ["windows-node", ["windows-node"], "true", "false"],
    ["live-e2e", ["live-e2e"], "true", "true"],
  ] as const)(
    "maps %s to explicit release resources",
    (group, groups, packageRequired, dockerRequired) => {
      const outputs = runReleaseGroupCapture(group);
      expect(JSON.parse(outputs.release_check_groups_json ?? "null")).toEqual(groups);
      expect(outputs.package_required).toBe(packageRequired);
      expect(outputs.docker_required).toBe(dockerRequired);
      expect(outputs.skip_package_telegram_e2e).toBe("false");
    },
  );

  it.each([
    { profile: "beta", soak: false, effectiveSoak: false },
    { profile: "minimum", soak: false, effectiveSoak: false },
    { profile: "beta", soak: true, effectiveSoak: true },
    { profile: "stable", soak: false, effectiveSoak: true },
    { profile: "full", soak: false, effectiveSoak: true },
  ])(
    "keeps required all-group coverage and selects Telegram confidence for $profile (soak=$soak)",
    ({ profile, soak, effectiveSoak }) => {
      const outputs = runReleaseGroupCapture("all", soak, "", "", "all", "", profile);

      expect(JSON.parse(outputs.release_check_groups_json ?? "null")).toEqual([
        "install-smoke",
        "cross-os",
        "windows-node",
        "package",
        "qa-parity",
        ...(effectiveSoak ? ["live-e2e", "qa-live"] : []),
      ]);
      expect(outputs.run_release_soak).toBe(String(effectiveSoak));
      expect(outputs.docker_required).toBe(String(effectiveSoak));
      expect(outputs.skip_package_telegram_e2e).toBe(String(!effectiveSoak));
    },
  );

  it.each([
    {
      phase: "independent",
      candidateArtifactJson: "",
      installSmokeScheduled: "true",
      crossOsScheduled: "false",
      packageAcceptanceScheduled: "false",
      qaParityScheduled: "true",
      packageRequired: "false",
    },
    {
      phase: "candidate",
      candidateArtifactJson: '{"packagePublished":false}',
      installSmokeScheduled: "false",
      crossOsScheduled: "true",
      packageAcceptanceScheduled: "true",
      qaParityScheduled: "false",
      packageRequired: "true",
    },
  ])(
    "restricts phase=$phase to its owned release checks",
    ({
      phase,
      candidateArtifactJson,
      installSmokeScheduled,
      crossOsScheduled,
      packageAcceptanceScheduled,
      qaParityScheduled,
      packageRequired,
    }) => {
      const outputs = runReleaseGroupCapture("all", false, "", "", phase, candidateArtifactJson);

      expect(outputs.phase).toBe(phase);
      expect(outputs.install_smoke_scheduled).toBe(installSmokeScheduled);
      expect(outputs.cross_os_scheduled).toBe(crossOsScheduled);
      expect(outputs.package_acceptance_scheduled).toBe(packageAcceptanceScheduled);
      expect(outputs.qa_parity_scheduled).toBe(qaParityScheduled);
      expect(outputs.package_required).toBe(packageRequired);
      expect(outputs.skip_package_telegram_e2e).toBe("true");
    },
  );

  it("skips package and Docker prep for a focused repo live-E2E retry", () => {
    const outputs = runReleaseGroupCapture("live-e2e", false, " Repo-E2E,\trepo-smoke ");

    expect(JSON.parse(outputs.release_check_groups_json ?? "null")).toEqual(["live-e2e"]);
    expect(outputs.live_e2e_scheduled).toBe("true");
    expect(outputs.live_suite_filter).toBe("repo-e2e,repo-smoke");
    expect(outputs.repo_live_suite_filter).toBe("repo-e2e,repo-smoke");
    expect(outputs.package_required).toBe("false");
    expect(outputs.docker_required).toBe("false");
  });

  it("rejects blank normalized live filters before install-smoke scheduling", () => {
    const filter = " \t, , ";
    const parent = executeParentFilterValidation("install-smoke", filter);
    const child = executeReleaseGroupCapture("install-smoke", false, filter);

    expect(parent.result.status).not.toBe(0);
    expect(parent.result.stderr).toContain(
      "live_suite_filter must contain at least one suite selector",
    );
    expect(child.result.status).not.toBe(0);
    expect(child.result.stderr).toContain(
      "live_suite_filter must contain at least one suite selector",
    );
    expect(child.outputs.install_smoke_scheduled).toBeUndefined();
  });

  it.each([
    ["windows-node", "", ""],
    ["qualified-package", "", ""],
    ["qa-live", "qa-live-matrix", ""],
    ["live-e2e", " Repo-E2E,\trepo-smoke ", ""],
    ["cross-os", "", " Windows/Packaged-Upgrade "],
    ["all", "", " Ubuntu,Windows,macOS "],
  ])(
    "parent accepts rerun_group=%s with its owned selector",
    (group, liveSuiteFilter, crossOsSuiteFilter) => {
      const { output, result } = executeParentFilterValidation(
        group,
        liveSuiteFilter,
        crossOsSuiteFilter,
      );

      expect(result.status, result.stderr).toBe(0);
      expect(output).not.toBe("");
    },
  );

  it.each(["qa", "release-checks", ""])(
    "parent rejects unsupported controller rerun_group=%j before scheduling",
    (group) => {
      const { output, result } = executeParentFilterValidation(group);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`controller rerun_group is invalid: ${group}.`);
      expect(output).toBe("");
    },
  );

  it("rejects blank normalized live filters before live-E2E can widen or require prep", () => {
    const filter = " \t, , ";
    const { outputs, result } = executeReleaseGroupCapture("live-e2e", false, filter);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("live_suite_filter must contain at least one suite selector");
    expect(outputs.live_e2e_scheduled).toBeUndefined();
    expect(outputs.package_required).toBeUndefined();
    expect(outputs.docker_required).toBeUndefined();
  });

  it("rejects blank normalized cross-OS filters before scheduling", () => {
    const filter = " \t, , ";
    const parent = executeParentFilterValidation("cross-os", "", filter);
    const child = executeReleaseGroupCapture("cross-os", false, "", filter);

    expect(parent.result.status).not.toBe(0);
    expect(parent.result.stderr).toContain(
      "cross_os_suite_filter must contain at least one suite selector",
    );
    expect(child.result.status).not.toBe(0);
    expect(child.result.stderr).toContain(
      "cross_os_suite_filter must contain at least one suite selector",
    );
    expect(child.outputs.cross_os_scheduled).toBeUndefined();
  });

  it("fails before a QA selector can collapse into an unfiltered live-E2E run", () => {
    const { outputs, result } = executeReleaseGroupCapture("live-e2e", false, "qa-live-matrix");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "QA live_suite_filter selectors require rerun_group=qa or qa-live",
    );
    expect(outputs.repo_live_suite_filter).toBeUndefined();
    expect(outputs.live_e2e_scheduled).toBeUndefined();
  });

  it("rejects a repo-live selector outside live-e2e", () => {
    const group = "qa-live";
    const { result } = executeReleaseGroupCapture(group, false, "repo-e2e");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "Repo live_suite_filter selectors require rerun_group=live-e2e",
    );
  });

  it("rejects a cross-OS selector outside its group", () => {
    const group = "live-e2e";
    const { result } = executeReleaseGroupCapture(group, false, "", "windows/packaged-upgrade");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("cross_os_suite_filter requires rerun_group=all or cross-os");
  });

  it.each([
    ["cross-os", "windows/packaged-upgrade"],
    ["all", "ubuntu,windows,macos"],
    ["all", "packaged-fresh,installer-fresh,packaged-upgrade"],
  ])("accepts cross-OS selection %s/%s without changing scheduled groups", (group, filter) => {
    const outputs = runReleaseGroupCapture(group, false, "", filter);
    const unfiltered = runReleaseGroupCapture(group);
    expect(outputs).toEqual({ ...unfiltered, cross_os_suite_filter: filter });
    expect(outputs.cross_os_scheduled).toBe("true");
  });

  it.each([
    "windows,macos",
    "ubuntu,macos",
    "packaged-fresh",
    "ubuntu/packaged-upgrade",
    "ubuntu/packaged-fresh,ubuntu/installer-fresh,ubuntu/packaged-upgrade",
  ])(
    "rejects all-group selection %s that omits an OS Gateway suite at either entry point",
    (filter) => {
      for (const { result } of [
        executeParentFilterValidation("all", "", filter),
        executeReleaseGroupCapture("all", false, "", filter),
      ]) {
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("requires all Linux, Windows, and macOS cross-OS suites");
      }
    },
  );

  it("builds planned live images locally without entering pull fallback", () => {
    const workflow = readWorkflow(LIVE_E2E);
    for (const jobName of [
      "validate_docker_e2e",
      "validate_docker_lanes",
      "validate_docker_openwebui",
    ]) {
      const workflowJob = workflow.jobs?.[jobName];
      const runStep = workflowJob?.steps?.find((candidate) =>
        candidate.run?.includes("test-live-build-docker.sh"),
      );

      expect(runStep?.run, jobName).toContain("OPENCLAW_SKIP_DOCKER_BUILD=0");
      expect(runStep?.run, jobName).not.toContain("OPENCLAW_DOCKER_BUILD_ON_MISSING=1");
    }
  });

  it.each([
    {
      producerName: "prepare_docker_e2e_image",
      readyName: "docker_e2e_image_ready",
      packStep: "Pack Docker E2E image artifact",
      artifactDirectory: "docker-e2e-shared-images",
      image: "openclaw-docker-e2e-bare:test",
      consumers: ["validate_docker_e2e", "validate_docker_lanes", "validate_docker_openwebui"],
    },
    {
      producerName: "prepare_live_test_image",
      readyName: "live_test_image_ready",
      packStep: "Pack live-test image artifact",
      artifactDirectory: "live-test-shared-image",
      image: "openclaw-live-test:test",
      consumers: [
        "validate_live_models_docker",
        "validate_live_models_docker_targeted",
        "validate_live_docker_provider_suites",
      ],
    },
  ])("$producerName owns failed image preparation without another runner", (fixture) => {
    const workflow = readWorkflow(LIVE_E2E);
    const producer = job(workflow, fixture.producerName);
    const pack = step(producer, fixture.packStep);
    const root = tempDirs.make("release-image-producer-failure-");
    const bin = join(root, "bin");
    const calls = join(root, "docker.log");
    const output = join(root, "github-output");
    mkdirSync(bin);
    symlinkSync(resolve("."), join(root, ".release-harness"), "dir");
    writeFileSync(
      join(bin, "docker"),
      '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$DOCKER_CALLS"\nprintf "invalid-config-digest\\n"\n',
    );
    chmodSync(join(bin, "docker"), 0o755);
    writeFileSync(
      join(bin, "zstd"),
      '#!/usr/bin/env bash\nprintf "unexpected image compression\\n" >&2\nexit 99\n',
    );
    chmodSync(join(bin, "zstd"), 0o755);

    const result = runWorkflowShellScript(pack.run ?? "", {
      linuxWorkflow: true,
      cwd: root,
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        DOCKER_CALLS: calls,
        GITHUB_OUTPUT: output,
        GITHUB_RUN_ID: "123",
        GITHUB_RUN_ATTEMPT: "1",
        RUNNER_TEMP: root,
        BARE_IMAGE: fixture.image,
        CRON_REQUESTER_IMAGE: "",
        FUNCTIONAL_IMAGE: "openclaw-docker-e2e-functional:test",
        LIVE_IMAGE: fixture.image,
        NEEDS_BARE_IMAGE: "1",
        NEEDS_FUNCTIONAL_IMAGE: "1",
        PACKAGE_SHA256: "c".repeat(64),
        SHARED_IMAGE_ARTIFACT_NAMESPACE: "test",
        TARGET_SHA: "a".repeat(40),
        WORKFLOW_SHA: "b".repeat(40),
      },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`image has an invalid config digest: ${fixture.image}`);
    expect(readFileSync(calls, "utf8")).toBe(`image inspect --format {{.Id}} ${fixture.image}\n`);
    expect(existsSync(output)).toBe(false);
    expect(existsSync(join(root, fixture.artifactDirectory))).toBe(false);
    expect(producer["continue-on-error"]).toBeUndefined();
    expect(workflow.jobs?.[fixture.readyName]).toBeUndefined();
    for (const consumerName of fixture.consumers) {
      const consumer = job(workflow, consumerName);
      expect(consumer.needs, consumerName).toContain(fixture.producerName);
      expect(consumer.needs, consumerName).not.toContain(fixture.readyName);
      expect(consumer.if, consumerName).not.toMatch(/\b(?:always|failure|cancelled|success)\s*\(/u);
    }
  });

  it("keeps every local reusable-workflow permission request within its caller ceiling", () => {
    const readOnlyCalls = [
      [FULL_RELEASE_ARTIFACTS, "candidate"],
      [PLUGIN_PRERELEASE, "plugin-prerelease-docker-suite"],
      [RELEASE_CHECKS, "live_repo_e2e_release_checks"],
      [RELEASE_CHECKS, "docker_e2e_release_checks"],
      [RELEASE_CHECKS, "package_acceptance_release_checks"],
      [RELEASE_CHECKS, "install_smoke_release_checks"],
      [PACKAGE_ACCEPTANCE, "docker_acceptance"],
      [PACKAGE_ACCEPTANCE, "docker_acceptance_registry"],
      [INSTALL_SMOKE, "install_smoke"],
      [SCHEDULED_LIVE, "live_and_openwebui_checks"],
      [SCHEDULED_LIVE, "weekly_upgrade_survivors"],
      [UPDATE_MIGRATION, "update_migration"],
    ] as const;
    for (const [workflowPath, jobName] of readOnlyCalls) {
      const callerWorkflow = readWorkflow(workflowPath);
      const caller = job(callerWorkflow, jobName);
      const callerPermissions = caller.permissions ?? callerWorkflow.permissions;
      expect(
        permissionAt(callerPermissions, "packages", "none"),
        `${workflowPath}:${jobName}`,
      ).toBe("read");
      expect(
        reusablePermissionViolations(workflowPath, jobName),
        `${workflowPath}:${jobName}`,
      ).toEqual([]);
    }
  });

  it("models conditional reusable jobs as permission requests before scheduling", () => {
    const root = tempDirs.make("openclaw-permission-graph-");
    const fixture = join(root, "callee.yml");
    writeFileSync(
      fixture,
      `permissions:\n  packages: read\njobs:\n  safe:\n    runs-on: ubuntu-latest\n  skippedWriter:\n    if: false\n    runs-on: ubuntu-latest\n    permissions:\n      packages: write\n`,
    );
    const violations = workflowPermissionViolations(
      fixture,
      { actions: "none", contents: "none", packages: "read", "pull-requests": "none" },
      "fixture:caller",
      new Set(),
    );
    expect(violations).toEqual([
      `fixture:caller -> ${fixture}:skippedWriter requests packages:write above caller packages:read`,
    ]);
  });

  it("does not persist Git credentials in validation checkouts", () => {
    for (const workflowPath of [PLUGIN_PRERELEASE, RELEASE_CHECKS]) {
      const workflow = readWorkflow(workflowPath);
      const checkoutSteps = Object.values(workflow.jobs ?? {}).flatMap(
        (workflowJob) =>
          workflowJob.steps?.filter((candidate) =>
            candidate.uses?.startsWith("actions/checkout@"),
          ) ?? [],
      );
      expect(checkoutSteps, workflowPath).not.toHaveLength(0);
      for (const checkout of checkoutSteps) {
        expect(checkout.with?.["persist-credentials"], `${workflowPath}:${checkout.name}`).toBe(
          false,
        );
      }
    }
  });

  it("runs evidence reuse from an immutable trusted-main workflow checkout", () => {
    const full = readWorkflow(FULL_RELEASE);
    for (const jobName of ["resolve_target", "evidence_reuse"]) {
      const checkout = step(job(full, jobName), "Checkout trusted workflow helper");
      expect(checkout.with?.ref, jobName).toBe("${{ github.sha }}");
      expect(checkout.with?.ref, jobName).not.toBe("${{ github.ref_name }}");
      expect(checkout.with?.["persist-credentials"], jobName).toBe(false);
    }

    const evidenceReuse = job(full, "evidence_reuse");
    expect(step(evidenceReuse, "Checkout target SHA").with?.["persist-credentials"]).toBe(false);
    expect(evidenceReuse.if).toContain("github.ref == 'refs/heads/main'");
    expect(evidenceReuse.if).toContain("startsWith(github.ref, 'refs/heads/release-ci/')");
    expect(
      evidenceReuse.steps?.find(
        (candidate) => candidate.name === "Require trusted main workflow ref",
      ),
    ).toBeUndefined();

    const releaseChecks = readWorkflow(RELEASE_CHECKS);
    const releaseHelper = step(
      job(releaseChecks, "resolve_target"),
      "Checkout trusted workflow helper",
    );
    expect(releaseHelper.with?.ref).toBe("${{ github.sha }}");
    expect(releaseHelper.with?.ref).not.toBe("${{ github.ref_name }}");
    expect(releaseHelper.with?.["persist-credentials"]).toBe(false);
  });

  it("records exact adopted child identity without monitoring or cancellation", () => {
    const full = readWorkflow(FULL_RELEASE);
    for (const [jobName, stepName] of [
      ["normal_ci", "Dispatch CI"],
      ["plugin_prerelease_independent", "Dispatch plugin prerelease independent phase"],
      ["plugin_prerelease_candidate", "Dispatch plugin prerelease candidate phase"],
      ["release_checks_independent", "Dispatch release checks independent phase"],
      ["release_checks_candidate", "Dispatch release checks candidate phase"],
      ["npm_telegram", "Dispatch npm Telegram E2E"],
      ["performance", "Dispatch OpenClaw Performance"],
    ] as const) {
      const dispatch = step(job(full, jobName), stepName);
      const dispatchRun = dispatch.run ?? "";
      expect(dispatch.env?.PARENT_WORKFLOW_SHA, jobName).toBe("${{ github.sha }}");
      expect(dispatchRun, jobName).toContain(
        'if [[ "$child_head_sha" != "$PARENT_WORKFLOW_SHA" ]]; then',
      );
      expect(dispatchRun.match(/\.head_sha == \$head_sha/gu), jobName).toBeNull();
      expect(dispatchRun, jobName).toContain('run_json="$(validate_child_run "$run_id")"');
      expect(dispatchRun, jobName).not.toContain("trap cancel_child");
      expect(dispatchRun, jobName).not.toContain("cancel_child_on_failure");
      expect(dispatchRun, jobName).not.toContain("exit_on_parent_signal");
      expect(dispatchRun, jobName).not.toContain("disable_child_cleanup");
      expect(dispatchRun, jobName).not.toContain("poll_count=0");
      expect(dispatchRun, jobName).not.toContain("cancel_child");
      expect(
        dispatchRun.indexOf('run_json="$(validate_child_run "$run_id")"'),
        jobName,
      ).toBeLessThan(dispatchRun.indexOf('echo "run_id=${run_id}" >> "$GITHUB_OUTPUT"'));
      expect(
        dispatchRun.indexOf('run_json="$(validate_child_run "$run_id")"'),
        jobName,
      ).toBeLessThan(dispatchRun.indexOf('if [[ "$child_head_sha" != "$PARENT_WORKFLOW_SHA" ]]'));
    }
  });

  it("keeps the Release SHA wrapper as the durable evidence identity", () => {
    const full = readWorkflow(FULL_RELEASE);
    const verify = step(job(full, "summary"), "Verify exact release state artifacts");
    const dispatch = step(job(full, "summary"), "Request release evidence update");

    expect(verify.run).toBe(
      'node "$QUALIFICATION_VERIFIER_SUBDIR/scripts/full-release-validation-state.mjs" verify',
    );
    expect(
      step(job(full, "summary"), "Checkout admitted qualification verifier").with,
    ).toMatchObject({
      ref: "${{ fromJSON(needs.resolve_target.outputs.source_admission_json).qualificationAdmission.workflowSha }}",
      path: "qualification-verifier",
    });
    const watcher = job(readWorkflow(".github/workflows/full-release-state-watcher.yml"), "watch");
    expect(step(watcher, "Checkout admitted qualification verifier").with).toMatchObject({
      ref: "${{ inputs.qualification_workflow_sha }}",
      path: "qualification-verifier",
    });
    for (const name of ["release_decision", "diagnostic_drain"]) {
      expect(job(full, name).with?.qualification_workflow_sha).toContain(
        "qualificationAdmission.workflowSha",
      );
    }
    expect(dispatch.run).not.toContain('GITHUB_RUN_ID_VALUE="$EVIDENCE_ROOT_RUN_ID"');
    expect(dispatch.run).toContain("reused green product evidence from chain-root run");
    expect(dispatch.run).toContain("--connect-timeout 10");
    expect(dispatch.run).toContain("--max-time 30");
    expect(dispatch.run).toContain("https://api.github.com/repos/openclaw/releases/dispatches");
  });

  it("publishes an attempt-qualified canonical manifest plus a temporary legacy alias", () => {
    const summary = job(readWorkflow(FULL_RELEASE), "summary");
    expect(step(summary, "Upload release validation manifest").with).toMatchObject({
      name: "full-release-validation-${{ github.run_id }}-${{ github.run_attempt }}",
    });
    expect(step(summary, "Upload legacy release validation manifest alias").with).toMatchObject({
      name: "full-release-validation-${{ github.run_id }}",
      overwrite: true,
    });
  });

  it("pins every Full Release Docker caller to artifact-only transport", () => {
    const fullText = readFileSync(FULL_RELEASE, "utf8");
    const release = readWorkflow(RELEASE_CHECKS);
    const packageAcceptance = readWorkflow(PACKAGE_ACCEPTANCE);
    const pluginPrerelease = readWorkflow(PLUGIN_PRERELEASE);

    expect(fullText).toContain("dispatch_child plugin-prerelease.yml");
    expect(fullText).toContain("dispatch_child openclaw-release-checks.yml");
    expect(fullText).toContain("dispatch_child openclaw-performance.yml");
    expect(fullText).toContain('gh workflow run "$workflow" --ref "$CHILD_WORKFLOW_REF" "$@"');

    const preparePackage = job(release, "prepare_release_package");
    const live = job(release, "live_repo_e2e_release_checks");
    const docker = job(release, "docker_e2e_release_checks");
    const acceptance = job(release, "package_acceptance_release_checks");
    expectReadOnlyPackagePermission(preparePackage);
    expectReadOnlyPackagePermission(live);
    expectReadOnlyPackagePermission(docker);
    expectReadOnlyPackagePermission(acceptance);
    expect(step(preparePackage, "Resolve release package artifact").run).toContain(
      'if [[ "$source_sha" != "$PACKAGE_REF" ]]',
    );
    expect(live.with).toMatchObject({
      allow_unreleased_changelog:
        "${{ needs.resolve_target.outputs.allow_unreleased_changelog == 'true' }}",
      shared_image_artifact_namespace: "release-live",
      shared_image_policy: "no-push-artifact",
    });
    expect(docker.with).toMatchObject({
      allow_unreleased_changelog:
        "${{ needs.resolve_target.outputs.allow_unreleased_changelog == 'true' }}",
      ...outputRefs("needs.prepare_release_package", {
        package_artifact_digest: "artifact_digest",
        package_artifact_id: "artifact_id",
        package_artifact_name: "artifact_name",
        package_artifact_run_attempt: "artifact_run_attempt",
        package_artifact_run_id: "artifact_run_id",
        package_file_name: "package_file_name",
        package_sha256: "package_sha256",
        package_source_sha: "source_sha",
        package_version: "package_version",
      }),
      shared_image_artifact_namespace: "release-docker",
      shared_image_policy: "no-push-artifact",
    });
    expect(acceptance.with).toMatchObject({
      ...outputRefs("needs.prepare_release_package", {
        artifact_digest: "artifact_digest",
        artifact_id: "artifact_id",
        artifact_name: "artifact_name",
        artifact_run_attempt: "artifact_run_attempt",
        artifact_run_id: "artifact_run_id",
        package_file_name: "package_file_name",
        package_source_sha: "source_sha",
        package_version: "package_version",
      }),
      shared_image_artifact_namespace: "release-package",
      shared_image_policy: "no-push-artifact",
    });

    const standardAcceptance = job(packageAcceptance, "docker_acceptance");
    const registryAcceptance = job(packageAcceptance, "docker_acceptance_registry");
    expect(permissionAt(packageAcceptance.permissions, "packages", "none")).toBe("read");
    expect(packageAcceptance.on?.workflow_dispatch?.inputs?.shared_image_policy).toMatchObject({
      default: "no-push-artifact",
      options: ["existing-only", "no-push-artifact"],
      type: "choice",
    });
    expect(packageAcceptance.on?.workflow_call?.inputs?.shared_image_policy).toMatchObject({
      default: "no-push-artifact",
      type: "string",
    });
    expect(standardAcceptance.with?.shared_image_policy).toBe("${{ inputs.shared_image_policy }}");
    expect(standardAcceptance.with?.shared_image_artifact_namespace).toBe(
      "${{ inputs.shared_image_artifact_namespace }}",
    );
    expect(standardAcceptance.with).toMatchObject({
      package_artifact_digest: "${{ needs.resolve_package.outputs.package_artifact_digest }}",
      package_artifact_id: "${{ needs.resolve_package.outputs.package_artifact_id }}",
      package_artifact_run_attempt:
        "${{ needs.resolve_package.outputs.package_artifact_run_attempt }}",
      package_artifact_run_id: "${{ needs.resolve_package.outputs.package_artifact_run_id }}",
      package_file_name: "${{ needs.resolve_package.outputs.package_file_name }}",
      package_sha256: "${{ needs.resolve_package.outputs.package_sha256 }}",
      package_source_sha: "${{ needs.resolve_package.outputs.package_source_sha }}",
      package_version: "${{ needs.resolve_package.outputs.package_version }}",
    });
    expect(standardAcceptance.with).not.toHaveProperty("allow_unreleased_changelog");
    expect(registryAcceptance.with).not.toHaveProperty("allow_unreleased_changelog");
    expect(standardAcceptance.if).toContain("shared_image_policy == 'no-push-artifact'");
    expectReadOnlyPackagePermission(standardAcceptance);
    expect(registryAcceptance.if).toContain("shared_image_policy == 'existing-only'");
    expectReadOnlyPackagePermission(registryAcceptance);

    const pluginDocker = job(pluginPrerelease, "plugin-prerelease-docker-suite");
    expectReadOnlyPackagePermission(pluginDocker);
    expect(pluginDocker.with).toMatchObject({
      shared_image_artifact_namespace: "plugin-prerelease",
      shared_image_policy: "no-push-artifact",
    });
    expect(
      new Set([
        live.with?.shared_image_artifact_namespace,
        docker.with?.shared_image_artifact_namespace,
        acceptance.with?.shared_image_artifact_namespace,
        pluginDocker.with?.shared_image_artifact_namespace,
      ]).size,
    ).toBe(4);
  });

  it("builds shared images locally, verifies artifacts, and cannot fall back to a registry", () => {
    const workflow = readWorkflow(LIVE_E2E);
    const dispatchPolicy = workflow.on?.workflow_dispatch?.inputs?.shared_image_policy;
    const callPolicy = workflow.on?.workflow_call?.inputs?.shared_image_policy;
    expect(dispatchPolicy).toMatchObject({
      default: "no-push-artifact",
      options: ["existing-only", "no-push-artifact"],
    });
    expect(callPolicy).toMatchObject({ default: "no-push-artifact", type: "string" });

    const validation = job(workflow, "validate_selected_ref");
    expect(validation.outputs?.workflow_repository).toBe(
      "${{ steps.workflow.outputs.workflow_repository }}",
    );
    expect(validation.outputs?.workflow_sha).toBe("${{ steps.workflow.outputs.workflow_sha }}");
    const workflowIdentity = step(validation, "Resolve job workflow identity");
    expect(workflowIdentity.env?.JOB_CONTEXT).toBe("${{ toJSON(job) }}");
    expect(workflowIdentity.run).toContain(
      "job.workflow_repository must be an owner/repository slug",
    );
    expect(workflowIdentity.run).toContain("job.workflow_sha must be a full lowercase commit SHA");
    const harnessCheckout = step(validation, "Materialize selected-source contract resolver").with;
    expect(harnessCheckout).toMatchObject({
      repository: "${{ steps.workflow.outputs.workflow_repository }}",
      ref: "${{ steps.workflow.outputs.workflow_sha }}",
      path: ".release-harness",
      "fetch-depth": 1,
      "persist-credentials": false,
    });
    expect(harnessCheckout?.["sparse-checkout"]).toBeUndefined();
    expect(harnessCheckout?.["sparse-checkout-cone-mode"]).toBeUndefined();
    expect(harnessCheckout?.submodules ?? false).toBe(false);
    const trustedCheckouts = Object.entries(workflow.jobs ?? {}).flatMap(([jobName, workflowJob]) =>
      (workflowJob.steps ?? [])
        .filter((candidate) => candidate.name?.startsWith("Checkout trusted "))
        .map((candidate) => ({ candidate, jobName })),
    );
    expect(trustedCheckouts).toHaveLength(13);
    const binderCheckout = trustedCheckouts.find(
      ({ jobName }) => jobName === "bind_full_release_candidate_evidence",
    );
    expect(binderCheckout?.candidate.with).toMatchObject({
      repository: "openclaw/openclaw",
      ref: "${{ github.sha }}",
      "persist-credentials": false,
      "sparse-checkout": "scripts",
    });
    const binder = job(workflow, "bind_full_release_candidate_evidence");
    const binderIdentity = step(binder, "Resolve exact trusted workflow identity");
    expect(binder.steps!.indexOf(binderIdentity)).toBeLessThan(
      binder.steps!.indexOf(binderCheckout!.candidate),
    );
    expect(binderIdentity.run).not.toContain('"fetch"');
    const binderRestore = step(binder, "Restore exact trusted workflow revision");
    expect(binder.steps!.indexOf(binderRestore)).toBe(
      binder.steps!.indexOf(binderCheckout!.candidate) + 1,
    );
    expect(binder.steps!.indexOf(binderRestore)).toBeLessThan(
      binder.steps!.indexOf(step(binder, "Create full release candidate evidence")),
    );
    const exactRevisionCheckouts = trustedCheckouts.filter(
      ({ jobName }) => jobName !== "bind_full_release_candidate_evidence",
    );
    expect(exactRevisionCheckouts).toHaveLength(12);
    for (const { candidate, jobName } of exactRevisionCheckouts) {
      expect(candidate.with, jobName).toMatchObject({
        repository: "${{ needs.validate_selected_ref.outputs.workflow_repository }}",
        ref: "${{ needs.validate_selected_ref.outputs.workflow_sha }}",
        "persist-credentials": false,
      });
    }

    const dockerProducer = job(workflow, "prepare_docker_e2e_image");
    const liveProducer = job(workflow, "prepare_live_test_image");
    const liveProducerSteps = liveProducer.steps ?? [];
    const liveBuildIndex = liveProducerSteps.findIndex(
      (candidate) => candidate.name === "Build shared live-test image",
    );
    const trustedHarnessIndex = liveProducerSteps.findIndex(
      (candidate) => candidate.name === "Checkout trusted release harness",
    );
    const livePackIndex = liveProducerSteps.findIndex(
      (candidate) => candidate.name === "Pack live-test image artifact",
    );
    expect(liveBuildIndex).toBeGreaterThanOrEqual(0);
    expect(trustedHarnessIndex).toBeGreaterThan(liveBuildIndex);
    expect(livePackIndex).toBeGreaterThan(trustedHarnessIndex);
    expect(permissionAt(workflow.permissions, "actions", "none")).toBe("read");
    expect(permissionAt(workflow.permissions, "packages", "none")).toBe("read");
    expectReadOnlyPackagePermission(dockerProducer);
    expectReadOnlyPackagePermission(liveProducer);
    expect(workflow.jobs?.push_docker_e2e_images).toBeUndefined();
    expect(workflow.jobs?.push_live_test_image).toBeUndefined();
    const packageWriters = Object.entries(workflow.jobs ?? {}).filter(
      ([, workflowJob]) => permissionAt(workflowJob.permissions, "packages", "none") === "write",
    );
    expect(packageWriters).toEqual([]);
    expect(workflow.on?.workflow_call?.outputs?.publication_manifest).toBeUndefined();
    expect(workflow.jobs?.collect_shared_image_publication).toBeUndefined();
    const validateSelectedRef = step(
      job(workflow, "validate_selected_ref"),
      "Validate selected ref",
    );
    const dispatchInputs = workflow.on?.workflow_dispatch?.inputs ?? {};
    for (const inputName of [
      "package_artifact_digest",
      "package_artifact_id",
      "package_artifact_name",
      "package_artifact_run_attempt",
      "package_artifact_run_id",
      "package_file_name",
      "package_sha256",
      "package_source_sha",
      "package_version",
    ]) {
      expect(dispatchInputs[inputName], inputName).toBeUndefined();
      expect(workflow.on?.workflow_call?.inputs?.[inputName], inputName).toBeDefined();
    }
    expect(validateSelectedRef.env?.PACKAGE_ARTIFACT_DIGEST).toBe(
      "${{ inputs.package_artifact_digest }}",
    );
    expect(validateSelectedRef.env?.PACKAGE_ARTIFACT_RUN_ATTEMPT).toBe(
      "${{ inputs.package_artifact_run_attempt }}",
    );
    expect(validateSelectedRef.env?.PACKAGE_ARTIFACT_RUN_ID).toBe(
      "${{ inputs.package_artifact_run_id }}",
    );
    expect(validateSelectedRef.env?.PACKAGE_ARTIFACT_ID).toBe("${{ inputs.package_artifact_id }}");
    expect(validateSelectedRef.env?.PACKAGE_FILE_NAME).toBe("${{ inputs.package_file_name }}");
    expect(validateSelectedRef.env?.PACKAGE_SOURCE_SHA).toBe("${{ inputs.package_source_sha }}");
    expect(validateSelectedRef.run).toContain(
      "Package artifact selection requires the complete immutable artifact and package identity tuple.",
    );
    expect(validateSelectedRef.run).toContain('"$PACKAGE_SOURCE_SHA" == "$selected_sha"');
    for (const name of [
      "prepare_docker_e2e_image",
      "prepare_live_test_image",
      "validate_live_models_docker",
      "validate_live_models_docker_targeted",
      "validate_live_docker_provider_suites",
    ]) {
      const checkoutSteps = job(workflow, name).steps?.filter((candidate) =>
        candidate.uses?.startsWith("actions/checkout@"),
      );
      expect(checkoutSteps, name).not.toHaveLength(0);
      for (const checkout of checkoutSteps ?? []) {
        expect(checkout.with?.["persist-credentials"], `${name}:${checkout.name}`).toBe(false);
      }
    }
    expect(dockerProducer.outputs?.image_artifact_name).toContain("image_artifact");
    expect(liveProducer.outputs?.image_artifact_name).toContain("image_artifact");
    for (const producer of [dockerProducer, liveProducer]) {
      expect(producer.outputs?.image_archive_sha256).toContain("archive_sha256");
      expect(producer.outputs?.image_artifact_id).toContain("artifact-id");
      expect(producer.outputs?.image_artifact_digest).toContain("artifact-digest");
    }
    expect(dockerProducer.outputs?.image_artifact_run_id).toContain("github.run_id");
    expect(dockerProducer.outputs?.image_artifact_run_id).toContain(
      "inputs.shared_image_artifact_run_id",
    );
    expect(dockerProducer.outputs?.image_artifact_run_attempt).toContain("github.run_attempt");
    expect(dockerProducer.outputs?.image_artifact_run_attempt).toContain(
      "inputs.shared_image_artifact_run_attempt",
    );
    expect(liveProducer.outputs?.image_artifact_run_id).toBe("${{ github.run_id }}");
    expect(liveProducer.outputs?.image_artifact_run_attempt).toBe("${{ github.run_attempt }}");
    expect(dockerProducer.outputs?.package_artifact_id).toContain("artifact-id");
    expect(dockerProducer.outputs?.package_artifact_digest).toContain("artifact-digest");
    expect(dockerProducer.outputs?.package_artifact_run_attempt).toContain("run_attempt");
    expect(dockerProducer.outputs?.package_artifact_run_id).toContain("run_id");
    expect(dockerProducer.outputs?.package_file_name).toContain("file_name");
    expect(dockerProducer.outputs?.package_source_sha).toContain("source_sha");

    const packageIdentity = step(dockerProducer, "Validate OpenClaw package artifact identity");
    expect(packageIdentity.env).toMatchObject({
      ARTIFACT_DIGEST: "${{ inputs.package_artifact_digest }}",
      ARTIFACT_ID: "${{ inputs.package_artifact_id }}",
      ARTIFACT_NAME: "${{ inputs.package_artifact_name }}",
      ARTIFACT_RUN_ATTEMPT: "${{ inputs.package_artifact_run_attempt }}",
      ARTIFACT_RUN_ID: "${{ inputs.package_artifact_run_id }}",
    });
    expect(packageIdentity.run).toContain('--arg digest "sha256:${ARTIFACT_DIGEST}"');
    expect(packageIdentity.run).toContain(
      "actions/runs/${ARTIFACT_RUN_ID}/attempts/${ARTIFACT_RUN_ATTEMPT}",
    );
    expect(packageIdentity.run).toContain("artifact_digest=$ARTIFACT_DIGEST");
    for (const [name, condition] of [
      [
        "Download current-run OpenClaw Docker E2E package",
        "inputs.package_artifact_run_id == github.run_id",
      ],
      [
        "Download previous-run OpenClaw Docker E2E package",
        "inputs.package_artifact_run_id != github.run_id",
      ],
    ] as const) {
      const packageDownload = step(dockerProducer, name);
      expect(packageDownload.if).toContain(condition);
      expect(packageDownload.with).toMatchObject({
        "artifact-ids": "${{ inputs.package_artifact_id }}",
        "github-token": "${{ github.token }}",
        "run-id": "${{ inputs.package_artifact_run_id }}",
      });
    }

    for (const name of [
      "Build bare Docker E2E image artifact",
      "Build functional Docker E2E image artifact",
    ]) {
      const build = step(dockerProducer, name);
      expect(build.if).toContain("shared_image_policy == 'no-push-artifact'");
      expect(build.run).not.toContain("--push");
      expect(build.run).not.toContain("--sbom=true");
      expect(build.run).not.toContain("--provenance=mode=max");
    }
    const bareBuild = step(dockerProducer, "Build bare Docker E2E image artifact");
    expect(bareBuild.run).toContain("docker build");
    expect(bareBuild.run).toContain("--target bare");
    expect(bareBuild.run).toContain('--tag "$IMAGE_REF"');
    const functionalBuild = step(dockerProducer, "Build functional Docker E2E image artifact");
    expect(functionalBuild.run).toContain("docker build");
    expect(functionalBuild.run).toContain("--target functional");
    expect(functionalBuild.run).toContain(
      'docker_e2e_prepare_package_context "$GITHUB_WORKSPACE/.artifacts/docker-e2e-package/openclaw-current.tgz"',
    );
    expect(functionalBuild.run).toContain('--build-context "openclaw_package=$package_context"');
    expect(functionalBuild.run).toContain("--file .release-harness/scripts/e2e/Dockerfile");
    expect(functionalBuild.run).toContain('--tag "$IMAGE_REF"');
    const packDockerArtifact = step(dockerProducer, "Pack Docker E2E image artifact");
    expect(packDockerArtifact.env?.PACKAGE_SHA256).toBe("${{ steps.package.outputs.sha256 }}");
    expectText(packDockerArtifact.run, [
      "shared-image-artifact.sh",
      "docker-e2e-shared-images-${SHARED_IMAGE_ARTIFACT_NAMESPACE}-${TARGET_SHA:0:12}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}",
      'OPENCLAW_SHARED_IMAGE_PACKAGE_SHA256="$PACKAGE_SHA256"',
      "archive_sha256=",
    ]);
    const validatePackage = step(dockerProducer, "Validate OpenClaw Docker E2E package");
    expect(step(dockerProducer, "Setup trusted release harness")).toMatchObject({
      uses: "./.release-harness/.github/actions/setup-release-harness",
      with: { "node-version": "${{ env.NODE_VERSION }}" },
    });
    expect(step(dockerProducer, "Setup trusted release harness").if).toBeUndefined();
    expect(validatePackage.env).toMatchObject({
      EXPECTED_PACKAGE_FILE_NAME:
        "${{ needs.validate_selected_ref.outputs.package_artifact_present == 'true' && inputs.package_file_name || '' }}",
      EXPECTED_PACKAGE_SHA256:
        "${{ needs.validate_selected_ref.outputs.package_artifact_present == 'true' && inputs.package_sha256 || '' }}",
      EXPECTED_PACKAGE_SOURCE_SHA:
        "${{ needs.validate_selected_ref.outputs.package_artifact_present == 'true' && inputs.package_source_sha || '' }}",
      EXPECTED_PACKAGE_VERSION:
        "${{ needs.validate_selected_ref.outputs.package_artifact_present == 'true' && inputs.package_version || '' }}",
    });
    const targeted = job(workflow, "validate_docker_lanes");
    const checkout = step(targeted, "Checkout trusted release harness");
    for (const [repository, sha, reuse] of [
      ["openclaw/openclaw", "a", true],
      ["openclaw/openclaw", "b", false],
      ["other/openclaw", "a", false],
    ] as const) {
      const context = {
        repository,
        eventName: "workflow_dispatch" as const,
        runAttempt: 1,
        additionalNeeds: {
          validate_selected_ref: {
            outputs: {
              workflow_repository: "openclaw/openclaw",
              workflow_sha: "a",
              selected_sha: sha,
            },
          },
        },
      };
      expect(evaluateWorkflowCondition(checkout.if ?? "true", context)).toBe(!reuse);
      const local = step(targeted, "Materialize trusted release harness");
      expect(evaluateWorkflowCondition(local.if ?? "true", context)).toBe(reuse);
    }
    const targetedRun = step(targeted, "Run targeted Docker E2E lanes");
    expect(targetedRun.env).toMatchObject({
      ARTIFACT_SUFFIX: "${{ steps.plan.outputs.artifact_suffix }}",
      INCLUDE_RELEASE_PATH_SUITES: "${{ inputs.include_release_path_suites }}",
    });
    expect(targetedRun.run).toContain('if [[ "$INCLUDE_RELEASE_PATH_SUITES" == "true" ]]');
    expect(targetedRun.run).not.toContain("${{ inputs.");
    for (const workflowJob of Object.values(workflow.jobs ?? {})) {
      for (const workflowStep of workflowJob.steps ?? []) {
        for (const inputName of ["shared_image_policy", "package_sha256", "package_version"]) {
          expect(workflowStep.run ?? "", `${workflowStep.name}:${inputName}`).not.toContain(
            `\${{ inputs.${inputName} }}`,
          );
        }
      }
    }
    expect(readFileSync(LIVE_E2E, "utf8")).not.toContain("fromJSON(toJSON(job)).workflow_");
    expect(readFileSync(LIVE_E2E, "utf8")).not.toContain("${{ github.workflow_sha }}");
    const artifactPackAndLoadSteps = Object.values(workflow.jobs ?? {}).flatMap((workflowJob) =>
      (workflowJob.steps ?? []).filter(
        (candidate) => candidate.env?.WORKFLOW_SHA !== undefined && candidate !== binderRestore,
      ),
    );
    expect(artifactPackAndLoadSteps).toHaveLength(8);
    for (const artifactStep of artifactPackAndLoadSteps) {
      expect(artifactStep.env?.WORKFLOW_SHA, artifactStep.name).toBe(
        "${{ needs.validate_selected_ref.outputs.workflow_sha }}",
      );
    }
    expect(step(dockerProducer, "Upload Docker E2E image artifact")).toMatchObject({
      id: "upload_image_artifact",
      if: "inputs.shared_image_policy == 'no-push-artifact' && steps.plan.outputs.needs_e2e_image == '1' && inputs.shared_image_artifact_id == ''",
      with: { "if-no-files-found": "error" },
    });
    expectText(step(liveProducer, "Pack live-test image artifact").run, [
      "shared-image-artifact.sh",
      "live-test-shared-image-${SHARED_IMAGE_ARTIFACT_NAMESPACE}-${TARGET_SHA:0:12}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}",
    ]);
    expect(step(liveProducer, "Upload live-test image artifact")).toMatchObject({
      id: "upload_image_artifact",
      if: "inputs.shared_image_policy == 'no-push-artifact'",
      with: { "if-no-files-found": "error" },
    });
    expect(step(liveProducer, "Setup Docker builder")).toEqual({
      name: "Setup Docker builder",
      if: "inputs.shared_image_policy == 'no-push-artifact'",
      uses: "docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069",
      with: { version: "v0.23.0" },
    });
    expect(step(liveProducer, "Build shared live-test image")).toMatchObject({
      if: "inputs.shared_image_policy == 'no-push-artifact'",
      uses: "docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc",
      with: {
        context: ".",
        file: "./Dockerfile",
        target: "build",
        "build-args": "OPENCLAW_EXTENSIONS=${{ steps.image.outputs.live_image_extensions }}\n",
        platforms: "linux/amd64",
        tags: "${{ steps.image.outputs.live_image }}",
        load: true,
        provenance: false,
        push: false,
        sbom: false,
      },
    });
    const dockerLoginCondition = step(dockerProducer, "Log in to GHCR").if;
    expect(dockerLoginCondition).toContain("shared_image_policy == 'existing-only'");
    expect(dockerLoginCondition).not.toContain("allow-push");
    expect(step(liveProducer, "Log in to GHCR").if).toContain(
      "shared_image_policy != 'no-push-artifact'",
    );
    expect(step(dockerProducer, "Check existing shared Docker E2E images").if).toContain(
      "shared_image_policy == 'existing-only'",
    );
    expect(step(liveProducer, "Check existing shared live-test image").if).toContain(
      "shared_image_policy != 'no-push-artifact'",
    );

    const shellPushSteps = Object.entries(workflow.jobs ?? {}).flatMap(([jobName, workflowJob]) =>
      (workflowJob.steps ?? [])
        .filter((candidate) => candidate.run?.includes("--push"))
        .map((candidate) => ({ candidate, jobName })),
    );
    expect(shellPushSteps).toEqual([]);

    for (const [producer, label, names] of [
      [
        "prepare_docker_e2e_image",
        "Docker E2E",
        ["validate_docker_e2e", "validate_docker_lanes", "validate_docker_openwebui"],
      ],
      [
        "prepare_live_test_image",
        "live-test",
        [
          "validate_live_models_docker",
          "validate_live_models_docker_targeted",
          "validate_live_docker_provider_suites",
        ],
      ],
    ] as const) {
      const owner = `needs.${producer}`;
      const docker = producer === "prepare_docker_e2e_image";
      for (const name of names) {
        const consumer = job(workflow, name);
        expect(consumer.needs).toContain(producer);
        expect(
          consumer.env?.[
            docker ? "OPENCLAW_DOCKER_E2E_REQUIRE_LOCAL_IMAGE" : "OPENCLAW_LIVE_REQUIRE_LOCAL_IMAGE"
          ],
        ).toContain("no-push-artifact");
        if (docker) {
          expect(step(consumer, "Download OpenClaw Docker E2E package").with).toMatchObject({
            ...outputRefs(owner, {
              "artifact-ids": "package_artifact_id",
              "run-id": "package_artifact_run_id",
            }),
            "github-token": "${{ github.token }}",
          });
        }
        const binding = step(consumer, `Validate ${label} image artifact binding`);
        expect(binding.if).toContain("shared_image_policy == 'no-push-artifact'");
        expect(binding.env).toMatchObject({
          ...outputRefs(owner, {
            ARTIFACT_DIGEST: "image_artifact_digest",
            ARTIFACT_ID: "image_artifact_id",
            ARTIFACT_NAME: "image_artifact_name",
            ARTIFACT_RUN_ATTEMPT: "image_artifact_run_attempt",
            ARTIFACT_RUN_ID: "image_artifact_run_id",
          }),
          GH_TOKEN: "${{ github.token }}",
        });
        expectText(binding.run, [
          `verify-upload "${label} image"`,
          '"$ARTIFACT_ID" "$ARTIFACT_NAME" "$ARTIFACT_DIGEST"',
          '"$ARTIFACT_RUN_ID" "$ARTIFACT_RUN_ATTEMPT"',
        ]);
        const download = step(consumer, `Download ${label} image artifact`);
        expect(download.if).toContain("shared_image_policy == 'no-push-artifact'");
        expect(download.with).toMatchObject({
          ...outputRefs(owner, {
            "artifact-ids": "image_artifact_id",
            "run-id": "image_artifact_run_id",
          }),
          "github-token": "${{ github.token }}",
        });
        expect(consumer.steps?.indexOf(binding) ?? -1).toBeLessThan(
          consumer.steps?.indexOf(download) ?? -1,
        );
        const loadArtifact = step(consumer, `Verify and load ${label} image artifact`);
        if (docker) {
          for (const imageStep of [binding, download, loadArtifact]) {
            expect(imageStep.if).toContain("steps.plan.outputs.needs_e2e_image == '1'");
          }
        }
        expect(loadArtifact.env).toMatchObject(
          outputRefs(owner, {
            ARCHIVE_SHA256: "image_archive_sha256",
            OPENCLAW_SHARED_IMAGE_RUN_ATTEMPT: "image_artifact_run_attempt",
            OPENCLAW_SHARED_IMAGE_RUN_ID: "image_artifact_run_id",
            ...(docker ? { PACKAGE_SHA256: "package_sha256" } : {}),
          }),
        );
        expectText(loadArtifact.run, [
          "shared-image-artifact.sh",
          'OPENCLAW_SHARED_IMAGE_ARCHIVE_SHA256="$ARCHIVE_SHA256"',
          ...(docker ? ['OPENCLAW_SHARED_IMAGE_PACKAGE_SHA256="$PACKAGE_SHA256"'] : []),
        ]);
        expect(
          step(consumer, docker ? "Log in to GHCR for shared Docker E2E image" : "Log in to GHCR")
            .if,
        ).toContain("shared_image_policy != 'no-push-artifact'");
        for (const pullName of docker
          ? ["Pull shared bare Docker E2E image", "Pull shared functional Docker E2E image"]
          : []) {
          expect(step(consumer, pullName).if).toContain(
            "shared_image_policy != 'no-push-artifact'",
          );
        }
      }
    }
  });

  it("keeps Docker-save validation artifacts unreachable from package writers", () => {
    const liveWorkflow = readWorkflow(LIVE_E2E);
    const scheduled = readWorkflow(SCHEDULED_LIVE);
    expect(existsSync(SHARED_IMAGE_PUBLISHER)).toBe(false);
    expect(liveWorkflow.on?.workflow_call?.outputs?.publication_manifest).toBeUndefined();
    expect(liveWorkflow.jobs?.collect_shared_image_publication).toBeUndefined();
    expect(scheduled.jobs?.publish_shared_images).toBeUndefined();

    const scheduledWriters = Object.entries(scheduled.jobs ?? {})
      .filter(
        ([, workflowJob]) => permissionAt(workflowJob.permissions, "packages", "none") === "write",
      )
      .map(([name]) => name);
    expect(scheduledWriters).toEqual([]);

    const publisherCallers = readdirSync(".github/workflows")
      .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
      .filter((name) =>
        readFileSync(join(".github/workflows", name), "utf8").includes(
          "openclaw-shared-image-publish-reusable.yml",
        ),
      );
    expect(publisherCallers).toEqual([]);
    expect(JSON.stringify(liveWorkflow.jobs)).not.toContain("docker image push");
    expect(JSON.stringify(scheduled.jobs)).not.toContain("docker image push");

    const scheduledValidation = job(scheduled, "live_and_openwebui_checks");
    const weeklyUpgradeSurvivors = job(scheduled, "weekly_upgrade_survivors");
    expect(permissionAt(scheduled.permissions, "packages", "none")).toBe("read");
    expectReadOnlyPackagePermission(scheduledValidation);
    expectReadOnlyPackagePermission(weeklyUpgradeSurvivors);
    expect(scheduledValidation.with).toMatchObject({
      allow_unreleased_changelog: true,
      shared_image_artifact_namespace: "scheduled-live",
      shared_image_policy: "no-push-artifact",
    });
    expect(weeklyUpgradeSurvivors.with).toMatchObject({
      allow_unreleased_changelog: true,
      shared_image_artifact_namespace: "scheduled-upgrade-survivors",
      shared_image_policy: "no-push-artifact",
    });
    expect(weeklyUpgradeSurvivors.secrets).toBeUndefined();

    const dockerPrepare = readWorkflow(DOCKER_PREPARE);
    const attestedBuilds = Object.values(dockerPrepare.jobs ?? {}).flatMap((workflowJob) =>
      (workflowJob.steps ?? []).filter((candidate) =>
        candidate.uses?.startsWith("docker/build-push-action@"),
      ),
    );
    expect(attestedBuilds).toHaveLength(2);
    for (const build of attestedBuilds) {
      expect(build.with).toMatchObject({
        provenance: "mode=max",
        push: false,
        sbom: true,
      });
    }
  });

  it("keeps performance evidence artifact-only when dispatched by Full Release", () => {
    const fullText = readFileSync(FULL_RELEASE, "utf8");
    const performance = readWorkflow(PERFORMANCE);
    const publisher = job(performance, "publish");
    const dangerousSteps = ["Prepare clawgrit report commit", "Publish to clawgrit reports"];

    expect(performance.on?.workflow_dispatch?.inputs?.publish_reports).toMatchObject({
      default: true,
      type: "boolean",
    });
    expect(fullText).toContain("-f publish_reports=false");
    expect(fullText).toContain("Report publication: disabled (artifacts only)");
    expect(
      step(job(readWorkflow(FULL_RELEASE), "summary"), "Write release validation manifest").run,
    ).toBe(
      'node "$QUALIFICATION_VERIFIER_SUBDIR/scripts/full-release-validation-state.mjs" write-manifest',
    );
    expect(publisher.if).toContain("inputs.publish_reports == true");
    const guard = job(performance, "artifact_only_guard");
    expect(guard.if).toContain("inputs.publish_reports != true");
    expect(step(guard, "Verify report publisher stayed disabled").run).toContain(
      '[[ "$PUBLISH_RESULT" != "skipped" ]]',
    );
    for (const name of dangerousSteps) {
      expect(step(publisher, name)).toBeDefined();
    }

    for (const [name, workflowJob] of Object.entries(performance.jobs ?? {})) {
      if (name === "publish") {
        continue;
      }
      const text = JSON.stringify(workflowJob);
      expect(text).not.toContain("CLAWGRIT_REPORTS_APP_TOKEN");
      expect(text).not.toContain("create-github-app-token");
      expect(text).not.toContain("git push");
    }
  });

  it("keeps publisher and focused evidence checkouts shallow for every input mode", () => {
    for (const name of [
      "openclaw-release-publish",
      "openclaw-npm-release",
      "authorized-beta-focused-validation",
      "docker-release",
      "android-release",
      "plugin-npm-release",
      "plugin-clawhub-release",
      "plugin-clawhub-new",
      "plugin-clawhub-recovery",
    ]) {
      const path = ".github/workflows/" + name + ".yml";
      const checkouts = Object.values(readWorkflow(path).jobs ?? {}).flatMap((workflowJob) =>
        (workflowJob.steps ?? []).filter((entry) => entry.uses?.startsWith("actions/checkout@")),
      );
      expect(checkouts.length, name).toBeGreaterThan(0);
      for (const checkout of checkouts) {
        expect(checkout.with?.["fetch-depth"] ?? 1, name + ": " + checkout.name).toBe(1);
      }
      expect(readFileSync(path, "utf8")).not.toContain("--unshallow");
    }
  });

  it("routes Docker publication through release publish after immutable npm evidence", () => {
    const dockerRelease = readWorkflow(DOCKER_RELEASE);
    const releasePublishPath = ".github/workflows/openclaw-release-publish.yml";
    const releasePublish = readWorkflow(releasePublishPath);
    const dockerCall = job(releasePublish, "publish_docker");
    const resolveTarget = job(releasePublish, "resolve_release_target");
    const validateInputs = step(resolveTarget, "Validate inputs");
    const validateEvidence = step(resolveTarget, "Validate full release validation manifest");
    const validateReleaseBranch = step(
      resolveTarget,
      "Validate release tag is reachable from a trusted release branch",
    );
    const publishJob = job(releasePublish, "publish");
    const resolveClawHubPlan = step(publishJob, "Resolve ClawHub release plan");
    const dispatchPublish = step(publishJob, "Dispatch publish workflows");
    const dispatchRun = dispatchPublish.run ?? "";
    const coreStart = step(publishJob, "Start core npm publication");

    expect(dockerRelease.on?.push).toBeUndefined();
    expect(dockerRelease.on?.workflow_dispatch).toBeUndefined();
    expect(dockerRelease.on?.workflow_call?.inputs).toMatchObject({
      tag: { required: true, type: "string" },
      release_sha: { required: true, type: "string" },
    });
    expect(dockerRelease.on?.workflow_call?.secrets).toEqual({
      DOCKERHUB_USERNAME: { required: true },
      DOCKERHUB_TOKEN: { required: true },
    });

    const callers = readdirSync(".github/workflows")
      .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
      .filter((name) =>
        readFileSync(join(".github/workflows", name), "utf8").includes(
          "uses: ./.github/workflows/docker-release.yml",
        ),
      )
      .toSorted();
    expect(callers).toEqual(["docker-image-refresh.yml", "openclaw-release-publish.yml"]);

    expect(validateInputs.id).toBe("inputs");
    expectText(
      validateInputs.run,
      [
        'expected_validation_branch="extended-stable/${BASH_REMATCH[1]}.${BASH_REMATCH[2]}.33"',
        'if [[ "${RELEASE_NPM_DIST_TAG}" == "extended-stable" ]]; then',
      ],
      ["Extended-stable core npm publication stays on the canonical extended-stable release flow"],
    );
    expect(publishJob.if).toBe("${{ !inputs.publish_docker_only }}");
    expect(validateEvidence.env?.TRUSTED_WORKFLOW_FULL_REF).toBe("${{ github.ref }}");
    expectText(validateReleaseBranch.run, [
      'expected_ref="refs/heads/${EXPECTED_VALIDATION_BRANCH}"',
      "must be reachable from ${EXPECTED_VALIDATION_BRANCH}",
    ]);

    expect(dockerCall.needs).toEqual([
      "resolve_release_target",
      "publish",
      "verify_core_npm_registry",
      "finalize_github_release_before_docker",
    ]);
    expect(dockerCall.if).toContain("inputs.publish_openclaw_npm");
    expect(dockerCall.if).toContain("needs.publish.result == 'success'");
    expect(dockerCall.if).toContain("inputs.publish_docker_only");
    expect(dockerCall.if).toContain("needs.verify_core_npm_registry.result == 'success'");
    expect(dockerCall.with).toEqual({
      runner_group: "${{ vars.OPENCLAW_RELEASE_RUNNER_GROUP }}",
      release_publish_run_id: "${{ github.run_id }}",
      release_publish_run_attempt: "${{ needs.publish.outputs.publication_attempt }}",
      fast_track_request: "${{ inputs.fast_track_request }}",
      full_release_validation_run_id: "${{ inputs.full_release_validation_run_id }}",
      full_release_validation_run_attempt:
        "${{ needs.resolve_release_target.outputs.full_release_validation_run_attempt }}",
      tag: "${{ inputs.tag }}",
      release_sha: "${{ needs.resolve_release_target.outputs.sha }}",
      prepared_run_id: "${{ needs.resolve_release_target.outputs.prepared_docker_run_id }}",
      prepared_run_attempt:
        "${{ needs.resolve_release_target.outputs.prepared_docker_run_attempt }}",
      prepared_artifact_name:
        "${{ needs.resolve_release_target.outputs.prepared_docker_artifact_name }}",
      prepared_manifest_sha256:
        "${{ needs.resolve_release_target.outputs.prepared_docker_manifest_sha256 }}",
      focused_release_evidence_run_id:
        "${{ inputs.release_evidence_mode == 'authorized-beta-focused-v1' && inputs.focused_release_evidence_run_id || '' }}",
      focused_release_evidence_run_attempt:
        "${{ needs.resolve_release_target.outputs.focused_release_evidence_run_attempt }}",
      focused_release_evidence_workflow_full_ref:
        "${{ needs.resolve_release_target.outputs.focused_release_evidence_workflow_full_ref }}",
      focused_release_evidence_workflow_sha:
        "${{ needs.resolve_release_target.outputs.focused_release_evidence_workflow_sha }}",
    });
    expect(dockerCall.secrets).toEqual({
      DOCKERHUB_USERNAME: "${{ secrets.DOCKERHUB_USERNAME }}",
      DOCKERHUB_TOKEN: "${{ secrets.DOCKERHUB_TOKEN }}",
    });
    expect(
      step(
        job(releasePublish, "resolve_release_target"),
        "Validate OpenClaw npm preflight manifest",
      ).run,
    ).toContain("Preflight manifest SHA mismatch");
    const validation = step(
      job(releasePublish, "resolve_release_target"),
      "Validate full release validation manifest",
    );
    expect(resolveClawHubPlan.run).toContain("plan_args+=(--skip-clawhub)");
    expect(dispatchRun).toContain("-f npm_dist_tag=extended-stable");
    expect(coreStart.run).toContain('-f plugin_npm_run_id="${plugin_npm_run_id}"');
    for (const nativeJob of [
      "qualify_android_native",
      "publish_android",
      "publish_linux",
      "publish_windows",
    ]) {
      expect(job(releasePublish, nativeJob).if).toContain(
        "inputs.npm_dist_tag != 'extended-stable'",
      );
    }
    expect(validation.env?.EXPECTED_SHA).toBe("${{ steps.ref.outputs.sha }}");
    expect(validation.run).toContain('--consumer publisher --manifest "$manifest"');
    expect(job(releasePublish, "finalize_github_release").needs).toEqual([
      "resolve_release_target",
      "publish",
      "publish_docker",
      "approve_github_release",
      "finalize_github_release_before_docker",
    ]);

    const identity = step(
      job(dockerRelease, "validate_release_identity"),
      "Verify tag, SHA, and package identity agree",
    );
    expect(identity.run).toContain(
      'git -C release-source rev-parse "refs/tags/${RELEASE_TAG}^{commit}"',
    );
    expect(identity.run).toContain('= "${RELEASE_SHA}"');
    expect(identity.run).toContain("validateDockerReleaseIdentity");
    expect(reusablePermissionViolations(releasePublishPath, "publish_docker")).toEqual([]);
    expect(reusablePermissionViolations(DOCKER_RELEASE, "prepare")).toEqual([]);
  });

  it.each([
    ["v2026.9.1", "latest", true],
    ["v2026.9.1-beta.1", "beta", false],
    ["v2026.8.35", "extended-stable", false],
  ] as const)(
    "finalizes %s through the shared owner with explicit latest intent",
    (tag, distTag, latest) => {
      const workflow = readWorkflow(".github/workflows/openclaw-release-publish.yml");
      const script = step(
        job(workflow, "finalize_github_release"),
        "Publish the verified draft release",
      ).run;
      const root = tempDirs.make("release-finalize-track-");
      const calls = join(root, "calls");
      for (const finalizerExit of [0, 1]) {
        writeFileSync(calls, "");
        const result = runWorkflowShellScript(
          `
          gh() { printf '%s\\n' "$SOURCE_SHA"; }
          git() {
            printf '%s\\trefs/tags/%s\\n' "$SIGNED_RELEASE_TAG_OBJECT_SHA" "$RELEASE_TAG"
            printf '%s\\trefs/tags/%s^{}\\n' "$TARGET_SHA" "$RELEASE_TAG"
          }
          node() {
            if [[ "$1 $2" == "scripts/linux-app-channel.mjs finalize-core" ]]; then
              printf '%s\\n' "$*" >> "$CALLS"
              return "$FINALIZER_EXIT"
            fi
          }
          ${script}
        `,
          {
            linuxWorkflow: true,
            env: {
              PATH: process.env.PATH,
              CALLS: calls,
              FINALIZER_EXIT: String(finalizerExit),
              RUNNER_TEMP: root,
              GITHUB_REPOSITORY: "openclaw/openclaw",
              RELEASE_TAG: tag,
              RELEASE_NPM_DIST_TAG: distTag,
              PARENT_WORKFLOW_SHA: "b".repeat(40),
              SIGNED_RELEASE_TAG_OBJECT_SHA: "c".repeat(40),
              SOURCE_SHA: "a".repeat(40),
              TARGET_SHA: "a".repeat(40),
              GITHUB_WORKFLOW_SHA: "b".repeat(40),
              GITHUB_REF_NAME: "release-publish/bbbbbbbbbbbb-123",
              GITHUB_REF: "refs/tags/release-publish/bbbbbbbbbbbb-123",
              GITHUB_RUN_ID: "456",
              GITHUB_RUN_ATTEMPT: "1",
            },
          },
        );
        expect(readFileSync(calls, "utf8")).toContain(
          `finalize-core --tag ${tag} --source-sha ${"a".repeat(40)} --latest ${latest}`,
        );
        expect(result.status, result.stderr).toBe(finalizerExit);
      }
    },
  );

  it("keeps approval-only intent on the original publication route within the input budget", () => {
    const workflow = readWorkflow(".github/workflows/openclaw-release-publish.yml");
    expect(Object.keys(workflow.on?.workflow_dispatch?.inputs ?? {})).toHaveLength(25);
    expect(workflow.on?.workflow_dispatch?.inputs?.fast_track_request).toBeDefined();
    expect(workflow.on?.workflow_dispatch?.inputs?.wait_for_clawhub).toBeUndefined();
    const validate = step(job(workflow, "resolve_release_target"), "Validate inputs");
    const projection = validate.run?.split('RELEASE_EVIDENCE_MODE="')[0];
    if (!projection) {
      throw new Error("Missing release input projection");
    }
    expect(projection).toContain("prepared_plugins=%s");
    const descriptors = {
      npm: { artifact: "original-npm" },
      clawhub: { artifact: "original-clawhub" },
    };
    const intent = { corePluginDeferrals: [{ packageName: "@openclaw/demo" }] };
    const cases: [string, string][] = [
      ["", ""],
      [JSON.stringify(intent), ""],
      [JSON.stringify(descriptors), JSON.stringify(descriptors)],
      [JSON.stringify({ ...descriptors, ...intent }), JSON.stringify(descriptors)],
      ["{}", "{}"],
    ];
    for (const [input, expected] of cases) {
      const root = tempDirs.make("release-intent-route-");
      const output = join(root, "output");
      const result = runWorkflowShellScript(projection, {
        linuxWorkflow: true,
        cwd: root,
        env: { PREPARED_PLUGINS: input, GITHUB_OUTPUT: output },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(output, "utf8")).toBe(`prepared_plugins=${expected}\n`);
    }
    const publish = job(workflow, "publish");
    expect(step(publish, "Write release approval receipt").env?.PREPARED_PUBLICATION_INPUT).toBe(
      "${{ inputs.prepared_plugins }}",
    );
    expect(step(publish, "Dispatch detached ClawHub publication").run).toContain(
      "prepared_plugins: $prepared",
    );
  });

  it("keeps Docker required by default and activates early only after explicit approval", () => {
    const workflow = readWorkflow(".github/workflows/openclaw-release-publish.yml");
    expect(workflow.on?.workflow_dispatch?.inputs?.finalize_release_before_docker).toMatchObject({
      type: "boolean",
      default: false,
    });
    const early = job(workflow, "finalize_github_release_before_docker");
    expect(early.needs).toEqual(["publish", "approve_github_release_before_docker"]);
    expect(early.steps).toEqual(job(workflow, "finalize_github_release").steps);
    const cases = [
      ["v2026.9.1-beta.1", "success", "success", false, "skipped", true, true],
      ["v2026.9.1-beta.1", "success", "skipped", false, "skipped", true, false],
      ["v2026.9.1", "success", "failure", false, "skipped", true, false],
      ["v2026.9.1", "failure", "success", false, "skipped", false, false],
      ["v2026.9.1", "success", "failure", true, "success", true, false],
      ["v2026.9.1", "success", "success", true, "success", true, true],
      ["v2026.9.1", "failure", "skipped", true, "skipped", false, false],
      ["v2026.9.1", "success", "skipped", true, "failure", false, false],
    ] as const;
    for (const [tag, npm, docker, beforeDocker, earlyResult, publishDocker, finalize] of cases) {
      const evaluate = (name: string, preparedPlugins = "") =>
        runInNewContext(job(workflow, name).if!.slice(3, -2), {
          always: () => true,
          contains: (value: string, search: string) => value.includes(search),
          inputs: {
            tag,
            finalize_release_before_docker: beforeDocker,
            publish_openclaw_npm: true,
            publish_docker_only: false,
            prepared_plugins: preparedPlugins,
          },
          needs: {
            resolve_release_target: { outputs: { prepared_plugins: preparedPlugins } },
            publish: { result: npm },
            publish_docker: { result: docker },
            approve_github_release: { result: beforeDocker ? "skipped" : "success" },
            approve_github_release_before_docker: { result: beforeDocker ? "success" : "skipped" },
            finalize_github_release_before_docker: { result: earlyResult },
            verify_clawhub_publication: { result: npm },
            verify_core_npm_registry: { result: "skipped" },
          },
        });
      expect(evaluate("approve_github_release_before_docker")).toBe(
        beforeDocker && npm === "success",
      );
      expect(evaluate("approve_github_release")).toBe(!beforeDocker && finalize);
      expect(evaluate("finalize_github_release_before_docker")).toBe(
        beforeDocker && npm === "success",
      );
      expect(
        evaluate("publish_docker"),
        JSON.stringify({ tag, npm, docker, beforeDocker, earlyResult }),
      ).toBe(publishDocker);
      expect(
        evaluate("finalize_github_release"),
        JSON.stringify({ tag, npm, docker, beforeDocker, earlyResult }),
      ).toBe(finalize);
      expect(evaluate("finalize_github_release", '{"npm":{},"clawhub":{}}')).toBe(false);
      expect(evaluate("publish_docker", '{"npm":{},"clawhub":{}}')).toBe(publishDocker);
    }
  });

  it("fails a missing required local live image before any registry pull", () => {
    const root = mkdtempSync(join(tmpdir(), "openclaw-live-local-image-"));
    const bin = join(root, "bin");
    const calls = join(root, "docker.log");
    try {
      mkdirSync(bin);
      writeFileSync(calls, "");
      const docker = join(bin, "docker");
      writeFileSync(
        docker,
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [[ "$1" == "image" && "$2" == "inspect" ]]; then
  exit 1
fi
if [[ "$1" == "pull" ]]; then
  exit 0
fi
exit 2
`,
      );
      chmodSync(docker, 0o755);

      const result = runWorkflowCommand("bash", [resolve(LIVE_BUILD)], {
        env: {
          ...process.env,
          DOCKER_COMMAND_TIMEOUT: "5s",
          FAKE_DOCKER_LOG: calls,
          OPENCLAW_LIVE_IMAGE: "openclaw-live-test:required-local",
          OPENCLAW_LIVE_REQUIRE_LOCAL_IMAGE: "1",
          OPENCLAW_SKIP_DOCKER_BUILD: "1",
          PATH: `${bin}:${process.env.PATH ?? ""}`,
        },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "Required local live-test image not found: openclaw-live-test:required-local",
      );
      expect(readFileSync(calls, "utf8")).toBe("image inspect openclaw-live-test:required-local\n");
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("fails a missing required local Docker E2E image before pull or build fallback", () => {
    const root = mkdtempSync(join(tmpdir(), "openclaw-docker-e2e-local-image-"));
    const bin = join(root, "bin");
    const calls = join(root, "docker.log");
    try {
      mkdirSync(bin);
      writeFileSync(calls, "");
      const docker = join(bin, "docker");
      writeFileSync(
        docker,
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [[ "$1" == "image" && "$2" == "inspect" ]]; then
  exit 1
fi
if [[ "$1" == "pull" ]]; then
  exit 0
fi
exit 2
`,
      );
      chmodSync(docker, 0o755);

      const result = runWorkflowCommand(
        "bash",
        [
          "-c",
          `source "$1"
docker_e2e_build_or_reuse "openclaw-e2e:required-local" "required local image test"`,
          "bash",
          resolve(DOCKER_E2E_IMAGE_HELPER),
        ],
        {
          env: {
            ...process.env,
            FAKE_DOCKER_LOG: calls,
            OPENCLAW_DOCKER_BUILD_ON_MISSING: "1",
            OPENCLAW_DOCKER_E2E_REQUIRE_LOCAL_IMAGE: "1",
            OPENCLAW_SKIP_DOCKER_BUILD: "1",
            PATH: `${bin}:${process.env.PATH ?? ""}`,
          },
        },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "Required local Docker E2E image not found: openclaw-e2e:required-local",
      );
      expect(readFileSync(calls, "utf8")).toBe("image inspect openclaw-e2e:required-local\n");
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});
