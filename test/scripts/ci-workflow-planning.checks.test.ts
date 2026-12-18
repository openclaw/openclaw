import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { minimatch } from "minimatch";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createNodeTestShardBundles } from "../../scripts/lib/ci-node-test-plan.mts";
import {
  BOUNDARY_CHECKS,
  selectChecksForShard,
} from "../../scripts/run-additional-boundary-checks.mts";
import { buildVitestRunPlans } from "../../scripts/test-projects.test-support.mts";
import {
  startupCorpusTestFiles,
  stateStartupCorpusTestFiles,
} from "../vitest/vitest.startup-corpus-paths.mjs";
import { assertStartupCorpusCommand } from "./ci-startup-corpus.test-support.js";
import { createCiWorkflowPlanningFixtures } from "./ci-workflow-planning.test-support.js";
import {
  AMBIGUOUS_MAIN_PUSH_DIAGNOSTIC,
  CACHE_SAVE_V5,
  evaluateWorkflow,
  evaluateWorkflowCondition,
  evaluateWorkflowExpression,
  readCiWorkflow,
  readTrackedText,
  readWorkflow,
  readWorkflowOutputs,
  requiredWorkflowStep,
  runWorkflowCommand,
  runWorkflowShellScript,
  testNodeExecPath,
  type WorkflowStep,
  writeExecutable,
} from "./ci-workflow.test-support.js";

const {
  tempDirs,
  runCiManifestFixture,
  runBundledManifest,
  planningContext,
  readJsonOutput,
  installCollectChecks,
  runCiGateFixture,
  renderCiGateEnvironment,
  evaluateSdkCachePublication,
  runPreflightNodeInvocation,
  runCiChangedScopeFixture,
  readFrozenAdditionalCheckRows,
  runCandidateTrustClassification,
  runDiffBaseFixture,
  runCheckShardFixture,
} = createCiWorkflowPlanningFixtures(afterEach, afterAll);

describe("ci workflow guards", () => {
  it("limits early SDK publication to writable current scheduled GitHub runs", () => {
    const expression =
      readCiWorkflow().jobs["check-lint-hosted-core-shard"].env.EARLY_SDK_PUBLICATION;
    const outputs = {
      runner_profile: "github",
      candidate_trust: "main",
      cache_write_allowed: "true",
      cache_mode: "restore",
      frozen_target: "false",
      compatibility_target: "false",
    };
    const context = { ...planningContext("schedule", outputs), matrix: { stripe: 1 } };
    expect(evaluateWorkflow(expression, context)).toBe(true);
    for (const overrides of [
      { eventName: "pull_request" },
      { eventName: "workflow_dispatch" },
      { repository: "example/openclaw" },
      { releaseGate: true },
      { matrix: { stripe: 1, lint_selection_json: "{}" } },
    ] as const) {
      expect(evaluateWorkflow(expression, { ...context, ...overrides })).toBe(false);
    }
    for (const overrides of [
      { runner_profile: "hybrid" },
      { candidate_trust: "fork" },
      { cache_write_allowed: "false" },
      { cache_mode: "off" },
      { frozen_target: "true" },
      { compatibility_target: "true" },
    ]) {
      expect(
        evaluateWorkflow(expression, {
          ...context,
          preflightOutputs: { ...outputs, ...overrides },
        }),
      ).toBe(false);
    }
  });

  it.each([
    [1, false, 0, 0],
    [1, true, 0, 0],
    [1, false, 1, 0],
    [1, true, 1, 0],
    [2, false, 0, 0],
    [2, true, 0, 0],
    [2, false, 1, 0],
    [2, false, 124, 0],
    [2, false, 137, 0],
    [1, false, 0, 137],
    [1, false, 1, 1],
    [2, false, 0, 1],
  ] as const)(
    "shares scheduled SDK preparation after core stripe %s with cache hit %s, core exit %s and restore exit %s",
    (stripe, hit, coreExit, restoreExit) => {
      const job = readCiWorkflow().jobs["check-lint-hosted-core-shard"];
      const root = tempDirs.make("scheduled-sdk-order-");
      const calls = path.join(root, "calls");
      mkdirSync(path.join(root, "bin"));
      mkdirSync(path.join(root, "scripts"));
      mkdirSync(path.join(root, ".ci-harness/scripts"), { recursive: true });
      writeFileSync(path.join(root, "scripts/run-oxlint-shards.mts"), "--extension-stripe");
      writeFileSync(path.join(root, "scripts/ci-sdk-declarations.mts"), "");
      const identity = requiredWorkflowStep(
        readWorkflow(".github/actions/sdk-declarations/action.yml").runs.steps,
        "Identify native SDK inputs",
      );
      writeFileSync(
        path.join(root, ".ci-harness/scripts/ci-static-step.sh"),
        readTrackedText("scripts/ci-static-step.sh"),
      );
      writeExecutable(path.join(root, "bin/node"), [
        "#!/bin/sh",
        'case "$*" in',
        '*--only=core*) echo core >> "$SDK_CALLS"; exit "${CORE_EXIT_CODE:-0}" ;;',
        '*--only=extensions*) echo extensions >> "$SDK_CALLS" ;;',
        '*prepare-extension-package-boundary-artifacts.mts*) echo prepare >> "$SDK_CALLS" ;;',
        '*ci-sdk-declarations.mts*) exit "${RESTORE_EXIT_CODE:-0}" ;;',
        "*) exit 91 ;;",
        "esac",
      ]);
      const coreOutputs: Record<string, string> = {};
      type StepState = NonNullable<
        NonNullable<Parameters<typeof evaluateWorkflow>[1]>["steps"]
      >[string];
      const preparationState: StepState = { outputs: {}, outcome: "skipped" };
      const sdkCacheState: StepState = {
        outputs: { "cache-hit": String(hit) },
        outcome: "skipped",
      };
      const context = {
        ...planningContext("schedule", {
          runner_profile: "github",
          cache_mode: "restore",
          candidate_trust: "main",
          cache_write_allowed: "true",
          frozen_target: "false",
          compatibility_target: "false",
        }),
        matrix: { stripe },
        steps: {
          bun_setup: { outputs: {}, outcome: "success" },
          scheduled_core_lint: { outputs: coreOutputs },
          prepare_scheduled_sdk: preparationState,
          "sdk-boundary-cache": sdkCacheState,
        },
      } satisfies Parameters<typeof evaluateWorkflow>[1];
      const env = Object.fromEntries(
        Object.entries(job.env ?? {}).map(([key, value]) => [
          key,
          String(evaluateWorkflow(value, context)),
        ]),
      );
      const names = new Set([
        "Run scheduled core lint before SDK restore",
        "Cache extension package boundary artifacts for hosted core lint",
        "Prepare scheduled SDK publisher",
        "Publish scheduled SDK before extension lint",
        "Run hosted core lint stripe",
        "Save hosted SDK boundary cache",
      ]);
      let failed = false;
      const stepOutput = path.join(root, "step.outputs");
      for (const step of job.steps as WorkflowStep[]) {
        if (
          !names.has(step.name ?? "") ||
          (step.if && !evaluateWorkflowCondition(step.if, { ...context, env, failed }))
        ) {
          continue;
        }
        if (typeof step.with?.mode === "string") {
          writeFileSync(calls, `${step.with.mode}\n`, { flag: "a" });
          if (step.with.mode === "restore-main") {
            const result = runWorkflowShellScript(identity.run!, {
              cwd: root,
              env: {
                ...process.env,
                PATH: path.join(root, "bin") + path.delimiter + process.env.PATH,
                SDK_OPERATION: "restore-main",
                SDK_CACHE_MODE: "restore",
                RESTORE_EXIT_CODE: String(restoreExit),
                GITHUB_OUTPUT: path.join(root, "identity.outputs"),
              },
            });
            expect(result.status, result.stderr).toBe(restoreExit);
            context.steps["sdk-boundary-cache"].outcome = restoreExit === 0 ? "success" : "failure";
            failed ||= restoreExit !== 0;
          }
        } else if (step.run) {
          const script = step.run.replace(/\$\{\{[\s\S]*?\}\}/gu, (value) =>
            String(evaluateWorkflow(value, context)),
          );
          const result = runWorkflowShellScript(script, {
            cwd: root,
            env: {
              ...process.env,
              ...env,
              PATH: path.join(root, "bin") + path.delimiter + process.env.PATH,
              SDK_CALLS: calls,
              GITHUB_OUTPUT: stepOutput,
              CORE_EXIT_CODE: String(coreExit),
              CORE_STRIPE: String(stripe),
              RUNNER_PROFILE: "github",
              FROZEN_TARGET: "false",
              RELEASE_GATE: "false",
            },
          });
          if (step.id === "scheduled_core_lint") {
            expect(result.status, result.stderr).toBe(coreExit);
            Object.assign(
              context.steps.scheduled_core_lint.outputs,
              readWorkflowOutputs(stepOutput),
            );
            failed = coreExit !== 0;
          } else {
            expect(result.status, result.stderr).toBe(0);
            if (step.id === "prepare_scheduled_sdk") {
              context.steps.prepare_scheduled_sdk.outcome = "success";
            }
          }
        }
      }
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
        "core",
        ...(coreExit === 124 || coreExit >= 128
          ? []
          : [
              "restore-main",
              ...(restoreExit !== 0
                ? []
                : [
                    ...(stripe === 1 && !hit ? ["prepare"] : []),
                    ...(stripe === 1 && !failed ? ["save-main"] : []),
                    "extensions",
                  ]),
            ]),
      ]);
    },
  );

  it.each(
    ["restore-main", "save-main", "publish-run", "restore-run"].flatMap((mode) =>
      ["restore", "off"].map((cacheMode) => ({ mode, cacheMode })),
    ),
  )(
    "computes the $mode SDK identity only when needed with cache $cacheMode",
    ({ mode, cacheMode }) => {
      const action = readWorkflow(".github/actions/sdk-declarations/action.yml");
      const root = tempDirs.make("sdk-action-identity-");
      const bin = path.join(root, "bin");
      mkdirSync(bin);
      mkdirSync(path.join(root, "scripts"));
      writeFileSync(path.join(root, "scripts/ci-sdk-declarations.mts"), "");
      const calls = path.join(root, "node.calls");
      writeExecutable(path.join(bin, "node"), [
        "#!/bin/sh",
        'printf "%s\\n" "$*" >> "$SDK_NODE_CALLS"',
        'printf "cache-key=fixture-sdk\\n" >> "$GITHUB_OUTPUT"',
      ]);
      const steps = {
        identity: { outputs: {} },
        pack: { outputs: {} },
        "main-pack": { outputs: {} },
        restore: { outputs: {} },
      };
      const run = (id: keyof typeof steps) => {
        const step = action.runs.steps.find((candidate: WorkflowStep) => candidate.id === id);
        const output = path.join(root, `${id}.outputs`);
        const result = runWorkflowShellScript(step.run, {
          cwd: root,
          env: {
            ...process.env,
            PATH: bin + path.delimiter + process.env.PATH,
            ...Object.fromEntries(
              Object.entries(step.env ?? {}).map(([name, value]) => [
                name,
                String(evaluateWorkflow(value, { inputs: { mode, "cache-mode": cacheMode } })),
              ]),
            ),
            SDK_NODE_CALLS: calls,
            GITHUB_OUTPUT: output,
          },
        });
        expect(result.status, result.stderr).toBe(0);
        steps[id].outputs = readWorkflowOutputs(output);
      };
      run("identity");
      expect(steps.identity.outputs).toMatchObject({ enabled: "true" });
      if (mode === "restore-main" && cacheMode === "off") {
        expect(existsSync(calls)).toBe(false);
        expect(evaluateWorkflow(action.outputs["cache-key"].value, { steps })).toBeFalsy();
        return;
      }
      if (mode !== "restore-main") {
        expect(existsSync(calls)).toBe(false);
        run(mode === "publish-run" ? "pack" : mode === "save-main" ? "main-pack" : "restore");
      }
      expect(readFileSync(calls, "utf8").trim()).toBe(
        `scripts/ci-sdk-declarations.mts ${mode === "restore-main" ? "key" : mode === "restore-run" ? "restore --required" : "pack"}`,
      );
      expect(evaluateWorkflow(action.outputs["cache-key"].value, { steps })).toBe("fixture-sdk");
      if (mode === "save-main") {
        const save = action.runs.steps.find((step: WorkflowStep) =>
          step.uses?.startsWith("actions/cache/save@"),
        );
        expect(evaluateWorkflow(save.with.key, { steps })).toBe("fixture-sdk");
      }
    },
  );

  it.each([
    ["1", 1, true],
    ["1", 2, false],
    ["", 1, false],
  ] as const)(
    "admits SDK transfers only from attempt %s into attempt %s",
    (attempt, current, expected) => {
      const action = readWorkflow(".github/actions/sdk-declarations/action.yml");
      for (const name of [
        "Download current-run SDK declarations",
        "Admit current-run SDK declarations",
      ]) {
        const step = requiredWorkflowStep(action.runs.steps, name);
        expect(
          evaluateWorkflowCondition(step.if, {
            repository: "openclaw/openclaw",
            eventName: "workflow_dispatch",
            runAttempt: current,
            inputs: { mode: "restore-run", "artifact-attempt": attempt },
            steps: { identity: { outputs: { enabled: "true" } } },
          }),
          name,
        ).toBe(expected);
      }
    },
  );

  it("binds both SDK lint consumers to the producer's run attempt", () => {
    const workflow = readCiWorkflow();
    expect(workflow.jobs["check-extension-package-boundary"].outputs.artifact_attempt).toBe(
      "${{ github.run_attempt }}",
    );
    for (const job of ["check-lint-hosted-core-shard", "check-lint-hosted-extension-shard"]) {
      const restore = workflow.jobs[job].steps.find(
        (step: WorkflowStep) => step.with?.mode === "restore-run",
      );
      expect(restore.with["artifact-attempt"]).toBe(
        "${{ needs.check-extension-package-boundary.outputs.artifact_attempt }}",
      );
    }
  });

  it("moves the existing boundary row into the SDK producer without widening the PR job graph", () => {
    const common = {
      bundledPlanner: true,
      checkFamilyScope: true,
      eventName: "pull_request" as const,
      runnerProfile: "hybrid" as const,
      changedPaths: ["src/gateway/server.ts"],
    };
    const previous = runCiManifestFixture(common);
    const shared = runCiManifestFixture({
      ...common,
      targetFiles: ["scripts/ci-sdk-declarations.mts"],
    });
    for (const result of [previous, shared]) {
      expect(result.status, result.output).toBe(0);
    }
    expect(previous.outputs.shared_sdk_declarations).toBe("false");
    expect(shared.outputs.shared_sdk_declarations).toBe("true");
    const previousRows = JSON.parse(previous.outputs.check_additional_matrix!).include;
    const sharedRows = JSON.parse(shared.outputs.check_additional_matrix!).include;
    expect(previousRows).toContainEqual({
      check_name: "check-additional-extension-package-boundary",
      group: "extension-package-boundary",
      runner: "blacksmith-16vcpu-ubuntu-2404",
      runner_label: "blacksmith-4vcpu-ubuntu-2404",
    });
    expect(sharedRows).toEqual(
      previousRows.filter((row: { group: string }) => row.group !== "extension-package-boundary"),
    );
    expect(sharedRows).toHaveLength(previousRows.length - 1);
    const workflow = readCiWorkflow();
    const producer = workflow.jobs["check-extension-package-boundary"];
    for (const [sharing, name] of [
      ["true", "check-additional-extension-package-boundary"],
      ["false", "shared-sdk-declarations"],
    ] as const) {
      expect(
        evaluateWorkflow(producer.name, {
          preflightOutputs: { shared_sdk_declarations: sharing },
        }),
      ).toBe(name);
    }
    const fork = {
      ...common,
      runnerProfile: "github" as const,
      scopeEnv: {
        OPENCLAW_CI_HEAD_REPOSITORY: "contributor/openclaw",
        OPENCLAW_CI_AUTHOR_ASSOCIATION: "NONE",
      },
    };
    const forkPrevious = runCiManifestFixture(fork);
    const forkShared = runCiManifestFixture({
      ...fork,
      targetFiles: ["scripts/ci-sdk-declarations.mts"],
    });
    for (const result of [forkPrevious, forkShared]) {
      expect(result.status, result.output).toBe(0);
    }
    expect(forkPrevious.outputs.shared_sdk_declarations).toBe("false");
    expect(forkShared.outputs.shared_sdk_declarations).toBe("true");
    const forkOldPlanner = runCiManifestFixture({
      ...fork,
      targetFiles: ["scripts/ci-sdk-declarations.mts"],
      checkPlanSource: "export {};\n",
    });
    expect(forkOldPlanner.status, forkOldPlanner.output).toBe(0);
    expect(forkOldPlanner.outputs.shared_sdk_declarations).toBe("false");
    expect(forkOldPlanner.outputs.check_additional_matrix).toBe(
      forkPrevious.outputs.check_additional_matrix,
    );
    const forkRows = JSON.parse(forkPrevious.outputs.check_additional_matrix!).include;
    expect(JSON.parse(forkShared.outputs.check_additional_matrix!).include).toEqual(
      forkRows.filter((row: { group: string }) => row.group !== "extension-package-boundary"),
    );
    for (const authorAssociation of ["OWNER", "NONE"]) {
      for (const runAttempt of [1, 2]) {
        expect(
          evaluateWorkflow(producer["runs-on"], {
            headRepository: "openclaw/openclaw",
            authorAssociation,
            runnerBackend: "hybrid",
            runAttempt,
          }),
        ).toBe(runAttempt === 1 ? "blacksmith-4vcpu-ubuntu-2404" : "ubuntu-24.04");
      }
    }
    for (const [profile, timeout] of [
      ["hybrid", 30],
      ["github", 40],
    ] as const) {
      expect(
        evaluateWorkflow(producer["timeout-minutes"], {
          preflightOutputs: { runner_profile: profile },
        }),
      ).toBe(timeout);
    }
    expect(producer.needs).toEqual(["preflight"]);
    expect(workflow.jobs["check-additional-shard"].needs).toEqual(["preflight"]);
    expect(workflow.jobs["check-test-types-hosted-core-shard"].needs).toEqual([
      "preflight",
      "check-plan",
    ]);
    expect(workflow.jobs["check-lint-hosted-extension-shard"].needs).toEqual([
      "preflight",
      "check-plan",
      "check-extension-package-boundary",
    ]);
    const coreLint = workflow.jobs["check-lint-hosted-core-shard"];
    expect(coreLint.needs).toEqual(["preflight", "check-plan", "check-extension-package-boundary"]);
    const sdkRestores = (steps: WorkflowStep[]) =>
      steps.filter(
        (step) =>
          step.uses === "./.ci-harness/.github/actions/sdk-declarations" &&
          String(step.with?.mode).startsWith("restore"),
      );
    const coreRestores = sdkRestores(coreLint.steps);
    for (const [sharing, needsSdk, selection, modes] of [
      ["true", true, "", ["restore-run"]],
      ["true", true, "{}", ["restore-run"]],
      ["true", false, "{}", []],
      ["true", undefined, "", ["restore-main"]],
      ["true", undefined, "{}", []],
      ["false", true, "", ["restore-main"]],
      ["false", true, "{}", ["restore-main"]],
      ["false", false, "{}", []],
      ["false", undefined, "", ["restore-main"]],
      ["false", undefined, "{}", ["restore-main"]],
    ] as const) {
      const selected = coreRestores.filter((step: WorkflowStep) =>
        evaluateWorkflowCondition(expectDefined(step.if, "SDK restore condition"), {
          ...planningContext("pull_request"),
          matrix: { requires_sdk_declarations: needsSdk, lint_selection_json: selection },
          preflightOutputs: {
            shared_sdk_declarations: sharing,
            runner_profile: "github",
            cache_mode: "read",
          },
        }),
      );
      expect(selected.map((step: WorkflowStep) => step.with?.mode)).toEqual(modes);
      expect(selected.some((step: WorkflowStep) => step["continue-on-error"] === true)).toBe(false);
    }
    const steps = producer.steps as WorkflowStep[];
    expect(
      requiredWorkflowStep(steps, "Check selected package boundaries")?.env?.OPENCLAW_CI_SHARED_SDK,
    ).toBe("1");
    expect(requiredWorkflowStep(steps, "Check package boundary canary")?.if).toBe(
      "${{ !cancelled() && steps.prepare_sdk.outcome == 'success' }}",
    );
    expect(steps.at(-1)?.with?.mode).toBe("publish-run");
    expect(workflow.jobs["ci-gate"].needs).toContain("check-extension-package-boundary");
    const restoreSteps = sdkRestores(workflow.jobs["check-lint-hosted-extension-shard"].steps);
    for (const enabled of ["true", "false"]) {
      const selected = restoreSteps.filter((step: WorkflowStep) =>
        evaluateWorkflowCondition(expectDefined(step.if, "SDK restore condition"), {
          ...planningContext("pull_request"),
          preflightOutputs: { shared_sdk_declarations: enabled },
        }),
      );
      expect(selected.map((step: WorkflowStep) => step.with?.mode)).toEqual([
        enabled === "true" ? "restore-run" : "restore-main",
      ]);
    }
    for (const eventName of ["schedule", "workflow_dispatch"] as const) {
      const full = runCiManifestFixture({
        ...common,
        eventName,
        targetFiles: ["scripts/ci-sdk-declarations.mts"],
      });
      expect(full.status, full.output).toBe(0);
      expect(full.outputs.shared_sdk_declarations).toBe("false");
      expect(JSON.parse(full.outputs.check_additional_matrix!).include).toContainEqual(
        expect.objectContaining({
          group: "extension-package-boundary",
          runner:
            eventName === "workflow_dispatch"
              ? "blacksmith-32vcpu-ubuntu-2404"
              : "blacksmith-16vcpu-ubuntu-2404",
        }),
      );
    }
  });

  it("preserves extension boundary artifact cache ownership", () => {
    const workflow = readCiWorkflow();
    const warmer = parse(readFileSync(".github/workflows/vitest-cache-warm.yml", "utf8"));
    const additionalJob = workflow.jobs["check-additional-shard"];
    const checkShardJob = workflow.jobs["check-shard"];
    const hostedCoreJob = workflow.jobs["check-lint-hosted-core-shard"];

    expect(readFrozenAdditionalCheckRows()).toContainEqual({
      check_name: "check-additional-extension-package-boundary",
      group: "extension-package-boundary",
      runner: "blacksmith-32vcpu-ubuntu-2404",
      runner_label: "blacksmith-8vcpu-ubuntu-2404",
    });
    const runStep = requiredWorkflowStep(additionalJob.steps, "Run additional check shard");
    expect(runStep.env.OPENCLAW_EXTENSION_BOUNDARY_CONCURRENCY).toBe(16);

    const boundaryCache = requiredWorkflowStep(
      additionalJob.steps,
      "Cache extension package boundary artifacts",
    );
    const hostedLintCache = requiredWorkflowStep(
      checkShardJob.steps,
      "Cache extension package boundary artifacts for hosted lint",
    );
    const hostedCoreCache = requiredWorkflowStep(
      hostedCoreJob.steps,
      "Cache extension package boundary artifacts for hosted core lint",
    );
    expect(hostedLintCache.if).toBe(
      "needs.preflight.outputs.cache_mode != 'off' && matrix.task == 'lint' && steps.extension-boundary-inputs.outputs.enabled == 'true' && (needs.preflight.outputs.runner_profile == 'github' || needs.preflight.outputs.runner_profile == 'hybrid')",
    );
    expect(boundaryCache.if).toBe(
      "needs.preflight.outputs.cache_mode != 'off' && matrix.group == 'extension-package-boundary' && steps.extension-boundary-inputs.outputs.enabled == 'true'",
    );
    for (const cache of [hostedLintCache, hostedCoreCache]) {
      expect(cache.uses).toBe("./.ci-harness/.github/actions/sdk-declarations");
      expect(cache.with).toEqual({
        mode: "restore-main",
        "cache-mode": "${{ needs.preflight.outputs.cache_mode }}",
      });
    }
    expect(boundaryCache.with.key).toBe(
      "${{ runner.os }}-${{ runner.arch }}-${{ runner.environment }}-extension-package-boundary-compiled-v1-${{ steps.extension-boundary-inputs.outputs.fingerprint }}",
    );
    expect(boundaryCache.with["restore-keys"].trim().split("\n")).toEqual([
      "${{ runner.os }}-${{ runner.arch }}-${{ runner.environment }}-extension-package-boundary-compiled-v1-",
      "${{ runner.os }}-extension-package-boundary-v4-",
    ]);
    expect(boundaryCache.with.path.trim().split("\n")).toEqual([
      "packages/plugin-sdk/dist",
      ".artifacts/extension-package-boundary/plugins",
      ".artifacts/extension-package-boundary/*.json",
      ".artifacts/extension-package-boundary/compile",
    ]);
    const fingerprintSteps = [additionalJob, checkShardJob].map((job) =>
      requiredWorkflowStep(job.steps, "Compute extension boundary input fingerprint"),
    );
    for (const step of fingerprintSteps) {
      expect(step.id).toBe("extension-boundary-inputs");
      expect(step.run).toContain('fingerprint="$(git rev-parse HEAD)"');
      expect(step.run).toContain('echo "enabled=false" >> "$GITHUB_OUTPUT"');
    }
    expect(fingerprintSteps[0]?.run).toBe(fingerprintSteps[1]?.run);
    expect(
      hostedCoreJob.steps.some(
        (step: WorkflowStep) => step.name === "Compute extension boundary input fingerprint",
      ),
    ).toBe(false);
    expect(hostedCoreJob.steps.indexOf(hostedCoreCache)).toBeLessThan(
      hostedCoreJob.steps.findIndex(
        (step: WorkflowStep) => step.name === "Run hosted core lint stripe",
      ),
    );
    expect(
      hostedCoreJob.steps
        .filter((step: WorkflowStep) => step.with?.mode === "save-main")
        .map((step: WorkflowStep) => step.name),
    ).toEqual(["Publish scheduled SDK before extension lint", "Save hosted SDK boundary cache"]);
    const warmerBoundaryRestore = requiredWorkflowStep(
      warmer.jobs.warm.steps,
      "Restore native SDK boundary cache",
    );
    const warmerBoundarySave = requiredWorkflowStep(
      warmer.jobs.warm.steps,
      "Save native SDK boundary cache",
    );
    expect(warmerBoundaryRestore.uses).toBe("./.github/actions/sdk-declarations");
    expect(warmerBoundaryRestore.with).toEqual({
      mode: "restore-main",
      "cache-mode": "${{ steps.setup-node-env.outputs.cache-mode }}",
    });
    expect(warmerBoundarySave.uses).toBe(warmerBoundaryRestore.uses);
    expect(warmerBoundarySave.with).toEqual({
      mode: "save-main",
      "candidate-trust": "main",
      "cache-mode": "${{ steps.setup-node-env.outputs.cache-mode }}",
      "cache-write-allowed": "${{ steps.setup-node-env.outputs.cache-mode == 'read-write' }}",
      "cache-hit": "${{ steps.extension-package-boundary-cache.outputs.cache-hit }}",
    });
    const sdkSave = requiredWorkflowStep(hostedCoreJob.steps, "Save hosted SDK boundary cache");
    const extensionJob = readCiWorkflow().jobs["check-lint-hosted-extension-shard"];
    expect(extensionJob.steps.find((step: WorkflowStep) => step.name === sdkSave.name)).toEqual(
      sdkSave,
    );
    expect(sdkSave.uses).toBe("./.ci-harness/.github/actions/sdk-declarations");
    expect(sdkSave.with).toMatchObject({
      mode: "save-main",
      "cache-mode": "${{ needs.preflight.outputs.cache_mode }}",
      "candidate-trust": "${{ needs.preflight.outputs.candidate_trust }}",
      "cache-write-allowed": "${{ needs.preflight.outputs.cache_write_allowed }}",
      "frozen-target": "${{ needs.preflight.outputs.frozen_target }}",
      "compatibility-target": "${{ needs.preflight.outputs.compatibility_target }}",
      "release-gate": "${{ inputs.release_gate }}",
    });
    for (const job of [hostedCoreJob, extensionJob]) {
      const saveIndex = job.steps.findIndex((step: WorkflowStep) => step.name === sdkSave.name);
      const lintIndex = job.steps.findIndex((step: WorkflowStep) =>
        step.name?.startsWith("Run hosted"),
      );
      expect(saveIndex).toBeGreaterThan(lintIndex);
    }
    const sdkContext: Parameters<typeof evaluateWorkflowExpression>[1] = {
      ...planningContext("schedule"),
      ref: "refs/heads/main",
      runnerEnvironment: "github-hosted",
      matrix: { stripe: 1 },
      preflightOutputs: {
        candidate_trust: "main",
        cache_write_allowed: "true",
        cache_mode: "restore",
        frozen_target: "false",
        compatibility_target: "false",
      },
      steps: {
        "extension-boundary-inputs": { outputs: { enabled: "true", fingerprint: "a".repeat(40) } },
        "sdk-boundary-cache": { outputs: { "cache-hit": "false" } },
      },
    };
    const publishesSdk = (context: Parameters<typeof evaluateWorkflowExpression>[1]) =>
      evaluateSdkCachePublication(sdkSave, context);
    expect(publishesSdk(sdkContext)).toBe(true);
    for (const rejected of [
      { matrix: { stripe: 2 } },
      { matrix: { stripe: 1, lint_selection_json: "{}" } },
      { runnerEnvironment: "self-hosted" as const },
      { failed: true },
      { cancelled: true },
      { repository: "contributor/openclaw" },
      { ref: "refs/heads/feature" },
      { releaseGate: true },
      { preflightOutputs: { ...sdkContext.preflightOutputs, frozen_target: "true" } },
      { preflightOutputs: { ...sdkContext.preflightOutputs, compatibility_target: "true" } },
      { preflightOutputs: { ...sdkContext.preflightOutputs, cache_mode: "off" } },
      { preflightOutputs: { ...sdkContext.preflightOutputs, cache_write_allowed: "false" } },
      {
        steps: {
          ...sdkContext.steps,
          "extension-boundary-inputs": {
            outputs: { enabled: "false", fingerprint: "a".repeat(40) },
          },
        },
      },
      {
        steps: { ...sdkContext.steps, "sdk-boundary-cache": { outputs: { "cache-hit": "true" } } },
      },
    ]) {
      expect(publishesSdk({ ...sdkContext, ...rejected })).toBe(false);
    }
    const compiledSave = requiredWorkflowStep(
      additionalJob.steps,
      "Save compiled extension package boundary artifacts",
    );
    expect(compiledSave.uses).toBe(CACHE_SAVE_V5);
    expect(compiledSave.with.path).toBe(boundaryCache.with.path);
    expect(compiledSave.with.key).toBe(
      "${{ steps.extension-package-boundary-cache.outputs.cache-primary-key }}",
    );
    expect(additionalJob.steps.indexOf(compiledSave)).toBeGreaterThan(
      additionalJob.steps.indexOf(runStep),
    );
    const writer: Parameters<typeof evaluateWorkflowExpression>[1] = {
      ...planningContext("schedule"),
      ref: "refs/heads/main",
      matrix: { group: "extension-package-boundary" },
      preflightOutputs: {
        candidate_trust: "main",
        cache_write_allowed: "true",
        cache_mode: "restore",
        frozen_target: "false",
        compatibility_target: "false",
      },
      steps: {
        "extension-boundary-inputs": { outputs: { enabled: "true" } },
        "extension-package-boundary-cache": { outputs: { "cache-hit": "false" } },
      },
    };
    for (const eventName of ["push", "schedule", "workflow_dispatch"] as const) {
      expect(evaluateWorkflowExpression(compiledSave.if, { ...writer, eventName })).toBe(true);
    }
    for (const rejected of [
      { eventName: "pull_request" as const },
      { failed: true },
      { cancelled: true },
      { repository: "contributor/openclaw" },
      { ref: "refs/heads/feature" },
      { releaseGate: true },
      { matrix: { group: "boundaries" } },
      ...Object.entries({
        candidate_trust: "same-repository-pr",
        cache_write_allowed: "false",
        cache_mode: "off",
        frozen_target: "true",
        compatibility_target: "true",
      }).map(([name, value]) => ({
        preflightOutputs: { ...writer.preflightOutputs, [name]: value },
      })),
      {
        steps: { ...writer.steps, "extension-boundary-inputs": { outputs: { enabled: "false" } } },
      },
      {
        steps: {
          ...writer.steps,
          "extension-package-boundary-cache": { outputs: { "cache-hit": "true" } },
        },
      },
    ]) {
      expect(evaluateWorkflowExpression(compiledSave.if, { ...writer, ...rejected })).toBe(false);
    }
  });

  it("selects every supplemental boundary check exactly once across the CI matrix", () => {
    const job = readCiWorkflow().jobs["check-additional-shard"];
    const step = requiredWorkflowStep(job.steps, "Run additional check shard");
    const selector = String(step?.env?.OPENCLAW_ADDITIONAL_BOUNDARY_SHARD ?? "");
    const rows = readFrozenAdditionalCheckRows();
    const selected = rows
      .filter((row) => row.group === "boundaries")
      .flatMap(() => selectChecksForShard(BOUNDARY_CHECKS, selector));
    expect(selected.toSorted((left, right) => left.label.localeCompare(right.label))).toEqual(
      BOUNDARY_CHECKS.toSorted((left, right) => left.label.localeCompare(right.label)),
    );
  });

  it("groups current source checks and allocates SDK reports only for dispatch", () => {
    const workflow = readCiWorkflow();
    const additionalJob = workflow.jobs["check-additional-shard"];
    const frozenGroups = [
      "boundaries",
      "prompt-snapshots",
      "export-name-collisions",
      "session-accessor-boundary",
      "sqlite-session-schema-baseline",
      "plugin-sdk-api-diff",
      "extension-package-boundary",
      "runtime-topology-architecture",
    ];
    for (const [eventName, frozen] of [
      ["push", false],
      ["pull_request", false],
      ["workflow_dispatch", false],
      ["workflow_dispatch", true],
    ] as const) {
      const manifest = runBundledManifest({
        eventName,
        historicalCompatibility: frozen,
        changedPaths: [],
        scopeEnv: {
          OPENCLAW_CI_CHECKOUT_REVISION: "a".repeat(40),
          OPENCLAW_CI_WORKFLOW_REVISION: (frozen ? "b" : "a").repeat(40),
        },
      });
      const rows = readJsonOutput(manifest.outputs, "check_additional_matrix").include;
      const expectedGroups = frozen
        ? frozenGroups
        : [
            "boundaries",
            "prompt-snapshots",
            "source-contracts",
            ...(eventName === "workflow_dispatch" ? ["plugin-sdk-api-diff"] : []),
            "extension-package-boundary",
            ...(eventName === "pull_request" ? [] : ["runtime-topology-architecture"]),
          ];
      expect(rows.map((row: { group: string }) => row.group)).toEqual(expectedGroups);
      expect(manifest.outputs.split_pr_guards).toBe(String(eventName === "pull_request"));
      const architectureGuards = [
        ...rows,
        ...readJsonOutput(manifest.outputs, "check_matrix").include,
      ].filter((row: { check_name: string }) => row.check_name === "check-guards-architecture");
      expect(architectureGuards).toHaveLength(eventName === "pull_request" ? 1 : 0);
      expect(manifest.outputs.run_check_additional).toBe("true");
      const specialRows: Record<string, readonly [string, number, number]> = {
        "source-contracts": ["check-source-contracts", 4, 2],
        "plugin-sdk-api-diff": ["report-plugin-sdk-api-diff", 32, 8],
        "extension-package-boundary": [
          "check-additional-extension-package-boundary",
          frozen ? 32 : 16,
          frozen ? 8 : 4,
        ],
      };
      for (const row of rows) {
        const expected = specialRows[row.group];
        if (expected) {
          const [check_name, logical, physical] = expected;
          expect(row).toEqual({
            check_name,
            group: row.group,
            runner: `blacksmith-${logical}vcpu-ubuntu-2404`,
            runner_label: `blacksmith-${physical}vcpu-ubuntu-2404`,
          });
        }
      }
    }
    for (const selection of [{ runNode: false }, { nodeFastOnly: true }]) {
      const manifest = runBundledManifest({
        eventName: "pull_request",
        changedPaths: [],
        ...selection,
      });
      expect(manifest.outputs.run_check_additional).toBe(String(selection.runNode !== false));
      const rows = readJsonOutput(manifest.outputs, "check_additional_matrix").include;
      if (selection.runNode === false) {
        expect(rows).toEqual([]);
      } else {
        expect(rows).toContainEqual(expect.objectContaining({ group: "boundaries" }));
      }
    }

    expect(workflow.jobs.preflight.outputs.diff_head_revision).toBe(
      "${{ steps.diff_base.outputs.head_sha }}",
    );
    const ensureHeadStep = requiredWorkflowStep(
      additionalJob.steps,
      "Ensure Plugin SDK API diff head commit",
    );
    expect(ensureHeadStep.with["base-sha"]).toBe(
      "${{ needs.preflight.outputs.diff_head_revision }}",
    );
    expect(ensureHeadStep.with["fetch-ref"]).toContain("refs/pull/{0}/merge");

    for (const revision of ["base", "head"]) {
      const ensureRevisionStep = additionalJob.steps.find(
        (step: WorkflowStep) =>
          step.name ===
          (revision === "base"
            ? "Ensure additional check comparison base"
            : "Ensure Plugin SDK API diff head commit"),
      );
      for (const [eventName, group, eligible] of [
        ["pull_request", "plugin-sdk-api-diff", false],
        ["pull_request", "extension-package-boundary", revision === "base"],
        ["push", "plugin-sdk-api-diff", false],
        ["workflow_dispatch", "plugin-sdk-api-diff", true],
        ["workflow_dispatch", "boundaries", false],
      ] as const) {
        expect(
          evaluateWorkflowCondition(ensureRevisionStep.if, {
            ...planningContext(eventName),
            matrix: { group },
          }),
          `${revision} preparation for ${eventName}/${group}`,
        ).toBe(eligible);
      }
    }

    const runStep = requiredWorkflowStep(additionalJob.steps, "Run additional check shard");
    const owner = readTrackedText("scripts/ci-additional-checks.sh");
    expect(owner).toContain('run_check "plugin-sdk:api:diff" pnpm run plugin-sdk:api:diff');
    expect(owner).toContain('--base "${SDK_DIFF_BASE}"');
    expect(owner).toContain('--head "${SDK_DIFF_HEAD}"');
    expect(runStep.env.SDK_DIFF_BASE).toBe("${{ needs.preflight.outputs.diff_base_revision }}");
    expect(runStep.env.SDK_DIFF_HEAD).toBe("${{ needs.preflight.outputs.diff_head_revision }}");
    expect(owner).not.toContain("needs.preflight.outputs.checkout_revision");
  });

  it("uses native preflight tooling unless a dispatch selects a different revision", () => {
    const workflow = readCiWorkflow();
    const steps = workflow.jobs.preflight.steps as WorkflowStep[];
    const setupPnpm = requiredWorkflowStep(steps, "Setup manifest pnpm");
    const installDependencies = requiredWorkflowStep(steps, "Install manifest dependencies");
    const buildManifest = requiredWorkflowStep(steps, "Build CI manifest");
    const checkProtocolCoverage = requiredWorkflowStep(
      workflow.jobs["security-fast"].steps,
      "Check mobile protocol event coverage",
    );
    const workflowSha = "a".repeat(40);
    const otherSha = "b".repeat(40);
    const cases = [
      ["same-revision dispatch", "workflow_dispatch", workflowSha, "", false, false],
      [
        "same-revision explicit target dispatch",
        "workflow_dispatch",
        workflowSha,
        workflowSha,
        false,
        false,
      ],
      ["same-revision release gate", "workflow_dispatch", workflowSha, workflowSha, true, false],
      ["push", "push", otherSha, "", false, false],
      ["pull request", "pull_request", otherSha, "", false, false],
      ["different-revision dispatch", "workflow_dispatch", otherSha, otherSha, false, true],
      ["different-revision release gate", "workflow_dispatch", otherSha, otherSha, true, true],
    ] as const;

    for (const [
      label,
      eventName,
      checkoutRevision,
      targetRef,
      releaseGate,
      usesCompatibilityTooling,
    ] of cases) {
      const context = {
        ...planningContext(eventName),
        releaseGate,
        steps: { checkout_ref: { outputs: { sha: checkoutRevision } } },
        preflightOutputs: { checkout_revision: checkoutRevision },
        targetRef,
        workflowSha,
      };
      const evaluateStep = (step: WorkflowStep) =>
        evaluateWorkflowCondition(expectDefined(step.if, "compatibility setup condition"), context);
      expect([evaluateStep(setupPnpm), evaluateStep(installDependencies)], label).toEqual([
        usesCompatibilityTooling,
        usesCompatibilityTooling,
      ]);
      const invocationOptions = (step: WorkflowStep) => ({
        checkoutRevision: String(
          evaluateWorkflowExpression(step.env?.OPENCLAW_CI_CHECKOUT_REVISION, context),
        ),
        eventName,
        workflowRevision: String(
          evaluateWorkflowExpression(step.env?.OPENCLAW_CI_WORKFLOW_REVISION, context),
        ),
      });
      expect(
        runPreflightNodeInvocation(
          expectDefined(buildManifest.run, "manifest script"),
          invocationOptions(buildManifest),
        ),
        label,
      ).toEqual(
        usesCompatibilityTooling
          ? ["--import", "tsx", ".ci-harness/scripts/ci-build-manifest.mjs"]
          : [".ci-harness/scripts/ci-build-manifest.mjs"],
      );
      expect(
        runPreflightNodeInvocation(
          expectDefined(checkProtocolCoverage.run, "protocol coverage script"),
          invocationOptions(checkProtocolCoverage),
        ),
        label,
      ).toEqual([
        usesCompatibilityTooling
          ? "scripts/check-protocol-event-coverage.mjs"
          : "scripts/check-protocol-event-coverage.mts",
      ]);
    }
  });

  it("classifies cache write authority from proven candidate identity", () => {
    const workflowRevision = "a".repeat(40);
    const defaultRevision = "b".repeat(40);
    const arbitraryRevision = "c".repeat(40);
    const untrusted = { cache_mode: "off", cache_write_allowed: "false", trust: "untrusted" };
    const workflow = { cache_mode: "restore", cache_write_allowed: "false", trust: "workflow" };
    const main = { cache_mode: "restore", cache_write_allowed: "true", trust: "main" };
    const release = { ...main, trust: "release" };
    const pullRequest = { ...workflow, trust: "pull-request" };
    const dispatch = { eventName: "workflow_dispatch", workflowRevision } as const;
    const selected = {
      ...dispatch,
      checkoutRevision: arbitraryRevision,
      targetRef: arbitraryRevision,
    };
    const current = { ...dispatch, checkoutRevision: workflowRevision };
    const primary = { workflowRevision, checkoutRevision: defaultRevision };
    const cases = [
      { expected: untrusted, options: selected },
      { expected: workflow, options: current },
      { expected: workflow, options: { ...current, defaultRevision, targetRef: workflowRevision } },
      {
        expected: untrusted,
        options: { ...current, defaultRevision, targetRef: "release-candidate" },
      },
      {
        expected: main,
        options: { ...dispatch, ...primary, defaultRevision, targetRef: defaultRevision },
      },
      { expected: release, options: { ...selected, targetContextTarget: true } },
      { expected: pullRequest, options: { ...selected, releaseGate: true } },
      {
        expected: pullRequest,
        options: {
          workflowRevision,
          checkoutRevision: arbitraryRevision,
          eventName: "pull_request" as const,
        },
      },
      { expected: main, options: { ...primary, eventName: "schedule" as const } },
      { expected: main, options: { ...primary, eventName: "push" as const } },
    ];

    for (const testCase of cases) {
      const ref = "refs/heads/main";
      const result = runCandidateTrustClassification({ ...testCase.options, ref });
      expect(result.status, result.output).toBe(0);
      expect(result.outputs).toMatchObject(testCase.expected);
      const writer = requiredWorkflowStep(
        readCiWorkflow().jobs["check-additional-shard"].steps,
        "Save compiled extension package boundary artifacts",
      );
      const sdkWriter = requiredWorkflowStep(
        readCiWorkflow().jobs["check-lint-hosted-extension-shard"].steps,
        "Save hosted SDK boundary cache",
      );
      const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
        ...planningContext(testCase.options.eventName),
        releaseGate: "releaseGate" in testCase.options && testCase.options.releaseGate,
        ref,
        matrix: { group: "extension-package-boundary" },
        preflightOutputs: {
          candidate_trust: result.outputs.trust!,
          cache_mode: result.outputs.cache_mode!,
          cache_write_allowed: result.outputs.cache_write_allowed!,
          frozen_target: "false",
          compatibility_target: "false",
        },
        steps: {
          "extension-boundary-inputs": { outputs: { enabled: "true" } },
          "extension-package-boundary-cache": { outputs: { "cache-hit": "false" } },
        },
      };
      expect(evaluateWorkflowExpression(writer.if, context)).toBe(
        testCase.expected.trust === "main",
      );
      expect(
        evaluateSdkCachePublication(sdkWriter, {
          ...context,
          runnerEnvironment: "github-hosted",
          matrix: { stripe: 1 },
          steps: {
            "extension-boundary-inputs": {
              outputs: { enabled: "true", fingerprint: testCase.options.checkoutRevision },
            },
            "sdk-boundary-cache": { outputs: { "cache-hit": "false" } },
          },
        }),
      ).toBe(testCase.expected.trust === "main");
    }
  });

  it.each([
    { label: "manual run", checkoutBase: "", changedScript: true },
    { label: "target without changed checks", checkoutBase: "c".repeat(40), changedScript: false },
  ])("keeps the full npm-lock sweep for $label", ({ checkoutBase, changedScript }) => {
    const result = runCheckShardFixture({
      task: "npm-lock",
      frozenTarget: false,
      checkoutBase,
      scripts: ["deps:npm-lock:check", ...(changedScript ? ["deps:npm-lock:check:changed"] : [])],
    });
    expect(result.status, result.output).toBe(0);
    expect(result.calls).toEqual(["deps:npm-lock:check"]);
  });

  it.each([false, true])(
    "preserves absent npm-lock capability handling (historical=%s)",
    (historical) => {
      const result = runCheckShardFixture({
        task: "npm-lock",
        frozenTarget: historical,
        scripts: [],
      });
      expect(result.status, result.output).toBe(historical ? 0 : 1);
      expect(result.calls).toEqual([]);
      expect(result.output).toContain(
        historical
          ? "[skip] historical target predates the transient npm lock contract"
          : "Current CI targets must provide the deps:npm-lock:check package script.",
      );
    },
  );

  it.each(
    [false, true].flatMap((earlyGuards) =>
      [
        { selected: false, kysely: false, failure: "" },
        { selected: true, kysely: false, failure: "" },
        { selected: true, kysely: true, failure: "" },
        { selected: true, kysely: true, failure: "check:import-cycles" },
        { selected: true, kysely: true, failure: "check:madge-import-cycles" },
        { selected: true, kysely: true, failure: "lint:kysely" },
      ].map(({ selected, kysely, failure }) => ({ selected, kysely, failure, earlyGuards })),
    ),
  )(
    "keeps cycle and Kysely checks blocking in the existing guard row ($earlyGuards, $selected, $kysely, $failure)",
    ({ earlyGuards, selected, kysely, failure }) => {
      const result = runCheckShardFixture({
        frozenTarget: false,
        earlyGuards,
        madgeImportCycles: selected,
        kyselyGuardrails: kysely,
        failPackageScript: failure,
        scripts: [
          "check:doctor-deprecation-registry",
          "check:browser-inspect-script:swift",
          "check:temp-path-guardrails",
          "check:coercion-helpers",
        ],
      });
      expect(result.status, result.output).toBe(failure ? 1 : 0);
      expect(result.calls.filter((call) => call.includes("import-cycles"))).toEqual(
        selected ? ["check:import-cycles", "check:madge-import-cycles"] : ["check:import-cycles"],
      );
      expect(result.calls.includes("lint:kysely")).toBe(kysely);
      for (const deferred of [
        "check:architecture",
        "check:deprecated-api-usage",
        "check:wrapper-shadowing",
        "check:deprecated-jsdoc",
        "db:kysely:check",
        "check:database-first-legacy-stores",
      ]) {
        expect(result.calls).not.toContain(deferred);
      }
    },
  );

  it.each([false, true])(
    "keeps ordinary guards when source scans run in parallel (early=%s)",
    (earlyGuards) => {
      const result = runCheckShardFixture({
        frozenTarget: false,
        earlyGuards,
        splitPrGuards: true,
        madgeImportCycles: true,
        kyselyGuardrails: true,
        scripts: [
          "check:doctor-deprecation-registry",
          "check:browser-inspect-script:swift",
          "check:temp-path-guardrails",
          "check:coercion-helpers",
        ],
      });
      expect(result.status, result.output).toBe(0);
      expect(result.calls).toContain("tool-display:check");
      expect(result.calls).toContain("check:temp-path-guardrails");
      expect(result.calls).toContain("lint:auth:pairing-account-scope");
      expect(result.calls).not.toContain("check:import-cycles");
      expect(result.calls).not.toContain("check:madge-import-cycles");
      expect(result.calls).not.toContain("lint:kysely");
    },
  );

  it.each(
    [false, true].flatMap((earlyGuards) =>
      [
        { failure: "", kysely: false, calls: ["check:import-cycles", "check:madge-import-cycles"] },
        {
          failure: "",
          kysely: true,
          calls: ["check:import-cycles", "check:madge-import-cycles", "lint:kysely"],
        },
        {
          failure: "check:import-cycles",
          kysely: true,
          calls: ["check:import-cycles", "check:madge-import-cycles", "lint:kysely"],
        },
        {
          failure: "check:madge-import-cycles",
          kysely: true,
          calls: ["check:import-cycles", "check:madge-import-cycles", "lint:kysely"],
        },
        {
          failure: "lint:kysely",
          kysely: true,
          calls: ["check:import-cycles", "check:madge-import-cycles", "lint:kysely"],
        },
      ].map(({ failure, kysely, calls }) => ({ failure, kysely, calls, earlyGuards })),
    ),
  )(
    "runs selected architecture guards with blocking failures ($earlyGuards, $kysely, $failure)",
    ({ earlyGuards, kysely, failure, calls }) => {
      const result = runCheckShardFixture({
        frozenTarget: false,
        task: "guards-architecture",
        earlyGuards,
        splitPrGuards: true,
        madgeImportCycles: true,
        kyselyGuardrails: kysely,
        failPackageScript: failure,
        scripts: [],
      });
      expect(result.status, result.output).toBe(failure ? 1 : 0);
      expect(result.calls).toEqual(calls);
    },
  );

  it("runs temp path guardrails in the hosted guard shard", () => {
    const requiredScripts = [
      "check:doctor-deprecation-registry",
      "check:browser-inspect-script:swift",
      "check:coercion-helpers",
    ];
    const current = runCheckShardFixture({
      frozenTarget: false,
      earlyGuards: true,
      scripts: [...requiredScripts, "check:temp-path-guardrails"],
    });
    expect(current.status, current.output).toBe(0);
    expect(current.calls).toEqual([
      "tool-display:check",
      "check:host-env-policy:swift",
      "check:browser-inspect-script:swift",
      "check:temp-path-guardrails",
      "dup:check",
      "check:coercion-helpers",
      "deps:patches:check",
      "check:database-first-legacy-stores --base ",
      "lint:webhook:no-low-level-body-read",
      "lint:auth:no-pairing-store-group",
      "lint:auth:pairing-account-scope",
      "check:import-cycles",
    ]);

    const frozenMissing = runCheckShardFixture({
      frozenTarget: true,
      scripts: requiredScripts,
    });
    expect(frozenMissing.status, frozenMissing.output).toBe(0);
    expect(frozenMissing.calls).not.toContain("check:temp-path-guardrails");
    expect(frozenMissing.calls).toContain("dup:check:coverage");
    expect(frozenMissing.output).toContain(
      "[skip] frozen target predates the temp path guardrails",
    );

    const currentMissing = runCheckShardFixture({
      frozenTarget: false,
      earlyGuards: true,
      scripts: requiredScripts,
    });
    expect(currentMissing.status).toBe(1);
    expect(currentMissing.calls).not.toContain("check:temp-path-guardrails");
    expect(currentMissing.calls).not.toContain("dup:check");
    expect(currentMissing.output).toContain(
      "Current CI targets must provide the check:temp-path-guardrails package script.",
    );
  });

  it.each([
    {
      scripts: ["tsgo:scripts", "tsgo:test:root"],
      frozenTarget: false,
      status: 0,
      calls: ["tsgo:extensions:test", "tsgo:scripts", "tsgo:test:root"],
    },
    {
      scripts: ["tsgo:scripts"],
      frozenTarget: false,
      status: 1,
      calls: ["tsgo:extensions:test", "tsgo:scripts"],
    },
    {
      scripts: [],
      frozenTarget: false,
      status: 1,
      calls: ["tsgo:extensions:test"],
    },
    {
      scripts: [],
      frozenTarget: true,
      status: 0,
      calls: ["tsgo:extensions:test"],
    },
    {
      scripts: ["tsgo:test:root"],
      frozenTarget: true,
      status: 0,
      calls: ["tsgo:extensions:test", "tsgo:test:root"],
    },
  ])(
    "runs declared typechecks for scripts=$scripts frozen=$frozenTarget",
    ({ scripts, frozenTarget, status, calls }) => {
      const result = runCheckShardFixture({ scripts, frozenTarget, task: "test-types" });
      expect(result.status, result.output).toBe(status);
      expect(result.calls).toEqual(calls);
    },
  );

  it.each(
    (["blacksmith", "github", "hybrid"] as const).flatMap((profile) => [
      {
        profile,
        label: "test leaves",
        paths: ["src/commands/doctor-config-preflight.plugin-persistence.test.ts"],
      },
      {
        profile,
        label: "source inputs and their test consumers",
        paths: [
          "src/shared/reply-payload.types.ts",
          "src/commands/doctor-config-preflight.plugin-persistence.test.ts",
        ],
      },
    ]),
  )("retains compiler coverage for $label on $profile", ({ paths, profile }) => {
    const targeted = profile === "blacksmith";
    const compilerPaths = paths.toSorted();
    const manifest = runBundledManifest({
      changedCoreTestSupport: true,
      changedPlannerDependencies: paths,
      eventName: "pull_request",
      runnerProfile: profile,
      changedPaths: [...paths, "docs/ci.md"],
      changedPlannerSource: `
        export const createChangedNodeTestShards = () => [];
        export const createChangedExtensionFallbackShards = () => { throw new Error("Unexpected broad fallback"); };
      `,
    });
    expect(manifest.outputs.changed_core_test_paths_json).toBe(JSON.stringify(compilerPaths));
    const result = runCheckShardFixture({
      frozenTarget: false,
      task: "test-types",
      scripts: ["tsgo:scripts", "tsgo:test:root"],
      types: {
        compose: true,
        profile,
        changedPathsJson: manifest.outputs.changed_core_test_paths_json,
        boundary: true,
      },
    });
    expect(result.status, result.output).toBe(0);
    const stripes = targeted ? [] : [1, 2, 3, 4, 5];
    expect(result.rows).toEqual([
      ...stripes.map((stripe) => ({ name: `core-${stripe}`, status: 0 })),
      { name: "central", status: 0 },
      { name: "boundary", status: 0 },
    ]);
    expect(result.typeCalls.filter((call) => call.row !== "boundary")).toEqual([
      ...stripes.map((stripe) => ({
        row: `core-${stripe}`,
        localCheck: null,
        command: `node --stripe ${stripe}/5 --concurrency 2 --changed-paths-json ${JSON.stringify(compilerPaths)}`,
      })),
      ...(targeted
        ? [
            {
              row: "central",
              localCheck: null,
              command: `node --changed-paths-json ${JSON.stringify(compilerPaths)} --concurrency 2`,
            },
          ]
        : []),
      ...["tsgo:extensions:test", "tsgo:scripts", "tsgo:test:root"].map((command) => ({
        row: "central",
        localCheck: "0",
        command: `pnpm ${command}`,
      })),
    ]);
    expect(
      result.typeCalls
        .filter((call) => call.row === "boundary")
        .map((call) => call.command)
        .toSorted(),
    ).toEqual(
      BOUNDARY_CHECKS.filter((check) => check.label !== "lint:tmp:tsgo-core-boundary")
        .map((check) => [check.command, ...check.args].join(" "))
        .toSorted(),
    );
    const workflow = readCiWorkflow();
    expect(
      evaluateWorkflow(workflow.jobs["check-test-types-hosted-core-shard"].if, {
        runnerProfile: profile,
        preflightOutputs: manifest.outputs,
      }),
    ).toBe(!targeted);
  });

  it.each([
    { changedPaths: null, invalid: true },
    { changedPaths: [] },
    { changedPaths: ["docs/ci.md"] },
    {
      changedPaths: [
        "src/commands/doctor-config-preflight.plugin-persistence.test.ts",
        "src/commands/deleted-core-leaf.test.ts",
        "docs/ci.md",
      ],
      changedPlannerDependencies: [
        "src/commands/doctor-config-preflight.plugin-persistence.test.ts",
      ],
    },
    { changedPaths: ["src/commands/doctor.test.ts", "package.json"] },
    { changedPaths: ["src/commands/doctor.test.ts", "src/shared.test-support.ts"] },
    { changedPaths: ["packages/mermaid-renderer/src/render.test.ts"] },
    { changedPaths: ["src/gateway/gateway-acp-bind.live.test.ts"] },
    { changedPaths: ["src/commands/doctor.test.ts"], changedCoreTestSupport: false },
    { changedPaths: ["src/commands/doctor.test.ts"], eventName: "push" as const },
    { changedPaths: ["src/commands/doctor.test.ts"], eventName: "workflow_dispatch" as const },
    {
      changedPaths: ["src/commands/doctor.test.ts"],
      scopeEnv: { OPENCLAW_CI_CHANGED_PATHS_JSON: "invalid" },
      invalid: true,
    },
  ])("retains full type owners for ineligible manifest inputs %j", (options) => {
    const manifest = runCiManifestFixture({
      bundledPlanner: true,
      changedCoreTestSupport: true,
      eventName: "pull_request",
      runnerProfile: "hybrid",
      ...options,
    });
    if ("invalid" in options) {
      expect(manifest.status).not.toBe(0);
      expect(manifest.output).toContain(
        "Current PR CI requires complete changed paths for Node test planning",
      );
      expect(manifest.outputs.changed_core_test_paths_json).toBeUndefined();
    } else {
      expect(manifest.status, manifest.output).toBe(0);
      expect(manifest.outputs.changed_core_test_paths_json).toBe("");
      expect(
        evaluateWorkflow(readCiWorkflow().jobs["check-test-types-hosted-core-shard"].if, {
          eventName: options.eventName ?? "pull_request",
          runnerProfile: "hybrid",
          preflightOutputs: manifest.outputs,
        }),
      ).toBe(true);
    }
  });

  it("checks current type graphs without restoring cross-revision compiler state", () => {
    const workflow = readCiWorkflow();
    expect(readTrackedText("scripts/ci-check-shard.sh")).not.toContain("cache-hit");
    for (const [jobId, runName, tasks] of [
      ["check-shard", "Run check shard", ["prod-types", "test-types"]],
      ["check-test-types-hosted-core-shard", "Run hosted core test-types stripe", ["test-types"]],
    ] as const) {
      const steps = workflow.jobs[jobId].steps as WorkflowStep[];
      expect(
        steps.filter(
          (step) =>
            step.uses?.startsWith("actions/cache/") && step.with?.path === ".artifacts/tsgo-cache",
        ),
      ).toEqual([]);
      const run = expectDefined(
        steps.find((step) => step.name === runName),
        `${jobId} compiler`,
      );
      expect(run.run).not.toContain("cache-hit");
      for (const task of tasks) {
        for (const cacheMode of ["restore", "off"]) {
          for (const frozen of [false, true]) {
            expect(
              evaluateWorkflowCondition(run.if ?? "true", {
                ...planningContext("pull_request"),
                frozenTarget: frozen,
                matrix: { task, stripe: 1 },
                preflightOutputs: { cache_mode: cacheMode, central_lint_selection_json: "{}" },
                steps: { check_setup: { outputs: {}, outcome: "success" } },
              }),
            ).toBe(true);
          }
        }
      }
    }
  });

  it.each([
    ["hybrid", "pull_request", false, true, true, true, false],
    ["github", "workflow_dispatch", false, true, true, true, false],
    ["blacksmith", "push", false, true, true, false, false],
    ["blacksmith", "pull_request", false, true, true, false, true],
    ["hybrid", "pull_request", false, true, false, false, true],
    ["hybrid", "workflow_dispatch", true, false, true, false, false],
    ["hybrid", "workflow_dispatch", true, true, false, false, false],
    ["hybrid", "workflow_dispatch", true, true, true, true, false],
  ] as const)(
    "preserves type workload for %s %s frozen=%s hosted-contract=%s stripe-support=%s",
    (profile, eventName, frozenTarget, hostedContract, stripeSupport, striped, changed) => {
      const changedPathsJson = changed ? '["src/agents/example.test.ts"]' : "";
      const result = runCheckShardFixture({
        task: "test-types",
        scripts: ["tsgo:scripts", "tsgo:test:root"],
        frozenTarget,
        types: {
          compose: true,
          profile,
          eventName,
          hostedContract,
          stripeSupport,
          changedPathsJson,
        },
      });
      expect(result.status, result.output).toBe(0);
      const stripes = result.typeCalls.filter((call) => call.command.startsWith("node "));
      const packages = result.typeCalls.filter((call) => call.command.startsWith("pnpm "));
      expect(packages.map((call) => call.localCheck)).toEqual(packages.map(() => "0"));
      if (striped) {
        expect(result.rows).toHaveLength(frozenTarget ? 3 : 6);
        expect(
          result.rows.map((row) =>
            stripes
              .filter((call) => call.row === row.name)
              .map((call) => call.command.split(" ")[2]),
          ),
        ).toEqual(
          frozenTarget
            ? [["1/5", "2/5"], ["3/5", "4/5"], ["5/5"]]
            : [["1/5"], ["2/5"], ["3/5"], ["4/5"], ["5/5"], []],
        );
        for (const call of stripes) {
          const args = call.command.split(" ").slice(1);
          expect(args).toEqual(["--stripe", expect.any(String), "--concurrency", "2"]);
          expect(call.localCheck).toBeNull();
        }
        expect(result.calls).toEqual(["tsgo:extensions:test", "tsgo:scripts", "tsgo:test:root"]);
      } else if (changed) {
        expect(result.rows).toHaveLength(profile === "blacksmith" ? 1 : 6);
        expect(stripes.map((call) => call.command)).toEqual([
          `node --changed-paths-json ${changedPathsJson} --concurrency 2`,
        ]);
        expect(stripes[0]?.localCheck).toBeNull();
        expect(result.calls).toEqual(["tsgo:extensions:test", "tsgo:scripts", "tsgo:test:root"]);
      } else {
        expect(stripes).toEqual([]);
        expect(result.calls).toEqual(["check:test-types", "tsgo:scripts"]);
      }
    },
  );

  it.each([
    { failStripe: "1/5", frozenTarget: false },
    { failStripe: "5/5", frozenTarget: false },
    { failStripe: "1/5", frozenTarget: true },
    { failStripe: "5/5", frozenTarget: true },
  ])(
    "collects later checks in the failing type row ($failStripe, frozen=$frozenTarget)",
    ({ failStripe, frozenTarget }) => {
      const changedPathsJson = frozenTarget ? "" : '["src/agents/example.test.ts"]';
      const result = runCheckShardFixture({
        task: "test-types",
        scripts: ["tsgo:scripts", "tsgo:test:root"],
        frozenTarget,
        types: { compose: true, failStripe, changedPathsJson },
      });
      expect(result.status, result.output).toBe(frozenTarget && failStripe === "5/5" ? 1 : 17);
      expect(
        readCiWorkflow().jobs["check-test-types-hosted-core-shard"].strategy["fail-fast"],
      ).toBe(false);
      const failed = result.rows.filter((row) => row.status !== 0);
      expect(failed).toHaveLength(1);
      expect(result.rows.filter((row) => row.status === 0)).toHaveLength(frozenTarget ? 2 : 5);
      expect(
        result.typeCalls
          .filter((call) => call.row === failed[0]!.name && call.command.startsWith("node "))
          .map((call) => call.command),
      ).toEqual([
        `node --stripe ${failStripe} --concurrency 2${
          changedPathsJson ? ` --changed-paths-json ${changedPathsJson}` : ""
        }`,
        ...(frozenTarget && failStripe === "1/5" ? ["node --stripe 2/5 --concurrency 2"] : []),
      ]);
      expect(result.calls).toEqual(["tsgo:extensions:test", "tsgo:scripts", "tsgo:test:root"]);
    },
  );

  it("pins scheduled protocol and lockfile comparisons to the exact checkout", () => {
    const result = runDiffBaseFixture({ commitCount: 2, eventBaseSha: "", scheduled: true });
    expect(result.status, result.output).toBe(0);
    expect(result.outputs).toEqual({ sha: result.headSha, head_sha: result.headSha });
    expect(result.outputs.sha).not.toBe(result.parentSha);
    expect(result.emittedBaseIsCommit).toBe(true);
    const ci = readCiWorkflow();
    const context = {
      ...planningContext("schedule"),
      matrix: { task: "bundled-protocol" },
      preflightOutputs: {
        diff_base_revision: expectDefined(result.outputs.sha, "scheduled diff base"),
      },
    };
    expect(
      evaluateWorkflowExpression(ci.jobs["checks-fast-core"].env.CHECKOUT_BASE_SHA, context),
    ).toBe(result.headSha);
    const run = requiredWorkflowStep(
      ci.jobs["checks-fast-core"].steps,
      "Run ${{ matrix.task }} (${{ matrix.runtime }})",
    );
    expect(evaluateWorkflowExpression(run.env.PROTOCOL_SINCE_BASE_SHA, context)).toBe(
      result.headSha,
    );
    expect(
      evaluateWorkflowExpression(ci.jobs["check-shard"].env.CHECKOUT_BASE_SHA, {
        ...context,
        matrix: { task: "npm-lock" },
      }),
    ).toBe(result.headSha);
  });

  it.each(["main", "trunk/release"])(
    "resolves manual diff and cache bases from authenticated %s when anonymous Git is unavailable",
    (defaultBranch) => {
      const result = runDiffBaseFixture({
        commitCount: 2,
        eventBaseSha: "",
        defaultBranch,
        manual: true,
      });
      expect(result.status, result.output).toBe(0);
      expect(result.outputs).toEqual({
        default_sha: result.parentSha,
        sha: result.parentSha,
        head_sha: result.headSha,
      });
      expect(result.emittedBaseIsCommit).toBe(true);
    },
  );

  it.each(["ref", "comparison"] as const)(
    "rejects unavailable authenticated manual diff-base %s evidence",
    (apiError) => {
      const result = runDiffBaseFixture({
        commitCount: 2,
        eventBaseSha: "",
        manual: true,
        apiError,
      });
      expect(result.status).not.toBe(0);
      expect(result.output).toContain("HTTP 503");
      expect(result.outputs).not.toHaveProperty("sha");
    },
  );

  it("rejects ambiguous zero-before main pushes and preserves concrete bases", () => {
    const zeroSha = "0".repeat(40);
    const threeCommit = runDiffBaseFixture({ commitCount: 3, eventBaseSha: zeroSha });
    expect(threeCommit.status, threeCommit.output).toBe(1);
    expect(threeCommit.output).toContain(AMBIGUOUS_MAIN_PUSH_DIAGNOSTIC);
    expect(threeCommit.outputs).not.toHaveProperty("sha");
    expect(threeCommit.emittedBaseIsCommit).toBe(false);

    const rootCommit = runDiffBaseFixture({ commitCount: 1, eventBaseSha: zeroSha });
    expect(rootCommit.status, rootCommit.output).toBe(1);
    expect(rootCommit.output).toContain(AMBIGUOUS_MAIN_PUSH_DIAGNOSTIC);
    expect(rootCommit.outputs).not.toHaveProperty("sha");
    expect(rootCommit.emittedBaseIsCommit).toBe(false);

    const concreteBase = runDiffBaseFixture({
      commitCount: 3,
      eventBaseSha: "parent",
    });
    expect(concreteBase.status, concreteBase.output).toBe(0);
    expect(concreteBase.outputs.sha).toBe(concreteBase.eventBaseSha);
    expect(concreteBase.emittedBaseIsCommit).toBe(true);
  });

  it("uses combined finding coverage only with the exact target capability", () => {
    const scripts = ["deadcode:dependencies", "deadcode:unused-files", "deadcode:exports"];
    const combined = runCheckShardFixture({
      task: "dependencies",
      frozenTarget: false,
      scripts,
      reportCommand: "node --import ./scripts/tsx.mjs scripts/check-deadcode-exports.mts --all",
    });
    expect(combined.status, combined.output).toBe(0);
    expect(combined.calls).toEqual(["deadcode:report"]);
    const oldReport = runCheckShardFixture({
      task: "dependencies",
      frozenTarget: false,
      scripts,
      reportCommand: "pnpm deadcode:full && pnpm deadcode:exports",
    });
    expect(oldReport.status, oldReport.output).toBe(0);
    expect(oldReport.calls.toSorted()).toEqual(scripts.toSorted());
  });

  it.each([false, true])("uses all three stable deadcode checks for frozen=%s", (frozenTarget) => {
    const result = runCheckShardFixture({
      task: "dependencies",
      frozenTarget,
      releaseToolingEntry: frozenTarget,
      scripts: ["deadcode:dependencies", "deadcode:unused-files", "deadcode:exports"],
    });
    expect(result.status, result.output).toBe(0);
    expect(result.calls.toSorted()).toEqual([
      "deadcode:dependencies",
      "deadcode:exports",
      "deadcode:unused-files",
    ]);
  });

  it("preserves historical deadcode routes and rejects incomplete current targets", () => {
    const frozen = runCheckShardFixture({
      task: "dependencies",
      frozenTarget: true,
      scripts: [
        "deadcode:ci",
        "deadcode:dependencies",
        "deadcode:report:ci:ts-unused",
        "deadcode:unused-files",
      ],
    });
    expect(frozen.status, frozen.output).toBe(0);
    expect(frozen.calls.toSorted()).toEqual(["deadcode:dependencies", "deadcode:unused-files"]);

    const currentWithoutExports = runCheckShardFixture({
      task: "dependencies",
      frozenTarget: false,
      scripts: ["deadcode:dependencies", "deadcode:unused-files"],
    });
    expect(currentWithoutExports.status).toBe(1);
    expect(currentWithoutExports.calls).toEqual([]);
    expect(currentWithoutExports.output).toContain(
      "Current CI targets must provide the deadcode:exports package script.",
    );

    const legacy = runCheckShardFixture({
      task: "dependencies",
      frozenTarget: true,
      scripts: ["deadcode:ci"],
    });
    expect(legacy.status, legacy.output).toBe(0);
    expect(legacy.calls).toEqual(["deadcode:ci"]);

    const incompleteCurrent = runCheckShardFixture({
      task: "dependencies",
      frozenTarget: false,
      scripts: ["deadcode:dependencies"],
    });
    expect(incompleteCurrent.status).toBe(1);
    expect(incompleteCurrent.calls).toEqual([]);
    expect(incompleteCurrent.output).toContain(
      "Target does not provide a supported deadcode check.",
    );
  });

  it.each([
    ["node", ["src/process/terminal-pty-node.test.ts"], true],
    ["node", ["src/process/terminal-pty-node.failure.test.ts"], false],
    ["node", undefined, true],
    ["dual-all", ["src/process/terminal-pty-node.test.ts"], true],
  ] as const)(
    "provisions Bun with %s for the Node PTY shard selecting %j: %s",
    (policy, files, requiresBun) => {
      const manifest = runBundledManifest({
        bunTestRuntime: true,
        runtimeJobs: true,
        historicalCompatibility: false,
        eventName: "workflow_dispatch",
        scopeEnv: { OPENCLAW_CI_TEST_RUNTIME_POLICY: policy },
        changedPaths: ["src/process/terminal-pty-node.test.ts"],
        nodeTestShards: [
          {
            checkName: "checks-node-process",
            shardName: "process",
            configs: ["test/vitest/vitest.process.config.ts"],
            includePatterns: files ? [...files] : undefined,
            requiresDist: false,
            runner: "ubuntu-24.04",
          },
        ],
      });
      const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
      const row = expectDefined(
        rows.find((entry: { test_runtime?: string }) => entry.test_runtime !== "bun"),
        "Node process test row",
      );
      expect(row).toMatchObject({
        test_runtime_policy: policy,
        ...(policy === "dual-all" ? { test_runtime: "node" } : {}),
      });
      const job = readCiWorkflow().jobs["checks-node-core-test-nondist-shard"];
      const setup = requiredWorkflowStep(job.steps, "Setup pinned Bun test runtime");
      expect(
        evaluateWorkflowCondition(setup.if, {
          ...planningContext("workflow_dispatch"),
          matrix: row,
        }),
      ).toBe(requiresBun);
    },
  );

  it.each(["bun-all", "dual-all"])("schedules independent required %s runtime jobs", (policy) => {
    const targets = ["src/cli/cli-process-diagnostics.test.ts", "src/utils/fixture.test.ts"];
    const manifest = runBundledManifest({
      bunTestRuntime: true,
      bunUiTestRuntime: true,
      runtimeJobs: true,
      targetFiles: ["ui/src/pages/chat/chat-pane-retention.test.ts"],
      historicalCompatibility: false,
      releaseGate: false,
      eventName: "workflow_dispatch",
      scopeEnv: { OPENCLAW_CI_TEST_RUNTIME_POLICY: policy, OPENCLAW_CI_RUN_UI_TESTS: "true" },
      nodeTestShards: [
        {
          checkName: "checks-node-runtime-proof",
          shardName: "runtime-proof",
          configs: ["fixture-bun.config.ts"],
          targets,
          requiresDist: false,
          runner: "ubuntu-24.04",
          timeoutMinutes: 20,
        },
      ],
      changedPaths: [
        "scripts/lib/ci-node-test-plan.mts",
        "ui/src/pages/chat/chat-pane-retention.test.ts",
      ],
    });
    const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
    expect(rows.map((row: { check_name: string }) => row.check_name)).toEqual([
      "checks-node-runtime-proof (node)",
      "checks-node-runtime-proof (bun)",
    ]);
    expect(rows.map((row: { base_check_name: string }) => row.base_check_name)).toEqual([
      "checks-node-runtime-proof",
      "checks-node-runtime-proof",
    ]);
    for (const row of rows) {
      expect(row).toMatchObject({ targets, timeout_minutes: 20, test_runtime_policy: policy });
      expect(row.requires_bun).toBe(row.test_runtime === "bun");
      const job = readCiWorkflow().jobs["checks-node-core-test-nondist-shard"];
      expect(job.strategy["fail-fast"]).toBe(false);
      const run = requiredWorkflowStep(job.steps, "Run Node test shard");
      expect(
        evaluateWorkflowExpression(run.env.OPENCLAW_CI_TEST_RUNTIME, {
          matrix: row,
          ...planningContext("workflow_dispatch"),
        }),
      ).toBe(row.test_runtime);
    }
    expect(readJsonOutput(manifest.outputs, "ui_test_matrix").include).toHaveLength(3);
    const gate = readCiWorkflow().jobs["ci-gate"];
    expect(gate.needs).toContain("checks-node-core-test-nondist-shard");
    expect(gate.needs).toContain("checks-ui");
  });

  const prRuntime = {
    eventName: "pull_request",
    capability: true,
    uiCapability: true,
    policy: "bun-all",
    uiPolicy: "bun-all",
    bun: true,
  } as const;
  const dispatchRuntime = {
    ...prRuntime,
    eventName: "workflow_dispatch",
    policy: "dual-all",
    uiPolicy: "dual-all",
  } as const;
  it.each([
    prRuntime,
    dispatchRuntime,
    { ...dispatchRuntime, releaseGate: true },
    {
      eventName: "workflow_dispatch",
      capability: false,
      uiCapability: false,
      policy: "node",
      uiPolicy: "node",
      bun: false,
    },
    { ...prRuntime, uiCapability: false, uiPolicy: "node" },
    { ...dispatchRuntime, uiCapability: "requires-ftl-flag", uiPolicy: "node" },
    { ...dispatchRuntime, historicalCompatibility: true, uiPolicy: "node" },
  ] as const)(
    "routes legacy test runtimes without adding jobs ($eventName, capability=$capability)",
    (scenario) => {
      const { eventName, capability, uiCapability, policy, uiPolicy, bun } = scenario;
      const manifest = runCiManifestFixture({
        historicalCompatibility: false,
        ...scenario,
        bundledPlanner: true,
        bunTestRuntime: capability,
        bunUiTestRuntime: uiCapability,
        eventName,
        nodeTestShards: [
          {
            checkName: "runtime-proof",
            shardName: "runtime-proof",
            configs: ["fixture-bun.config.ts"],
            requiresDist: false,
            runner: "ubuntu-24.04",
          },
        ],
        changedPaths: ["scripts/lib/ci-node-test-plan.mts"],
      });
      expect(manifest.status, manifest.output).toBe(0);
      const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ test_runtime_policy: policy });
      expect(rows[0].requires_bun === undefined ? false : rows[0].requires_bun).toBe(bun);
      expect(manifest.outputs.ui_test_runtime_policy).toBe(uiPolicy);
      const job = readCiWorkflow().jobs["checks-node-core-test-nondist-shard"];
      const context = {
        ...planningContext(eventName),
        matrix: rows[0],
      };
      const setup = requiredWorkflowStep(job.steps, "Setup Node environment");
      const run = requiredWorkflowStep(job.steps, "Run Node test shard");
      expect(setup.with["install-bun"]).toBe("false");
      const bunSetup = requiredWorkflowStep(job.steps, "Setup pinned Bun test runtime");
      expect(bunSetup.uses).toBe("./.ci-harness/.github/actions/setup-test-bun");
      expect(evaluateWorkflowCondition(bunSetup.if, context)).toBe(bun);
      expect(evaluateWorkflowExpression(run.env.OPENCLAW_CI_TEST_RUNTIME_POLICY, context)).toBe(
        policy,
      );
      const ui = readCiWorkflow().jobs["checks-ui"];
      const uiContext = {
        ...context,
        preflightOutputs: manifest.outputs,
        steps: { node_setup: { outputs: {}, outcome: "success" as const } },
      };
      const uiBunSetup = requiredWorkflowStep(ui.steps, "Setup pinned Bun test runtime");
      expect(uiBunSetup.uses).toBe("./.ci-harness/.github/actions/setup-test-bun");
      expect(evaluateWorkflowCondition(uiBunSetup.if, uiContext)).toBe(uiPolicy !== "node");
      const uiRun = requiredWorkflowStep(ui.steps, "Test Control UI");
      expect(evaluateWorkflowExpression(uiRun.env.OPENCLAW_CI_TEST_RUNTIME_POLICY, uiContext)).toBe(
        uiPolicy,
      );
    },
  );

  it("runs the selected startup corpus once when a canonical PR admits every selected Node file", () => {
    const revision = "a".repeat(40);
    const shards = createNodeTestShardBundles({
      compactMode: "pull-request",
      includeReleaseOnlyPluginShards: false,
      includeReleaseOnlyRuntimeTests: false,
    });
    const manifest = runBundledManifest({
      eventName: "pull_request",
      nodeTestShards: shards,
      startupCorpusCoverage: true,
      changedPaths: ["scripts/lib/ci-node-test-plan.mts"],
      scopeEnv: { OPENCLAW_CI_WORKFLOW_REVISION: revision },
    });
    expect(manifest.outputs.startup_corpus_node_revision).toBe(revision);
    expect(readJsonOutput(manifest.outputs, "startup_corpus_test_files_json")).toEqual([
      "src/config/config-startup-corpus.test.ts",
    ]);
    expect(manifest.outputs.run_checks_node_core_nondist).toBe("true");
    expect(readJsonOutput(manifest.outputs, "checks_fast_core_matrix").include).not.toContainEqual(
      expect.objectContaining({ task: "startup-corpus" }),
    );
    const step = requiredWorkflowStep(
      readCiWorkflow().jobs["checks-fast-core"].steps,
      "Check startup corpus",
    );
    expect(
      evaluateWorkflowCondition(step.if, {
        ...planningContext("pull_request"),
        matrix: { task: "startup-corpus" },
        preflightOutputs: { ...manifest.outputs, checkout_revision: revision },
      }),
    ).toBe(false);
    for (const result of ["failure", "skipped"]) {
      expect(
        runCiGateFixture(
          `checks-fast-core=success|true\nchecks-node-core-test-nondist-shard=${result}|true`,
        ).status,
      ).toBe(1);
    }
  });

  it.each<
    { label: string; startupRow?: boolean } & Partial<Parameters<typeof runCiManifestFixture>[0]>
  >([
    { label: "missing planner capability", startupCorpusCoverage: false },
    {
      label: "directly edited state wrapper missing from Node coverage",
      changedPaths: ["src/config/state-startup-corpus.part-2.test.ts"],
      nodeTestShards: [
        {
          checkName: "config-corpus-only",
          shardName: "config-corpus-only",
          requiresDist: false,
          runner: "ubuntu-24.04",
          configs: [],
          groups: [
            {
              shard_name: "core-runtime-config",
              requiresDist: false,
              runner: "ubuntu-24.04",
              configs: ["test/vitest/vitest.runtime-config.config.ts"],
              includePatterns: ["src/config/config-startup-corpus.test.ts"],
            },
          ],
        },
      ],
    },
    { label: "different source tree", scopeEnv: { OPENCLAW_CI_WORKFLOW_REVISION: "b".repeat(40) } },
    {
      label: "unknown source",
      scopeEnv: { OPENCLAW_CI_CHECKOUT_REVISION: "", OPENCLAW_CI_WORKFLOW_REVISION: "" },
    },
    { label: "fast-only hint without corpus coverage", nodeFastOnly: true, nodeTestShards: [] },
    { label: "Node not admitted", runNode: false, startupRow: false },
    { label: "different repository", repository: "fixture/openclaw" },
    { label: "release merge", eventName: "workflow_dispatch", releaseGate: true },
    {
      label: "frozen target",
      eventName: "workflow_dispatch",
      scopeEnv: { OPENCLAW_CI_WORKFLOW_REVISION: "b".repeat(40) },
      startupRow: false,
    },
  ])(
    "retains the startup corpus without a coverage receipt: $label",
    ({ label: _label, startupRow = true, ...options }) => {
      const manifest = runBundledManifest({
        startupCorpusCoverage: true,
        eventName: "pull_request",
        changedPaths: ["scripts/lib/ci-node-test-plan.mts"],
        scopeEnv: { OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40) },
        nodeTestShards: [
          {
            checkName: "complete-corpus",
            shardName: "complete-corpus",
            requiresDist: false,
            configs: [],
            runner: "ubuntu-24.04",
            groups: [
              {
                shard_name: "core-runtime-config",
                requiresDist: false,
                runner: "ubuntu-24.04",
                configs: ["test/vitest/vitest.runtime-config.config.ts"],
                includePatterns: startupCorpusTestFiles,
              },
            ],
          },
        ],
        ...options,
      });
      expect(manifest.outputs.startup_corpus_node_revision).toBe("");
      expect(
        readJsonOutput(manifest.outputs, "checks_fast_core_matrix").include.some(
          (row: { task: string }) => row.task === "startup-corpus",
        ),
      ).toBe(startupRow);
    },
  );

  it.each(["", "b".repeat(40)])(
    "retains the startup corpus for an unbound receipt %j",
    (revision) => {
      const step = requiredWorkflowStep(
        readCiWorkflow().jobs["checks-fast-core"].steps,
        "Check startup corpus",
      );
      expect(
        evaluateWorkflowCondition(step.if, {
          ...planningContext("pull_request"),
          matrix: { task: "startup-corpus" },
          preflightOutputs: {
            startup_corpus_node_revision: revision,
            checkout_revision: "a".repeat(40),
          },
        }),
      ).toBe(true);
    },
  );

  it("runs the regular startup corpus once on full canonical main pushes", () => {
    const file = "src/config/config-startup-corpus.test.ts";
    const groups = createNodeTestShardBundles({
      compactMode: "push",
      includeReleaseOnlyPluginShards: false,
      includeReleaseOnlyRuntimeTests: false,
    }).flatMap((shard) => shard.groups);
    const steps: WorkflowStep[] = readCiWorkflow().jobs["checks-fast-core"].steps;
    expect(
      buildVitestRunPlans([file]).map((plan) => plan.config),
      file,
    ).toEqual(["test/vitest/vitest.runtime-config.config.ts"]);
    const nodeOwners = groups.filter(
      (group) =>
        group.configs.includes("test/vitest/vitest.runtime-config.config.ts") &&
        (!group.includePatterns ||
          group.includePatterns.some((pattern) => minimatch(file, pattern))),
    );
    expect(nodeOwners, file).toHaveLength(1);
    const extraOwners = steps.filter(
      (step) =>
        step.run?.includes(file) &&
        (!step.if ||
          evaluateWorkflowCondition(step.if, {
            ...planningContext("push"),
            ref: "refs/heads/main",
            matrix: { task: "startup-corpus" },
            runCheck: true,
          })),
    );
    expect(nodeOwners.length + extraOwners.length, file).toBe(1);
  });

  it.each<{
    label: string;
    eventName: "pull_request" | "push" | "workflow_dispatch";
    expectedFiles: readonly string[];
    changedPaths?: readonly string[];
    repository?: string;
    releaseGate?: boolean;
    frozenTarget?: boolean;
    selectionCapability?: boolean;
    splitCorpus?: boolean;
  }>([
    {
      label: "automatic PR source change",
      eventName: "pull_request",
      changedPaths: ["src/config/io.ts"],
      expectedFiles: ["src/config/config-startup-corpus.test.ts"],
    },
    {
      label: "automatic PR directly edited wrappers",
      eventName: "pull_request",
      changedPaths: [
        "src/config/state-startup-corpus.part-2.test.ts",
        "src/config/state-startup-corpus.part-4.test.ts",
      ],
      expectedFiles: [
        "src/config/config-startup-corpus.test.ts",
        "src/config/state-startup-corpus.part-2.test.ts",
        "src/config/state-startup-corpus.part-4.test.ts",
      ],
    },
    {
      label: "automatic main without Node coverage",
      eventName: "push",
      expectedFiles: ["src/config/config-startup-corpus.test.ts"],
    },
    {
      label: "noncanonical PR",
      eventName: "pull_request",
      repository: "fixture/openclaw",
      expectedFiles: startupCorpusTestFiles,
    },
    {
      label: "manual Full Release Validation child",
      eventName: "workflow_dispatch",
      expectedFiles: startupCorpusTestFiles,
    },
    {
      label: "exact-head PR release-gate substitute",
      eventName: "workflow_dispatch",
      releaseGate: true,
      changedPaths: ["src/config/state-startup-corpus.part-2.test.ts"],
      expectedFiles: [
        "src/config/config-startup-corpus.test.ts",
        "src/config/state-startup-corpus.part-2.test.ts",
      ],
    },
    {
      label: "frozen target with selection capability",
      eventName: "workflow_dispatch",
      frozenTarget: true,
      expectedFiles: startupCorpusTestFiles,
    },
    {
      label: "frozen target before selection capability",
      eventName: "workflow_dispatch",
      frozenTarget: true,
      selectionCapability: false,
      expectedFiles: [
        "src/config/config-startup-corpus.test.ts",
        ...stateStartupCorpusTestFiles.toSorted(),
      ],
    },
    {
      label: "frozen target before corpus split",
      eventName: "workflow_dispatch",
      frozenTarget: true,
      selectionCapability: false,
      splitCorpus: false,
      expectedFiles: startupCorpusTestFiles,
    },
  ])("executes the manifest-selected startup fallback: $label", (scenario) => {
    const repository = scenario.repository ?? "openclaw/openclaw";
    const frozenTarget = scenario.frozenTarget ?? false;
    const releaseGate = scenario.releaseGate ?? false;
    const selectionCapability = scenario.selectionCapability ?? true;
    const splitCorpus = scenario.splitCorpus ?? true;
    const manifest = runBundledManifest({
      eventName: scenario.eventName,
      repository,
      releaseGate,
      runNode: false,
      changedPaths: [...(scenario.changedPaths ?? ["src/config/io.ts"])],
      startupCorpusSelection: selectionCapability,
      scopeEnv: {
        OPENCLAW_CI_WORKFLOW_REVISION: (frozenTarget ? "b" : "a").repeat(40),
      },
    });
    expect(manifest.outputs.startup_corpus_node_revision).toBe("");
    expect(manifest.outputs.startup_corpus_test_files_json).toBe(
      selectionCapability ? JSON.stringify(scenario.expectedFiles) : "",
    );
    const steps: WorkflowStep[] = readCiWorkflow().jobs["checks-fast-core"].steps;
    const step = requiredWorkflowStep(steps, "Check startup corpus");
    const inventoryExpression = step.env?.OPENCLAW_CI_STARTUP_CORPUS_TEST_FILES_JSON;
    if (typeof inventoryExpression !== "string") {
      throw new TypeError("Startup corpus inventory must use a workflow expression");
    }
    const context = {
      eventName: scenario.eventName,
      repository,
      releaseGate,
      frozenTarget,
      matrix: { task: "startup-corpus" },
      runAttempt: 1,
      preflightOutputs: manifest.outputs,
    };
    expect(
      evaluateWorkflowCondition(expectDefined(step.if, "startup corpus condition"), context),
    ).toBe(true);
    const directory = tempDirs.make("startup-corpus-command-");
    const bin = path.join(directory, "bin");
    const argsPath = path.join(directory, "args");
    mkdirSync(bin);
    if (splitCorpus) {
      mkdirSync(path.join(directory, "test/vitest"), { recursive: true });
      writeFileSync(path.join(directory, "test/vitest/vitest.startup-corpus-paths.mjs"), "");
      mkdirSync(path.join(directory, "src/config"), { recursive: true });
      for (const file of startupCorpusTestFiles) {
        writeFileSync(path.join(directory, file), "");
      }
    }
    writeExecutable(path.join(bin, "pnpm"), [
      "#!/bin/sh",
      '[ "$*" = "build qaRuntime" ] || exit 1',
      "mkdir dist || exit 1",
      "touch dist/.buildstamp",
    ]);
    writeExecutable(path.join(bin, "node"), [
      "#!/bin/sh",
      'test -f dist/.buildstamp || { echo "runtime not prepared" >&2; exit 1; }',
      'if [ "$1" = "-p" ]; then exec "$STARTUP_CORPUS_NODE" "$@"; fi',
      'label="${OPENCLAW_TEST_STARTUP_CORPUS_SHARD:-config}"',
      'case "$label" in */*) label="${label%/*}-${label#*/}" ;; esac',
      'printf "%s\\n" "$@" > "$STARTUP_CORPUS_ARGS.$label"',
    ]);
    const script = expectDefined(step.run, "startup corpus command").replace(
      /\$\{\{[\s\S]*?\}\}/gu,
      (expression) => String(evaluateWorkflowExpression(expression, context)),
    );
    const result = runWorkflowShellScript(script, {
      cwd: directory,
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
        STARTUP_CORPUS_ARGS: argsPath,
        STARTUP_CORPUS_NODE: testNodeExecPath,
        FORCE_COLOR: "1",
        OPENCLAW_CI_STARTUP_CORPUS_TEST_FILES_JSON: String(
          evaluateWorkflowExpression(inventoryExpression, context),
        ),
      },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const readArgs = (label: string) =>
      readFileSync(`${argsPath}.${label.replace("/", "-")}`, "utf8")
        .trim()
        .split("\n");
    const commonArgs = [
      "scripts/run-vitest.mjs",
      "run",
      "--config",
      "test/vitest/vitest.runtime-config.config.ts",
      ...(frozenTarget
        ? []
        : [
            "--reporter",
            "verbose",
            "--reporter",
            "github-actions",
            "--reporter",
            "./scripts/lib/vitest-resource-reporter.mts",
          ]),
    ];
    if (splitCorpus) {
      expect(readArgs("config")).toEqual([
        ...commonArgs,
        `--maxWorkers=${Math.min(4, availableParallelism())}`,
        ...scenario.expectedFiles,
      ]);
      expect(readdirSync(directory).filter((file) => file.startsWith("args."))).toEqual([
        "args.config",
      ]);
    } else {
      expect(readArgs("config")).toEqual([
        ...commonArgs,
        "src/config/config-startup-corpus.test.ts",
      ]);
      for (const shard of ["1/4", "2/4", "3/4", "4/4"]) {
        expect(readArgs(shard), shard).toEqual([
          ...commonArgs,
          "src/config/state-startup-corpus.test.ts",
        ]);
      }
    }
  });

  it.each([
    { cpus: 1, slots: 1 },
    { cpus: 4, slots: 1 },
    { cpus: 8, slots: 2 },
    { cpus: 32, slots: 5 },
    { cpus: 2, slots: 1, fail: "1/4" },
  ])("bounds frozen legacy startup corpus admission: %j", (scenario) => {
    const steps: WorkflowStep[] = readCiWorkflow().jobs["checks-fast-core"].steps;
    const step = requiredWorkflowStep(steps, "Check startup corpus");
    const script = expectDefined(step?.run, "startup corpus command").replace(
      /\$\{\{[\s\S]*?\}\}/gu,
      (expression) =>
        String(
          evaluateWorkflow(expression, {
            eventName: "workflow_dispatch",
            releaseGate: true,
            frozenTarget: true,
          }),
        ),
    );
    assertStartupCorpusCommand(
      script,
      tempDirs.make("startup-corpus-admission-"),
      { ...scenario, frozenTarget: true },
      runWorkflowShellScript,
    );
  });

  it("starts Node fanout after preflight while repository checks remain required by the final gate", () => {
    const workflow = readCiWorkflow();
    const nodeJob = workflow.jobs["checks-node-core-test-nondist-shard"];
    expect(nodeJob.needs).toEqual(["preflight"]);
    expect(workflow.jobs["checks-fast-core"].needs).toEqual(["preflight"]);
    const repositoryChecks = workflow.jobs["checks-repository-checks"];
    expect(
      repositoryChecks.steps.some((step: WorkflowStep) => step.name === "Check startup corpus"),
    ).toBe(false);
    expect(repositoryChecks.env.CHECKOUT_BASE_SHA).toBe(
      "${{ needs.preflight.outputs.diff_base_revision }}",
    );
    for (const selected of ["true", "false"]) {
      for (const result of ["success", "failure", "cancelled", "skipped", "in_progress"]) {
        for (const nodeSelected of ["true", "false"]) {
          for (const cancelled of [true, false]) {
            const admitted = evaluateWorkflow(nodeJob.if, {
              cancelled,
              preflightOutputs: {
                run_repository_checks: selected,
                run_checks_node_core_nondist: nodeSelected,
              },
              jobResults: { "checks-repository-checks": result },
            });
            expect(admitted).toBe(!cancelled && nodeSelected === "true");
          }
        }
      }
    }
    expect(
      evaluateWorkflow(nodeJob.if, {
        preflightOutputs: { run_repository_checks: "true", run_checks_node_core_nondist: "true" },
        jobResults: { preflight: "failure" },
      }),
    ).toBe(false);
    const repositoryContext = {
      preflightOutputs: { run_repository_checks: "true", shared_sdk_declarations: "false" },
      additionalNeeds: {
        "check-extension-package-boundary": { result: "success" as const, outputs: {} },
      },
    };
    expect(runCiGateFixture(renderCiGateEnvironment(repositoryContext)).status).toBe(0);
    for (const result of ["failure", "cancelled", "skipped"]) {
      expect(
        runCiGateFixture(
          renderCiGateEnvironment(repositoryContext, { "checks-repository-checks": result }),
        ).status,
      ).toBe(1);
    }
  });

  it("runs all repository checks against the exact tested tree", () => {
    const workflow = readCiWorkflow();
    const checksFastJob = workflow.jobs["checks-fast-core"];
    const checksFastSteps = checksFastJob.steps;
    const repositoryJob = workflow.jobs["checks-repository-checks"];
    const repositoryRun = requiredWorkflowStep(repositoryJob.steps, "Run repository checks");
    const checkout = requiredWorkflowStep(checksFastSteps, "Checkout");
    const checksFastRun = requiredWorkflowStep(
      checksFastSteps,
      "Run ${{ matrix.task }} (${{ matrix.runtime }})",
    );
    const releaseGateMerge = requiredWorkflowStep(
      checksFastSteps,
      "Prepare release-gate merge tree",
    );
    expect(
      checksFastSteps.some((step: WorkflowStep) => step.name === "Resolve manual protocol base"),
    ).toBe(false);

    expect(workflow.jobs["checks-fast-core"].permissions).toEqual({
      contents: "read",
      "pull-requests": "read",
    });
    expect(checkout.env.CHECKOUT_SHA).toBe("${{ needs.preflight.outputs.checkout_revision }}");
    expect(releaseGateMerge.if).toBe(
      "(matrix.task == 'bundled-protocol' || matrix.task == 'startup-corpus' || startsWith(matrix.task, 'release-lint-')) && github.event_name == 'workflow_dispatch' && inputs.release_gate",
    );
    expect(checksFastRun.run).toContain("startup-corpus)");
    expect(checksFastRun.run).toContain("coercion-helpers)");
    expect(checksFastRun.run).toContain("pnpm check:coercion-helpers");
    expect(checksFastRun.run).toContain("bun-launcher)");
    expect(checksFastRun.run).toContain(
      "OPENCLAW_E2E_SKIP_BUILD=1 OPENCLAW_TEST_BUN_LAUNCHER=1 pnpm test test/openclaw-launcher.e2e.test.ts",
    );
    expect(checksFastRun.run).toContain(
      "if [[ -f src/plugins/plugin-module-generation.bun.test.ts ]]; then",
    );
    expect(checksFastRun.run).toContain(
      "OPENCLAW_TEST_BUN_LAUNCHER=1 pnpm test src/plugins/plugin-module-generation.bun.test.ts",
    );
    expect(checksFastRun.run).toContain(
      "elif [[ -f src/plugins/plugin-module-generation.test.ts ]]; then",
    );
    expect(checksFastRun.run).toContain(
      'elif [[ "${{ needs.preflight.outputs.frozen_target }}" != "true" ]]; then',
    );
    expect(repositoryRun.env.CHECK_PR_HEAD_SHA).toBe(
      "${{ github.event_name == 'pull_request' && github.event.pull_request.head.sha || '' }}",
    );
    expect(repositoryRun.env).not.toHaveProperty("CHECK_EVENT_BASE_SHA");
    expect(repositoryRun.env).not.toHaveProperty("CHECK_MANUAL_TARGET_SHA");
    expect(repositoryRun.env).not.toHaveProperty("GH_TOKEN");
    expect(repositoryRun.env).not.toHaveProperty("PROTOCOL_MANUAL_BASE_SHA");
    expect(checksFastRun.env.PROTOCOL_SINCE_BASE_SHA).toBe(
      "${{ needs.preflight.outputs.diff_base_revision }}",
    );
    expect(releaseGateMerge.run).toContain(
      'gh api --method GET "repos/${GITHUB_REPOSITORY}/pulls/${PULL_REQUEST_NUMBER}"',
    );
    expect(releaseGateMerge.run).toContain(
      "release-gate pull request must be open and match the target head",
    );
    expect(releaseGateMerge.run).toContain("for attempt in {1..6}");
    expect(releaseGateMerge.run).toContain(
      '"+refs/pull/${PULL_REQUEST_NUMBER}/merge:refs/remotes/origin/ci-check-merge"',
    );
    expect(releaseGateMerge.run).toContain('"$merge_head" == "$TARGET_SHA"');
    expect(releaseGateMerge.run).toContain('git show -s --format=%P "$merge_sha"');
    expect(releaseGateMerge.run).toContain(
      "release-gate merge tree did not refresh to the target head",
    );
    expect(releaseGateMerge.run).not.toContain(".base.sha");
    expect(releaseGateMerge.run).toContain('--git 0 checkout --detach "$merge_sha"');
    expect(releaseGateMerge.run).toContain(
      'echo "CHECK_BASE_REF=${frozen_base_sha}" >> "$GITHUB_ENV"',
    );
    expect(checksFastRun.run).not.toContain("PROTOCOL_MANUAL_BASE_SHA");
    expect(checksFastRun.run).not.toContain("protocol-since-base");
    expect(checksFastRun.run).toContain(
      'test "$(git rev-parse refs/remotes/origin/ci-check-base^{commit})" = "$PROTOCOL_SINCE_BASE_SHA"',
    );
    expect(repositoryRun.run).toContain(
      'base_ref="${CHECK_BASE_REF:-refs/remotes/origin/ci-check-base}"',
    );
    expect(repositoryRun.run).toContain('git cat-file -e "${base_ref}^{commit}"');
    expect(repositoryRun.run).toContain(
      "mapfile -t merge_parents < <(git cat-file -p HEAD | sed -n 's/^parent //p')",
    );
    expect(repositoryRun.run).toContain('"${#merge_parents[@]}" != "2"');
    expect(repositoryRun.run).toContain('"${merge_parents[1]:-}" != "$CHECK_PR_HEAD_SHA"');
    expect(repositoryRun.run).toContain('prepared_base="$(git rev-parse "$base_ref")"');
    expect(repositoryRun.run).toContain('"${merge_parents[0]}" != "$prepared_base"');
    expect(repositoryRun.run).not.toContain("ci-check-target^");
    expect(repositoryRun.run).not.toContain("resolve_manual_merge_base");
    expect(repositoryRun.run).not.toContain("+${merge_base}:refs/remotes/origin/ci-check-base");
    expect(repositoryRun.run).toContain(
      'pnpm check:repository-checks --base "$base_ref" --no-merge-base',
    );
    const mainPushChecks = requiredWorkflowStep(
      workflow.jobs["security-fast"].steps,
      "Check main push repository and protocol checks",
    );
    expect(mainPushChecks.env.PROTOCOL_SINCE_BASE_SHA).toBe("${{ steps.diff_base.outputs.sha }}");
    expect(mainPushChecks.run).toBe("source scripts/ci-main-push-checks.sh repository-checks");
    expect(checksFastRun.run).toContain(
      '--only=core --split-core --core-stripe="${stripe}/5" --threads=1',
    );
    expect(checksFastRun.run).toContain(
      "node --import tsx scripts/run-oxlint-shards.mts --only=extensions --threads=1",
    );
    expect(checksFastRun.run).not.toContain(
      "node scripts/run-oxlint.mjs src ui/src packages extensions",
    );

    const fastOnly = runBundledManifest({
      eventName: "pull_request",
      historicalCompatibility: false,
      changedPaths: ["scripts/lib/changed-path-facts.mjs"],
      nodeFastOnly: true,
      nodeFastPluginContracts: true,
    });
    expect(fastOnly.outputs.run_check).toBe("true");
    expect(fastOnly.outputs.run_checks_fast_core).toBe("true");
    expect(readJsonOutput(fastOnly.outputs, "checks_fast_core_matrix").include).toContainEqual({
      check_name: "checks-fast-bundled-protocol",
      runtime: "node",
      task: "bundled-protocol",
    });

    const releaseGate = runBundledManifest({
      eventName: "workflow_dispatch",
      historicalCompatibility: false,
      releaseGate: true,
      changedPaths: ["scripts/lib/changed-path-facts.mjs"],
      runnerProfile: "github",
    });
    expect(
      readJsonOutput(releaseGate.outputs, "checks_fast_core_matrix").include.filter(
        (entry: { task: string }) => entry.task.startsWith("release-lint-"),
      ),
    ).toEqual([
      ...Array.from({ length: 5 }, (_, index) => {
        const stripe = index + 1;
        return {
          check_name: `checks-fast-release-lint-core-${stripe}`,
          runtime: "node",
          stripe,
          task: `release-lint-core-${stripe}`,
        };
      }),
      {
        check_name: "checks-fast-release-lint-extensions",
        runtime: "node",
        task: "release-lint-extensions",
      },
    ]);
  });

  it.each([
    {
      label: "test-only routing",
      changedPath: "test/scripts/changed-path-facts.test.ts",
      taskOverride: null,
      fullStatic: false,
    },
    {
      label: "source-only routing",
      changedPath: "scripts/lib/changed-path-facts.mjs",
      taskOverride: null,
      fullStatic: true,
    },
    {
      label: "legacy combined contract and routing task",
      changedPath: "test/scripts/changed-path-facts.test.ts",
      taskOverride: "contracts-plugins-ci-routing",
      fullStatic: false,
    },
  ])(
    "selects changed-path-facts owner tests and preserves legacy task execution for $label",
    ({ changedPath, taskOverride, fullStatic }) => {
      const root = tempDirs.make("openclaw-fast-ci-routing-");
      installCollectChecks(root);
      const changedPaths = [changedPath];
      const scopeEnv = Object.fromEntries(
        Object.entries(runCiChangedScopeFixture(changedPaths)).map(([key, value]) => [
          `OPENCLAW_CI_${key.toUpperCase()}`,
          value,
        ]),
      );
      const manifest = runBundledManifest({
        checkFamilyScope: true,
        changedPlannerSource: `export const createChangedNodeTestShards = () => [{
          checkName: "changed-routing", shardName: "changed-routing", configs: [],
          targets: ["test/scripts/changed-path-facts.test.ts"], requiresDist: false,
          runner: "ubuntu-24.04",
        }];`,
        eventName: "pull_request",
        historicalCompatibility: false,
        changedPaths,
        scopeEnv: { ...scopeEnv, OPENCLAW_CI_DOCS_CHANGED: "false" },
      });
      for (const flag of [
        "run_repository_checks",
        "run_check",
        "run_check_additional",
        "run_checks_node_core_nondist",
        "run_format_check",
        "run_node",
        "run_protocol_event_coverage",
      ]) {
        expect(manifest.outputs[flag], flag).toBe("true");
      }
      expect(manifest.outputs.run_check_plan).toBe(String(!fullStatic));
      expect(manifest.outputs.run_checks_fast_core).toBe(String(fullStatic));
      const nodeRows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
      expect(nodeRows).toEqual([
        expect.objectContaining({ targets: ["test/scripts/changed-path-facts.test.ts"] }),
      ]);
      for (const matrix of [
        "plugin_contracts_matrix",
        "channel_contracts_matrix",
        "checks_windows_matrix",
        "macos_node_matrix",
        "android_matrix",
      ]) {
        expect(readJsonOutput(manifest.outputs, matrix).include, matrix).toEqual([]);
      }
      const fastTasks = readJsonOutput(manifest.outputs, "checks_fast_core_matrix")
        .include as Array<{ task: string }>;
      expect(fastTasks.map(({ task }) => task)).toEqual(fullStatic ? ["bundled-protocol"] : []);
      const runStep = requiredWorkflowStep(
        readCiWorkflow().jobs["checks-fast-core"].steps,
        "Run ${{ matrix.task }} (${{ matrix.runtime }})",
      );
      const fakeBin = path.join(root, "bin");
      const callsPath = path.join(root, "pnpm-calls.jsonl");
      mkdirSync(fakeBin);
      writeExecutable(path.join(fakeBin, "pnpm"), [
        "#!/usr/bin/env node",
        'import { appendFileSync } from "node:fs"; appendFileSync(process.env.PNPM_CALLS, JSON.stringify(process.argv.slice(2)) + "\\n");',
      ]);
      const run = runWorkflowCommand("bash", ["-c", runStep.run], {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          PNPM_CALLS: callsPath,
          TASK: taskOverride ?? "ci-routing",
        },
      });
      expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
      const calls = readFileSync(callsPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(calls.map(([command]) => command)).toEqual(
        taskOverride ? ["test:contracts:plugins", "test"] : ["test"],
      );
      expect(
        calls.find(([command]) => command === "test"),
        "executed routing test argv",
      ).toContain("test/scripts/changed-path-facts.test.ts");
    },
  );
});

describe("shared test-source check execution", () => {
  const runManifest = (
    changedPaths: string[],
    ciTypeGraphNames?: string[],
    extensionLintFull = false,
  ) => {
    const owner = pathToFileURL(path.resolve("scripts/lib/ci-extension-lint-plan.mts")).href;
    const lint = pathToFileURL(path.resolve("scripts/run-oxlint-shards.mts")).href;
    return runCiManifestFixture({
      bundledPlanner: true,
      checkFamilyScope: true,
      eventName: "pull_request",
      runnerProfile: "hybrid",
      changedPaths,
      ciTypeGraphNames,
      scopeEnv: { OPENCLAW_CI_EXTENSION_LINT_FULL: String(extensionLintFull) },
      changedPlannerSource: `
        import { mkdirSync, writeFileSync } from "node:fs";
        mkdirSync(new URL("../../test/tsconfig/", import.meta.url), { recursive: true });
        writeFileSync(new URL("../../test/tsconfig/tsconfig.test.root.json", import.meta.url), JSON.stringify({ include: ["../**/*.ts"] }));
        writeFileSync(new URL("./ci-extension-lint-plan.mts", import.meta.url), ${JSON.stringify(`export { resolveCiExtensionLintSelection } from ${JSON.stringify(owner)};\n`)});
        writeFileSync(new URL("../run-oxlint-shards.mts", import.meta.url), ${JSON.stringify(`export { createExtensionOxlintShards, createOxlintExtensionRootScope, selectExtensionOxlintStripe } from ${JSON.stringify(lint)};\n`)});
        export const createChangedNodeTestShards = () => [{
          checkName: "selected-test", shardName: "selected-test", configs: [],
          targets: ["src/selected.test.ts"], requiresDist: false, runner: "ubuntu-24.04",
        }];
      `,
    });
  };

  it.each([
    {
      changedPaths: [
        "extensions/codex/src/session-catalog-index.test.ts",
        "extensions/codex/src/session-catalog-rollouts.test.ts",
        "extensions/codex/src/session-catalog-index.test-support.ts",
      ],
      graphs: ["core", "extensions-test"],
    },
    {
      changedPaths: ["src/shared.test-support.ts", "src/runtime.ts"],
      graphs: ["core", "extensions-test"],
    },
    {
      changedPaths: [
        "scripts/lib/ci-node-test-inventory.mts",
        "test/scripts/ci-node-test-volume.test.ts",
      ],
      graphs: ["scripts", "test-root-tooling", "test-root-scripts", "test-root-other"],
    },
    {
      changedPaths: [
        "scripts/lib/ci-node-test-capacity.mts",
        "scripts/lib/ci-node-test-groups-codec.mts",
        "scripts/lib/ci-node-test-plan.mts",
      ],
      graphs: ["scripts", "test-root-tooling", "test-root-scripts", "test-root-other"],
    },
    {
      changedPaths: ["scripts/lib/ci-test-native-bun-qualification.json"],
      graphs: ["scripts", "test-root-tooling", "test-root-scripts", "test-root-other"],
    },
  ])("selects compiler consumers for $changedPaths", ({ changedPaths, graphs }) => {
    const manifest = runManifest(changedPaths, graphs);
    expect(manifest.status, manifest.output).toBe(0);
    const input = readJsonOutput(manifest.outputs, "check_plan_input_json");
    expect(input.preserveFullChecks).toBe(false);
    expect(input.typeGraphBoundaryOwner).toBe(
      changedPaths.every((file) => file.startsWith("extensions/"))
        ? "additional-checks"
        : "check-plan",
    );
    const rows = readJsonOutput(manifest.checkPlanOutputs, "check_matrix").include;
    expect(
      rows.flatMap((row: { type_graph_names_json?: string }) =>
        JSON.parse(row.type_graph_names_json ?? "[]"),
      ),
    ).toEqual(graphs);
    const guardTasks = (candidates: { task: string }[]) =>
      candidates.filter(({ task }) => !["prod-types", "test-types", "lint"].includes(task));
    expect(guardTasks(rows)).toEqual(guardTasks(input.checkMatrix.include));
    if (changedPaths.includes("scripts/lib/ci-test-native-bun-qualification.json")) {
      expect(readJsonOutput(manifest.checkPlanOutputs, "core_type_matrix").include).toEqual([]);
      expect(rows.some(({ task }: { task: string }) => task === "prod-types")).toBe(false);
    }
    expect(manifest.outputs.run_repository_checks).toBe("true");
    expect(manifest.outputs.run_pr_madge_import_cycles).toBe("true");
    expect(manifest.outputs.run_pr_kysely_guardrails).toBe("true");
    expect(
      readJsonOutput(manifest.outputs, "check_additional_matrix").include.map(
        (row: { group: string }) => row.group,
      ),
    ).toEqual([
      "boundaries",
      "prompt-snapshots",
      "source-contracts",
      "extension-package-boundary",
      "guards",
      "guards-architecture",
    ]);
  });

  it.each([
    ["test/helpers/shared.ts"],
    ["src/shared.test-support.d.ts"],
    ["src/shared.test-support.ts", "tsconfig.json"],
    ["scripts/lib/planner.d.mts"],
    ["scripts/lib/unowned.json"],
    ["scripts/lib/ci-test-native-bun-qualification.json", "tsconfig.json"],
    ["scripts/lib/planner.mts", "tsconfig.json"],
    ["scripts/lib/planner.mjs"],
    ["scripts/lib/planner.mts"],
    ["scripts/generate-kysely-types.mts"],
    ["scripts/run-tsgo-core-test-shards.mts"],
    ["scripts/lib/tsgo-core-test-shards.mts"],
    ["scripts/ci-check-plan.mts"],
    ["scripts/check-tsgo-core-boundary.mts"],
    ["scripts/run-tsgo.mts"],
    ["scripts/lib/local-check-runtime.mts"],
    ["scripts/lib/tsgo-sparse-guard.mts"],
  ])("retains full execution for %j", (...changedPaths) => {
    const manifest = runManifest(changedPaths);
    expect(manifest.status, manifest.output).toBe(0);
    expect(readJsonOutput(manifest.outputs, "check_plan_input_json").preserveFullChecks).toBe(true);
    const rows = readJsonOutput(manifest.checkPlanOutputs, "check_matrix").include;
    expect(
      rows.filter(({ task }: { task: string }) => ["prod-types", "test-types"].includes(task)),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ task: "prod-types" }),
        expect.objectContaining({ task: "test-types" }),
      ]),
    );
    expect(
      rows.every((row: { type_graph_names_json?: string }) => !row.type_graph_names_json),
    ).toBe(true);
  });

  it.each([
    ["scripts/lib/ci-node-test-inventory.mts", "test/scripts/ci-node-test-volume.test.ts"],
    ["scripts/lib/ci-test-native-bun-qualification.json"],
  ])("preserves full checks when full extension lint is forced for %j", (...changedPaths) => {
    const manifest = runManifest(changedPaths, undefined, true);
    expect(manifest.status, manifest.output).toBe(0);
    const input = readJsonOutput(manifest.outputs, "check_plan_input_json");
    expect(input.preserveFullChecks).toBe(true);
    expect(input.typeGraphBoundaryOwner).toBe("additional-checks");
    expect(input.extensionLintMode).toBe("full");
    expect(readJsonOutput(manifest.checkPlanOutputs, "core_type_matrix")).toEqual(
      input.coreTypeMatrix,
    );
    const rows = readJsonOutput(manifest.checkPlanOutputs, "check_matrix").include;
    expect(
      rows.every((row: { type_graph_names_json?: string }) => !row.type_graph_names_json),
    ).toBe(true);
  });
});

describe("extension lint PR admission", () => {
  it.each([
    { eventName: "pull_request", kill: "false", mode: "affected", profile: "hybrid" },
    { eventName: "pull_request", kill: "false", mode: "affected", profile: "github" },
    { eventName: "pull_request", kill: "false", mode: "affected", profile: "blacksmith" },
    { eventName: "pull_request", kill: "true", mode: "full", profile: "hybrid" },
    { eventName: "pull_request", kill: "1", mode: "full", profile: "hybrid" },
    { eventName: "schedule", kill: "false", mode: undefined, profile: "hybrid" },
    { eventName: "workflow_dispatch", kill: "false", mode: undefined, profile: "hybrid" },
  ] as const)(
    "keeps $eventName extension coverage under kill=$kill on $profile",
    ({ eventName, kill, mode, profile }) => {
      const owner = pathToFileURL(path.resolve("scripts/lib/ci-extension-lint-plan.mts")).href;
      const lint = pathToFileURL(path.resolve("scripts/run-oxlint-shards.mts")).href;
      const manifest = runBundledManifest({
        checkFamilyScope: true,
        historicalCompatibility: false,
        runnerProfile: profile,
        eventName,
        changedPaths: ["tsconfig.json"],
        changedPlannerSource: `
        import { writeFileSync } from "node:fs";
        writeFileSync(new URL("./ci-extension-lint-plan.mts", import.meta.url), ${JSON.stringify(`export { resolveCiExtensionLintSelection } from ${JSON.stringify(owner)};\n`)});
        writeFileSync(new URL("../run-oxlint-shards.mts", import.meta.url), ${JSON.stringify(`export { createExtensionOxlintShards, createOxlintExtensionRootScope, selectExtensionOxlintStripe } from ${JSON.stringify(lint)};\n`)});
        export const createChangedNodeTestShards = () => [{
          checkName: "selected-extension-lint-test", shardName: "selected-extension-lint-test",
          configs: [], targets: ["src/selected.test.ts"], requiresDist: false,
          runner: "ubuntu-24.04",
        }];
      `,
        scopeEnv: {
          OPENCLAW_CI_EXTENSION_LINT_FULL: kill,
          OPENCLAW_CI_CHANGED_BASE: "a".repeat(40),
        },
      });
      expect(manifest.outputs.run_check_plan).toBe(String(eventName === "pull_request"));
      if (mode) {
        const input = JSON.parse(manifest.outputs.check_plan_input_json!);
        expect(input.extensionLintMode).toBe(mode);
        expect(input.changedBaseRef).toBe("a".repeat(40));
        expect(input.preserveFullChecks).toBe(true);
        if (profile === "hybrid") {
          expect(input.lintCoreMatrix.include).toEqual([{ stripe: 1 }, { stripe: 2 }]);
        }
        expect(input.typeGraphBoundaryOwner).toBe("additional-checks");
        const checkRows = JSON.parse(manifest.checkPlanOutputs.check_matrix!).include as {
          task: string;
          type_graph_names_json?: string;
          core_type_graph_names_json?: string;
        }[];
        for (const task of ["prod-types", "test-types"] as const) {
          const row = expectDefined(
            checkRows.find((candidate) => candidate.task === task),
            `retained ${task} row`,
          );
          expect(row.type_graph_names_json).toBeUndefined();
          expect(row.core_type_graph_names_json).toBeUndefined();
          const fallbackCalls =
            task === "prod-types"
              ? ["tsgo:prod"]
              : profile === "blacksmith"
                ? ["check:test-types", "tsgo:scripts"]
                : ["tsgo:extensions:test", "tsgo:scripts"];
          const types = {
            compose: task === "test-types",
            rootStripeSupport: true,
            profile,
            preflightOutputs: manifest.outputs,
            checkPlanOutputs: manifest.checkPlanOutputs,
            matrix: row,
          };
          for (const emptySelectors of [
            undefined,
            { type_graph_names_json: "[]" },
            { core_type_graph_names_json: "[]" },
            { type_graph_names_json: "[]", core_type_graph_names_json: "[]" },
          ]) {
            const result = runCheckShardFixture({
              frozenTarget: false,
              scripts: ["tsgo:scripts", "tsgo:test:root"],
              task,
              types: {
                ...types,
                matrix: { ...row, ...emptySelectors },
              },
            });
            expect(result.status, result.output).toBe(0);
            expect(result.calls).toEqual(emptySelectors ? [] : fallbackCalls);
            const hostedCore = task === "test-types" && profile !== "blacksmith";
            expect(result.rows.map((entry) => entry.name)).toEqual([
              ...(hostedCore ? [1, 2, 3, 4, 5].map((stripe) => `core-${stripe}`) : []),
              "central",
            ]);
            if (hostedCore) {
              for (let stripe = 1; stripe <= 5; stripe++) {
                expect(result.typeCalls.filter((call) => call.row === `core-${stripe}`)).toEqual([
                  {
                    row: `core-${stripe}`,
                    command: `node --stripe ${stripe}/5 --concurrency 2`,
                    localCheck: null,
                  },
                  ...(stripe >= 2
                    ? [
                        {
                          row: `core-${stripe}`,
                          command: `node --root-stripe ${stripe - 1}/4`,
                          localCheck: "0",
                        },
                      ]
                    : []),
                ]);
              }
            }
          }
          const failed = runCheckShardFixture({
            frozenTarget: false,
            scripts: ["tsgo:scripts", "tsgo:test:root"],
            task,
            types: { ...types, failPackageScript: fallbackCalls[0] },
          });
          expect(failed.status, failed.output).toBe(task === "prod-types" ? 17 : 1);
          expect(failed.calls).toEqual(fallbackCalls);
          expect(failed.rows.filter((entry) => entry.status !== 0)).toEqual([
            { name: "central", status: task === "prod-types" ? 17 : 1 },
          ]);
        }
      } else {
        expect(manifest.outputs.check_plan_input_json).toBe("");
        expect(manifest.outputs.run_lint_extensions).toBe("true");
      }
      const steps = readCiWorkflow().jobs["check-plan"].steps;
      const ensureBase = requiredWorkflowStep(steps, "Ensure extension lint comparison base");
      const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
        ...planningContext(eventName),
        githubEvent: { pull_request: { base: { ref: "main" } } },
        preflightOutputs: {
          ...manifest.outputs,
          diff_base_revision: "a".repeat(40),
          check_plan_input_json: manifest.outputs.check_plan_input_json || "{}",
        },
      };
      expect(evaluateWorkflowCondition(ensureBase.if, context)).toBe(eventName === "pull_request");
      expect(evaluateWorkflowExpression(ensureBase.with["base-sha"], context)).toBe("a".repeat(40));
      expect(evaluateWorkflowExpression(ensureBase.with["fetch-ref"], context)).toBe("main");
      expect(steps.indexOf(ensureBase)).toBeLessThan(
        steps.findIndex((step: WorkflowStep) => step.name === "Setup Node environment"),
      );
    },
  );
});
