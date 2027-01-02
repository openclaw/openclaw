import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { runCiManifestFixture } from "./ci-workflow-manifest.test-support.js";
import {
  evaluateWorkflow as evaluateWorkflowExpression,
  evaluateWorkflowCondition,
  readCiWorkflow,
  readWorkflow,
  requiredWorkflowStep,
  type WorkflowStep,
} from "./ci-workflow.test-support.js";

const temporary = useAutoCleanupTempDirTracker(afterEach);
const ciWorkflow = readCiWorkflow();
const ciStep = (job: string, name: string): WorkflowStep =>
  requiredWorkflowStep(ciWorkflow.jobs[job].steps, name);
function checkFixture(prefix: string, scripts: string[]) {
  const root = temporary.make(prefix);
  for (const script of scripts) {
    const target = path.join(root, ".ci-harness/scripts", script);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(new URL(`../../scripts/${script}`, import.meta.url), target);
  }
  return root;
}
const failedContext = {
  eventName: "pull_request" as const,
  repository: "openclaw/openclaw",
  runAttempt: 2,
  failed: true,
};
type WorkflowContext = NonNullable<Parameters<typeof evaluateWorkflowExpression>[1]>;
function expectAdmission(
  expression: unknown,
  admitted: WorkflowContext,
  rejected: WorkflowContext[] = [],
) {
  expect(evaluateWorkflowExpression(expression, admitted)).toBe(true);
  for (const candidate of [{ ...admitted, cancelled: true }, ...rejected]) {
    expect(evaluateWorkflowExpression(expression, candidate)).toBe(false);
  }
}

describe("complete CI failure reporting", () => {
  it("runs the PG16 Gateway smoke on its own PR row after failure, with successful setup", () => {
    const smoke = ciStep("postgres-conformance", "Run PostgreSQL 16 Gateway cron smoke");
    const admitted = {
      ...failedContext,
      matrix: { shard: "pg16-smoke" },
      steps: { node_setup: { outputs: {}, outcome: "success" as const } },
    };
    expectAdmission(smoke.if, admitted, [
      { ...admitted, matrix: { shard: "1/3" } },
      { ...admitted, matrix: { shard: "2/3" } },
      { ...admitted, matrix: { shard: "3/3" } },
      { ...admitted, eventName: "workflow_dispatch" },
      { ...admitted, eventName: "push" },
      { ...admitted, steps: { node_setup: { outputs: {}, outcome: "failure" } } },
      { ...admitted, steps: { node_setup: { outputs: {}, outcome: "skipped" } } },
    ]);
  });

  it("keeps mobile correctness out of preflight and in the required security job", () => {
    expect(
      ciWorkflow.jobs.preflight.steps.some(
        (entry: WorkflowStep) => entry.name === "Check mobile protocol event coverage",
      ),
    ).toBe(false);
    const coverage = ciStep("security-fast", "Check mobile protocol event coverage");
    const admitted = {
      ...failedContext,
      preflightOutputs: { run_protocol_event_coverage: "true" },
      steps: { node_setup: { outputs: {}, outcome: "success" as const } },
    };
    expectAdmission(coverage.if, admitted);
    expectAdmission(
      coverage.if,
      {
        eventName: "push",
        ref: "refs/heads/main",
        ciOnPush: "",
        repository: "openclaw/openclaw",
        runAttempt: 1,
        preflightResult: "skipped",
        preflightOutputs: { run_protocol_event_coverage: "" },
        steps: { node_setup: { outputs: {}, outcome: "success" as const } },
      },
      [
        {
          eventName: "push",
          ref: "refs/heads/release/2026",
          ciOnPush: "",
          repository: "openclaw/openclaw",
          runAttempt: 1,
          preflightResult: "skipped",
          preflightOutputs: { run_protocol_event_coverage: "" },
          steps: { node_setup: { outputs: {}, outcome: "success" as const } },
        },
        {
          eventName: "push",
          ref: "refs/heads/main",
          ciOnPush: "true",
          repository: "openclaw/openclaw",
          runAttempt: 1,
          preflightResult: "success",
          preflightOutputs: { run_protocol_event_coverage: "false" },
          steps: { node_setup: { outputs: {}, outcome: "success" as const } },
        },
      ],
    );
    expect(ciWorkflow.jobs["ci-gate"].needs).toContain("security-fast");
  });

  it.each(["false", "true"])(
    "admits the settings cell only through central proof decision %s",
    (eligible) => {
      const expected =
        eligible === "true" ? ["packages", "mlx", "mlx-settings"] : ["packages", "mlx"];
      const context = {
        repository: "openclaw/openclaw",
        preflightOutputs: { run_mlx_native_proof: eligible },
      };
      const job = ciWorkflow.jobs["macos-swift-packages"];
      expect(evaluateWorkflowExpression(job.strategy.matrix.phase, context)).toEqual(expected);
      const step = ciStep("macos-swift-packages", "MLX retained settings upgrade");
      expect(
        evaluateWorkflowExpression(step.if, {
          ...context,
          matrix: { phase: "mlx-settings" },
          steps: {
            "select-xcode": { outputs: {}, outcome: "success" },
            "macos-native-assets": { outputs: {}, outcome: "success" },
          },
        }),
      ).toBe(eligible === "true");
    },
  );

  it.each([
    "check-shard",
    "check-lint-hosted-core-shard",
    "check-lint-hosted-extension-shard",
    "check-test-types-hosted-core-shard",
  ])("admits %s after guards fail only when the real producer outputs exist", (job) => {
    const admitted = {
      ...failedContext,
      runnerProfile: "hybrid" as const,
      preflightOutputs: {
        run_check: "true",
        run_check_plan: "true",
        shared_sdk_declarations: "true",
      },
      additionalNeeds: {
        "check-plan": {
          result: "failure" as const,
          outputs: {
            check_matrix: '{"include":[]}',
            run_lint_core: "true",
            run_lint_extensions: "true",
          },
        },
        "check-extension-package-boundary": {
          result: "failure" as const,
          outputs: { artifact_id: "123" },
        },
      },
    };
    expectAdmission(ciWorkflow.jobs[job].if, admitted, [
      {
        ...admitted,
        additionalNeeds: {
          ...admitted.additionalNeeds,
          "check-plan": { result: "failure", outputs: {} },
        },
      },
    ]);
  });

  it.each([
    "Check bundled plugin generated assets",
    "Smoke test CLI launcher help",
    "Smoke test CLI launcher status json",
    "Smoke test built CLI with Bun",
    "Verify built browser native host",
    "Run built artifact checks",
  ])("runs %s after another built check fails but requires dist", (name) => {
    const check = ciStep("build-artifacts", name);
    const admitted = {
      ...failedContext,
      preflightOutputs: { run_browser_native_host: "true" },
      steps: {
        dist_build: { outputs: {}, outcome: "success" as const },
        dist_build_cache: { outputs: {} },
      },
    };
    const withInlineReadiness = (context: WorkflowContext) => ({
      ...context,
      steps: {
        ...context.steps,
        built_verification_ready: {
          outputs: {},
          outcome: evaluateWorkflowExpression(
            ciStep("build-artifacts", "Select in-job built artifact checks").if,
            context,
          )
            ? ("success" as const)
            : ("skipped" as const),
        },
      },
    });
    expectAdmission(check.if, withInlineReadiness(admitted), [
      withInlineReadiness({
        ...admitted,
        steps: {
          ...admitted.steps,
          dist_build: { outputs: {}, outcome: "failure" },
        },
      }),
    ]);
  });

  it("publishes a prepared SDK and consumes an uploaded candidate despite unrelated producer failures", () => {
    const publish = ciStep("check-extension-package-boundary", "Publish this run's prepared SDK");
    expect(
      evaluateWorkflowExpression(publish.if, {
        ...failedContext,
        steps: { prepare_sdk: { outputs: {}, outcome: "success" } },
      }),
    ).toBe(true);
    const candidate = {
      ...failedContext,
      sha: "candidate",
      preflightOutputs: { run_published_driver_update: "true", checkout_revision: "candidate" },
      additionalNeeds: {
        "build-artifacts": {
          result: "failure" as const,
          outputs: { published_driver_artifact_id: "123" },
        },
      },
    };
    expect(
      evaluateWorkflowExpression(ciWorkflow.jobs["published-driver-update"].if, candidate),
    ).toBe(true);
    expect(
      evaluateWorkflowExpression(ciWorkflow.jobs["published-driver-update"].if, {
        ...candidate,
        additionalNeeds: { "build-artifacts": { result: "failure", outputs: {} } },
      }),
    ).toBe(false);
  });

  it("keeps Docker seed lanes complete and static evidence independent of attempt", () => {
    expect(
      ciStep("docker-seed-e2e", "Run Docker seed tier").env?.OPENCLAW_DOCKER_ALL_FAIL_FAST,
    ).toBe("0");
    for (const [job, name] of [
      ["check-shard", "Run check shard"],
      ["check-lint-hosted-core-shard", "Run hosted core lint stripe"],
      ["check-lint-hosted-extension-shard", "Run hosted extension lint stripe"],
      ["check-test-types-hosted-core-shard", "Run hosted core test-types stripe"],
    ]) {
      expect(ciStep(job!, name!).env?.OPENCLAW_CI_STATIC_EVIDENCE).toBe("1");
    }
  });
});

function runChecks(job: string, name: string, env: Record<string, string> = {}) {
  const command = ciStep(job, name).run!;
  const source =
    command === "bash .ci-harness/scripts/ci-check-shard.sh"
      ? readFileSync(new URL("../../scripts/ci-check-shard.sh", import.meta.url), "utf8")
      : command;
  const script = source.replaceAll(
    "source .ci-harness/scripts/ci-collect-checks.sh",
    `source '${path.resolve("scripts/ci-collect-checks.sh")}'`,
  );
  return spawnSync(
    "/bin/bash",
    [
      "-c",
      `${String.raw`
    pnpm() {
      printf 'CHECK %s\n' "$*"
      if [ "$1" = "$FAIL_COMMAND" ]; then return "$FAIL_STATUS"; fi
      return 0
    }
    env() {
      while [ "$#" -gt 0 ]; do
        case "$1" in -u) shift 2 ;; *=*) printf 'ENV %s\n' "$1"; shift ;; *) break ;; esac
      done
      "$@"
    }
    node() {
      if [ "$1" = '--input-type=module' ]; then
        return 1
      elif [ "$1" = '-e' ]; then
        if [ "$#" -ge 3 ] && [ "$3" = 'check:baseline-ratchets' ]; then
          [ "$HAS_BASELINE_RATCHETS" = 'true' ]
          return
        fi
        if [ "$FAIL_SCRIPT" != '' ] && [[ "$2" == *"$FAIL_SCRIPT"* ]]; then return 1; fi
      else
        printf 'CHECK node %s\n' "$*"
        if [ "$1" = "$FAIL_SCRIPT" ]; then return 1; fi
      fi
    }
    nproc() { printf '8\n'; }
    git() { if [ "$1" = cat-file ]; then return 0; fi; printf 'base\n'; }
  `}\n${script}`,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        FROZEN_TARGET: "false",
        HISTORICAL_TARGET: "false",
        GITHUB_EVENT_NAME: "",
        NARROW_CHECK_PATHS_JSON: "",
        CHECKOUT_BASE_SHA: "",
        CI_CORE_TYPE_GRAPHS_JSON: "",
        CI_TYPE_GRAPHS_JSON: "",
        FAIL_COMMAND: "check:env-var-count",
        FAIL_STATUS: "1",
        FAIL_SCRIPT: "",
        HAS_BASELINE_RATCHETS: "false",
        ...env,
      },
    },
  );
}

describe("CI check failure collection", () => {
  it.each([
    ["check-shard", "Run check shard"],
    ["check-additional-shard", "Run independent checks"],
  ])("blocks PR legacy-store writes through the %s guards row", (job, step) => {
    const env = {
      TASK: "guards",
      CHECKOUT_BASE_SHA: "base",
      FAIL_COMMAND: "check:database-first-legacy-stores",
    };
    const pr = runChecks(job, step, { ...env, GITHUB_EVENT_NAME: "pull_request" });
    expect(pr.stdout).toContain("CHECK check:database-first-legacy-stores --base base");
    expect(pr.stdout).toContain("CHECK lint:auth:pairing-account-scope");
    expect(pr.status, pr.stderr).toBe(1);

    const schedule = runChecks(job, step, { ...env, GITHUB_EVENT_NAME: "schedule" });
    expect(schedule.status, schedule.stderr).toBe(0);
    expect(schedule.stdout).not.toContain("CHECK check:database-first-legacy-stores");
  });

  it.each([
    ["native-i18n", "Check native app generated locale parity", "node_setup"],
    ["control-ui-i18n", "Check Control UI locale parity", "node_setup"],
    ["build-artifacts", "Verify Control UI i18n source", "node_setup"],
    ["build-artifacts", "Check Control UI locale parity", "node_setup"],
    ["checks-ui", "Test Control UI", "ui_chromium"],
    ["checks-ui", "Install Playwright WebKit", "node_setup"],
    ["checks-ui", "Test Control UI WebKit overlays and focus", "ui_webkit"],
    ["checks-ui-e2e-real-gateway", "Prove desktop resize over node and SSH", "real_gateway_build"],
    [
      "checks-ui-e2e-real-gateway",
      "Test Control UI suites with a real Gateway",
      "real_gateway_build",
    ],
    ["check-docs", "Check config docs baseline", "node_setup"],
    ["check-docs", "Check plugin inventory", "node_setup"],
    ["check-docs", "Check docs", "clawhub_docs"],
    ["skills-python", "Test skill Python scripts", "python_tooling"],
    ["security-fast", "Audit changed GitHub workflows with zizmor", "security_scanners"],
    ["security-fast", "Detect committed private keys", "scanner_config"],
  ])("runs %s / %s after sibling failures with its prerequisite", (job, name, prerequisite) => {
    const condition = ciStep(job, name).if;
    expect(condition).toContain("!cancelled()");
    expect(condition).toContain(`steps.${prerequisite}.outcome == 'success'`);
    expect(ciWorkflow.jobs[job]!.steps.some((item: WorkflowStep) => item.id === prerequisite)).toBe(
      true,
    );
  });

  it.each([
    [
      "guards",
      "pnpm lint:auth:pairing-account-scope",
      {
        FAIL_COMMAND: "check:no-conflict-markers",
        RUN_PR_MADGE_IMPORT_CYCLES: "true",
        RUN_PR_KYSELY_GUARDRAILS: "true",
      },
    ],
    [
      "lint",
      "pnpm format:check",
      {
        FAIL_COMMAND: "lint",
        HOSTED_RUNNER_STRIPES: "false",
        FORMAT_CHECK: "true",
        RUN_UI_TESTS: "true",
        RELEASE_GATE: "false",
        RUN_CONTROL_UI_I18N: "false",
      },
    ],
    [
      "test-types",
      "pnpm tsgo:test:root",
      {
        FAIL_COMMAND: "tsgo:extensions:test",
        HOSTED_RUNNER_STRIPES: "false",
        CHANGED_CORE_TEST_PATHS_JSON: '["src/a.test.ts"]',
      },
    ],
  ] as const)("collects later %s checks and preserves failure", (task, last, env) => {
    const result = runChecks("check-shard", "Run check shard", { TASK: task, ...env });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain(last.replace("pnpm ", "CHECK "));
    if (task === "guards") {
      expect(result.stdout).toContain("CHECK check:madge-import-cycles");
      expect(result.stdout).toContain("CHECK lint:kysely");
    }
  });

  it("finishes every frozen baseline ratchet after the first failure", () => {
    const result = runChecks("checks-baseline-ratchets", "Run baseline ratchets", {
      RATCHET_BASE_REF: "base",
      RATCHET_PR_HEAD_SHA: "",
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain("CHECK check:env-var-count --base base");
    expect(result.stdout).toContain("CHECK check:lint-disables");
    expect(result.stdout).toContain("CHECK plugins:inventory:check");
    expect(result.stdout.match(/^CHECK /gm)).toHaveLength(9);
  });
  it.each([
    ["security-fast", "Check main push model profile debt", "push-base"],
    ["checks-baseline-ratchets", "Check model profile debt", "prepared-base"],
  ])("forwards the exact base and fails on profile debt in %s", (job, step, base) => {
    const script = "scripts/check-model-profiles-lint.mts";
    const result = runChecks(job, step, {
      BASE_SHA: "push-base",
      RATCHET_BASE_REF: "prepared-base",
      FAIL_SCRIPT: script,
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout.trim()).toBe(`CHECK node ${script} --base ${base} --no-merge-base`);
  });
  it("collects profile failures after failed baseline checks only with a prepared base", () => {
    const job = "checks-baseline-ratchets";
    const step = "Run baseline ratchets";
    const output = path.join(temporary.make("ratchet-outputs-"), "output");
    const result = runChecks(job, step, {
      GITHUB_OUTPUT: output,
      RATCHET_BASE_REF: "base",
      RATCHET_PR_HEAD_SHA: "",
      FAIL_COMMAND: "check:lint-disables",
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain("lint-disables failed");
    expect(readFileSync(output, "utf8").trim()).toBe("prepared=true");
    expect(ciStep(job, step).id).toBe("ratchets");
    const condition = ciStep(job, "Check model profile debt").if;
    const admitted = {
      ...failedContext,
      preflightOutputs: { run_node: "true" },
      steps: { ratchets: { outputs: { prepared: "true" }, outcome: "failure" as const } },
    };
    expectAdmission(condition, admitted, [
      { ...admitted, steps: { ratchets: { outputs: {}, outcome: "failure" } } },
      { ...admitted, preflightOutputs: { run_node: "false" } },
      { ...admitted, eventName: "workflow_dispatch" },
    ]);
    expectAdmission(condition, {
      ...admitted,
      eventName: "workflow_dispatch",
      fileHashes: { "scripts/check-model-profiles-lint.mts": "present" },
    });
  });
  it("delegates hosted inventory only to an eligible baseline job", () => {
    const flag = ciWorkflow.jobs["check-shard"].env?.PROFILE_RATCHET_JOB;
    const hourly = {
      eventName: "schedule" as const,
      matrix: { task: "lint" },
      preflightOutputs: { run_baseline_ratchets: "true" },
    };
    expect(evaluateWorkflowExpression(flag, hourly)).toBe(true);
    expect(evaluateWorkflowExpression(flag, { ...hourly, matrix: { task: "guards" } })).toBe(false);
    expect(
      evaluateWorkflowExpression(flag, {
        ...hourly,
        preflightOutputs: { run_baseline_ratchets: "false" },
      }),
    ).toBe(false);
    expect(
      evaluateWorkflowExpression(flag, {
        eventName: "pull_request",
        matrix: { task: "lint" },
        preflightOutputs: { run_baseline_ratchets: "true", run_node: "false" },
      }),
    ).toBe(false);
  });
  it("publishes base readiness before a sibling timeout aborts collection", () => {
    const output = path.join(temporary.make("ratchet-timeout-"), "output");
    const result = runChecks("checks-baseline-ratchets", "Run baseline ratchets", {
      GITHUB_OUTPUT: output,
      RATCHET_BASE_REF: "base",
      RATCHET_PR_HEAD_SHA: "",
      HAS_BASELINE_RATCHETS: "true",
      FAIL_COMMAND: "check:baseline-ratchets",
      FAIL_STATUS: "124",
    });
    expect(result.status, result.stderr).toBe(124);
    expect(readFileSync(output, "utf8").trim()).toBe("prepared=true");
  });
  it("uses the preflight ratchet ref when no release-gate override is set", () => {
    const result = runChecks("checks-baseline-ratchets", "Check model profile debt", {
      RATCHET_BASE_REF: "",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(
      "CHECK node scripts/check-model-profiles-lint.mts --base refs/remotes/origin/ci-ratchet-base --no-merge-base",
    );
  });
  it("preserves the combined baseline runner's failure", () => {
    const result = runChecks("checks-baseline-ratchets", "Run baseline ratchets", {
      RATCHET_BASE_REF: "base",
      RATCHET_PR_HEAD_SHA: "",
      HAS_BASELINE_RATCHETS: "true",
      FAIL_COMMAND: "check:baseline-ratchets",
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout.match(/^CHECK .*$/gm)).toEqual([
      "CHECK check:baseline-ratchets --base base",
    ]);
  });
  it("runs protocol checks after bundled tests fail", () => {
    const result = runChecks("checks-fast-core", "Run ${{ matrix.task }} (${{ matrix.runtime }})", {
      FAIL_COMMAND: "test:bundled",
      TASK: "bundled-protocol",
      RUN_BUNDLED_TESTS: "true",
      PROTOCOL_SINCE_BASE_SHA: "base",
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain("CHECK test:bundled");
    expect(result.stdout).toContain("CHECK protocol:check");
  });
  it("finishes main-push security ratchets and protocol checks after a failure", () => {
    const result = runChecks("security-fast", "Check main push ratchets and protocol additions", {
      BASE_SHA: "base",
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout.match(/^CHECK .*$/gm)).toEqual([
      "CHECK check:lint-disables",
      "CHECK check:env-var-count --base base",
      "CHECK check:assertion-safety --base base",
      "CHECK check:source-comments --base base",
      "CHECK check:database-worker-ratchet --base base",
      "CHECK check:database-dialect-ratchet --base base",
      "CHECK check:test-timeout-race-ratchet --base base",
      "CHECK check:test-mock-exports --base base",
      "CHECK node --import ./scripts/tsx.mjs scripts/check-protocol-since.mts",
    ]);
  });
  it("runs both main-push regressions under both runtimes after a test failure", () => {
    const result = runChecks(
      "security-fast",
      "Check main push shutdown and suppression regressions",
      {
        FAIL_SCRIPT: "scripts/run-vitest.mjs",
      },
    );
    expect(result.status, result.stderr).toBe(1);
    for (const runtime of ["node", "bun"]) {
      expect(result.stdout.split(`ENV OPENCLAW_VITEST_RUNTIME=${runtime}\n`)).toHaveLength(3);
      expect(result.stdout).toContain(
        `::group::${runtime}-shutdown\nENV OPENCLAW_VITEST_RUNTIME=${runtime}\nENV OPENCLAW_VITEST_WORKER_CACHE=1\n`,
      );
      for (const label of ["shutdown", "lint-suppressions"]) {
        expect(result.stdout).toContain(`::group::${runtime}-${label}`);
      }
    }
    expect(result.stdout.match(/^ENV OPENCLAW_VITEST_WORKER_CACHE=1$/gm)).toHaveLength(2);
    expect(result.stdout.match(/^CHECK /gm)).toHaveLength(4);
    for (const file of [
      "src/cli/gateway-cli/run-loop.direct-stop-active-work.process.test.ts",
      "test/scripts/lint-suppressions.test.ts",
    ]) {
      expect(result.stdout.split(file)).toHaveLength(3);
    }
  });
  it("finishes legacy native locale checks after a failed native check", () => {
    const result = runChecks("native-i18n", "Verify native app i18n source", {
      FAIL_SCRIPT: "native:i18n:verify",
      FAIL_COMMAND: "native:i18n:check",
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout.match(/^CHECK /gm)).toHaveLength(3);
    expect(result.stdout).toContain("CHECK android:i18n:check");
    expect(result.stdout).toContain("CHECK apple:i18n:check");
  });
});

describe("native CI failure collection", () => {
  const fixture = () =>
    checkFixture("ci-native-complete-", ["ci-collect-checks.sh", "lib/swift-toolchain.sh"]);

  function executable(root: string, name: string, source: string) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `#!/bin/bash\n${source}\n`);
    chmodSync(file, 0o755);
  }

  function run(root: string, script: string, env: Record<string, string> = {}, cwd = root) {
    return spawnSync("/bin/bash", ["-euo", "pipefail", "-c", script], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        HISTORICAL_TARGET: "false",
        IOS_FROZEN_TARGET: "false",
        RUNNER_TEMP: root,
        GITHUB_OUTPUT: path.join(root, "outputs"),
        TRACE: path.join(root, "trace"),
        ...env,
      },
    });
  }

  it("OpenClawKit trait builds share a fresh scratch and clean it after testing", () => {
    const root = fixture();
    const optOut = ciStep(
      "macos-swift-packages",
      "OpenClawKit Talk-trait opt-out (no ElevenLabsKit when default traits disabled)",
    );
    const tests = ciStep("macos-swift-packages", "OpenClawKit tests");
    const result = run(
      root,
      `
swift() { printf '%s\\t' "$@" >> "$TRACE"; printf '\\n' >> "$TRACE"; }
export -f swift
${optOut.run}
if [[ -f "$GITHUB_ENV" ]]; then
  while IFS='=' read -r name value; do export "$name=$value"; done < "$GITHUB_ENV"
fi
${tests.run}
${ciStep("macos-swift-packages", "Clean OpenClawKit build scratch").run}
`,
      { GITHUB_ENV: path.join(root, "environment"), OPENCLAWKIT_TEST_EXECUTION: "serial" },
    );
    expect(result.status, result.stderr).toBe(0);
    const invocations = readFileSync(path.join(root, "trace"), "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("\t").filter(Boolean));
    const commands = invocations.map((args) => args.join(" "));
    const scratchPaths = invocations.map((args) => args[args.indexOf("--scratch-path") + 1]);
    expect(scratchPaths[0]).toBeTruthy();
    expect(new Set(scratchPaths).size).toBe(1);
    expect(existsSync(scratchPaths[0]!)).toBe(false);
    expect(commands[0]).toContain("show-dependencies --disable-default-traits");
    expect(commands[1]).toContain("--target OpenClawKit --disable-default-traits");
    expect(commands[2]).toContain("test --package-path apps/shared/OpenClawKit");
    expect(commands[2]).not.toContain("--disable-default-traits");
    expect(
      evaluateWorkflowExpression(
        `\${{ ${ciStep("macos-swift-packages", "Clean OpenClawKit build scratch").if} }}`,
        {
          eventName: "schedule",
          cancelled: true,
          failed: true,
          env: { OPENCLAWKIT_SCRATCH: scratchPaths[0]! },
        },
      ),
    ).toBe(true);
  });

  it.each([
    { mode: "parallel", cpus: "4", width: "4" },
    { mode: "parallel", cpus: "24", width: "12" },
    { mode: "serial", cpus: "invalid", width: undefined },
  ])("bounds OpenClawKit test concurrency for %j", ({ mode, cpus, width }) => {
    const root = fixture();
    const result = run(
      root,
      `
sysctl() { printf '%s\\n' '${cpus}'; }
swift() { printf '%s\\n' "$@" > "$TRACE"; }
export -f swift
${ciStep("macos-swift-packages", "OpenClawKit tests").run}
`,
      { OPENCLAWKIT_SCRATCH: root, OPENCLAWKIT_TEST_EXECUTION: mode },
    );
    expect(result.status, result.stderr).toBe(0);
    const args = readFileSync(path.join(root, "trace"), "utf8").trim().split("\n");
    expect(args).not.toContain("--parallel");
    expect(args).not.toContain("--filter");
    if (width === undefined) {
      expect(args).toContain("--no-parallel");
      expect(args).not.toContain("--experimental-maximum-parallelization-width");
    } else {
      expect(args).not.toContain("--no-parallel");
      expect(args[args.indexOf("--experimental-maximum-parallelization-width") + 1]).toBe(width);
    }
  });

  it("rejects an invalid OpenClawKit CPU count before starting Swift", () => {
    const root = fixture();
    const result = run(
      root,
      `
sysctl() { printf '0\\n'; }
swift() { printf 'unexpected Swift invocation\\n' > "$TRACE"; }
export -f swift
${ciStep("macos-swift-packages", "OpenClawKit tests").run}
`,
      { OPENCLAWKIT_SCRATCH: root, OPENCLAWKIT_TEST_EXECUTION: "parallel" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Invalid macOS logical CPU count");
    expect(existsSync(path.join(root, "trace"))).toBe(false);
  });

  it.each([0, 7])("retains complete OpenClawKit output and exit code %i", (exitCode) => {
    const root = fixture();
    const result = run(
      root,
      `
swift() {
  printf '%10000s' output
  printf 'package stderr\\n' >&2
  return ${exitCode}
}
export -f swift
${ciStep("macos-swift-packages", "OpenClawKit tests").run}
`,
      { OPENCLAWKIT_SCRATCH: root, OPENCLAWKIT_TEST_EXECUTION: "serial" },
    );
    expect(result.status, result.stderr).toBe(exitCode);
    const log = readFileSync(path.join(root, "openclaw-native-test-logs/openclawkit.log"), "utf8");
    expect(log).toBe(`${" ".repeat(9994)}outputpackage stderr\n`);
    expect(result.stdout.length).toBeLessThan(9000);
    const upload = ciStep("macos-swift-packages", "Upload macOS native test logs");
    for (const [phase, name] of [
      ["packages", "macos-package-test-logs"],
      ["tests", "macos-native-test-logs"],
    ]) {
      const context = { failed: exitCode !== 0, matrix: { phase } };
      expect(evaluateWorkflowExpression(upload.if, context)).toBe(true);
      expect(evaluateWorkflowExpression(upload.with?.name, context)).toBe(name);
    }
  });

  it.each([
    { phase: "mlx-settings", nativeOwner: false, filters: [] },
    {
      phase: "packages",
      nativeOwner: false,
      filters: ["@openclaw/mermaid-renderer...", "@openclaw/gateway-protocol..."],
    },
    {
      phase: "release",
      nativeOwner: false,
      filters: ["@openclaw/mermaid-renderer...", "@openclaw/gateway-protocol..."],
    },
    {
      phase: "tests",
      nativeOwner: false,
      filters: ["@openclaw/mermaid-renderer...", "@openclaw/gateway-protocol..."],
    },
    {
      phase: "tests",
      nativeOwner: true,
      filters: ["@openclaw/mermaid-renderer...", "@openclaw/gateway-protocol...", "openclaw..."],
    },
  ])("installs the full settings source graph while preserving ordinary filters for %j", (row) => {
    const root = fixture();
    if (row.nativeOwner) {
      const owner = path.join(root, "apps/macos/Sources/OpenClaw/NativeExecPolicyOwner.swift");
      mkdirSync(path.dirname(owner), { recursive: true });
      writeFileSync(owner, "// fixture presence only\n");
    }
    const result = run(
      root,
      `
pnpm() { printf '%s\\n' "$@" > "$TRACE"; }
${ciStep("macos-swift-packages", "Install native asset dependencies").run}
`,
      { MACOS_NATIVE_PHASE: row.phase },
    );
    expect(result.status, result.stderr).toBe(0);
    const args = readFileSync(path.join(root, "trace"), "utf8").trim().split("\n");
    expect(args.slice(0, 4)).toEqual([
      "install",
      "--frozen-lockfile",
      "--prefer-offline",
      "--optional",
    ]);
    expect(args.filter((_, index) => args[index - 1] === "--filter")).toEqual(row.filters);
    expect(args.filter((arg) => arg === "--filter")).toHaveLength(row.filters.length);
    expect(args).toContain("--config.ignore-scripts=false");
    expect(args).toContain("--config.enable-pre-post-scripts=true");
  });

  it.each(["", "present"])(
    "sets up only the Node runtime for current MLX jobs (Mermaid %s)",
    (hash) => {
      const enabled = (name: string, phase = "mlx", historical = false) =>
        evaluateWorkflowCondition(expectDefined(ciStep("macos-swift-packages", name).if, name), {
          eventName: "workflow_dispatch",
          repository: "openclaw/openclaw",
          runAttempt: 1,
          matrix: { phase },
          fileHashes: { "scripts/prepare-apple-mermaid.mjs": hash },
          env: { HISTORICAL_TARGET: String(historical) },
        });
      const tooling = "Setup Node.js for native test tooling";
      expect(enabled(tooling)).toBe(true);
      expect(enabled(tooling, "mlx", true)).toBe(false);
      expect(enabled(tooling, "packages")).toBe(!hash);
      for (const name of [
        "Setup Node environment for Apple assets",
        "Install native asset dependencies",
      ]) {
        expect(enabled(name)).toBe(false);
        expect(enabled(name, "packages")).toBe(Boolean(hash));
      }
    },
  );

  it.each([
    { driver: "node", frozen: false, extended: false, exit: 0 },
    { driver: "node", frozen: false, extended: false, exit: 1 },
    { driver: "node", frozen: false, extended: true, exit: 0 },
    { driver: "node", frozen: false, extended: true, exit: 1 },
    { driver: "both", frozen: true, extended: false, exit: 17 },
    { driver: "python", frozen: true, extended: false, exit: 0 },
    { driver: "python", frozen: true, extended: false, exit: 19 },
    { driver: "python", frozen: false, extended: false, exit: 1 },
    { driver: "missing", frozen: true, extended: false, exit: 1 },
  ])("keeps MLX driver failures and its proof path for %j", (row) => {
    const root = fixture();
    const check = ciStep("macos-swift-packages", "MLX TTS helper build and tests");
    expect(check.env?.FROZEN_TARGET).toBe("${{ needs.preflight.outputs.frozen_target }}");
    const node = row.driver === "node" || row.driver === "both";
    const python = row.driver === "python" || row.driver === "both";
    if (node) {
      executable(root, "scripts/test-macos-mlx-native.mts", "");
    }
    if (python) {
      executable(root, "scripts/test-macos-mlx-native.py", "");
    }
    expect(check.env?.CHECKOUT_SHA).toBe("${{ needs.preflight.outputs.checkout_revision }}");
    const result = run(
      root,
      `
record() {
  printf '%s\\n' "$@" >> "$TRACE"
  return "$DRIVER_EXIT"
}
node() { record node "$@"; }
python3() { record python3 "$@"; }
${check.run}
`,
      {
        FROZEN_TARGET: String(row.frozen),
        MLX_NATIVE_PROOF: String(row.extended),
        NATIVE_STARTED: "1234",
        DRIVER_EXIT: String(row.exit),
      },
    );
    expect(result.status, result.stderr).toBe(row.exit);
    const proof = readFileSync(path.join(root, "outputs"), "utf8")
      .trim()
      .slice("proof-path=".length);
    const trace = path.join(root, "trace");
    if (node || (python && row.frozen)) {
      const command = node
        ? ["node", "scripts/test-macos-mlx-native.mts"]
        : ["python3", "-I", "-S", "scripts/test-macos-mlx-native.py"];
      expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual([
        ...command,
        "--proof-dir",
        proof,
        "--started",
        "1234",
        ...(row.extended ? ["--extended"] : []),
      ]);
    } else {
      expect(existsSync(trace)).toBe(false);
      expect(result.stderr).toContain("Missing MLX test driver");
    }
    expect(existsSync(proof)).toBe(true);
    const upload = ciStep("macos-swift-packages", "Upload MLX TTS resolution");
    expect(
      evaluateWorkflowExpression(upload.if, {
        failed: true,
        matrix: { phase: "mlx" },
        steps: { "mlx-helper": { outcome: "failure", outputs: { "proof-path": proof } } },
      }),
    ).toBe(true);
  });

  it.each([
    ["workflow_dispatch", true, "scripts/test-macos-mlx-native.mts", true],
    ["workflow_dispatch", true, "scripts/lib/macos-mlx-native/metal-capability.swift", true],
    ["workflow_dispatch", true, "scripts/lib/macos-mlx-native/helper.mts", true],
    ["workflow_dispatch", true, "scripts/lib/managed-child-process.mts", true],
    ["workflow_dispatch", false, "scripts/lib/managed-child-process.mts", false],
    ["workflow_dispatch", true, "test/fixtures/macos-mlx-native/bad.Package.resolved", true],
    ["workflow_dispatch", true, ".github/workflows/ci.yml", true],
    ["workflow_dispatch", true, "scripts/ci-changed-scope.mjs", true],
    ["workflow_dispatch", true, "apps/macos-mlx-tts/Package.swift", true],
    ["workflow_dispatch", true, "apps/shared/OpenClawMLXTTSProtocol/Sources/Protocol.swift", true],
    ["workflow_dispatch", true, "src/config/config.ts", true],
    ["workflow_dispatch", true, "src/config/runtime-source-projection.ts", true],
    ["workflow_dispatch", true, "src/config/types.queue.ts", false],
    ["workflow_dispatch", true, "apps/macos/Sources/Settings.swift", false],
    ["workflow_dispatch", false, "apps/macos-mlx-tts/Package.swift", false],
    ["pull_request", false, "apps/macos-mlx-tts/Package.swift", false],
    ["push", false, "apps/macos-mlx-tts/Package.swift", false],
    ["schedule", false, "apps/macos-mlx-tts/Package.swift", false],
  ] as const)(
    "admits model proof only for affected exact-head release gates: %s/%s/%s",
    (eventName, releaseGate, file, expected) => {
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        eventName,
        releaseGate,
        changedPaths: [file],
        scopeEnv: {
          OPENCLAW_CI_RUN_MACOS: "false",
          OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40),
          OPENCLAW_CI_HISTORICAL_TARGET: "false",
        },
      });
      expect(manifest.status, manifest.output).toBe(0);
      expect(manifest.outputs.run_mlx_native_proof).toBe(String(expected));
      expect(manifest.outputs.run_macos_swift).toBe(String(expected));
      expect(manifest.outputs.run_macos_node).toBe("false");
    },
  );

  it.each(["macos-swift", "ios-build"])(
    "%s runs formatting after Swift lint fails and retains the failure",
    (job) => {
      const root = fixture();
      executable(root, "scripts/lint-swift.sh", 'echo lint >> "$TRACE"; exit 7');
      executable(root, "scripts/format-swift.sh", 'echo format >> "$TRACE"');
      const result = run(root, ciStep(job, "Swift lint").run!);
      expect(result.status, result.stderr).not.toBe(0);
      expect(readFileSync(path.join(root, "trace"), "utf8").trim().split("\n")).toEqual([
        "lint",
        "format",
      ]);
    },
  );

  it.each([
    { build: "success", expected: false },
    { build: "failure", expected: true },
    { build: "skipped", expected: true },
    { build: "success", historical: true, expected: true },
    { build: "success", frozen: true, expected: true },
    { build: "failure", phase: "smoke", expected: true },
    { build: "failure", phase: "release", expected: false },
    { build: "failure", tools: "failure", expected: false },
    { build: "failure", cancelled: true, expected: false },
    { producer: "watch-rust-toolchain", expected: true },
    { producer: "ios-configure", expected: true },
    { producer: "ios-simulator", expected: true },
  ] as const)("iOS preserves Swift check coverage for %j", (row) => {
    const steps: NonNullable<WorkflowContext["steps"]> = Object.fromEntries(
      ["ios-swift-tools", "watch-rust-toolchain", "ios-configure", "ios-simulator"].map((id) => [
        id,
        { outputs: {}, outcome: "success" },
      ]),
    );
    if (row.producer) {
      steps[row.producer] = { outputs: {}, outcome: "failure" };
    }
    if (row.tools) {
      steps["ios-swift-tools"] = { outputs: {}, outcome: row.tools };
    }
    const context = {
      ...failedContext,
      cancelled: row.cancelled ?? false,
      matrix: { phase: row.phase ?? "tests" },
      env: {
        HISTORICAL_TARGET: String(row.historical ?? false),
        IOS_FROZEN_TARGET: String(row.frozen ?? false),
      },
      steps,
    };
    const build = row.build ?? "skipped";
    if (row.producer) {
      expect(evaluateWorkflowExpression(ciStep("ios-build", "Build iOS app").if, context)).toBe(
        false,
      );
    }
    expect(
      evaluateWorkflowExpression(ciStep("ios-build", "Swift lint").if, {
        ...context,
        steps: { ...steps, "ios-app-build": { outputs: {}, outcome: build } },
      }),
    ).toBe(row.expected);
  });

  it("iOS runs the Access proof after lifecycle tests fail", () => {
    const root = fixture();
    const result = run(
      root,
      `xcodebuild() { printf '%s\\n' "$*" >> "$TRACE"; return 7; }
node() { printf '%s\\n' "$*" >> "$TRACE"; }
${ciStep("ios-build", "Run focused iOS lifecycle simulator tests").run!}`,
      { IOS_CI_PHASE: "tests", IOS_MAIN_TIER: "false", IOS_SIMULATOR_ID: "fixture-simulator" },
    );
    expect(result.status, result.stderr).not.toBe(0);
    const commands = readFileSync(path.join(root, "trace"), "utf8").trim().split("\n");
    expect(commands).toHaveLength(2);
    expect(commands[0]).toContain("OpenClawLifecycleTests.xcresult");
    expect(commands[1]).toBe(".ci-harness/scripts/ios-access-restart-proof.mjs fixture-simulator");
  });

  it.each([
    { task: "test-wear", lint: "true", appLint: "play", benchmark: "false", count: 3 },
    { task: "ktlint", lint: "false", appLint: "third-party", benchmark: "true", count: 3 },
  ])("Android $task runs trailing commands after the first Gradle failure", (row) => {
    const root = fixture();
    executable(root, "apps/android/gradlew", 'printf "%s\\n" "$*" >> "$TRACE"; exit 7');
    const result = run(
      root,
      ciStep("android", "Run Android ${{ matrix.task }}").run!,
      {
        TASK: row.task,
        RUN_LINT: row.lint,
        APP_LINT: row.appLint,
        BUILD_BENCHMARK: row.benchmark,
        OPENCLAW_ROBOLECTRIC_INIT: "fixture-init.gradle",
        CI_RUNNER_BACKEND: "github",
        GITHUB_EVENT_NAME: "pull_request",
        CI_MAIN_QUALIFICATION: "false",
      },
      path.join(root, "apps/android"),
    );
    expect(result.status, result.stderr).not.toBe(0);
    const commands = readFileSync(path.join(root, "trace"), "utf8").trim().split("\n");
    expect(commands).toHaveLength(row.count);
    for (const command of commands) {
      expect(command).toContain("--continue");
    }
  });

  it.each([
    ["macos-swift", "Install XcodeGen / SwiftLint / SwiftFormat", "select-xcode", "tests"],
    ["macos-swift", "Native state schema version contract", "macos-node-assets", "tests"],
    ["macos-swift", "Swift lint", "macos-swift-tools", "tests"],
    ["macos-swift", "Swift build (release)", "select-xcode", "release"],
    ["macos-swift", "Build Swift tests", "macos-native-assets", "tests"],
    ["macos-swift", "Swift test", "macos-native-assets", "tests"],
    ["macos-swift", "Swift test", "swift-test-build", "tests"],
    ["macos-swift", "Swift test", "native-test-cli", "tests"],
    [
      "macos-swift-packages",
      "OpenClawKit Talk-trait opt-out (no ElevenLabsKit when default traits disabled)",
      "select-xcode",
      "packages",
    ],
    ["macos-swift-packages", "OpenClawKit tests", "select-xcode", "packages"],
    ["macos-swift-packages", "Swabble tests", "select-xcode", "packages"],
    ["macos-swift-packages", "MLX TTS helper build and tests", "select-xcode", "mlx"],
    ["macos-swift-packages", "MLX TTS helper build and tests", "macos-node-tooling", "mlx"],
    ["macos-swift-packages", "MLX retained settings upgrade", "select-xcode", "mlx-settings"],
    [
      "macos-swift-packages",
      "MLX retained settings upgrade",
      "macos-native-assets",
      "mlx-settings",
    ],
    ["ios-build", "Test Watch RTC engine", "watch-rust-toolchain", "tests"],
    ["ios-build", "Install iOS Swift tooling", "node-env", "tests"],
    ["ios-build", "Configure iOS build and report simulator selection", "node-env", "tests"],
    ["ios-build", "Prepare iOS simulator", "ios-configure", "tests"],
    ["ios-build", "Build iOS app", "ios-swift-tools", "tests"],
    ["ios-build", "Boot iOS simulator", "ios-app-build", "tests"],
    ["ios-build", "Boot iOS simulator", "ios-simulator", "tests"],
    ["ios-build", "Run focused iOS voice cleanup simulator tests", "ios-simulator-boot", "smoke"],
    ["ios-build", "Run focused iOS lifecycle simulator tests", "ios-simulator-boot", "tests"],
  ])("%s / %s ignores unrelated failure but requires %s", (job, name, producer, phase) => {
    const setup = Object.fromEntries(
      [
        "select-xcode",
        "node-env",
        "macos-node-assets",
        "macos-swift-tools",
        "macos-native-assets",
        "swift-test-build",
        "native-test-cli",
        "ios-swift-tools",
        "ios-configure",
        "ios-simulator",
        "watch-rust-toolchain",
        "ios-app-build",
        "ios-simulator-boot",
      ].map((id) => [id, { outputs: {}, outcome: "success" as const }]),
    );
    const nativeContext = {
      eventName: "pull_request" as const,
      repository: "openclaw/openclaw",
      runAttempt: 1,
      failed: true,
      matrix: { phase },
      fileHashes: { "apps/macos/Sources/OpenClaw/NativeExecPolicyOwner.swift": "present" },
      env: { HISTORICAL_TARGET: "false", MACOS_PRIMARY_PHASE: "tests" },
      preflightOutputs: {
        run_openclawkit_tests: "true",
        run_mlx_native_proof: phase === "mlx-settings" ? "true" : "false",
        run_ios_voice_cleanup_tests: "true",
        validation_tier: "full",
      },
      steps: {
        ...setup,
        "macos-node-tooling": {
          outputs: {},
          outcome: phase === "mlx" ? ("success" as const) : ("skipped" as const),
        },
      },
    };
    expect(ciWorkflow.jobs[job].steps.some((step: WorkflowStep) => step.id === producer)).toBe(
      true,
    );
    expectAdmission(ciStep(job, name).if, nativeContext, [
      {
        ...nativeContext,
        steps: { ...nativeContext.steps, [producer]: { outputs: {}, outcome: "failure" } },
      },
    ]);
  });
});

describe("built artifact proof upload", () => {
  it.each([
    { outcome: "success", selected: true, upload: true },
    { outcome: "failure", selected: true, upload: true },
    { outcome: "skipped", selected: true, upload: false },
    { outcome: "cancelled", selected: true, upload: false },
    { outcome: undefined, selected: true, upload: false },
    { outcome: "success", selected: false, upload: false },
    { outcome: "failure", selected: false, upload: false },
  ] as const)(
    "handles producer $outcome with selection $selected",
    ({ outcome, selected, upload }) => {
      const steps = readCiWorkflow().jobs["build-artifacts"].steps as WorkflowStep[];
      const producer = requiredWorkflowStep(steps, "Run built artifact checks");
      const publisher = requiredWorkflowStep(steps, "Upload Discord component attachment proof");
      const producerId = expectDefined(producer.id, "producer step identity");
      const condition = expectDefined(publisher.if, "upload condition");

      expect(
        evaluateWorkflowExpression(`\${{ ${condition} }}`, {
          failed: outcome === "failure" || outcome === "skipped",
          cancelled: outcome === "cancelled",
          preflightOutputs: { run_discord_component_proof: String(selected) },
          steps: { [producerId]: { outputs: {}, outcome } },
        }),
      ).toBe(upload);
      expect(publisher.with?.["if-no-files-found"]).toBe("error");
    },
  );
});

describe("workflow fixture reads", () => {
  it("isolates nested mutations and observes changed source on reread", () => {
    const file = path.join(temporary.make("openclaw-workflow-read-"), "action.yml");
    writeFileSync(file, "runs:\n  steps:\n    - run: original\n");
    const fixture = readWorkflow(file);
    fixture.runs.steps[0].run = "mutated";
    fixture.runs.steps.push({ run: "extra" });
    expect(readWorkflow(file)).toEqual({ runs: { steps: [{ run: "original" }] } });
    writeFileSync(file, "name: after\n");
    expect(readWorkflow(file)).toEqual({ name: "after" });
  });
});

describe("PR failure reporting", () => {
  it("keeps critical-path routing and adds default Blacksmith failure reporting", () => {
    const gate = readCiWorkflow().jobs["ci-gate"];
    const context = {
      eventName: "pull_request" as const,
      repository: "openclaw/openclaw",
      runAttempt: 1,
      runnerProfile: "blacksmith" as const,
      failureReportOutputs: { failure_job_id: "42" },
    };
    for (const runnerBackend of ["", "blacksmith"] as const) {
      expect(evaluateWorkflowExpression(gate["runs-on"], { ...context, runnerBackend })).toBe(
        "blacksmith-2vcpu-ubuntu-2404",
      );
    }
    for (const override of [
      { failureReportOutputs: {} },
      { runAttempt: 2 },
      { runnerProfile: "github" as const },
      { runnerBackend: "github" as const },
      { eventName: "push" as const },
      { eventName: "workflow_dispatch" as const },
      { headRepository: "contributor/openclaw" },
    ]) {
      expect(evaluateWorkflowExpression(gate["runs-on"], { ...context, ...override })).toBe(
        "ubuntu-24.04",
      );
    }
    for (const runnerBackend of ["hybrid", "runson"] as const) {
      expect(
        evaluateWorkflowExpression(gate["runs-on"], {
          ...context,
          runnerBackend,
          runnerProfile: "hybrid",
          failureReportOutputs: {},
        }),
      ).toBe(runnerBackend === "hybrid" ? "ubuntu-24.04" : "blacksmith-2vcpu-ubuntu-2404");
      const report = readCiWorkflow().jobs["pr-failure-report"];
      expect(
        evaluateWorkflowExpression(report["runs-on"], {
          ...context,
          runnerBackend,
          runnerProfile: "hybrid",
        }),
      ).toBe(runnerBackend === "hybrid" ? "ubuntu-24.04" : "blacksmith-2vcpu-ubuntu-2404");
      expect(
        evaluateWorkflowExpression(report["runs-on"], {
          ...context,
          runnerBackend,
          headRepository: "contributor/openclaw",
        }),
      ).toBe("ubuntu-24.04");
    }
  });

  it("keeps hybrid qualification and release runner reservations intact", () => {
    const workflow = readCiWorkflow();
    for (const nodeRunnerBackend of ["hybrid", "runson"]) {
      const context = {
        eventName: "workflow_dispatch" as const,
        repository: "openclaw/openclaw",
        runAttempt: 1,
        runnerBackend: "hybrid" as const,
        preflightOutputs: {
          ci_qualification: "true",
          qualification_runner_backend: "hybrid",
          node_runner_backend: nodeRunnerBackend,
        },
      };
      expect(evaluateWorkflowExpression(workflow.jobs.preflight["runs-on"], context)).toBe(
        "ubuntu-24.04",
      );
      expect(evaluateWorkflowExpression(workflow.jobs["ci-gate"]["runs-on"], context)).toBe(
        "blacksmith-2vcpu-ubuntu-2404",
      );
      for (const jobName of ["preflight", "ci-gate"]) {
        expect(
          evaluateWorkflowExpression(workflow.jobs[jobName]["runs-on"], {
            ...context,
            preflightOutputs: {},
            dispatchId: "full-release-validation-123-1",
            releaseRunnerGroup: "Release reserved",
          }),
        ).toEqual({ group: "Release reserved", labels: "ubuntu-24.04" });
      }
    }
  });

  it("selects the declared Node runtime before executing the sparse failure reporter", () => {
    const steps: WorkflowStep[] = readCiWorkflow().jobs["pr-failure-report"].steps;
    const checkout = requiredWorkflowStep(steps, "Checkout CI failure reporter");
    const setup = requiredWorkflowStep(steps, "Setup Node.js");
    const report = requiredWorkflowStep(steps, "Classify completed PR failures");
    expect(checkout.with?.["sparse-checkout"]).toContain(
      ".github/actions/setup-pnpm-store-cache/ensure-node.sh",
    );
    expect(steps.indexOf(checkout)).toBeLessThan(steps.indexOf(setup));
    expect(steps.indexOf(setup)).toBeLessThan(steps.indexOf(report));
    expect(setup.env?.REQUESTED_NODE_VERSION).toBe("${{ env.NODE_VERSION }}");
    expect(setup.run).toContain("openclaw_ensure_node");
  });

  it("reports unsuccessful prerequisites with read-only grants for canonical PRs including forks", () => {
    const workflow = readCiWorkflow();
    const report = workflow.jobs["pr-failure-report"];
    expect(report.needs).toEqual(
      workflow.jobs["ci-gate"].needs.filter((name: string) => name !== "pr-failure-report"),
    );
    expect(report.permissions).toEqual({
      contents: "read",
      actions: "read",
      "pull-requests": "read",
    });
    expect(
      Object.entries(workflow.jobs)
        .filter(
          ([, job]) =>
            (job as { permissions?: { actions?: string } }).permissions?.actions === "write",
        )
        .map(([name]) => name),
    ).toEqual([]);
    for (const [
      eventName,
      headRepository,
      runAttempt,
      preflightResult,
      workloadResult,
      admitted,
    ] of [
      ["pull_request", "openclaw/openclaw", 1, "success", "success", false],
      ["pull_request", "openclaw/openclaw", 1, "success", "skipped", false],
      ["pull_request", "openclaw/openclaw", 1, "success", "failure", true],
      ["pull_request", "openclaw/openclaw", 1, "success", "cancelled", true],
      ["pull_request", "contributor/openclaw", 1, "success", "failure", true],
      ["pull_request", "openclaw/openclaw", 2, "success", "failure", true],
      ["pull_request", "openclaw/openclaw", 1, "failure", "skipped", true],
      ["push", "openclaw/openclaw", 1, "success", "failure", false],
      ["workflow_dispatch", "openclaw/openclaw", 1, "success", "failure", false],
    ] as const) {
      expect(
        evaluateWorkflowExpression(report.if, {
          eventName,
          headRepository,
          runAttempt,
          preflightResult,
          jobResults: { "checks-baseline-ratchets": workloadResult },
          preflightOutputs: { run_checks_node_core_nondist: "false" },
        }),
      ).toBe(admitted);
    }
    for (const overrides of [
      { cancelled: true },
      { draft: true },
      { repository: "contributor/openclaw" },
    ]) {
      expect(
        evaluateWorkflowExpression(report.if, {
          jobResults: { "checks-baseline-ratchets": "failure" },
          ...overrides,
        }),
      ).toBe(false);
    }
  });
  it.skipIf(process.platform === "win32")(
    "accepts a green skipped reporter while retaining selected-lane checks",
    () => {
      const verify = ciStep("ci-gate", "Verify selected CI lanes");
      const context = {
        failureReportResult: "skipped",
        preflightOutputs: { run_checks_node_core_nondist: "true" },
      };
      const jobResults = verify.env?.JOB_RESULTS;
      if (typeof jobResults !== "string") {
        throw new Error("CI gate must expose JOB_RESULTS");
      }
      const reportRow = expectDefined(
        jobResults.split("\n").find((line) => line.startsWith("pr-failure-report=")),
        "failure reporter gate row",
      ).replace(/\$\{\{[\s\S]*?\}\}/gu, (expression) =>
        String(evaluateWorkflowExpression(expression, context)),
      );
      expect(reportRow).toBe("pr-failure-report=skipped|false");
      for (const [result, expectedExit] of [
        ["success", 0],
        ["skipped", 1],
      ] as const) {
        const run = spawnSync("/bin/bash", ["-c", expectDefined(verify.run, "CI gate script")], {
          encoding: "utf8",
          env: {
            ...process.env,
            JOB_RESULTS: `preflight=success|true\nsecurity-fast=success|true\nchecks-node-core-test-nondist-shard=${result}|true\n${reportRow}`,
          },
        });
        expect(run.status, run.stdout).toBe(expectedExit);
      }
    },
  );
  it("gates cancelled workflows and drafts", () => {
    const gate = readCiWorkflow().jobs["ci-gate"];
    for (const eventName of ["pull_request", "push", "workflow_dispatch"] as const) {
      for (const cancelled of [true, false]) {
        for (const draft of [true, false]) {
          expect(
            evaluateWorkflowExpression(gate.if, { ciOnPush: "true", cancelled, draft, eventName }),
            JSON.stringify({ cancelled, draft, eventName }),
          ).toBe(!cancelled && (eventName !== "pull_request" || !draft));
        }
      }
    }
    expect(
      evaluateWorkflowExpression(gate.if, { cancelled: true, failureReportResult: "failure" }),
    ).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "finishes selected compiler and lint groups after every non-cancellation failure",
    () => {
      const workflow = readCiWorkflow();
      const central = workflow.jobs["check-shard"].steps.find(
        (step: WorkflowStep) => step.name === "Run check shard",
      );
      const hosted = workflow.jobs["check-test-types-hosted-core-shard"].steps.find(
        (step: WorkflowStep) => step.name === "Run hosted core test-types stripe",
      );
      const root = checkFixture("ci-type-groups-", [
        "ci-static-step.sh",
        "ci-collect-checks.sh",
        "ci-check-shard.sh",
      ]);
      const calls = path.join(root, "calls");
      mkdirSync(path.join(root, "scripts"));
      writeFileSync(path.join(root, "scripts/run-oxlint-shards.mts"), "// --extension-stripe\n");
      writeFileSync(
        path.join(root, "node"),
        '#!/bin/bash\nprintf "%s\\n" "$*" >> "$CALLS_FILE"\nif [[ "$*" == *"${FAIL_MARKER:-first}"* ]]; then exit "$COMPILER_EXIT"; fi\n',
        { mode: 0o755 },
      );
      const runCompiler = (script: string, env: Record<string, string>) =>
        spawnSync("/bin/bash", ["-c", script], {
          cwd: root,
          encoding: "utf8",
          env: { ...process.env, PATH: `${root}:${process.env.PATH}`, CALLS_FILE: calls, ...env },
        });
      const checkGroups = (
        script: string,
        kind: string,
        env: Record<string, string>,
        scenarios: readonly (readonly [string, string])[],
      ) => {
        for (const [evidence, compilerExit] of scenarios) {
          writeFileSync(calls, "");
          const run = runCompiler(script, {
            ...env,
            COMPILER_EXIT: compilerExit,
            OPENCLAW_CI_STATIC_EVIDENCE: evidence,
          });
          expect(run.status, run.stderr).toBe(Number(compilerExit));
          expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(2);
          expect(run.stdout).toContain(`[ci-static:${kind}:step] {"version":1,"groups":2}`);
        }
      };
      checkGroups(
        central.run,
        "tsgo",
        {
          NARROW_CHECK_PATHS_JSON: '["src/example.ts"]',
          TASK: "test-types",
          CI_CORE_TYPE_GRAPHS_JSON: '["first"]',
          CI_CORE_TYPE_CONCURRENCY: "1",
          CI_TYPE_GRAPHS_JSON: '["second"]',
        },
        [
          ["1", "2"],
          ["0", "2"],
          ["1", "1"],
        ],
      );
      const run = runCompiler(hosted.run, {
        COMPILER_EXIT: "2",
        OPENCLAW_CI_STATIC_EVIDENCE: "1",
        CI_TYPE_GRAPHS_JSON: '["first"]',
      });
      expect(run.status, run.stderr).toBe(2);
      expect(run.stdout).toContain('[ci-static:tsgo:step] {"version":1,"groups":1}');

      const lint = workflow.jobs["check-lint-hosted-core-shard"].steps.find(
        (step: WorkflowStep) => step.name === "Run hosted core lint stripe",
      );
      const lintScript = lint.run.replace(/\$\{\{[\s\S]*?\}\}/gu, (expression: string) =>
        String(evaluateWorkflowExpression(expression, { runnerProfile: "github" })),
      );
      checkGroups(
        lintScript,
        "oxlint",
        {
          FAIL_MARKER: "--only=core",
          CORE_STRIPE: "1",
          FROZEN_TARGET: "false",
          RUNNER_PROFILE: "github",
          RELEASE_GATE: "false",
        },
        [
          ["1", "1"],
          ["0", "1"],
          ["1", "2"],
        ],
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "accepts only the completed report's supported test and static exceptions",
    () => {
      const verify = readCiWorkflow().jobs["ci-gate"].steps.find(
        (entry: WorkflowStep) => entry.name === "Verify selected CI lanes",
      );
      for (const [name, result, receipt, attempt, exit] of [
        ["checks-node-core-test-nondist-shard", "failure", "1", 1, 0],
        ["checks-node-core-test-nondist-shard", "failure", "", 1, 1],
        ["checks-node-core-test-nondist-shard", "failure", "1", 2, 1],
        ["checks-node-core-test-nondist-shard", "cancelled", "1", 1, 1],
        ["check-shard", "failure", "1", 1, 0],
        ["check-test-types-hosted-core-shard", "failure", "1", 1, 0],
        ["check-test-types-hosted-core-shard", "failure", "", 1, 1],
        ["check-lint-hosted-core-shard", "failure", "1", 1, 0],
        ["check-lint-hosted-extension-shard", "failure", "1", 1, 0],
        ["check-lint-hosted-core-shard", "failure", "", 1, 1],
        ["check-additional-shard", "failure", "1", 1, 1],
      ] as const) {
        const allowed = evaluateWorkflowExpression(verify.env.ALLOW_KNOWN_MAIN_RED, {
          runAttempt: attempt,
          preflightOutputs: { run_checks_node_core_nondist: "true" },
          failureReportResult: "success",
          failureReportOutputs: { known_main_red_attempt: receipt },
        });
        const run = spawnSync("/bin/bash", ["-c", verify.run], {
          encoding: "utf8",
          env: {
            ...process.env,
            ALLOW_KNOWN_MAIN_RED: String(allowed),
            JOB_RESULTS: `${name}=${result}|true`,
          },
        });
        expect(run.status, run.stdout).toBe(exit);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps retry and non-Node reports informational without extending the known-main-red allowance",
    () => {
      const workflow = readCiWorkflow();
      const verify = workflow.jobs["ci-gate"].steps.find(
        (entry: WorkflowStep) => entry.name === "Verify selected CI lanes",
      );
      for (const [runAttempt, nodeSelected] of [
        [2, true],
        [1, false],
      ] as const) {
        for (const failureReportResult of ["success", "failure", "skipped"]) {
          const context = {
            runAttempt,
            jobResults: { "checks-baseline-ratchets": "failure" },
            failureReportResult,
            preflightOutputs: { run_checks_node_core_nondist: String(nodeSelected) },
            failureReportOutputs: { known_main_red_attempt: String(runAttempt) },
          };
          expect(evaluateWorkflowExpression(workflow.jobs["pr-failure-report"].if, context)).toBe(
            true,
          );
          expect(evaluateWorkflowExpression(verify.env.ALLOW_KNOWN_MAIN_RED, context)).toBe(false);
          const reportRow = verify.env.JOB_RESULTS.split("\n")
            .find((line: string) => line.startsWith("pr-failure-report="))
            .replace(/\$\{\{[\s\S]*?\}\}/gu, (expression: string) =>
              String(evaluateWorkflowExpression(expression, context)),
            );
          expect(reportRow).toBe("pr-failure-report=skipped|false");
          const run = spawnSync("/bin/bash", ["-c", verify.run], {
            encoding: "utf8",
            env: {
              ...process.env,
              JOB_RESULTS: `preflight=success|true\nsecurity-fast=success|true\n${reportRow}`,
            },
          });
          expect(run.status, run.stdout).toBe(0);
        }
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "publishes the classification table and machine-readable failures without Node, Python or a checkout",
    () => {
      const gate = readCiWorkflow().jobs["ci-gate"];
      const step = gate.steps.find(
        (entry: WorkflowStep) => entry.name === "Report PR failure classification",
      );
      const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
        eventName: "pull_request",
        repository: "openclaw/openclaw",
        runAttempt: 2,
      };
      expect(evaluateWorkflowExpression(`\${{ ${step.if} }}`, context)).toBe(false);
      expect(
        gate.steps.some((entry: WorkflowStep) => entry.uses?.startsWith("actions/checkout@")),
      ).toBe(false);
      const summary =
        '| Job | Class |\n| --- | --- |\n| checks-node-example | pre-existing |\nUnicode: 🦞, quotes: "ok", backslash: \\n, NUL: \0\n\n';
      const failures = [
        {
          job: "checks-node-example",
          conclusion: "failure",
          class: "pre-existing",
          mainRunId: 90,
          mainJobId: 42,
          reason: "matching failure signature",
        },
      ];
      const summaryPath = path.join(temporary.make("pr-failure-gate-"), "summary.md");
      const outputs = {
        summary_json: JSON.stringify(summary),
        failures_json: JSON.stringify(failures),
      };
      expect(
        evaluateWorkflowExpression(`\${{ ${step.if} }}`, {
          ...context,
          failureReportOutputs: outputs,
        }),
      ).toBe(true);
      const unavailable =
        "node() { return 99; }; python() { return 99; }; python3() { return 99; }; export -f node python python3";
      const runReport = (summaryJson: string) =>
        spawnSync("/bin/bash", ["-eo", "pipefail", "-c", `${unavailable}\n${step.run}`], {
          encoding: "utf8",
          env: {
            ...process.env,
            RUNNER_TEMP: path.dirname(summaryPath),
            GITHUB_STEP_SUMMARY: summaryPath,
            SUMMARY_JSON: summaryJson,
            FAILURES_JSON: outputs.failures_json,
          },
        });
      const result = runReport(outputs.summary_json);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(summaryPath, "utf8")).toBe(summary);
      expect(result.stdout).toBe(
        `${summary}\nFailure classification JSON: ${outputs.failures_json}\n`,
      );
      for (const invalidSummary of ["incomplete", "null", "{}"]) {
        const rejected = runReport(invalidSummary);
        expect(rejected.status).not.toBe(0);
        expect(rejected.stdout).toBe("");
        expect(readFileSync(summaryPath, "utf8")).toBe(summary);
      }
    },
  );
});
