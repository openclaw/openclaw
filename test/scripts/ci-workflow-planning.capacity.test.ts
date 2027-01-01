import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { resolveShardPlans, runShardPlans } from "../../scripts/ci-run-node-test-shard.mts";
import { routeBoatNodeTestJobs } from "../../scripts/lib/ci-node-test-capacity.mts";
import {
  decodeNodeTestGroups,
  encodeNodeTestGroups,
  nodeTestVolumeEnvironment,
} from "../../scripts/lib/ci-node-test-groups-codec.mts";
import { listNodeTestConfigFiles } from "../../scripts/lib/ci-node-test-inventory.mts";
import {
  type CompactNodeTestShard,
  createNodeTestShardBundles,
  createSelectedNodeTestShardBundles,
} from "../../scripts/lib/ci-node-test-plan.mts";
import { NODE_WORKER_E2E_TEST_FILES } from "../../scripts/lib/ci-node-worker-e2e-inventory.mts";
import { createWindowsTestShards } from "../../scripts/lib/ci-windows-test-plan.mts";
import { CI_MANIFEST_FIXTURE_TARGETS } from "./ci-workflow-manifest.test-support.js";
import { createCiWorkflowPlanningFixtures } from "./ci-workflow-planning.test-support.js";
import {
  evaluateWorkflow,
  evaluateWorkflowCondition,
  evaluateWorkflowExpression,
  readBuildArtifactsTestboxWorkflow,
  readCiWorkflow,
  readWorkflow,
  readWorkflowOutputs,
  requiredWorkflowStep,
  runGit,
  runWorkflowShellScript,
  type WorkflowStep,
  writeExecutable,
} from "./ci-workflow.test-support.js";

const {
  tempDirs,
  runCiManifestFixture,
  runBundledManifest,
  planningContext,
  volumeFullPlan,
  readJsonOutput,
  resolveSelectedUiIncludes,
  runCiChangedScopeFixture,
  readFullCheckOutputs,
  runRunnerProfileFixture,
} = createCiWorkflowPlanningFixtures(afterEach, afterAll);

describe("ci workflow guards", () => {
  describe("bounded hybrid hosted offload", () => {
    function emittedHostedRows(
      outputs: Record<string, string>,
      overrides: Partial<Parameters<typeof evaluateWorkflowExpression>[1]> = {},
      rejectBlacksmith = false,
    ) {
      const context = {
        ciOnPush: "true",
        ...planningContext("push"),
        runnerBackend: "hybrid" as const,
        jobResults: { "checks-baseline-ratchets": "failure" },
        additionalNeeds: {
          "check-plan": { outputs },
          "build-artifacts": {
            result: "success" as const,
            outputs: {
              published_driver_artifact_id: "fixture-package",
            },
          },
        },
        ...overrides,
        preflightOutputs: outputs,
      };
      const sandbox = {};
      const evaluate = (
        value: unknown,
        matrix: Record<string, unknown> = {},
        inputs = context.inputs,
      ) =>
        typeof value === "string" && value.startsWith("${{")
          ? evaluateWorkflowExpression(value, { ...context, matrix, inputs }, sandbox)
          : value;
      const isSelected = (
        condition?: string,
        matrix?: Record<string, unknown>,
        inputs?: Record<string, unknown>,
      ) =>
        !condition ||
        evaluate(condition.startsWith("${{") ? condition : `\${{ ${condition} }}`, matrix, inputs);
      const rows: string[] = [];
      const hostedLabels = new Set(["ubuntu-24.04", "windows-2025", "xcode-27", "xcode-27-xlarge"]);
      for (const [name, job] of Object.entries(readCiWorkflow().jobs)) {
        const definition = job as {
          if?: string;
          uses?: string;
          with?: Record<string, unknown>;
          "runs-on": string;
          strategy?: {
            matrix: string | { include?: Record<string, unknown>[]; [key: string]: unknown };
          };
        };
        if (!isSelected(definition.if)) {
          continue;
        }
        const matrix = evaluate(definition.strategy?.matrix) as
          | {
              include?: Record<string, unknown>[];
              [key: string]: unknown;
            }
          | undefined;
        let selectedRows: Record<string, unknown>[] = [{}];
        if (matrix?.include) {
          selectedRows = matrix.include;
        } else if (matrix) {
          for (const [key, value] of Object.entries(matrix)) {
            if (key === "exclude") {
              continue;
            }
            const values = evaluate(value) as unknown[];
            selectedRows = selectedRows.flatMap((row) =>
              values.map((entry) => Object.assign({}, row, { [key]: entry })),
            );
          }
        }
        const excluded = evaluate(matrix?.exclude) as Record<string, unknown>[] | undefined;
        selectedRows = selectedRows.filter(
          (row) =>
            !excluded?.some((entry) =>
              Object.entries(entry).every(([key, value]) => row[key] === value),
            ),
        );
        const reusable = definition.uses?.startsWith("./.github/workflows/")
          ? readWorkflow(definition.uses.slice(2))
          : undefined;
        const jobs = reusable
          ? (Object.values(reusable.jobs) as Pick<typeof definition, "if" | "runs-on">[])
          : [definition];
        for (const row of selectedRows) {
          const inputs = reusable
            ? Object.fromEntries(
                Object.entries(definition.with ?? {}).map(([inputName, value]) => [
                  inputName,
                  evaluate(value, row),
                ]),
              )
            : context.inputs;
          for (const childJob of jobs) {
            if (reusable && !isSelected(childJob.if, row, inputs)) {
              continue;
            }
            const physicalRunner = evaluate(childJob["runs-on"], row, inputs);
            if (rejectBlacksmith) {
              expect(JSON.stringify(physicalRunner), name).not.toContain("blacksmith");
            }
            if (hostedLabels.has(String(physicalRunner))) {
              rows.push(name);
            }
          }
        }
      }
      return rows;
    }

    const compilerTargets = [
      "test/scripts/run-vitest-bounded.test.ts",
      "test/scripts/run-vitest-state-cleanup.test.ts",
      "test/scripts/vitest-worker-artifacts.test.ts",
      "test/scripts/test-projects-empty-native.test.ts",
    ];
    const preparedWorkspace = "src/node-host/node-worker-prepared-workspace.test.ts";
    const ordinaryEventTargets = [
      ...compilerTargets,
      "src/gateway/board-store.test.ts",
      preparedWorkspace,
      "src/infra/sqlite-capabilities.test.ts",
    ];
    const defaultRunner = "blacksmith-8vcpu-ubuntu-2404";
    function shard(
      name: string,
      predictedSeconds: number,
      memoryGiB = 0,
      {
        runner = defaultRunner,
        includePatterns,
      }: { runner?: string; includePatterns?: string[] } = {},
    ): CompactNodeTestShard {
      return {
        checkName: name,
        shardName: name,
        runner,
        predictedSeconds,
        requiresDist: false,
        groups: [
          {
            shard_name: name,
            configs: ["test/vitest/vitest.unit-fast.config.ts"],
            runner,
            requiresDist: false,
            minTotalMemoryBytes: memoryGiB * 1024 ** 3,
            includePatterns,
          },
        ],
      };
    }
    const compilerOnly = shard("compiler-only", 23, 0, { includePatterns: compilerTargets });
    // The first eligible job must win even when the compiler-only row ranks higher.
    // Put the overflow row first so selection by input order fails at both limits.
    const eligible = [
      ...Array.from({ length: 16 }, (_, i) => shard(`memory-${i + 1}`, i + 1, 12)),
      shard("wide", 17, 0, { runner: "blacksmith-32vcpu-ubuntu-2404" }),
      shard("checks-node-compact-large-5", 19),
      shard("memory-28", 20, 28),
      shard("checks-node-compact-large-9", 18),
      shard("compiler-and-memory", 21, 12, { includePatterns: compilerTargets }),
    ];
    let inventory: CompactNodeTestShard[] | undefined;

    it("retains the 16 GiB compiler floor for full Boat qualification", () => {
      const result = runBundledManifest({
        historicalCompatibility: false,
        eventName: "push",
        runnerBackend: "hybrid",
        nodeRunnerBackend: "hybrid",
        nodeTestShards: [compilerOnly],
        scopeEnv: { OPENCLAW_CI_EFFECTIVE_RUNNER_BACKEND: "boat" },
      });
      expect(
        readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include,
      ).toMatchObject([
        { check_name: compilerOnly.checkName, runner: "boat-large", cpu_budget: 2 },
      ]);
    });

    it.each([
      { limit: 1, eventName: "push" as const },
      { limit: 20, eventName: "pull_request" as const },
    ])(
      "keeps ordinary $eventName CI hosted around a $limit-start Boat allowance",
      ({ limit, eventName }) => {
        const admitted = runRunnerProfileFixture({
          configuredProfile: "boat",
          eventName,
          targetSupportsContract: true,
          boatLimits: {
            teamId: "fixture-org",
            canStart: true,
            starts: {
              day: { limit: 2400, used: 0, remaining: 2400 },
              hour: { limit: 600, used: 0, remaining: 600 },
              minute: { limit: 90, used: 0, remaining: limit },
            },
          },
        });
        expect(admitted.status, admitted.output).toBe(0);
        expect(admitted.outputs).toMatchObject({
          runner_profile: "github",
          node_runner_backend: "github",
          effective_runner_backend: "github",
          placement_runner_backend: "github",
          boat_node_job_limit: String(limit),
        });
        const workflow = readCiWorkflow();
        const { env } = requiredWorkflowStep(workflow.jobs.preflight.steps, "Build CI manifest");
        const fromProfile = (expression: unknown) =>
          evaluateWorkflowExpression(expression, {
            ...planningContext(eventName),
            steps: { runner_profile: { outputs: admitted.outputs } },
          });
        const budget = fromProfile(env.OPENCLAW_CI_BOAT_NODE_JOB_LIMIT);
        expect(budget).toBe(String(limit));
        inventory ??= expectDefined(
          createSelectedNodeTestShardBundles(ordinaryEventTargets, { runnerBackend: "github" }),
          "selected inventory",
        );
        const options = {
          bundledPlanner: true,
          historicalCompatibility: false,
          eventName,
          checkFamilyScope: eventName === "pull_request",
          changedPaths:
            eventName === "pull_request" ? ["src/infra/sqlite-capabilities.ts"] : undefined,
          runnerBackend: fromProfile(env.OPENCLAW_CI_RUNNER_BACKEND),
          nodeRunnerBackend: fromProfile(env.OPENCLAW_CI_NODE_RUNNER_BACKEND),
          runtimeJobs: true,
          bunTestRuntime: true,
          // Keep real inventory, but make placement independent of how the planner
          // packs it. The controls spend the allowance before these zero-time rows.
          nodeTestShards: [
            compilerOnly,
            shard("prepared", 22, 28, { includePatterns: [preparedWorkspace] }),
            ...eligible,
            ...inventory.map((job) => ({ ...job, predictedSeconds: 0 })),
          ],
          scopeEnv: {
            OPENCLAW_CI_EFFECTIVE_RUNNER_BACKEND: fromProfile(
              env.OPENCLAW_CI_EFFECTIVE_RUNNER_BACKEND,
            ),
          },
        };
        const baseline = runCiManifestFixture(options);
        const routed = runCiManifestFixture({
          ...options,
          scopeEnv: { ...options.scopeEnv, OPENCLAW_CI_BOAT_NODE_JOB_LIMIT: budget },
        });
        expect(baseline.status, baseline.output).toBe(0);
        expect(routed.status, routed.output).toBe(0);
        const rows = readJsonOutput(routed.outputs, "checks_node_core_nondist_matrix").include;
        const stripPlacement = ({
          runner: _runner,
          runner_label: _runnerLabel,
          cpu_budget: _cpuBudget,
          ...row
        }: Record<string, unknown>) => row;
        expect(rows.map(stripPlacement)).toEqual(
          readJsonOutput(baseline.outputs, "checks_node_core_nondist_matrix").include.map(
            stripPlacement,
          ),
        );
        const boatRows = rows.filter((row: { runner: string }) => row.runner.startsWith("boat"));
        const files = (row: { groups_gzip_base64: string }) =>
          resolveShardPlans({
            OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: row.groups_gzip_base64,
          }).flatMap((entry) => (entry.kind === "group" ? (entry.plan.includePatterns ?? []) : []));
        const checkName = (row: { check_name: string }) => row.check_name;
        const byName = (name: string) =>
          expectDefined(
            rows.find((row: { check_name: string }) => row.check_name === name),
            name,
          );
        expect(byName(compilerOnly.checkName).runner, compilerTargets.join(", ")).toBe(
          defaultRunner,
        );
        expect(inventory.flatMap((job) => files(byName(job.checkName)))).toEqual(
          expect.arrayContaining(ordinaryEventTargets),
        );
        expect(boatRows.flatMap(files)).not.toContain(preparedWorkspace);
        expect(rows.map(checkName).toSorted()).toEqual(
          options.nodeTestShards.map((job) => job.checkName).toSorted(),
        );
        const expected = eligible.toSorted(
          (a, b) => (b.predictedSeconds ?? 0) - (a.predictedSeconds ?? 0),
        );
        expect(boatRows.map(checkName)).toEqual(
          expected.slice(0, limit).map((job) => job.checkName),
        );
        expect(byName("memory-1").runner).toBe(defaultRunner);
        expect(byName("compiler-and-memory")).toMatchObject({
          runner: "boat-large",
          cpu_budget: 2,
        });
        if (limit === 20) {
          expect(byName("wide")).toMatchObject({ runner: "boat-xlarge", cpu_budget: 4 });
          expect(byName("memory-28")).toMatchObject({ runner: "boat-xlarge", cpu_budget: 2 });
          for (const name of ["checks-node-compact-large-5", "checks-node-compact-large-9"]) {
            expect(byName(name)).toMatchObject({ runner: "boat-large", cpu_budget: 4 });
          }
        }
        const hosted = emittedHostedRows(
          { ...routed.outputs, ...admitted.outputs },
          {
            eventName,
            runnerBackend: "boat",
            headRepository: "openclaw/openclaw",
            additionalNeeds: {
              "check-plan": { outputs: routed.checkPlanOutputs, result: "success" },
              "build-artifacts": {
                result: "success",
                outputs: { published_driver_artifact_id: "fixture-package" },
              },
            },
          },
          true,
        );
        if (eventName === "pull_request") {
          expect(routed.outputs.run_check_plan).toBe("true");
          expect(Object.keys(routed.checkPlanOutputs).length).toBeGreaterThan(0);
          expect(hosted).toContain("check-plan");
        } else {
          expect(hosted).toContain("build-artifacts");
        }
        expect(hosted).toContain("check-shard");
        expect(workflow.jobs.preflight.outputs.boat_node_job_limit).toBe(
          "${{ steps.runner_profile.outputs.boat_node_job_limit }}",
        );
        const job = workflow.jobs["checks-node-core-test-nondist-shard"];
        const run = requiredWorkflowStep(job.steps, "Run Node test shard");
        for (const row of rows) {
          const context = {
            ...planningContext(eventName, admitted.outputs),
            headRepository: "openclaw/openclaw",
            matrix: row,
          };
          expect(row.test_runtime_policy).toBe("bun-all");
          expect(evaluateWorkflowExpression(run.env.OPENCLAW_CI_TEST_RUNTIME_POLICY, context)).toBe(
            "bun-all",
          );
          const physical = evaluateWorkflowExpression(job["runs-on"], context);
          expect(physical).toBe(row.runner.startsWith("boat") ? row.runner : "ubuntu-24.04");
          expect(evaluateWorkflowExpression(job["runs-on"], { ...context, runAttempt: 2 })).toBe(
            "ubuntu-24.04",
          );
          if (eventName === "pull_request") {
            expect(
              evaluateWorkflowExpression(job["runs-on"], {
                ...context,
                headRepository: "fork/openclaw",
              }),
            ).toBe("ubuntu-24.04");
          }
          expect(
            evaluateWorkflowExpression(job["runs-on"], {
              ...context,
              preflightOutputs: { ...admitted.outputs, boat_node_job_limit: "" },
            }),
          ).toBe("ubuntu-24.04");
          expect(
            evaluateWorkflowExpression(job["runs-on"], {
              ...context,
              eventName: "workflow_dispatch",
              dispatchId: "full-release-validation-fixture",
              releaseRunnerGroup: "fixture-group",
            }),
          ).toEqual({ group: "fixture-group", labels: physical });
          if (row.runner.startsWith("boat")) {
            expect(["boat-large", "boat-xlarge"]).toContain(row.runner);
            expect(row.cpu_budget).toBeLessThanOrEqual(4);
          }
        }
      },
    );

    function manifestWithHostedNodeRows(
      count: number,
      options: Partial<Parameters<typeof runCiManifestFixture>[0]> = {},
    ) {
      expect(count).toBeGreaterThanOrEqual(0);
      return runCiManifestFixture({
        bundledPlanner: true,
        eventName: "push",
        historicalCompatibility: false,
        runnerBackend: "hybrid",
        nodeTestShards: Array.from({ length: count }, (_, index) => ({
          checkName: `hosted-node-${index}`,
          configs: [],
          requiresDist: false,
          runner: "ubuntu-24.04",
          shardName: `hosted-node-${index}`,
        })),
        ...options,
        scopeEnv: {
          OPENCLAW_CI_RUN_MACOS: "false",
          OPENCLAW_CI_RUN_NATIVE_I18N: "false",
          OPENCLAW_CI_RUN_UI_TESTS: "true",
          ...options.scopeEnv,
        },
      });
    }

    it("reserves tiny hybrid controls and fork owners before admitting optional hosted rows", () => {
      const eventName = "pull_request" as const;
      const changedPaths = ["src/shared/runtime.ts"];
      const options = { eventName, changedPaths, checkFamilyScope: true };
      const baseline = manifestWithHostedNodeRows(1, options);
      expect(baseline.status, baseline.output).toBe(0);
      const nodeRows = 1 + 40 - Number(baseline.outputs.hybrid_hosted_base_rows);
      expect(nodeRows).toBeGreaterThan(0);
      const sameRepository = manifestWithHostedNodeRows(nodeRows, options);
      const forkProfile = runRunnerProfileFixture({
        configuredProfile: "hybrid",
        eventName,
        headRepository: "contributor/openclaw",
        targetSupportsContract: true,
      });
      expect(forkProfile.status, forkProfile.output).toBe(0);
      const fork = manifestWithHostedNodeRows(nodeRows, {
        ...options,
        scopeEnv: {
          OPENCLAW_CI_HEAD_REPOSITORY: "contributor/openclaw",
          OPENCLAW_CI_RUNNER_BACKEND: expectDefined(
            forkProfile.outputs.placement_runner_backend,
            "fork placement backend",
          ),
          OPENCLAW_CI_RUNNER_PROFILE: expectDefined(
            forkProfile.outputs.runner_profile,
            "fork runner profile",
          ),
          OPENCLAW_CI_NODE_RUNNER_BACKEND: expectDefined(
            forkProfile.outputs.node_runner_backend,
            "fork Node backend",
          ),
        },
      });
      expect(sameRepository.status, sameRepository.output).toBe(0);
      expect(fork.status, fork.output).toBe(0);
      expect(Number(sameRepository.outputs.hybrid_hosted_base_rows)).toBe(40);
      const sameRows = emittedHostedRows(sameRepository.outputs, { eventName });
      const forkRows = emittedHostedRows(
        { ...fork.outputs, ...forkProfile.outputs },
        {
          eventName,
          headRepository: "contributor/openclaw",
        },
      );
      expect(fork.outputs).toMatchObject({
        hybrid_hosted_base_rows: "0",
        hybrid_hosted_total_rows: "0",
        hybrid_hosted_offload: "false",
        hybrid_hosted_checks: "false",
        hybrid_hosted_main_checks: "false",
      });
      for (const job of ["preflight", "ci-gate", "pr-failure-report", "check-plan"]) {
        expect(sameRows).toContain(job);
      }
      expect(sameRows).toHaveLength(Number(sameRepository.outputs.hybrid_hosted_total_rows));
      for (const job of ["preflight", "ci-gate", "pr-failure-report", "check-plan"]) {
        expect(forkRows).toContain(job);
      }
      expect(sameRepository.outputs.hybrid_hosted_offload).toBe("true");
      expect(Number(sameRepository.outputs.hybrid_hosted_total_rows)).toBeLessThanOrEqual(45);
    });

    it("runs the hosted health step from the current checkout without a sparse harness helper", () => {
      const step = readCiWorkflow().jobs.preflight.steps.find(
        (candidate: WorkflowStep) => candidate.id === "hosted_health",
      );
      const root = tempDirs.make("openclaw-hosted-health-step-");
      const helper = "scripts/lib/ci-hybrid-hosted-health.mts";
      mkdirSync(path.join(root, "scripts/lib"), { recursive: true });
      copyFileSync(helper, path.join(root, helper));
      const output = path.join(root, "output");
      const summary = path.join(root, "summary");
      const result = runWorkflowShellScript(step.run, {
        cwd: root,
        env: {
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
          GITHUB_REPOSITORY: "openclaw/openclaw",
          GITHUB_RUN_ID: "1",
          GH_TOKEN: "",
        },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(readFileSync(output, "utf8")).toBe("healthy=false\n");
      expect(readFileSync(summary, "utf8")).toContain("hosted-health-unavailable");
      for (const eventName of ["workflow_dispatch", "push", "pull_request"] as const) {
        expect(
          evaluateWorkflowCondition(step.if, {
            ...planningContext(eventName),
            runnerBackend: "hybrid",
            ref: "refs/heads/main",
            steps: {
              runner_profile: {
                outputs: runRunnerProfileFixture({
                  configuredProfile: "hybrid",
                  eventName,
                  targetSupportsContract: true,
                }).outputs,
              },
              changed_scope: {
                outputs: {
                  run_node: "true",
                  run_node_fast_only: "false",
                  run_windows: "true",
                },
              },
            },
          }),
        ).toBe(eventName !== "workflow_dispatch");
      }
    });

    it.each([
      {
        eventName: "push" as const,
        ref: "refs/heads/main",
        windows: false,
        admitted: true,
        healthProbe: true,
      },
      {
        eventName: "push" as const,
        ref: "refs/heads/feature",
        windows: false,
        admitted: false,
        healthProbe: false,
      },
      {
        eventName: "pull_request" as const,
        ref: "refs/pull/1/merge",
        windows: true,
        admitted: false,
        healthProbe: true,
      },
    ])(
      "requires a measured workload with slack ($eventName, Windows=$windows, $ref)",
      ({ eventName, ref, windows, admitted, healthProbe }) => {
        const manifest = manifestWithHostedNodeRows(0, {
          eventName,
          selectedTestTargets: CI_MANIFEST_FIXTURE_TARGETS.windows,
          changedPaths: ["src/commands/doctor-config-preflight.plugin-persistence.test.ts"],
          changedCoreTestSupport: true,
          changedPlannerDependencies: [
            "src/commands/doctor-config-preflight.plugin-persistence.test.ts",
          ],
          nodeTestShards: [
            {
              checkName: "native-tail",
              shardName: "native-tail",
              configs: [],
              requiresDist: false,
              runner: "blacksmith-16vcpu-ubuntu-2404",
              planConcurrency: 1,
              predictedSeconds: 500,
            },
          ],
          scopeEnv: {
            GITHUB_REF: ref,
            OPENCLAW_CI_RUN_WINDOWS: String(windows),
            OPENCLAW_CI_HOSTED_HEALTHY: "true",
          },
        });
        expect(manifest.status, manifest.output).toBe(0);
        expect(manifest.outputs.run_check).toBe("true");
        expect(manifest.outputs.run_checks_windows).toBe(
          String(eventName !== "pull_request" && windows),
        );
        expect(manifest.outputs.hybrid_hosted_checks).toBe(String(admitted));
        if (eventName === "pull_request") {
          expect(manifest.outputs.changed_core_test_paths_json).toBe(
            '["src/commands/doctor-config-preflight.plugin-persistence.test.ts"]',
          );
        }
        const hosted = emittedHostedRows(manifest.outputs, { eventName, ref });
        expect(Number(manifest.outputs.hybrid_hosted_total_rows)).toBe(hosted.length);
        expect(hosted.filter((name) => name === "check-test-types-hosted-core-shard")).toHaveLength(
          admitted ? 5 : 0,
        );
        expect(manifest.outputs.hybrid_hosted_main_checks).toBe(
          String(admitted && eventName === "push"),
        );
        const checkRunner = readCiWorkflow().jobs["check-shard"]["runs-on"];
        for (const task of ["lint", "test-types"]) {
          expect(
            evaluateWorkflow(checkRunner, {
              eventName,
              ref,
              runnerBackend: "hybrid",
              preflightOutputs: manifest.outputs,
              matrix: {
                task,
                runner: "blacksmith-16vcpu-ubuntu-2404",
                runner_label: "blacksmith-4vcpu-ubuntu-2404",
              },
            }),
          ).toBe(
            admitted && eventName === "push" ? "ubuntu-24.04" : "blacksmith-4vcpu-ubuntu-2404",
          );
        }
        expect(
          evaluateWorkflow(readCiWorkflow().jobs["build-artifacts"]["runs-on"], {
            eventName,
            ref,
            runnerBackend: "hybrid",
            preflightOutputs: manifest.outputs,
          }),
        ).toBe("blacksmith-4vcpu-ubuntu-2404");
        const step = readCiWorkflow().jobs.preflight.steps.find(
          (candidate: WorkflowStep) => candidate.id === "hosted_health",
        );
        expect(
          evaluateWorkflowCondition(step.if, {
            ...planningContext(eventName),
            ref,
            runnerBackend: "hybrid",
            steps: {
              runner_profile: {
                outputs: runRunnerProfileFixture({
                  configuredProfile: "hybrid",
                  eventName,
                  targetSupportsContract: true,
                }).outputs,
              },
              changed_scope: {
                outputs: {
                  run_node: "true",
                  run_node_fast_only: "false",
                  run_windows: String(windows),
                },
              },
            },
          }),
        ).toBe(healthProbe);
      },
    );

    it("runs security after preflight failures and skips a cancelled workflow", () => {
      const job = readCiWorkflow().jobs["security-fast"];
      expect(job.needs).toEqual(["preflight"]);
      const context = {
        ...planningContext("push"),
        runnerBackend: "hybrid" as const,
        failed: true,
      };
      expect(evaluateWorkflowExpression(job.if, context)).toBe(true);
      expect(evaluateWorkflowExpression(job["runs-on"], context)).toBe(
        "blacksmith-2vcpu-ubuntu-2404",
      );
      expect(evaluateWorkflowExpression(job.if, { ...context, cancelled: true })).toBe(false);
    });
  });

  it.each([false, true])(
    "keeps Node checks for update and state test changes (production=%s)",
    (production) => {
      const result = runBundledManifest({
        eventName: "pull_request",
        changedPaths: [
          "src/update/prepare-iroh.test-support.ts",
          "src/state/state-upgrade-startup.test.ts",
          "src/cli/update-cli/update-command-original-service.test.ts",
          ...(production ? ["src/update/prepare-git.ts"] : []),
        ],
      });
      expect(result.outputs.run_docker_seed_e2e).toBe(String(production));
      expect(result.outputs.docker_seed_lanes).toBe(production ? "release-update-survivor" : "");
      expect(result.outputs.run_checks_node_core_nondist).toBe("true");
      expect(
        readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include.length,
      ).toBeGreaterThan(0);
    },
  );

  it.each<{
    eventName: "pull_request" | "push" | "workflow_dispatch";
    production: boolean;
    expected: boolean;
    legacyPlanner?: boolean;
    releaseGate?: boolean;
    invalid?: boolean;
  }>([
    { eventName: "pull_request" as const, production: false, expected: false },
    { eventName: "pull_request" as const, production: true, expected: false },
    { eventName: "workflow_dispatch", releaseGate: true, production: false, expected: false },
    { eventName: "workflow_dispatch", releaseGate: true, production: true, expected: false },
    { eventName: "push" as const, production: false, expected: true },
    { eventName: "workflow_dispatch" as const, production: false, expected: true },
    { eventName: "push", production: false, expected: true, legacyPlanner: true },
    { eventName: "workflow_dispatch", production: false, expected: true, legacyPlanner: true },
    {
      eventName: "pull_request",
      production: true,
      expected: false,
      legacyPlanner: true,
      invalid: true,
    },
    {
      eventName: "workflow_dispatch",
      releaseGate: true,
      production: true,
      expected: false,
      legacyPlanner: true,
      invalid: true,
    },
  ])(
    "routes published-upgrade proof for $eventName (production=$production, legacy=$legacyPlanner, releaseGate=$releaseGate)",
    (options) => {
      const changedPaths = [
        "src/commands/doctor-config-preflight.admission.process.test.ts",
        "src/commands/doctor-config-runtime.test-support.ts",
        ...(options.production ? ["src/commands/doctor-config-preflight.ts"] : []),
      ];
      const result = runCiManifestFixture({
        bundledPlanner: true,
        runNode: false,
        changedPaths,
        eventName: options.eventName,
        releaseGate: options.releaseGate,
        scopeEnv: { GITHUB_REF: "refs/heads/main" },
        ...(options.legacyPlanner ? { dockerSeedPlannerSource: "export {};" } : {}),
      });
      if (options.invalid) {
        expect(result.status, result.output).toBe(1);
        expect(result.output).toContain("Current PR CI requires the Docker owner selector");
        expect(result.outputs.run_docker_seed_e2e).toBeUndefined();
        return;
      }
      expect(result.status, result.output).toBe(0);
      expect(result.outputs.run_docker_seed_e2e).toBe(String(options.expected));
      expect(result.outputs.docker_seed_lanes).toBe(
        options.eventName === "workflow_dispatch" && !options.releaseGate && !options.legacyPlanner
          ? "published-upgrade-survivor mcp-channels cron-mcp-cleanup mcp-code-mode-gateway mcp-docker-custody update-channel-switch"
          : options.expected
            ? "published-upgrade-survivor"
            : "",
      );
    },
  );

  it.each([
    { repository: "openclaw/openclaw", ref: "refs/heads/main", expected: true },
    { repository: "openclaw/openclaw", ref: "refs/heads/feature", expected: false },
    { repository: "fork/openclaw", ref: "refs/heads/main", expected: false },
  ])(
    "gates only canonical main pushes admitted by CI ($repository $ref)",
    ({ repository, ref, expected }) => {
      const push = readCiWorkflow().on.push;
      expect(push.branches).toEqual(["main"]);
      expect(push).not.toHaveProperty("paths");
      expect(push["paths-ignore"]).toEqual(["**/*.md", "docs/**"]);
      const result = runBundledManifest({
        eventName: "push",
        repository,
        changedPaths: ["scripts/e2e/docker-openai-seed.ts"],
        scopeEnv: { GITHUB_REF: ref },
      });
      expect(result.outputs.run_docker_seed_e2e).toBe(String(expected));
      expect(result.outputs.docker_seed_lanes).toBe(expected ? "published-upgrade-survivor" : "");
    },
  );

  it.each([
    {
      eventName: "pull_request" as const,
      changedPaths: ["extensions/qa-lab/src/ci-smoke-plan.ts"],
      qa: true,
      performance: false,
    },
    {
      eventName: "pull_request" as const,
      changedPaths: ["extensions/telegram/src/monitor.polling-stop.test.ts"],
      qa: false,
      performance: false,
    },
    {
      eventName: "push" as const,
      changedPaths: ["extensions/telegram/src/monitor.polling-stop.test.ts"],
      qa: true,
      performance: false,
    },
    {
      eventName: "workflow_dispatch" as const,
      releaseGate: true,
      changedPaths: ["extensions/telegram/src/monitor.polling-stop.test.ts"],
      qa: true,
      performance: true,
    },
    {
      eventName: "workflow_dispatch" as const,
      releaseGate: true,
      changedPaths: ["src/cli/cron-cli/shared.ts"],
      qa: false,
      performance: true,
    },
    { eventName: "push" as const, changedPaths: ["ui/src/main.ts"], qa: false, performance: true },
    {
      eventName: "push" as const,
      changedPaths: ["src/gateway/control-ui-route-preloads.ts"],
      qa: false,
      performance: true,
    },
    { eventName: "push" as const, changedPaths: null, qa: true, performance: true },
    {
      eventName: "workflow_dispatch" as const,
      changedPaths: ["src/cli/cron-cli/shared.ts"],
      qa: true,
      performance: true,
    },
  ])("selects owner/release coverage for $eventName $changedPaths", (fixture) => {
    const performanceRoot = tempDirs.make("openclaw-ci-performance-owner-");
    mkdirSync(path.join(performanceRoot, "ui"));
    mkdirSync(path.join(performanceRoot, "src/gateway"), { recursive: true });
    writeFileSync(
      path.join(performanceRoot, "ui/vite.config.ts"),
      'import "../src/gateway/control-ui-route-preloads.ts";\n',
    );
    writeFileSync(path.join(performanceRoot, "src/gateway/control-ui-route-preloads.ts"), "");
    const plannerUrl = pathToFileURL(
      path.resolve("scripts/lib/ci-changed-node-test-plan.mts"),
    ).href;
    const result = runCiManifestFixture({
      ...fixture,
      bundledPlanner: true,
      historicalCompatibility: false,
      changedPlannerSource: `
        import { hasQaSmokeAffectingChange, hasControlUiPerformanceAffectingChange as performance } from ${JSON.stringify(plannerUrl)};
        export { hasQaSmokeAffectingChange };
        export const hasControlUiPerformanceAffectingChange = paths => performance(paths, { cwd: ${JSON.stringify(performanceRoot)} });
        export const createChangedNodeTestShards = () => [];
      `,
    });
    expect(result.status, result.output).toBe(0);
    expect(result.outputs.run_qa_smoke_ci).toBe(String(fixture.qa));
    expect(result.outputs.run_control_ui_performance).toBe(String(fixture.performance));
  });

  it.each([
    { eventName: "pull_request" as const, releaseGate: false, proof: false },
    { eventName: "push" as const, releaseGate: false, proof: true },
    { eventName: "workflow_dispatch" as const, releaseGate: false, proof: true },
    { eventName: "workflow_dispatch" as const, releaseGate: true, proof: false },
  ])("routes proof and boundary coverage for $eventName (releaseGate=$releaseGate)", (fixture) => {
    const manifest = runCiManifestFixture({
      ...fixture,
      bundledPlanner: true,
      selectedTestTargets: Object.values(CI_MANIFEST_FIXTURE_TARGETS).flat(),
      historicalCompatibility: false,
      changedPaths: [
        "package.json",
        "scripts/e2e/docker-openai-seed.ts",
        "extensions/qa-lab/src/ci-smoke-plan.ts",
        "src/sqlite-session-owner.ts",
      ],
      scopeEnv: {
        GITHUB_REF: "refs/heads/main",
        OPENCLAW_CI_RUN_UI_TESTS: "true",
        OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40),
      },
    });
    expect(manifest.status, manifest.output).toBe(0);
    expect(manifest.outputs.run_proof_tier).toBe(String(fixture.proof));
    expect(manifest.outputs.run_sqlite_session_lifecycle).toBe("true");
    expect(manifest.outputs.run_docker_seed_e2e).toBe("true");
    expect(manifest.outputs.run_qa_smoke_ci).toBe("true");
    for (const flag of ["run_ui_tests", "run_ui_e2e"]) {
      expect(manifest.outputs[flag], flag).toBe("true");
    }
    expect(manifest.outputs.run_checks_windows).toBe(String(fixture.eventName !== "pull_request"));
    expect(manifest.outputs.run_build_artifacts).toBe("true");
    expect(manifest.outputs.run_checks_node_core_dist).toBe("false");
    expect(manifest.outputs.run_channel_contracts_shards).toBe(String(fixture.proof));
    const nodeRows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
    expect(nodeRows).toContainEqual(
      expect.objectContaining(
        fixture.proof
          ? {
              check_name: "bundled-node-plan",
              env: expect.objectContaining({ OPENCLAW_CI_TEST_PROOF_TIER: "true" }),
            }
          : { check_name: "changed-owner-plan" },
      ),
    );

    const workflow = readCiWorkflow();
    const context = {
      ...fixture,
      repository: "openclaw/openclaw",
      runAttempt: 1,
      preflightOutputs: manifest.outputs,
      steps: {
        dist_build: { outputs: {}, outcome: "success" as const },
        built_artifact_checks: { outputs: {}, outcome: "success" as const },
        built_verification_ready: { outputs: {}, outcome: "success" as const },
      },
    };
    const evaluateCondition = (expression: string) =>
      evaluateWorkflowExpression(
        expression.startsWith("${{") ? expression : `\${{ ${expression} }}`,
        context,
      );
    expect(evaluateCondition(workflow.jobs["checks-ui-e2e"].if)).toBe(true);
    expect(evaluateCondition(workflow.jobs["checks-ui-e2e-real-gateway"].if)).toBe(
      fixture.eventName !== "pull_request",
    );
    const steps = workflow.jobs["build-artifacts"].steps as WorkflowStep[];
    const verifiers = requiredWorkflowStep(steps, "Run built artifact checks");
    for (const name of [
      "RUN_DOCTOR_PLUGIN_INDEX",
      "RUN_DISCORD_COMPONENT_PROOF",
      "RUN_GATEWAY_WATCH",
    ]) {
      expect(String(evaluateWorkflowExpression(verifiers.env?.[name], context)), name).toBe(
        String(fixture.proof),
      );
    }
    expect(evaluateWorkflowExpression(verifiers.env?.RUN_TUI_PTY, context)).toBe("false");
    expect(String(evaluateWorkflowExpression(verifiers.env?.RUN_CHANNELS, context))).toBe(
      String(fixture.proof),
    );
    for (const name of ["RUN_CORE_SUPPORT_BOUNDARY"]) {
      expect(String(evaluateWorkflowExpression(verifiers.env?.[name], context)), name).toBe(
        "false",
      );
    }
    expect(evaluateWorkflowExpression(verifiers.env?.CHANNEL_NODE_OPTIONS, context)).toBe(
      "--max-old-space-size=8192",
    );
    expect(evaluateWorkflowExpression(verifiers.env?.CHANNEL_MAX_WORKERS, context)).toBe("1");
    for (const name of [
      "Verify built browser native host",
      "Upload Discord component attachment proof",
      "Upload gateway watch regression artifacts",
    ]) {
      const step = expectDefined(
        steps.find((candidate) => candidate.name === name),
        name,
      );
      expect(evaluateCondition(expectDefined(step.if, name)), name).toBe(fixture.proof);
    }
  });

  it.each([
    { file: "scripts/test-built-source-verifiers.mts", selected: true },
    { file: "scripts/run-vitest.mjs", selected: false },
  ])("selects shared source verifier ownership for $file", ({ file, selected }) => {
    const boundary = "test/extension-test-boundary.test.ts";
    const planner = pathToFileURL(path.resolve("scripts/lib/ci-changed-node-test-plan.mts")).href;
    const manifest = runBundledManifest({
      historicalCompatibility: false,
      eventName: "pull_request",
      changedPaths: [file, boundary],
      selectedTestTargets: [boundary],
      targetFiles: [boundary, "test/vitest/vitest.boundary.config.ts"],
      changedPlannerSource: `export {
        createChangedNodeTestShards,
        hasBuildArtifactAffectingChange,
        hasSqliteSessionLifecycleAffectingChange,
      } from ${JSON.stringify(planner)};`,
      scopeEnv: {
        OPENCLAW_CI_RUN_WINDOWS: "false",
        OPENCLAW_CI_RUN_UI_TESTS: "false",
        OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40),
      },
    });
    expect(manifest.outputs.run_built_source_verifiers).toBe(String(selected));
    expect(manifest.outputs.run_build_artifacts).toBe(String(selected));
    expect(manifest.outputs.run_proof_tier).toBe("false");
    expect(manifest.outputs.run_checks_node_core_dist).toBe("false");
    const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
    expect(rows.map((row: { check_name: string }) => row.check_name)).toEqual(
      selected ? [] : ["checks-node-changed-boundary"],
    );
    const workflow = readCiWorkflow();
    expect(workflow.jobs.preflight.outputs.run_built_source_verifiers).toBe(
      "${{ steps.manifest.outputs.run_built_source_verifiers }}",
    );
    const verifiers = requiredWorkflowStep(
      workflow.jobs["build-artifacts"].steps,
      "Run built artifact checks",
    );
    const context = planningContext("pull_request", manifest.outputs);
    for (const flag of ["RUN_CHANNELS", "RUN_CORE_SUPPORT_BOUNDARY"]) {
      expect(evaluateWorkflowExpression(verifiers.env[flag], context), flag).toBe(selected);
    }
  });

  it.each([
    {
      file: "extensions/browser/src/browser/extension-install.native-host.e2e.test.ts",
      output: "run_browser_native_host",
      build: true,
    },
    {
      file: "test/scripts/doctor-config-preflight-plugin-index.built-cli.e2e.test.ts",
      protectedOptIn: true,
      output: "run_doctor_plugin_index",
      build: true,
    },
    {
      file: "test/e2e/qa-lab/plugins/discord-show-widget-contextual-presenter.e2e.test.ts",
      protectedOptIn: true,
      output: "run_discord_component_proof",
      build: true,
    },
    {
      file: "test/scripts/check-gateway-watch-regression.test.ts",
      output: "run_gateway_watch",
      build: true,
    },
    { file: "src/tui/tui-pty-local.e2e.test.ts", output: "run_tui_pty", build: true },
    {
      file: "test/scripts/sqlite-sessions-transcripts-flip-proof.built-cli.e2e.test.ts",
      protectedOptIn: true,
      output: "run_sqlite_session_lifecycle",
      build: true,
    },
    ...[
      "test/scripts/build-all.test.ts",
      "test/scripts/tsdown-build.test.ts",
      "test/scripts/dist-artifact-ownership.test.ts",
      "test/scripts/write-plugin-sdk-entry-dts.test.ts",
      "test/scripts/write-unified-entry-dts.test.ts",
      "test/scripts/check-openclaw-package-tarball.test.ts",
    ].map((file) => ({ file, output: null, build: true })),
  ])("admits only selected artifact owners for $file", (scenario) => {
    const { file, output, build } = scenario;
    const sourcePaths =
      "protectedOptIn" in scenario ? [[file], ["scripts/lib/ci-node-test-plan.mts"]] : [[file]];
    const eventKinds = [
      { eventName: "pull_request", releaseGate: false },
      { eventName: "workflow_dispatch", releaseGate: true },
    ] as const;
    const events = eventKinds.flatMap(({ eventName, releaseGate }) =>
      sourcePaths.map((changedPaths) => ({ eventName, releaseGate, changedPaths })),
    );
    for (const { eventName, releaseGate, changedPaths } of events) {
      const manifest = runBundledManifest({
        historicalCompatibility: false,
        eventName,
        releaseGate,
        changedPaths,
        selectedTestTargets: [file],
        scopeEnv: {
          OPENCLAW_CI_RUN_WINDOWS: "false",
          OPENCLAW_CI_RUN_UI_TESTS: "false",
          OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40),
        },
      });
      expect(manifest.outputs.run_proof_tier).toBe("false");
      expect(manifest.outputs.run_build_artifacts).toBe(String(build));
      expect(manifest.outputs.run_checks_node_core_dist).toBe("false");
      expect(manifest.outputs.run_channel_contracts_shards).toBe("false");
      for (const flag of [
        "run_browser_native_host",
        "run_doctor_plugin_index",
        "run_discord_component_proof",
        "run_gateway_watch",
        "run_tui_pty",
        "run_sqlite_session_lifecycle",
      ]) {
        expect(manifest.outputs[flag], `${eventName}: ${flag}`).toBe(String(output === flag));
      }
      const workflow = readCiWorkflow();
      const context = {
        ...planningContext(eventName, manifest.outputs),
        steps: {
          dist_build: { outputs: {}, outcome: "success" as const },
          built_artifact_checks: { outputs: {}, outcome: "success" as const },
          built_verification_ready: { outputs: {}, outcome: "success" as const },
        },
      };
      const steps = workflow.jobs["build-artifacts"].steps as WorkflowStep[];
      const verifiers = requiredWorkflowStep(steps, "Run built artifact checks");
      for (const [flag, variable] of [
        ["run_doctor_plugin_index", "RUN_DOCTOR_PLUGIN_INDEX"],
        ["run_discord_component_proof", "RUN_DISCORD_COMPONENT_PROOF"],
        ["run_gateway_watch", "RUN_GATEWAY_WATCH"],
        ["run_tui_pty", "RUN_TUI_PTY"],
        ["run_sqlite_session_lifecycle", "RUN_SQLITE_SESSION_LIFECYCLE"],
      ] as const) {
        expect(evaluateWorkflowExpression(verifiers.env?.[variable], context), variable).toBe(
          String(output === flag),
        );
      }
      expect(evaluateWorkflowExpression(verifiers.env?.RUN_CHANNELS, context)).toBe(false);
      for (const [flag, name] of [
        ["run_browser_native_host", "Verify built browser native host"],
        ["run_discord_component_proof", "Upload Discord component attachment proof"],
        ["run_gateway_watch", "Upload gateway watch regression artifacts"],
      ] as const) {
        const step = expectDefined(
          steps.find((candidate) => candidate.name === name),
          name,
        );
        const condition = expectDefined(step.if, name);
        expect(
          evaluateWorkflowExpression(
            condition.startsWith("${{") ? condition : `\${{ ${condition} }}`,
            context,
          ),
          name,
        ).toBe(output === flag);
      }
    }
  });

  it.each([
    {
      label: "current push",
      eventName: "push" as const,
      historicalCompatibility: false,
      allowed: false,
    },
    {
      label: "unnamed frozen target",
      eventName: "workflow_dispatch" as const,
      historicalCompatibility: false,
      allowed: false,
    },
    {
      label: "historical target",
      eventName: "workflow_dispatch" as const,
      historicalCompatibility: true,
      allowed: true,
    },
    {
      label: "release candidate",
      eventName: "workflow_dispatch" as const,
      historicalCompatibility: false,
      releaseCandidateCompatibility: true,
      allowed: true,
    },
    {
      label: "target context",
      eventName: "workflow_dispatch" as const,
      historicalCompatibility: false,
      targetContextCompatibility: true,
      allowed: true,
    },
  ])("admits a missing channel policy only for named frozen compatibility: $label", (fixture) => {
    const manifest = runCiManifestFixture({
      ...fixture,
      bundledPlanner: true,
      sourceChannelPolicy: false,
    });
    expect(manifest.status, manifest.output).toBe(fixture.allowed ? 0 : 1);
    if (fixture.allowed) {
      expect(readJsonOutput(manifest.outputs, "source_channel_test_env_json")).toEqual({
        NODE_OPTIONS: "--max-old-space-size=8192",
        OPENCLAW_VITEST_MAX_WORKERS: "1",
      });
    } else {
      expect(manifest.output).toContain(
        "Current CI target does not export SOURCE_CHANNEL_TEST_POLICY",
      );
      expect(manifest.outputs.source_channel_test_env_json).toBeUndefined();
    }
  });

  it("uses target-owned Windows shards on every runner backend and preserves frozen plans", () => {
    const workflow = readCiWorkflow();
    const job = workflow.jobs["checks-windows"];
    const runStep = requiredWorkflowStep(
      job.steps,
      "Run ${{ matrix.task }} (${{ matrix.runtime }})",
    );
    for (const runnerBackend of ["", "blacksmith", "github", "hybrid", "runson"] as const) {
      for (const eventName of ["push", "schedule", "workflow_dispatch"] as const) {
        for (const runAttempt of [1, 2]) {
          expect(evaluateWorkflow(job["runs-on"], { runnerBackend, eventName, runAttempt })).toBe(
            "windows-2025",
          );
        }
      }
      const qualification = {
        eventName: "workflow_dispatch" as const,
        runnerBackend,
        preflightOutputs: {
          ci_qualification: "true",
          qualification_runner_backend: runnerBackend,
        },
        releaseRunnerGroup: "test-group",
      };
      expect(evaluateWorkflow(job["runs-on"], qualification)).toBe("windows-2025");
      expect(
        evaluateWorkflow(job["runs-on"], {
          ...qualification,
          dispatchId: "full-release-validation-test",
        }),
      ).toEqual({ group: "test-group", labels: "windows-2025" });
    }
    for (const [runnerEnvironment, workers] of [
      ["github-hosted", 1],
      ["self-hosted", 4],
    ] as const) {
      expect(evaluateWorkflow(runStep.env.OPENCLAW_VITEST_MAX_WORKERS, { runnerEnvironment })).toBe(
        workers,
      );
    }
    const blacksmith = runBundledManifest({
      eventName: "push",
      historicalCompatibility: false,
      runnerBackend: "blacksmith",
    });
    const expectedWindowsMatrix = Array.from({ length: 5 }, (_, index) =>
      expect.objectContaining({
        check_name: `checks-windows-node-test-${index + 1}`,
        targets: [`test/windows-part-${index + 1}.test.ts`],
        predicted_seconds: 400,
      }),
    );
    for (const [label, manifest] of [["Blacksmith", blacksmith]] as const) {
      expect(readJsonOutput(manifest.outputs, "checks_windows_matrix").include, label).toEqual(
        expectedWindowsMatrix,
      );
    }
    const frozen = runBundledManifest({ windowsPlanner: false });
    expect(readJsonOutput(frozen.outputs, "checks_windows_matrix").include).toEqual([
      { check_name: "checks-windows-node-test-1", runtime: "node", task: "test-1" },
      { check_name: "checks-windows-node-test-2", runtime: "node", task: "test-2" },
    ]);
    const plannedRows = createWindowsTestShards(
      JSON.parse(readFileSync("package.json", "utf8")).scripts,
      { includePrExemptRuntimeTests: true },
    );
    const manifestRows: Array<{ check_name: string; runtime: string }> = [
      blacksmith,
      frozen,
    ].flatMap((manifest) => readJsonOutput(manifest.outputs, "checks_windows_matrix").include);
    expect(manifestRows.every((row) => row.runtime === "node")).toBe(true);
    for (const matrix of [...plannedRows, ...manifestRows]) {
      const jobName = evaluateWorkflow(workflow.jobs["checks-windows"].name, {
        eventName: "workflow_dispatch",
        matrix,
      });
      expect(jobName).toMatch(/^checks-windows-node-.+$/u);
    }
    expect(runStep.run).toContain('scripts?.["test:windows:ci:1"]');
    expect(runStep.run).toContain('scripts?.["test:windows:ci:2"]');
    expect(runStep.run).toContain("pnpm test:windows:ci");
    expect(runStep.run).toContain("target's combined Windows suite ran in test-1");
    expect(runStep.run).not.toContain("pnpm test:windows:ci:3");
  });

  it("registers both cleanup owners in the third Mac partition", () => {
    const scripts = JSON.parse(readFileSync("package.json", "utf8")).scripts;
    expect(scripts["test:macos:ci:3"].split(" ")).toEqual([
      "node",
      "scripts/test-projects.mts",
      "src/commands/cleanup-path-dependencies.test.ts",
      "src/commands/cleanup-live-state.test.ts",
    ]);
    expect(scripts["test:macos:ci"].split(" && ")).toEqual(
      [1, 2, 3].map((part) => `pnpm test:macos:ci:${part}`),
    );
  });

  it.each([
    ["src/commands/cleanup-path-dependencies.ts", true],
    ["src/commands/cleanup-path-dependencies.test.ts", true],
    ["src/commands/cleanup-live-state.test.ts", true],
    ["src/commands/cleanup-plan.ts", true],
    ["src/commands/cleanup-workspace-plan.ts", true],
    ["src/commands/cleanup-utils.ts", true],
    ["src/commands/uninstall.ts", true],
    ["src/commands/reset.ts", true],
    ["src/config/defaults.ts", false],
    ["package.json", false],
  ] as const)("selects only Mac cleanup proof for PR input %s (%s)", (changedPath, selected) => {
    const manifest = runBundledManifest({
      eventName: "pull_request",
      changedPaths: [changedPath],
      scopeEnv: { OPENCLAW_CI_RUN_MACOS: "false", OPENCLAW_CI_RUN_MACOS_NODE: "false" },
    });
    expect(manifest.outputs.run_macos_node).toBe(String(selected));
    expect(readJsonOutput(manifest.outputs, "macos_node_matrix").include).toEqual(
      selected ? [{ check_name: "macos-node-3", runtime: "node", task: "test-3" }] : [],
    );
    expect(manifest.outputs.run_macos_swift).toBe("false");
    expect(manifest.outputs.run_ios_build).toBe("false");
    expect(
      evaluateWorkflow(readCiWorkflow().jobs["macos-node"].if, {
        eventName: "pull_request",
        preflightOutputs: manifest.outputs,
      }),
    ).toBe(selected);
  });

  it("does not request cleanup proof from a historical two-partition target", () => {
    const manifest = runBundledManifest({
      eventName: "pull_request",
      macosNodeParts: 2,
      changedPaths: ["src/commands/cleanup-live-state.test.ts"],
    });
    expect(manifest.outputs.run_macos_node).toBe("false");
    expect(readJsonOutput(manifest.outputs, "macos_node_matrix").include).toEqual([]);
  });

  it.each(["push", "schedule"] as const)(
    "keeps every Mac partition for a %s with cleanup changes",
    (eventName) => {
      const manifest = runBundledManifest({
        eventName,
        changedPaths: ["src/commands/cleanup-live-state.test.ts"],
      });
      expect(readJsonOutput(manifest.outputs, "macos_node_matrix").include).toEqual(
        [1, 2, 3].map((part) => ({
          check_name: `macos-node-${part}`,
          runtime: "node",
          task: `test-${part}`,
        })),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "executes each Mac partition once and keeps historical coverage",
    () => {
      const workflow = readCiWorkflow();
      const job = workflow.jobs["macos-node"];
      const runStep = requiredWorkflowStep(job.steps, "TS tests (macOS)");
      const cwd = tempDirs.make("macos-partition-routing-");
      const bin = path.join(cwd, "bin");
      mkdirSync(bin);
      writeFileSync(path.join(bin, "pnpm"), '#!/bin/sh\nprintf "selected=%s\\n" "$*"\n');
      chmodSync(path.join(bin, "pnpm"), 0o755);
      for (const partsSupported of [2, true, false] as const) {
        const manifest = runBundledManifest({
          eventName: "workflow_dispatch",
          historicalCompatibility: !partsSupported,
          macosNodeParts: partsSupported,
          runnerBackend: "github",
        });
        const rows = readJsonOutput(manifest.outputs, "macos_node_matrix").include as Array<{
          task: string;
        }>;
        expect(rows.map(({ task }) => task)).toEqual(
          partsSupported === 2
            ? ["test-1", "test-2"]
            : partsSupported
              ? ["test-1", "test-2", "test-3"]
              : ["test"],
        );
        const commands = rows.map(({ task }) => {
          const result = runWorkflowShellScript(runStep.run, {
            cwd,
            env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, TASK: task },
          });
          expect(result.status, result.stdout + result.stderr).toBe(0);
          return result.stdout.match(/^selected=(.*)$/m)?.[1];
        });
        expect(commands).toEqual(
          partsSupported === 2
            ? ["test:macos:ci:1", "test:macos:ci:2"]
            : partsSupported
              ? ["test:macos:ci:1", "test:macos:ci:2", "test:macos:ci:3"]
              : ["test:macos:ci"],
        );
      }
      expect(job.strategy["max-parallel"]).toBe(3);
      expect(runStep.env.OPENCLAW_VITEST_MAX_WORKERS).toBe(2);
      const cleanup = runBundledManifest({
        eventName: "pull_request",
        changedPaths: ["src/commands/cleanup-live-state.test.ts"],
      });
      const [cleanupRow] = readJsonOutput(cleanup.outputs, "macos_node_matrix").include;
      const cleanupRun = runWorkflowShellScript(runStep.run, {
        cwd,
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          TASK: cleanupRow.task,
        },
      });
      expect(cleanupRun.status, cleanupRun.stdout + cleanupRun.stderr).toBe(0);
      expect(cleanupRun.stdout.match(/^selected=(.*)$/m)?.[1]).toBe("test:macos:ci:3");
    },
  );

  it.each([
    {
      buildImpact: false,
      uiE2e: false,
      distRequired: false,
      nativePaths: [],
      nativeChecks: { macos: false, ios: false, android: false },
    },
    {
      buildImpact: true,
      uiE2e: true,
      distRequired: false,
      nativePaths: ["apps/shared/OpenClawKit/Sources/OpenClawKit/Example.swift"],
      nativeChecks: { macos: true, ios: true, android: false },
    },
    {
      buildImpact: false,
      uiE2e: false,
      distRequired: true,
      nativePaths: ["apps/android/app/src/main/java/Example.kt"],
      nativeChecks: { macos: false, ios: false, android: true },
    },
  ])(
    "composes static and native coverage without broad PR runtime jobs (build=$buildImpact, UI=$uiE2e, dist=$distRequired)",
    ({ buildImpact, uiE2e, distRequired, nativePaths, nativeChecks }) => {
      const runnerProfile = buildImpact || distRequired ? "hybrid" : "blacksmith";
      const selectedTestTargets = uiE2e
        ? Object.values(CI_MANIFEST_FIXTURE_TARGETS).flat()
        : ["src/owner.test.ts"];
      const manifest = runCiManifestFixture({
        selectedTestTargets,
        runnerProfile,
        bundledPlanner: true,
        eventName: "pull_request",
        changedPaths: [
          buildImpact ? "src/fixture.ts" : "src/plugins/contracts/fixture-a.test.ts",
          ...nativePaths,
        ],
        scopeEnv: {
          OPENCLAW_CI_RUN_UI_TESTS: String(uiE2e),
          OPENCLAW_CI_RUN_MACOS: String(nativeChecks.macos),
          OPENCLAW_CI_RUN_IOS_BUILD: String(nativeChecks.ios),
          OPENCLAW_CI_RUN_ANDROID: String(nativeChecks.android),
        },
        changedPlannerSource: `
        export const createChangedNodeTestShards = (_paths, options = {}) => {
          const { environment, ...volumeContext } = options.volumeContext;
          if (environment.OPENCLAW_CI_TEST_RUNTIME_POLICY !== volumeContext.runtimePolicy) {
            throw new Error("Volume environment must retain the planner runtime policy");
          }
          console.log("dedicated-coverage:" + JSON.stringify({ ...options, volumeContext }));
          return ${
            buildImpact
              ? "[]"
              : `[{ checkName: "changed-boundary", shardName: "changed-boundary",
            configs: ["test/vitest/vitest.boundary.config.ts"], requiresDist: ${distRequired},
            runner: "ubuntu-24.04" }]`
          };
        };
        export const createChangedExtensionFallbackShards = () => { throw new Error("Unexpected broad fallback"); };
        export const hasBuildArtifactAffectingChange = () => ${buildImpact};
        export const hasSqliteSessionLifecycleAffectingChange = () => false;
      `,
      });
      expect(manifest.status, manifest.output).toBe(0);
      for (const family of ["plugin", "channel"]) {
        expect(manifest.outputs[`run_${family}_contracts_shards`]).toBe("false");
        const rows = readJsonOutput(manifest.outputs, `${family}_contracts_matrix`).include;
        expect(rows).toHaveLength(0);
      }
      const coverage = expectDefined(
        manifest.output.split("\n").find((line) => line.startsWith("dedicated-coverage:")),
        "precise planner coverage input",
      );
      expect(JSON.parse(coverage.slice("dedicated-coverage:".length))).toMatchObject({
        compactNodeJobCap: 130,
        includeReleaseOnlyRuntimeTests: false,
        includePrExemptRuntimeTests: false,
        runnerBackend: runnerProfile,
        dedicatedContractShards: [],
        dedicatedBuildArtifacts: false,
        dedicatedUiTests: uiE2e,
        dedicatedUiE2e: uiE2e,
        selectedTestTargets: selectedTestTargets.filter(
          (file) => !CI_MANIFEST_FIXTURE_TARGETS.real.includes(file),
        ),
        volumeContext: {
          revision: "a".repeat(40),
          runtimePolicy: "node",
          eligibility: {
            changedPaths: [
              buildImpact ? "src/fixture.ts" : "src/plugins/contracts/fixture-a.test.ts",
              ...nativePaths,
            ],
            includeReleaseOnlyRuntimeTests: false,
            includePrExemptRuntimeTests: false,
          },
        },
      });
      const workflow = readCiWorkflow();
      const typeContext = {
        ...planningContext("pull_request", manifest.outputs),
        runnerProfile,
      } satisfies Parameters<typeof evaluateWorkflowExpression>[1];
      expect(manifest.outputs.changed_core_test_paths_json).toBe("");
      expect(evaluateWorkflowExpression(workflow.jobs["check-shard"].if, typeContext)).toBe(true);
      expect(
        evaluateWorkflowExpression(workflow.jobs["check-shard"].strategy.matrix, typeContext)
          .include,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ task: "prod-types" }),
          expect.objectContaining({ task: "test-types" }),
        ]),
      );
      expect(manifest.outputs.run_check_additional).toBe("true");
      expect(readJsonOutput(manifest.outputs, "check_additional_matrix").include).toContainEqual(
        expect.objectContaining({ group: "boundaries" }),
      );
      const hostedTypes = workflow.jobs["check-test-types-hosted-core-shard"];
      expect(evaluateWorkflowExpression(hostedTypes.if, typeContext)).toBe(
        runnerProfile === "hybrid",
      );
      if (runnerProfile === "hybrid") {
        expect(
          evaluateWorkflowExpression(hostedTypes.strategy.matrix, typeContext).include,
        ).toEqual([1, 2, 3, 4, 5].map((stripe) => ({ stripe })));
      }
      for (const [job, admitted] of [
        ["macos-swift", false],
        ["macos-swift-packages", false],
        ["ios-build", false],
        ["android", nativeChecks.android],
      ] as const) {
        expect(evaluateWorkflowCondition(workflow.jobs[job].if, typeContext), job).toBe(admitted);
      }
      for (const job of ["checks-ui-e2e", "checks-ui-e2e-real-gateway"]) {
        expect(
          evaluateWorkflowCondition(
            readCiWorkflow().jobs[job].if,
            planningContext("pull_request", manifest.outputs),
          ),
          job,
        ).toBe(job === "checks-ui-e2e" && uiE2e);
      }
      const nodeRows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
      expect(nodeRows).toEqual(
        buildImpact || distRequired
          ? []
          : [expect.objectContaining({ groups_gzip_base64: expect.any(String) })],
      );
      if (nodeRows.length) {
        expect(
          resolveShardPlans({
            OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: nodeRows[0].groups_gzip_base64,
          }).map(({ name }) => name),
        ).toEqual(["changed-boundary"]);
      }
      expect(manifest.outputs.run_build_artifacts).toBe(String(distRequired));
      expect(manifest.outputs.run_checks_node_core_dist).toBe(String(distRequired));
    },
  );

  it("resolves event-aware check and Node profiles independently of the author", () => {
    type ProfileOptions = Parameters<typeof runRunnerProfileFixture>[0];
    const currentPr = { eventName: "pull_request", targetSupportsContract: true } as const;
    const fork = { ...currentPr, headRepository: "contributor/openclaw" };
    const blacksmith = { configuredProfile: "blacksmith", targetSupportsContract: true };
    const manual = { ...blacksmith, eventName: "workflow_dispatch" } as const;
    function profile(name: string, expected: string, options: ProfileOptions) {
      return { name, expected, options };
    }
    const scenarios: {
      expected: string;
      expectedNode?: string;
      name: string;
      options: ProfileOptions;
    }[] = [
      profile("current manual dispatch ignores configured Blacksmith", "github", manual),
      profile("canonical trusted push keeps the default", "blacksmith", {
        eventName: "push",
        targetSupportsContract: true,
      }),
      profile("canonical trusted hybrid retry keeps the hybrid workload shape", "hybrid", {
        ...currentPr,
        authorAssociation: "CONTRIBUTOR",
        configuredProfile: "hybrid",
        runAttempt: 2,
      }),
      profile(
        "untrusted fork first attempt keeps hosted Node shards with configured hybrid",
        "github",
        { ...fork, authorAssociation: "NONE", configuredProfile: "hybrid" },
      ),
      profile(
        "untrusted fork first attempt keeps hosted Node shards without repository variables",
        "github",
        { ...fork, authorAssociation: "FIRST_TIME_CONTRIBUTOR" },
      ),
      profile(
        "trusted fork first attempt keeps hosted Node shards without repository variables",
        "github",
        { ...fork, authorAssociation: "CONTRIBUTOR" },
      ),
      profile(
        "trusted fork first attempt keeps hosted Node shards with configured hybrid",
        "github",
        { ...fork, authorAssociation: "CONTRIBUTOR", configuredProfile: "hybrid" },
      ),
      profile("trusted fork retry plans for its hosted runners", "github", {
        ...fork,
        authorAssociation: "CONTRIBUTOR",
        runAttempt: 2,
      }),
      profile("frozen fork without the marker still uses hosted runners", "github", {
        ...fork,
        targetSupportsContract: false,
      }),
      profile("untrusted same-repository pull request keeps the configured profile", "blacksmith", {
        ...currentPr,
        ...blacksmith,
        authorAssociation: "NONE",
      }),
      profile("noncanonical repository is hosted", "github", {
        ...blacksmith,
        eventName: "push",
        repository: "fork/openclaw",
      }),
      profile("frozen target without the marker keeps legacy dispatch behavior", "blacksmith", {
        ...manual,
        targetSupportsContract: false,
      }),
      ...[
        { name: "trusted canonical PR", expected: "hybrid", expectedNode: "runson" },
        { name: "PR retry", expected: "hybrid", expectedNode: "hybrid", runAttempt: 2 },
        {
          name: "returning-contributor fork",
          expected: "github",
          headRepository: "fork/openclaw",
        },
        {
          name: "returning-contributor fork retry",
          expected: "github",
          headRepository: "fork/openclaw",
          runAttempt: 2,
        },
        {
          name: "untrusted author",
          expected: "hybrid",
          expectedNode: "runson",
          authorAssociation: "NONE",
        },
        { name: "noncanonical repository", expected: "github", repository: "fork/openclaw" },
        { name: "push", expected: "hybrid", eventName: "push" as const },
        { name: "ordinary dispatch", expected: "github", eventName: "workflow_dispatch" as const },
        { name: "target without RunsOn contract", expected: "hybrid", targetSupportsRunson: false },
        {
          name: "validated exact-head dispatch override",
          expected: "hybrid",
          expectedNode: "runson",
          configuredProfile: "hybrid",
          eventName: "workflow_dispatch" as const,
          requestedProfile: "runson" as const,
          qualificationDispatch: true,
        },
        {
          name: "validated dispatch retry",
          expected: "github",
          eventName: "workflow_dispatch" as const,
          requestedProfile: "runson" as const,
          qualificationDispatch: true,
          runAttempt: 2,
        },
      ].map(({ name, expected, expectedNode, ...overrides }) => ({
        name: `RunsOn ${name}`,
        expected,
        expectedNode,
        options: {
          configuredProfile: "runson",
          authorAssociation: "CONTRIBUTOR",
          eventName: "pull_request" as const,
          targetSupportsContract: true,
          targetSupportsRunson: true,
          ...overrides,
        },
      })),
    ];

    for (const { expected, expectedNode = expected, name, options } of scenarios) {
      const result = runRunnerProfileFixture(options);
      expect(result.status, `${name}: ${result.output}`).toBe(0);
      expect(result.outputs.runner_profile, name).toBe(expected);
      expect(result.outputs.node_runner_backend, name).toBe(expectedNode);
      expect(result.outputs.hosted_runner_profile_contract, name).toBe(
        String(options.targetSupportsContract),
      );
    }

    const invalid = runRunnerProfileFixture({
      configuredProfile: "other",
      eventName: "push",
      targetSupportsContract: true,
    });
    expect(invalid.status).toBe(1);
    expect(invalid.output).toContain(
      "OPENCLAW_CI_RUNNER_BACKEND must be github, hybrid, blacksmith, runson, or boat",
    );

    const workflow = readCiWorkflow();
    expect(workflow.jobs.preflight.outputs.runner_profile).toBe(
      "${{ steps.runner_profile.outputs.runner_profile }}",
    );
    expect(workflow.jobs.preflight.outputs.node_runner_backend).toBe(
      "${{ steps.runner_profile.outputs.node_runner_backend }}",
    );
    expect(workflow.jobs.preflight["runs-on"]).toContain("vars.OPENCLAW_CI_RUNNER_BACKEND");

    const dispatchManifest = runBundledManifest({
      eventName: "workflow_dispatch",
      historicalCompatibility: false,
      runnerBackend: "blacksmith",
      runnerProfile: "github",
      scopeEnv: { OPENCLAW_CI_RUN_UI_TESTS: "true" },
    });
    expect(readJsonOutput(dispatchManifest.outputs, "ui_e2e_matrix").include).toHaveLength(13);
    expect(readJsonOutput(dispatchManifest.outputs, "qa_smoke_ci_matrix").include).toHaveLength(6);
  });

  it("admits CI qualification only for a maintainer's exact main or open exact-head canonical PR", () => {
    const step = requiredWorkflowStep(
      readCiWorkflow().jobs.preflight.steps,
      "Validate CI qualification dispatch",
    );
    const sha = "a".repeat(40);
    const main = {
      releaseGate: false,
      prNumber: "",
      ref: "refs/heads/main",
      refName: "main",
      ciShape: "main",
      validationTier: "main",
    };
    const scenarios = [
      { ...main, name: "exact main admin", permission: "admin", admitted: true },
      { ...main, name: "exact main maintainer", permission: "maintain", admitted: true },
      { ...main, name: "exact main writer", permission: "write", admitted: true },
      { ...main, name: "main full tier", validationTier: "full", admitted: false },
      { ...main, name: "main branch", ref: "refs/heads/other", admitted: false },
      { ...main, name: "main tag", ref: "refs/tags/main", admitted: false },
      { ...main, name: "main ref name", refName: "other", admitted: false },
      { ...main, name: "main PR number", prNumber: "123", admitted: false },
      { ...main, name: "main default shape", ciShape: "default", admitted: false },
      { ...main, name: "main empty SHA", targetRef: "", admitted: false },
      { ...main, name: "main checkout mismatch", githubSha: "b".repeat(40), admitted: false },
      {
        ...main,
        name: "main workflow mismatch",
        workflowRevision: "b".repeat(40),
        admitted: false,
      },
      { ...main, name: "main fork", repository: "fork/openclaw", admitted: false },
      { ...main, name: "main reader", permission: "read", admitted: false },
      { ...main, name: "main permission failure", apiFailure: "permission", admitted: false },
      { ...main, name: "main historical", historicalTag: "v2026.8.1", admitted: false },
      { ...main, name: "main candidate", candidateRef: "refs/tags/candidate", admitted: false },
      { ...main, name: "main context", contextRef: "refs/heads/release", admitted: false },
      { ...main, name: "PR gate without PR", releaseGate: true, admitted: false },
      { name: "admin", permission: "admin", admitted: true },
      { name: "maintainer", permission: "maintain", admitted: true },
      { name: "writer", permission: "write", admitted: true },
      { name: "default PR hybrid", requestedProfile: "hybrid", admitted: true },
      { name: "full UI PR hybrid", requestedProfile: "hybrid", fullUi: true, admitted: true },
      { name: "main hybrid", ciShape: "main", requestedProfile: "hybrid", admitted: true },
      {
        name: "main configured backend",
        ciShape: "main",
        requestedProfile: "default",
        admitted: true,
      },
      { name: "Boat build", requestedProfile: "boat", admitted: true },
      {
        name: "Boat fork",
        requestedProfile: "boat",
        prRepository: "fork/openclaw",
        admitted: false,
      },
      {
        name: "Boat stale head",
        requestedProfile: "boat",
        prHead: "b".repeat(40),
        admitted: false,
      },
      { name: "main Spot", ciShape: "main", requestedProfile: "runson", admitted: true },
      { name: "different checkout", githubSha: "b".repeat(40), admitted: false },
      { name: "different PR branch", prBranch: "other-branch", admitted: false },
      { name: "different base branch", prBase: "release", admitted: false },
      { name: "different base repository", baseRepository: "fork/openclaw", admitted: false },
      { name: "release scope", releaseScope: "npm-beta", admitted: false },
      { name: "historical target", historicalTag: "v2026.8.1", admitted: false },
      { name: "unsupported shape", ciShape: "other", admitted: false },
      { name: "unsupported backend", requestedProfile: "other", admitted: false },
      { name: "reader", permission: "read", admitted: false },
      { name: "closed PR", prState: "closed", admitted: false },
      { name: "moved PR head", prHead: "b".repeat(40), admitted: false },
      { name: "fork PR", prRepository: "fork/openclaw", admitted: false },
      { name: "different workflow revision", workflowRevision: "b".repeat(40), admitted: false },
      { name: "ordinary dispatch", releaseGate: false, admitted: false },
      { name: "noncanonical repository", repository: "fork/openclaw", admitted: false },
      { name: "permission API failure", apiFailure: "permission", admitted: false },
      { name: "PR API failure", apiFailure: "pr", admitted: false },
    ];
    const root = tempDirs.make("openclaw-runson-dispatch-");
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    writeExecutable(path.join(bin, "gh"), [
      "#!/bin/sh",
      '[ "$1" = api ] || exit 64',
      'case "$2" in',
      "  repos/openclaw/openclaw/collaborators/maintainer/permission)",
      '    [ "$MOCK_API_FAILURE" != permission ] || exit 1',
      '    printf "%s\\n" "$MOCK_PERMISSION" ;;',
      "  repos/openclaw/openclaw/pulls/123)",
      '    [ "$MOCK_API_FAILURE" != pr ] || exit 1',
      '    printf "%s\\n" "$MOCK_PR" ;;',
      "  *) exit 64 ;;",
      "esac",
    ]);
    for (const entry of scenarios) {
      const scenario = {
        ref: "refs/heads/qualification-branch",
        refName: "qualification-branch",
        validationTier: "full",
        candidateRef: "",
        contextRef: "",
        prNumber: "123",
        targetRef: sha,
        ...entry,
      };
      const output = path.join(root, "output");
      writeFileSync(output, "");
      const result = runWorkflowShellScript(expectDefined(step.run, "dispatch script"), {
        cwd: root,
        linuxWorkflow: true,
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
          GITHUB_ACTOR: "maintainer",
          GITHUB_SHA: scenario.githubSha ?? sha,
          GITHUB_REF: scenario.ref,
          GITHUB_REF_NAME: scenario.refName,
          CI_SHAPE: scenario.ciShape ?? "default",
          VALIDATION_TIER: scenario.validationTier,
          REQUESTED_RUNNER_PROFILE: scenario.requestedProfile ?? "runson",
          RELEASE_SCOPE: scenario.releaseScope ?? "full",
          HISTORICAL_TARGET_TAG: scenario.historicalTag ?? "",
          RELEASE_CANDIDATE_REF: scenario.candidateRef,
          TARGET_CONTEXT_REF: scenario.contextRef,
          GITHUB_REPOSITORY: scenario.repository ?? "openclaw/openclaw",
          GITHUB_OUTPUT: output,
          RUNNER_TEMP: root,
          RELEASE_GATE: String(scenario.releaseGate ?? true),
          PULL_REQUEST_NUMBER: scenario.prNumber,
          TARGET_REF: scenario.targetRef,
          WORKFLOW_REVISION: scenario.workflowRevision ?? sha,
          MOCK_PERMISSION: scenario.permission ?? "write",
          MOCK_API_FAILURE: scenario.apiFailure ?? "",
          MOCK_PR: JSON.stringify({
            state: scenario.prState ?? "open",
            head: scenario.prHead ?? sha,
            repository: scenario.prRepository ?? "openclaw/openclaw",
            branch: scenario.prBranch ?? "qualification-branch",
            base: scenario.prBase ?? "main",
            baseRepository: scenario.baseRepository ?? "openclaw/openclaw",
            fullUi: "fullUi" in scenario && scenario.fullUi === true,
          }),
        },
      });
      expect(result.status === 0, `${scenario.name}: ${result.stderr}`).toBe(scenario.admitted);
      const outputs = readWorkflowOutputs(output);
      expect(outputs, scenario.name).toEqual(
        scenario.admitted
          ? {
              eligible: "true",
              ...((scenario.ciShape ?? "default") === "default"
                ? { full_ui: String("fullUi" in scenario && scenario.fullUi === true) }
                : {}),
            }
          : {},
      );
    }
  });

  it.each([
    { event: "pull_request", docsOnly: "true", root: "true", expected: "false" },
    { event: "pull_request", docsOnly: "true", root: "", expected: "true" },
    { event: "schedule", docsOnly: "true", root: "true", expected: "true" },
    { event: "workflow_dispatch", docsOnly: "true", root: "true", expected: "true" },
  ] as const)(
    "keeps docs content conservative for $event/$docsOnly/$root",
    ({ event, docsOnly, root, expected }) => {
      const result = runBundledManifest({
        changedPaths: ["VISION.md"],
        eventName: event,
        scopeEnv: {
          OPENCLAW_CI_DOCS_ONLY: docsOnly,
          OPENCLAW_CI_DOCS_CHANGED: "true",
          OPENCLAW_CI_DOCS_ROOT_PROSE_ONLY: root,
        },
      });
      expect(result.outputs).toMatchObject({
        run_docs_content: expected,
        run_check_docs: "true",
        run_format_check: "true",
      });
    },
  );

  it.each([
    ...[
      { author: "maintainer", starter: "automation", admitted: true },
      { author: "", starter: "", admitted: true },
      { author: "maintainer", starter: "automation", runAttempt: 2, admitted: false },
    ].map((scenario) =>
      Object.assign(scenario, {
        eventName: "workflow_dispatch" as const,
        configuredProfile: "hybrid",
        requestedProfile: "boat" as const,
        ciShape: "main" as const,
        qualificationDispatch: true,
      }),
    ),
    { author: "maintainer", starter: "automation", admitted: true },
    { author: "", starter: "", eventName: "push" as const, admitted: true },
    {
      author: "vincentkoc",
      starter: "vincentkoc",
      eventName: "schedule" as const,
      admitted: false,
    },
    {
      author: "vincentkoc",
      starter: "vincentkoc",
      eventName: "pull_request_target" as const,
      admitted: false,
    },
    { repository: "contributor/openclaw", admitted: false },
    { repository: "openclaw-other/openclaw", admitted: false },
    { author: "vincentkoc", starter: "vincentkoc", runAttempt: 2, admitted: false },
    {
      author: "vincentkoc",
      starter: "vincentkoc",
      headRepository: "fork/openclaw",
      admitted: false,
    },
    { eventName: "workflow_dispatch" as const, admitted: false },
  ])("routes Boat by workflow repository and admitted event, not user identity: %j", (scenario) => {
    const result = runRunnerProfileFixture({
      configuredProfile: "boat",
      eventName: "pull_request",
      targetSupportsContract: true,
      boatLimits: {
        teamId: "fixture-org",
        canStart: true,
        starts: {
          day: { limit: 2400, used: 0, remaining: 2400 },
          hour: { limit: 600, used: 0, remaining: 600 },
          minute: { limit: 90, used: 0, remaining: 90 },
        },
      },
      ...scenario,
    });
    expect(result.status, result.output).toBe(0);
    const fullBoat = "qualificationDispatch" in scenario && scenario.qualificationDispatch;
    expect(result.outputs).toMatchObject({
      runner_profile: scenario.admitted && fullBoat ? "hybrid" : "github",
      node_runner_backend: scenario.admitted && fullBoat ? "boat" : "github",
      effective_runner_backend: scenario.admitted && fullBoat ? "boat" : "github",
      placement_runner_backend: scenario.admitted && fullBoat ? "hybrid" : "github",
    });
    expect(result.outputs.boat_node_job_limit).toBe(
      scenario.admitted && !fullBoat ? "20" : undefined,
    );
  });

  it.each([
    { expected: "0", boatLimits: undefined },
    {
      expected: "20",
      boatLimits: {
        teamId: "fixture-org",
        canStart: true,
        starts: {
          day: { limit: 2400, used: 0, remaining: 2400 },
          hour: { limit: 600, used: 0, remaining: 600 },
          minute: { limit: 90, used: 0, remaining: 90 },
        },
      },
    },
  ])("writes a plain Boat job budget under forced color: $expected", ({ boatLimits, expected }) => {
    const result = runRunnerProfileFixture({
      configuredProfile: "boat",
      eventName: "pull_request",
      targetSupportsContract: true,
      boatLimits,
      forceColor: "1",
    });
    expect(result.status, result.output).toBe(0);
    expect(result.outputs).toMatchObject({
      runner_profile: "github",
      node_runner_backend: "github",
      effective_runner_backend: "github",
      placement_runner_backend: "github",
      boat_node_job_limit: expected,
    });
    expect(result.output).toContain(`Boat admission: up to ${expected} Node jobs;`);
  });

  it("routes retained Boat plans and retries without pilot exceptions", () => {
    const admitted = runRunnerProfileFixture({
      configuredProfile: "boat",
      eventName: "pull_request",
      targetSupportsContract: true,
    });
    const workflow = readCiWorkflow();
    const context = {
      ...planningContext("pull_request"),
      headRepository: "openclaw/openclaw",
      runnerBackend: "boat" as const,
      runnerEnvironment: "self-hosted" as const,
      preflightOutputs: {
        ...admitted.outputs,
        runner_profile: "hybrid",
        node_runner_backend: "boat",
        effective_runner_backend: "boat",
        placement_runner_backend: "hybrid",
      },
    };
    for (const [name, runner] of [
      ["checks-fast-core", "ubuntu-24.04"],
      ["check-lint-hosted-core-shard", "boat-large"],
      ["check-test-types-hosted-core-shard", "boat-large"],
    ] as const) {
      for (const stripe of [1, 2]) {
        const row = { ...context, matrix: { stripe } };
        expect(evaluateWorkflowExpression(workflow.jobs[name]["runs-on"], row), name).toBe(runner);
        expect(
          evaluateWorkflowExpression(workflow.jobs[name]["runs-on"], { ...row, runAttempt: 2 }),
          name,
        ).toBe("ubuntu-24.04");
      }
    }
    const nodeJob = workflow.jobs["checks-node-core-test-nondist-shard"];
    expect(evaluateWorkflowExpression(nodeJob.strategy["max-parallel"], context)).toBe(130);
    expect(
      evaluateWorkflowExpression(nodeJob.strategy["max-parallel"], { ...context, runAttempt: 2 }),
    ).toBe(96);
    for (const [runner, cpu_budget] of [
      ["boat", 2],
      ["boat-large", 4],
      ["boat-xlarge", 8],
    ] as const) {
      const job = workflow.jobs["checks-node-core-test-nondist-shard"];
      const row = { ...context, matrix: { runner, cpu_budget, plan_concurrency: 1 } };
      expect(evaluateWorkflowExpression(job["runs-on"], row)).toBe(runner);
      expect(evaluateWorkflowExpression(job["runs-on"], { ...row, runAttempt: 2 })).toBe(
        "ubuntu-24.04",
      );
      const resources = requiredWorkflowStep(job.steps, "Configure Node test resources");
      expect(evaluateWorkflowExpression(resources.env.OPENCLAW_NODE_TEST_CPU_BUDGET, row)).toBe(
        cpu_budget,
      );
      expect(
        evaluateWorkflowExpression(resources.env.OPENCLAW_NODE_TEST_CPU_BUDGET, {
          ...row,
          runAttempt: 2,
        }),
      ).toBe("");
      const cache = requiredWorkflowStep(job.steps, "Setup Node environment").with[
        "dependency-cache"
      ];
      expect(evaluateWorkflowExpression(cache, row)).toBe("false");
    }
    for (const [name, job] of Object.entries(workflow.jobs)) {
      for (const step of (job as { steps?: WorkflowStep[] }).steps ?? []) {
        const cache = step.with?.["dependency-cache"];
        if (typeof cache === "string" && cache.startsWith("${{")) {
          expect(evaluateWorkflowExpression(cache, { ...context, job: name }), name).toBe("false");
        }
      }
    }
    expect(evaluateWorkflowExpression(workflow.jobs["build-artifacts"]["runs-on"], context)).toBe(
      "boat-large",
    );
    expect(
      evaluateWorkflowExpression(workflow.jobs["build-artifacts"]["timeout-minutes"], context),
    ).toBe(35);
    const warmer = readWorkflow(".github/workflows/vitest-cache-warm.yml");
    for (const [job, expected] of [
      ["dependencies", ["linux", "linux-hosted", "macos"]],
      ["warm", ["linux-hosted"]],
    ] as const) {
      expect(
        evaluateWorkflowExpression(warmer.jobs[job].strategy.matrix.platform, context),
      ).toEqual(expected);
    }
  });

  it("publishes all appended worker targets in the final Boat push manifest", () => {
    const result = runBundledManifest({
      historicalCompatibility: false,
      eventName: "push",
      runnerBackend: "hybrid",
      nodeRunnerBackend: "hybrid",
      changedPlannerSource: `export { createNodeWorkerE2eTestShards } from ${JSON.stringify(pathToFileURL(path.resolve("scripts/lib/ci-changed-node-test-plan.mts")).href)};`,
      targetFiles: [...NODE_WORKER_E2E_TEST_FILES],
      scopeEnv: { OPENCLAW_CI_EFFECTIVE_RUNNER_BACKEND: "boat" },
    });
    const rows = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include;
    const workers = rows.filter((row: { check_name: string }) =>
      row.check_name.startsWith("checks-node-worker-e2e-"),
    );
    expect(workers.flatMap((row: { targets: string[] }) => row.targets).toSorted()).toEqual(
      [...NODE_WORKER_E2E_TEST_FILES].toSorted(),
    );
  });

  it("keeps prepared workspace hosted through packing and release-group routing", () => {
    const workspace = "src/node-host/node-worker-prepared-workspace.test.ts";
    const targets = [
      "src/gateway/server-methods/models-list.membership.integration.test.ts",
      "src/gateway/server-methods/models-dispatch.catalog.integration.test.ts",
      "src/gateway/server-methods/models-list.native-lifecycle.integration.test.ts",
      "src/gateway/client-callsites.guard.test.ts",
      "src/auto-reply/reply/reply-turn-admission.module-identity.test.ts",
      "src/cli/update-cli/update-repair-cancellation.test.ts",
      workspace,
      "src/cli/update-cli.package-lifecycle.test.ts",
      "src/infra/kysely-sync.test.ts",
      "src/infra/sqlite-capabilities.test.ts",
    ];
    const original = expectDefined(
      createSelectedNodeTestShardBundles(targets, { runnerBackend: "hybrid" }),
      "selected original workload",
    );
    const workspaceOwner = expectDefined(
      original.find((job) =>
        job.groups.some((group) => group.includePatterns?.includes(workspace)),
      ),
      "original workspace owner",
    );
    const routed = routeBoatNodeTestJobs(original);
    const retained = routed
      .filter((job) => job.runner.startsWith("boat"))
      .flatMap((job) => job.groups);
    for (const group of original.flatMap((job) => job.groups)) {
      if (!group.includePatterns?.includes(workspace)) {
        expect(retained).toContainEqual(group);
      }
    }
    const result = runBundledManifest({
      historicalCompatibility: false,
      eventName: "push",
      runnerBackend: "hybrid",
      nodeRunnerBackend: "hybrid",
      nodeTestShards: routed,
      scopeEnv: { OPENCLAW_CI_EFFECTIVE_RUNNER_BACKEND: "boat" },
    });
    const rows = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include;
    const hosted = expectDefined(
      rows.find((row: { runner: string }) => row.runner === "ubuntu-24.04"),
      "hosted matrix row",
    );
    const files = (row: { groups_gzip_base64: string }) =>
      resolveSelectedUiIncludes(row.groups_gzip_base64).flat();
    expect(files(hosted)).toEqual([workspace]);
    expect([undefined, hosted.runner]).toContain(hosted.runner_label);
    expect(hosted).toMatchObject({
      runner: "ubuntu-24.04",
      cpu_budget: workspaceOwner.runner === "blacksmith-32vcpu-ubuntu-2404" ? 8 : 2,
      plan_concurrency: 1,
    });
    expect(rows.flatMap(files).toSorted()).toEqual(targets.toSorted());
    const memoryOwner = expectDefined(
      original.find((row) =>
        row.groups.some((group) => group.minTotalMemoryBytes === 28 * 1024 ** 3),
      ),
      "memory owner",
    );
    const memoryRow = expectDefined(
      rows.find((row: { check_name: string }) => row.check_name === memoryOwner.checkName),
      "retained memory row",
    );
    expect(memoryRow.runner).toBe("boat-xlarge");
    expect(decodeNodeTestGroups(memoryRow.groups_gzip_base64)).toEqual(
      expect.arrayContaining([expect.objectContaining({ minTotalMemoryBytes: 28 * 1024 ** 3 })]),
    );
    const job = readCiWorkflow().jobs["checks-node-core-test-nondist-shard"];
    for (const runAttempt of [1, 2]) {
      for (const releaseRunnerGroup of ["", "fixture-group"]) {
        const context = {
          eventName: "workflow_dispatch" as const,
          repository: "openclaw/openclaw",
          dispatchId: "full-release-validation-fixture",
          releaseRunnerGroup,
          runAttempt,
          preflightOutputs: { effective_runner_backend: "boat", ci_qualification: "true" },
          matrix: hosted,
        };
        expect(evaluateWorkflowExpression(job["runs-on"], context)).toBe("ubuntu-24.04");
        const legacy = {
          ...context,
          preflightOutputs: { effective_runner_backend: "hybrid", ci_qualification: "true" },
        };
        expect(evaluateWorkflowExpression(job["runs-on"], legacy)).toEqual(
          releaseRunnerGroup
            ? { group: releaseRunnerGroup, labels: "ubuntu-24.04" }
            : "ubuntu-24.04",
        );
      }
    }
  });

  it("keeps the Boat failure reporter hosted when preflight emits no backend outputs", () => {
    const reporter = readCiWorkflow().jobs["pr-failure-report"];
    const context = {
      ...planningContext("pull_request"),
      headRepository: "openclaw/openclaw",
      runnerBackend: "boat" as const,
      preflightResult: "failure",
      preflightOutputs: {
        effective_runner_backend: "",
        placement_runner_backend: "",
        qualification_runner_backend: "",
        node_runner_backend: "",
        runner_profile: "",
      },
    };
    expect(evaluateWorkflowExpression(reporter.if, context)).toBe(true);
    expect(evaluateWorkflowExpression(reporter["runs-on"], context)).toBe("ubuntu-24.04");
  });

  it.each([1, 2])("keeps Boat artifact consumers and build budget on attempt %s", (runAttempt) => {
    const admitted = runRunnerProfileFixture({
      configuredProfile: "hybrid",
      eventName: "workflow_dispatch",
      requestedProfile: "boat",
      ciShape: "main",
      qualificationDispatch: true,
      targetSupportsContract: true,
      runAttempt,
    });
    expect(admitted.status, admitted.output).toBe(0);
    const workflow = readCiWorkflow();
    const manifest = requiredWorkflowStep(workflow.jobs.preflight.steps, "Build CI manifest");
    const context = {
      eventName: "workflow_dispatch" as const,
      repository: "openclaw/openclaw",
      runnerBackend: "hybrid" as const,
      requestedRunnerBackend: "boat" as const,
      ciShape: "main" as const,
      releaseGate: true,
      runAttempt,
      preflightOutputs: admitted.outputs,
      steps: {
        qualification_dispatch: { outputs: { eligible: "true" } },
        changed_scope: { outputs: { run_macos: "false" } },
      },
    };
    const appleScope = evaluateWorkflowExpression(manifest.env.OPENCLAW_CI_RUN_MACOS, context);
    expect(appleScope).toBe("true");
    expect(
      evaluateWorkflowExpression(workflow.jobs["build-artifacts"]["timeout-minutes"], context),
    ).toBe(35);
    for (const control of [
      { requestedRunnerBackend: "hybrid" as const },
      { ciShape: "default" as const },
      { steps: { ...context.steps, qualification_dispatch: { outputs: { eligible: "false" } } } },
    ]) {
      expect(
        evaluateWorkflowExpression(manifest.env.OPENCLAW_CI_RUN_MACOS, { ...context, ...control }),
      ).toBe("false");
    }
    const backend = runAttempt === 1 ? "hybrid" : "github";
    expect(admitted.outputs.runner_profile).toBe(backend);
    const result = runBundledManifest({
      historicalCompatibility: false,
      eventName: "workflow_dispatch",
      releaseGate: true,
      runnerBackend: backend,
      nodeRunnerBackend: backend,
      changedPaths: [".github/workflows/ci.yml"],
      targetFiles: ["apps/macos/Sources/OpenClaw/NativeExecPolicyOwner.swift"],
      publishedDriverUpdateCapability: true,
      scopeEnv: {
        OPENCLAW_CI_QUALIFICATION: "true",
        OPENCLAW_CI_SHAPE: "main",
        OPENCLAW_CI_RUN_MACOS: String(appleScope),
        GITHUB_RUN_ATTEMPT: String(runAttempt),
      },
    });
    expect(result.outputs).toMatchObject({
      run_build_artifacts: "true",
      run_macos_swift: "true",
      run_published_driver_update: "true",
    });
  });

  it("resolves admitted main qualification profiles without changing ordinary main routing", () => {
    for (const [configuredProfile, backend] of (
      ["", "github", "blacksmith", "hybrid"] as const
    ).flatMap((configured) =>
      (["hybrid", "runson"] as const).map((requested) => [configured, requested] as const),
    )) {
      const fixture = {
        configuredProfile,
        eventName: "workflow_dispatch" as const,
        requestedProfile: backend,
        ciShape: "main" as const,
        targetSupportsContract: true,
        targetSupportsRunson: true,
      };
      const denied = runRunnerProfileFixture(fixture);
      expect(denied.status).not.toBe(0);
      const admitted = runRunnerProfileFixture({ ...fixture, qualificationDispatch: true });
      expect(admitted.status, admitted.output).toBe(0);
      expect(admitted.outputs).toMatchObject({
        runner_profile: "hybrid",
        node_runner_backend: backend,
        ci_shape: "main",
        ci_qualification: "true",
        qualification_runner_backend: "hybrid",
      });
      const workflow = readCiWorkflow();
      const context = {
        ...planningContext("workflow_dispatch"),
        runnerBackend: configuredProfile,
        releaseGate: true,
        requestedRunnerBackend: backend,
        ciShape: "main" as const,
        matrix: {
          runner: "blacksmith-8vcpu-ubuntu-2404",
          check_name: "fixture",
          task: "build-play",
        },
        steps: {
          runner_profile: { outputs: admitted.outputs },
          qualification_dispatch: { outputs: { eligible: "true" } },
          changed_scope: { outputs: { run_node: "true", run_node_fast_only: "false" } },
        },
      };
      const manifest = requiredWorkflowStep(workflow.jobs.preflight.steps, "Build CI manifest");
      expect(evaluateWorkflowExpression(manifest.env.OPENCLAW_CI_RUNNER_BACKEND, context)).toBe(
        "hybrid",
      );
      const health = workflow.jobs.preflight.steps.find(
        (step: WorkflowStep) => step.id === "hosted_health",
      );
      expect(evaluateWorkflowCondition(health.if, context)).toBe(true);
      for (const hosted of ["false", "true"]) {
        const qualified = {
          ...context,
          preflightOutputs: {
            ...admitted.outputs,
            check_matrix: expectDefined(readFullCheckOutputs().check_matrix, "full check matrix"),
            hybrid_hosted_offload: hosted,
            hybrid_hosted_checks: hosted,
            hybrid_hosted_main_checks: hosted,
          },
        };
        for (const [name, rawJob] of Object.entries(workflow.jobs)) {
          const job = rawJob as {
            needs?: string[] | string;
            "runs-on": string;
            "timeout-minutes"?: string | number;
          };
          if (!String(job.needs).includes("preflight")) {
            continue;
          }
          if (
            name === "check-extension-package-boundary" &&
            admitted.outputs.shared_sdk_declarations !== "true"
          ) {
            expect(evaluateWorkflowCondition(workflow.jobs[name].if, qualified)).toBe(false);
            continue;
          }
          for (const key of ["runs-on", "timeout-minutes"] as const) {
            const expression = job[key];
            if (typeof expression !== "string" || !expression.startsWith("${{")) {
              continue;
            }
            expect(
              evaluateWorkflowExpression(expression, qualified),
              `${configuredProfile}/${backend}/${hosted}/${name}.${key}`,
            ).toEqual(
              evaluateWorkflowExpression(expression, { ...qualified, runnerBackend: "hybrid" }),
            );
            expect(evaluateWorkflowExpression(expression, { ...qualified, runAttempt: 2 })).toEqual(
              evaluateWorkflowExpression(expression, {
                ...qualified,
                runAttempt: 2,
                runnerBackend: "github",
                preflightOutputs: {
                  ...qualified.preflightOutputs,
                  ci_qualification: "false",
                  qualification_runner_backend: "",
                },
              }),
            );
          }
        }
        for (const task of ["dependencies", "lint", "test-types"]) {
          const matrix = expectDefined(
            evaluateWorkflowExpression(
              workflow.jobs["check-shard"].strategy.matrix,
              qualified,
            ).include.find((candidate: { task: string }) => candidate.task === task),
            `check matrix task ${task}`,
          );
          const row = { ...qualified, matrix };
          expect(evaluateWorkflowExpression(workflow.jobs["check-shard"]["runs-on"], row)).toBe(
            hosted === "true" ? "ubuntu-24.04" : "blacksmith-4vcpu-ubuntu-2404",
          );
        }
      }
      const retry = runRunnerProfileFixture({
        ...fixture,
        qualificationDispatch: true,
        runAttempt: 2,
      });
      expect(retry.status, retry.output).toBe(0);
      expect(retry.outputs).toMatchObject({
        runner_profile: "github",
        node_runner_backend: "github",
        ci_shape: "main",
        qualification_runner_backend: "",
      });
      expect(
        evaluateWorkflowExpression(manifest.env.OPENCLAW_CI_RUNNER_BACKEND, {
          ...context,
          runAttempt: 2,
          steps: { ...context.steps, runner_profile: { outputs: retry.outputs } },
        }),
      ).toBe("github");
      for (const [jobName, runner, timeout] of [
        ["android", "ubuntu-24.04", 35],
        ["checks-ui-e2e-real-gateway", "ubuntu-24.04", 40],
        ["build-artifacts", "ubuntu-24.04", 35],
        ["checks-ui", "ubuntu-24.04", 35],
      ] as const) {
        const job = workflow.jobs[jobName];
        const retainedRetry = { ...context, runAttempt: 2, preflightOutputs: admitted.outputs };
        expect(evaluateWorkflowExpression(job["runs-on"], retainedRetry), jobName).toBe(runner);
        if (typeof job["timeout-minutes"] === "string") {
          expect(evaluateWorkflowExpression(job["timeout-minutes"], retainedRetry), jobName).toBe(
            timeout,
          );
        }
      }
    }
    const ordinaryMain = runRunnerProfileFixture({
      configuredProfile: "runson",
      eventName: "push",
      targetSupportsContract: true,
      targetSupportsRunson: true,
    });
    expect(ordinaryMain.status, ordinaryMain.output).toBe(0);
    expect(ordinaryMain.outputs).toMatchObject({
      runner_profile: "hybrid",
      node_runner_backend: "hybrid",
      ci_qualification: "false",
      ci_shape: "default",
      qualification_runner_backend: "",
    });
  });

  it("detects and retains docs-only coverage for default PR-shaped qualification", () => {
    const workflow = readCiWorkflow();
    const profile = runRunnerProfileFixture({
      eventName: "workflow_dispatch",
      requestedProfile: "hybrid",
      qualificationDispatch: true,
      targetSupportsContract: true,
    });
    expect(profile.status, profile.output).toBe(0);
    const context = {
      ...planningContext("workflow_dispatch"),
      releaseGate: true,
      steps: { runner_profile: { outputs: profile.outputs } },
    };
    const docsStep = expectDefined(
      workflow.jobs.preflight.steps.find((step: WorkflowStep) => step.id === "docs_scope"),
      "docs scope owner",
    );
    expect(evaluateWorkflowCondition(docsStep.if, context)).toBe(true);
    const root = tempDirs.make("openclaw-qualification-docs-");
    runGit(root, ["init", "--quiet"]);
    runGit(root, ["config", "user.name", "CI Fixture"]);
    runGit(root, ["config", "user.email", "ci-fixture@example.invalid"]);
    runGit(root, ["config", "commit.gpgsign", "false"]);
    writeFileSync(path.join(root, "README.md"), "before\n");
    runGit(root, ["add", "README.md"]);
    runGit(root, ["commit", "--quiet", "-m", "fixture base"]);
    const base = runGit(root, ["rev-parse", "HEAD"]);
    writeFileSync(path.join(root, "README.md"), "after\n");
    runGit(root, ["add", "README.md"]);
    runGit(root, ["commit", "--quiet", "-m", "fixture docs"]);
    const outputPath = path.join(root, "docs.out");
    const detector = readWorkflow(".github/actions/detect-docs-changes/action.yml");
    const detected = runWorkflowShellScript(detector.runs.steps[0].run, {
      cwd: root,
      env: { ...process.env, BASE_SHA: base, GITHUB_OUTPUT: outputPath },
    });
    expect(detected.status, detected.stderr).toBe(0);
    const changedPaths = ["README.md"];
    const manifestStep = requiredWorkflowStep(workflow.jobs.preflight.steps, "Build CI manifest");
    const scopeContext = {
      ...context,
      steps: {
        ...context.steps,
        docs_scope: { outputs: readWorkflowOutputs(outputPath) },
        changed_scope: { outputs: runCiChangedScopeFixture(changedPaths) },
      },
    };
    const scopeEnv = Object.fromEntries(
      Object.entries(manifestStep.env)
        .filter(
          ([key]) => key.startsWith("OPENCLAW_CI_RUN_") || key.startsWith("OPENCLAW_CI_DOCS_"),
        )
        .map(([key, expression]) => [
          key,
          String(evaluateWorkflowExpression(expression, scopeContext)),
        ]),
    );
    const result = runBundledManifest({
      eventName: "workflow_dispatch",
      historicalCompatibility: false,
      releaseGate: true,
      runnerBackend: "hybrid",
      runnerProfile: "hybrid",
      nodeRunnerBackend: "hybrid",
      changedPaths,
      scopeEnv: { ...scopeEnv, OPENCLAW_CI_QUALIFICATION: "true", OPENCLAW_CI_SHAPE: "default" },
    });
    expect(result.outputs).toMatchObject({
      docs_only: "true",
      docs_changed: "true",
      run_check_docs: "true",
      run_node: "false",
      run_docs_content: "true",
    });
  });

  it.each(["hybrid", "runson"] as const)(
    "executes main-shaped %s qualification with push coverage and an SDK comparison",
    (backend) => {
      const fixture = {
        bundledPlanner: true,
        historicalCompatibility: false,
        runnerBackend: "hybrid" as const,
        runnerProfile: "hybrid" as const,
        nodeRunnerBackend: backend,
        bunTestRuntime: true,
        changedPaths: [
          ".github/workflows/ci.yml",
          "extensions/matrix/src/client.ts",
          "scripts/e2e/docker-openai-seed.ts",
          "src/sqlite-session-owner.ts",
        ],
      };
      const ordinaryPush = runCiManifestFixture({ ...fixture, eventName: "push" });
      const qualification = runCiManifestFixture({
        ...fixture,
        eventName: "workflow_dispatch",
        releaseGate: true,
        scopeEnv: {
          OPENCLAW_CI_QUALIFICATION: "true",
          OPENCLAW_CI_SHAPE: "main",
          GITHUB_REF: "refs/heads/qualification-branch",
        },
      });
      expect(ordinaryPush.status, ordinaryPush.output).toBe(0);
      expect(qualification.status, qualification.output).toBe(0);
      const options = JSON.parse(
        expectDefined(
          qualification.output.match(/node-test-plan-options:(.+)/u)?.[1],
          "Node options",
        ),
      );
      expect(options).toMatchObject({
        compactMode: "push",
        compactNodeJobCap: 70,
        runnerBackend: backend,
        includeProofTests: true,
        includeReleaseOnlyToolingShards: false,
        includePrExemptRuntimeTests: true,
      });
      const qualificationChecks = JSON.parse(
        qualification.outputs.check_additional_matrix!,
      ).include;
      expect(
        qualificationChecks.filter((row: { group: string }) => row.group === "plugin-sdk-api-diff"),
      ).toEqual([
        {
          check_name: "report-plugin-sdk-api-diff",
          group: "plugin-sdk-api-diff",
          runner: "blacksmith-32vcpu-ubuntu-2404",
          runner_label: "blacksmith-8vcpu-ubuntu-2404",
        },
      ]);
      expect(
        qualificationChecks.filter((row: { group: string }) => row.group !== "plugin-sdk-api-diff"),
      ).toEqual(JSON.parse(ordinaryPush.outputs.check_additional_matrix!).include);
      const coverage = (outputs: Record<string, string>) =>
        Object.fromEntries(
          Object.entries(outputs).filter(
            ([key]) =>
              !key.startsWith("hybrid_hosted_") &&
              key !== "check_additional_matrix" &&
              key !== "reuse_control_ui_i18n_setup" &&
              key !== "runners",
          ),
        );
      expect(coverage(qualification.outputs)).toEqual(coverage(ordinaryPush.outputs));
      expect(ordinaryPush.outputs.reuse_control_ui_i18n_setup).toBe("true");
      expect(qualification.outputs.reuse_control_ui_i18n_setup).toBe("false");
      const rows = JSON.parse(qualification.outputs.checks_node_core_nondist_matrix!).include;
      expect(rows).toHaveLength(1);
      expect(rows[0].test_runtime_policy).toBe("bun-all");
      expect(qualification.outputs.run_qa_smoke_ci).toBe("true");
      expect(JSON.parse(qualification.outputs.qa_smoke_ci_matrix!).include).toHaveLength(4);
      expect(qualification.outputs.run_docker_seed_e2e).toBe("true");
      expect(qualification.outputs.docker_seed_lanes).toBe("published-upgrade-survivor");
      expect(qualification.outputs.run_sqlite_session_lifecycle).toBe("true");
      const overCap = runCiManifestFixture({
        ...fixture,
        eventName: "workflow_dispatch",
        releaseGate: true,
        nodeTestShards: Array.from({ length: 71 }, (_, index) => ({
          checkName: `node-${index}`,
          shardName: `node-${index}`,
          configs: ["fixture-bun.config.ts"],
          runner: "ubuntu-24.04",
        })),
        scopeEnv: { OPENCLAW_CI_QUALIFICATION: "true", OPENCLAW_CI_SHAPE: "main" },
      });
      expect(overCap.status).not.toBe(0);
      expect(overCap.output).toContain("exceeding limit 70");
    },
  );

  it("passes RunsOn only to the Node planner and keeps default qualification dispatches PR-shaped", () => {
    const fixture = {
      bundledPlanner: true,
      eventName: "workflow_dispatch" as const,
      historicalCompatibility: false,
      releaseGate: true,
      runnerBackend: "hybrid" as const,
      runnerProfile: "hybrid" as const,
      nodeRunnerBackend: "runson" as const,
      changedPaths: [".github/workflows/ci.yml"],
    };
    const manifest = runCiManifestFixture({
      ...fixture,
      scopeEnv: { OPENCLAW_CI_HEAD_REPOSITORY: "" },
    });
    expect(manifest.status, manifest.output).toBe(0);
    expect(Number(manifest.outputs.hybrid_hosted_base_rows)).toBeGreaterThan(0);
    const options = JSON.parse(
      expectDefined(manifest.output.match(/changed-node-plan-options:(.+)/u)?.[1], "Node options"),
    );
    expect(options).toMatchObject({
      runnerBackend: "runson",
      includePrExemptRuntimeTests: false,
      dedicatedBuildArtifacts: false,
    });
    expect(manifest.output).not.toContain("\nnode-test-plan-options:");
    const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix")
      .include as Record<string, unknown>[];
    const cron = expectDefined(
      rows.find((row) => row.runner === "runson-c8i-8xlarge"),
      "RunsOn cron row",
    );
    expect(cron.env).toMatchObject({ OPENCLAW_VITEST_MAX_WORKERS: "2" });
    for (const [provider, runner] of [
      ["blacksmith", "blacksmith-32vcpu-ubuntu-2404"],
      ["github", "ubuntu-24.04"],
    ] as const) {
      const control = rows.find(
        (row) => row.check_name === `checks-node-runson-cron-${provider}-control`,
      );
      expect(control).toEqual({
        ...cron,
        check_name: `checks-node-runson-cron-${provider}-control`,
        runner,
        ...(provider === "blacksmith" ? { runner_label: "blacksmith-8vcpu-ubuntu-2404" } : {}),
      });
      expect(control).not.toHaveProperty("shard_name");
    }
    const ordinaryPr = runCiManifestFixture({
      ...fixture,
      eventName: "pull_request",
      releaseGate: false,
    });
    expect(ordinaryPr.status, ordinaryPr.output).toBe(0);
    const ordinaryRows = readJsonOutput(ordinaryPr.outputs, "checks_node_core_nondist_matrix")
      .include as Record<string, unknown>[];
    expect(rows).toHaveLength(ordinaryRows.length + 2);
    expect(ordinaryRows.some((row) => row.runner === "runson-c8i-8xlarge")).toBe(true);
    expect(ordinaryRows.some((row) => String(row.check_name).endsWith("-control"))).toBe(false);
    const fastRows = readJsonOutput(manifest.outputs, "checks_fast_core_matrix").include as {
      task: string;
    }[];
    expect(fastRows.some((row) => row.task.startsWith("release-lint-"))).toBe(false);
    const noCron = runCiManifestFixture({ ...fixture, nodeTestShards: [] });
    expect(noCron.status).not.toBe(0);
    expect(noCron.output).toContain("RunsOn qualification requires selected cron tests");
    const step = requiredWorkflowStep(readCiWorkflow().jobs.preflight.steps, "Build CI manifest");
    expect(step.env.OPENCLAW_CI_RUNNER_PROFILE).toBe(
      "${{ steps.runner_profile.outputs.runner_profile }}",
    );
    expect(step.env.OPENCLAW_CI_NODE_RUNNER_BACKEND).toBe(
      "${{ steps.runner_profile.outputs.node_runner_backend }}",
    );
  });

  it("keeps fork checks hosted and admits Testbox only on dispatch", () => {
    const workflow = readCiWorkflow();
    const buildArtifactsTestbox = readBuildArtifactsTestboxWorkflow();
    const plannerContext = {
      ...planningContext("pull_request"),
      runnerBackend: "hybrid" as const,
      runnerProfile: "hybrid" as const,
    };
    for (const runnerBackend of ["", "blacksmith", "github", "hybrid", "runson", "boat"] as const) {
      for (const runAttempt of [1, 2]) {
        const profile = runRunnerProfileFixture({
          configuredProfile: runnerBackend,
          eventName: "pull_request",
          headRepository: "contributor/openclaw",
          runAttempt,
          targetSupportsContract: true,
        });
        expect(profile.status, profile.output).toBe(0);
        expect(profile.outputs).toMatchObject({
          runner_profile: "github",
          node_runner_backend: "github",
          effective_runner_backend: "github",
          placement_runner_backend: "github",
        });
        const fork = {
          ...plannerContext,
          runnerBackend,
          runAttempt,
          headRepository: "contributor/openclaw",
          preflightOutputs: profile.outputs,
        };
        for (const name of [
          "preflight",
          "pr-failure-report",
          "security-fast",
          "ci-gate",
          "check-plan",
          "build-artifacts",
          "check-test-types-hosted-core-shard",
          "check-lint-hosted-core-shard",
        ]) {
          expect(evaluateWorkflowExpression(workflow.jobs[name]["runs-on"], fork), name).toBe(
            "ubuntu-24.04",
          );
        }
        if (runnerBackend === "" && runAttempt === 1) {
          const manifest = runBundledManifest({
            eventName: "pull_request",
            changedPaths: ["src/owner.test.ts"],
            scopeEnv: {
              OPENCLAW_CI_HEAD_REPOSITORY: fork.headRepository,
              OPENCLAW_CI_RUNNER_BACKEND: expectDefined(
                profile.outputs.placement_runner_backend,
                "placement runner backend",
              ),
              OPENCLAW_CI_RUNNER_PROFILE: expectDefined(
                profile.outputs.runner_profile,
                "runner profile",
              ),
              OPENCLAW_CI_NODE_RUNNER_BACKEND: expectDefined(
                profile.outputs.node_runner_backend,
                "Node runner backend",
              ),
            },
          });
          const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
          expect(rows.length).toBeGreaterThan(0);
          for (const matrix of rows) {
            expect(matrix.runner).toBe("ubuntu-24.04");
            expect(
              evaluateWorkflowExpression(
                workflow.jobs["checks-node-core-test-nondist-shard"]["runs-on"],
                { ...fork, matrix },
              ),
            ).toBe("ubuntu-24.04");
          }
        }
      }
    }
    for (const [eventName, expected] of [
      ["pull_request", "ubuntu-24.04"],
      ["workflow_dispatch", "blacksmith-16vcpu-ubuntu-2404"],
    ] as const) {
      expect(
        evaluateWorkflow(buildArtifactsTestbox.jobs["build-artifacts"]["runs-on"], {
          eventName,
          additionalNeeds: {
            admission: { outputs: { runner: "blacksmith-16vcpu-ubuntu-2404" }, result: "success" },
          },
        }),
      ).toBe(expected);
    }
    for (const stepName of ["Begin Testbox", "Run Testbox"]) {
      expect(
        buildArtifactsTestbox.jobs["build-artifacts"].steps.find(
          (step: { name?: string }) => step.name === stepName,
        ).if,
      ).toContain("github.event_name == 'workflow_dispatch'");
    }
  });

  it.each(
    (["grouped", "single-env", "single-no-env"] as const).flatMap((mode) =>
      (["pull_request", "workflow_dispatch"] as const).map((eventName) => ({ mode, eventName })),
    ),
  )(
    "packs Node matrix rows and unpacks them in the shard runner ($mode, $eventName)",
    ({ mode, eventName }) => {
      const grouped = mode === "grouped";
      const jobEnv = { OPENCLAW_VITEST_MAX_WORKERS: "1" };
      const groups = [
        {
          configs: ["test/vitest/vitest.unit-fast.config.ts"],
          env: undefined,
          fallbackMaxWorkers: 2,
          minTotalMemoryBytes: 28 * 1024 ** 3,
          includePatterns: ["src/a.test.ts", "src/b.test.ts"],
          requiresDist: false,
          runner: "ubuntu-24.04",
          shard_name: "core-unit-fast-1",
          timing_key: "core-unit-fast-1#include-2-abcd",
        },
        {
          configs: ["test/vitest/vitest.infra.config.ts"],
          env: { OPENCLAW_VITEST_MAX_WORKERS: "2" },
          requiresDist: false,
          runner: "ubuntu-24.04",
          shard_name: "core-runtime-infra-misc",
        },
      ];
      const firstGroup = expectDefined(groups[0], "first compact group");
      const singleGroup = {
        configs: firstGroup.configs,
        env:
          mode === "single-no-env"
            ? undefined
            : {
                OPENCLAW_VITEST_MAX_WORKERS: "2",
                OPENCLAW_NODE_TEST_VITEST_ARGS_JSON: '["--shard=1/2"]',
              },
        includePatterns: firstGroup.includePatterns,
        shard_name: "core-unit-fast-1",
      };
      const projectedGroups = grouped
        ? groups.map(
            ({
              configs,
              env,
              fallbackMaxWorkers,
              includePatterns,
              minTotalMemoryBytes,
              shard_name,
              timing_key,
            }) => ({
              configs,
              env,
              fallbackMaxWorkers,
              includePatterns,
              minTotalMemoryBytes,
              shard_name,
              timing_key,
            }),
          )
        : [singleGroup];
      const manifest = runBundledManifest({
        eventName,
        changedPaths: ["src/a.test.ts"],
        nodeTestShards: [
          {
            checkName: "checks-node-compact-small-1",
            ...(grouped
              ? { groups, env: jobEnv }
              : {
                  configs: singleGroup.configs,
                  env: singleGroup.env,
                  includePatterns: singleGroup.includePatterns,
                }),
            requiresDist: false,
            runner: "ubuntu-24.04",
            shardName: grouped ? "compact-small-1" : singleGroup.shard_name,
          },
        ],
      });
      const [row] = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
      expect(row).toMatchObject({
        check_name: "checks-node-compact-small-1",
        groups_gzip_base64: expect.any(String),
      });
      if (grouped) {
        expect(row.requires_bun).toBe(true);
      } else if (eventName === "pull_request") {
        expect(row).not.toHaveProperty("requires_bun");
      } else {
        expect(row.requires_bun).toBe(false);
      }
      if (eventName === "pull_request") {
        for (const field of [
          "requires_dist",
          "requires_go",
          "requires_ripgrep",
          "requires_sandbox_image",
          "git_commits",
          "shard_name",
        ]) {
          expect(row).not.toHaveProperty(field);
        }
      } else {
        expect(row.requires_go).toBe(false);
      }
      expect(row).not.toHaveProperty("groups");
      expect(row).not.toHaveProperty("includePatterns");
      expect(row.env).toEqual(grouped ? jobEnv : singleGroup.env);
      const job = readCiWorkflow().jobs["checks-node-core-test-nondist-shard"];
      const runStep = requiredWorkflowStep(job.steps, "Run Node test shard");
      expect(job.strategy["fail-fast"]).toBe(false);
      expect(runStep.env).not.toHaveProperty("OPENCLAW_NODE_TEST_PLAN_CONTINUE_ON_FAILURE");
      const context = {
        ...planningContext(eventName),
        matrix: row,
      };
      const packedEnv = evaluateWorkflowExpression(
        runStep.env.OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64,
        context,
      );
      const legacyEnv = evaluateWorkflowExpression(
        runStep.env.OPENCLAW_NODE_TEST_GROUPS_JSON,
        context,
      );
      expect(legacyEnv).toBe("");
      expect(evaluateWorkflowExpression(runStep.env.OPENCLAW_NODE_TEST_ENV_JSON, context)).toBe(
        JSON.stringify(grouped ? jobEnv : singleGroup.env),
      );
      const normalizeDefaults = (plans: ReturnType<typeof resolveShardPlans>) =>
        plans.map((entry) =>
          entry.kind === "group"
            ? {
                ...entry,
                plan: {
                  ...entry.plan,
                  env: entry.plan.env ?? null,
                  includePatterns: entry.plan.includePatterns ?? null,
                },
              }
            : entry,
        );
      expect(
        normalizeDefaults(
          resolveShardPlans({ OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: String(packedEnv) }),
        ),
      ).toEqual(
        normalizeDefaults(
          resolveShardPlans(
            grouped
              ? {
                  OPENCLAW_NODE_TEST_GROUPS_JSON: JSON.stringify(projectedGroups),
                }
              : {
                  OPENCLAW_NODE_TEST_CONFIGS_JSON: JSON.stringify(singleGroup.configs),
                  OPENCLAW_NODE_TEST_ENV_JSON: JSON.stringify(singleGroup.env),
                  OPENCLAW_NODE_TEST_INCLUDE_PATTERNS_JSON: JSON.stringify(
                    singleGroup.includePatterns,
                  ),
                  OPENCLAW_VITEST_SHARD_NAME: singleGroup.shard_name,
                },
          ),
        ),
      );
    },
  );

  it.each([
    { timingKey: undefined, releaseGate: true },
    { timingKey: "changed-manual-inventory", releaseGate: true },
    { timingKey: "release-full-manual-inventory", releaseGate: false },
  ])(
    "packs flat manual Node rows without losing timing identity $timingKey (releaseGate=$releaseGate)",
    ({ timingKey, releaseGate }) => {
      const configs = ["test/vitest/vitest.unit-fast.config.ts"];
      const env = { OPENCLAW_VITEST_MAX_WORKERS: "2" };
      const includePatterns = Array.from(
        { length: 6_000 },
        (_, index) =>
          `src/infra/manual-inventory/owner-${index}/workflow-contract-process-boundaries.test.ts`,
      );
      const manifest = runBundledManifest({
        eventName: "workflow_dispatch",
        historicalCompatibility: false,
        releaseGate,
        runnerProfile: "github",
        changedPaths: ["src/infra/manual-inventory/owner.ts"],
        scopeEnv: { OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40) },
        nodeTestShards: [
          {
            checkName: "checks-node-manual-inventory",
            configs,
            env,
            includePatterns,
            requiresDist: false,
            runner: "ubuntu-24.04",
            shardName: "manual-inventory",
            timing_key: timingKey,
            timeoutMinutes: 20,
          },
        ],
      });
      expect(manifest.outputChars).toBeLessThan(262_144);
      const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
      expect(rows).toHaveLength(1);
      const [row] = rows;
      expect(row).toMatchObject({
        check_name: "checks-node-manual-inventory",
        adaptive_observations: true,
        env,
        runner: "ubuntu-24.04",
        timeout_minutes: 20,
      });
      expect(
        resolveShardPlans({ OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: row.groups_gzip_base64 }),
      ).toEqual([
        {
          kind: "group",
          name: "manual-inventory",
          timingKey: timingKey ?? "manual-inventory",
          plan: {
            configs,
            env,
            includePatterns,
            shard_name: "manual-inventory",
            ...(timingKey ? { timing_key: timingKey } : {}),
          },
        },
      ]);
    },
  );

  it.each([0, 1, 2])("resolves pooled Node row %s before the unchanged shard runner", (index) => {
    const groups = [
      [
        {
          configs: ["test/vitest/vitest.unit-fast.config.ts"],
          includePatterns: ["src/a.test.ts"],
          shard_name: "first",
          timing_key: "first#include-1",
          volume: {
            version: 1,
            revision: "a".repeat(40),
            policy: "node",
            entries: [
              {
                config: "test/vitest/vitest.unit-fast.config.ts",
                runtime: "node",
                engine: "vitest",
                profile: "b".repeat(64),
                environment: "c".repeat(64),
                argsDigest: "d".repeat(64),
                full: { count: 2, digest: "e".repeat(64), id: "f".repeat(64) },
                selected: { count: 1, digest: "0".repeat(64) },
              },
            ],
          },
        },
      ],
      [
        {
          configs: ["test/vitest/vitest.infra.config.ts"],
          env: { OPENCLAW_VITEST_MAX_WORKERS: "2" },
          includePatterns: ["src/b.test.ts"],
          shard_name: "second",
        },
      ],
    ];
    const poolStep = readCiWorkflow().jobs["checks-node-core-test-nondist-shard"].steps.find(
      (step: WorkflowStep) => step.id === "node-test-groups",
    );
    const outputPath = path.join(tempDirs.make("openclaw-node-group-pool-"), "output");
    writeFileSync(outputPath, "");
    const pool = encodeNodeTestGroups(groups);
    const context = {
      ...planningContext("workflow_dispatch"),
      matrix: { groups_pool: "pool-1", groups_index: index },
      preflightOutputs: { node_test_group_pools_json: JSON.stringify({ "pool-1": pool }) },
    };
    const result = runWorkflowShellScript(poolStep.run, {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ...Object.fromEntries(
          Object.entries(poolStep.env).map(([key, value]) => [
            key,
            String(evaluateWorkflowExpression(value, context)),
          ]),
        ),
        GITHUB_OUTPUT: outputPath,
      },
    });
    if (index === groups.length) {
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Node test group pool does not contain the selected row");
      expect(readWorkflowOutputs(outputPath)).toEqual({});
      return;
    }
    expect(result.status, result.stderr).toBe(0);
    const outputs = readWorkflowOutputs(outputPath);
    const runStep = requiredWorkflowStep(
      readCiWorkflow().jobs["checks-node-core-test-nondist-shard"].steps,
      "Run Node test shard",
    );
    const encoded = evaluateWorkflowExpression(runStep.env.OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64, {
      ...context,
      steps: { "node-test-groups": { outputs } },
    });
    expect(resolveShardPlans({ OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: String(encoded) })).toEqual(
      resolveShardPlans({ OPENCLAW_NODE_TEST_GROUPS_JSON: JSON.stringify(groups[index]) }),
    );
  });

  it.each([
    { eventName: "schedule", runId: "", selected: ["first-cli"] },
    { eventName: "schedule", runId: "1", selected: ["gateway-database"] },
    { eventName: "schedule", runId: "2", selected: ["gateway-methods"] },
    { eventName: "schedule", runId: "9007199254740993", selected: ["gateway-database"] },
    { eventName: "schedule", runId: "3", selected: ["second-cli"] },
    { eventName: "schedule", runId: "4", selected: ["first-cli"] },
    { eventName: "pull_request", runId: "1", selected: [] },
  ] as const)(
    "assigns one shared CLI/Gateway audit row by run identity ($eventName, $runId)",
    ({ eventName, runId, selected }) => {
      const cli = "test/vitest/vitest.cli-process.config.ts";
      const unit = "test/vitest/vitest.unit-fast.config.ts";
      const rows = [
        { name: "first-cli", configs: [cli] },
        { name: "unit", configs: [unit] },
        { name: "mixed", configs: [unit, cli] },
        {
          name: "gateway-database",
          configs: [
            "test/vitest/vitest.gateway-server-isolated.config.ts",
            "test/vitest/vitest.gateway-database-workers.config.ts",
          ],
        },
        {
          name: "gateway-methods",
          configs: [
            "test/vitest/vitest.gateway-methods.config.ts",
            "test/vitest/vitest.gateway-methods-isolated.config.ts",
          ],
        },
        { name: "unknown-gateway", configs: ["test/vitest/vitest.gateway-server.config.ts"] },
        {
          name: "unqualified-mixed",
          configs: [
            "test/vitest/vitest.gateway-methods.config.ts",
            "test/vitest/vitest.infra.config.ts",
          ],
        },
        { name: "second-cli", configs: [cli] },
      ];
      const manifest = runBundledManifest({
        eventName,
        scopeEnv: { GITHUB_RUN_ID: runId },
        changedPaths: [],
        nodeTestShards: rows.map(({ name, configs }) => ({
          checkName: name,
          shardName: name,
          configs,
          requiresDist: false,
          runner: "ubuntu-24.04",
        })),
      });
      const result: {
        check_name: string;
        audit_cli_observations?: boolean;
        adaptive_observations?: boolean;
      }[] = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
      expect(
        result.filter((row) => row.audit_cli_observations).map((row) => row.check_name),
      ).toEqual(selected);
      expect(
        result.filter((row) => row.adaptive_observations).map((row) => row.check_name),
      ).toEqual(["unit", "mixed"]);
    },
  );

  it.each([
    ...(["github", "hybrid", "blacksmith"] as const).map((runnerProfile) => ({
      label: `${runnerProfile} compact PR`,
      runnerProfile,
      eventName: "pull_request" as const,
      releaseGate: false,
    })),
    {
      label: "full manual",
      runnerProfile: "github" as const,
      eventName: "workflow_dispatch" as const,
      releaseGate: false,
    },
    {
      label: "exact-head PR fallback",
      runnerProfile: "github" as const,
      eventName: "workflow_dispatch" as const,
      releaseGate: true,
    },
  ])(
    "keeps the complete $label manifest output below the safety budget",
    ({ label, runnerProfile, eventName, releaseGate }) => {
      const manifest = runBundledManifest({
        historicalCompatibility: false,
        changedPaths: ["src/auto-reply/full-plan.ts"],
        eventName,
        releaseGate,
        scopeEnv: { OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40) },
        nodeTestShards: createNodeTestShardBundles({
          compactMode: eventName === "pull_request" || releaseGate ? "pull-request" : undefined,
          includeProofTests: eventName !== "pull_request" && !releaseGate,
          includeReleaseOnlyPluginShards: false,
          runnerBackend: runnerProfile,
        }),
        runnerProfile,
      });
      expect(manifest.outputChars, label).toBeLessThan(262_144);
      if (label === "full manual") {
        expect(manifest.outputChars).toBeLessThan(240_000);
        const pools = JSON.parse(manifest.outputs.node_test_group_pools_json!);
        expect(Object.keys(pools).length).toBeGreaterThan(0);
        for (const encoded of Object.values(pools)) {
          expect(String(encoded).length).toBeLessThanOrEqual(60_000);
        }
        const download = requiredWorkflowStep(
          readCiWorkflow().jobs["checks-node-core-test-nondist-shard"].steps,
          "Download adaptive CI priors",
        );
        const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
        for (const row of rows) {
          let packed = row.groups_gzip_base64;
          if (row.groups_pool) {
            const groups = decodeNodeTestGroups(pools[row.groups_pool])[row.groups_index];
            if (!Array.isArray(groups)) {
              throw new Error("Missing pooled groups");
            }
            packed = encodeNodeTestGroups(groups);
          }
          const plans = resolveShardPlans({
            OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: packed,
            OPENCLAW_NODE_TEST_GROUPS_JSON: JSON.stringify(row.groups),
            OPENCLAW_NODE_TEST_CONFIGS_JSON: JSON.stringify(row.configs),
          });
          const observes = plans.some(
            (entry) =>
              entry.kind === "group" &&
              entry.plan.configs?.includes("test/vitest/vitest.unit-fast.config.ts"),
          );
          expect(row.adaptive_observations === true).toBe(observes);
          expect(
            evaluateWorkflowCondition(download.if, {
              ...planningContext("schedule"),
              preflightOutputs: { frozen_target: "false" },
              matrix: row,
            }),
          ).toBe(observes);
        }
      }
    },
  );

  it("bounds combined manifest output with six direct jobs and 44 file executions", () => {
    const targets = [
      ...new Set(
        [
          "test/vitest/vitest.utils.config.ts",
          "test/vitest/vitest.shared-core.config.ts",
          "test/vitest/vitest.acp.config.ts",
          "test/vitest/vitest.auto-reply-core.config.ts",
        ].flatMap((config) => listNodeTestConfigFiles(config) ?? []),
      ),
    ].slice(0, 44);
    expect(targets).toHaveLength(44);
    const planner = pathToFileURL(path.resolve("scripts/lib/ci-changed-node-test-plan.mts")).href;
    const manifest = runBundledManifest({
      historicalCompatibility: false,
      eventName: "pull_request",
      changedPaths: targets,
      selectedTestTargets: targets,
      nodeTestShards: volumeFullPlan(targets),
      scopeEnv: { OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40) },
      changedPlannerSource: `
        import { createChangedNodeTestShards as create } from ${JSON.stringify(planner)};
        export { hasQaSmokeAffectingChange, isCiDocumentationPath } from ${JSON.stringify(planner)};
        export function createChangedNodeTestShards(paths, options) {
          const previous = process.cwd();
          try {
            process.chdir(${JSON.stringify(process.cwd())});
            const planned = create(paths, options);
            const volumes = new Map(planned.flatMap(job => job.targetVolumes ?? [])
              .map(volume => [volume.target, volume]));
            let offset = 0;
            // Recorded job sizes exercise transport, not a substitute full-plan oracle.
            return [9, 7, 7, 7, 7, 7].map((size, index) => {
              const targets = paths.slice(offset, offset += size);
              const source = planned.find(job => job.targets?.includes(targets[0]));
              if (!source || targets.some(target => !volumes.has(target))) {
                throw new Error("Expected real direct-target volume descriptors");
              }
              return { ...source, checkName: "checks-node-changed-" + index,
                shardName: "changed-" + index, targets,
                targetVolumes: targets.map(target => volumes.get(target)) };
            });
          } finally { process.chdir(previous); }
        }
      `,
    });
    const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
    expect(rows).toHaveLength(6);
    expect(rows.flatMap((row: { targets: string[] }) => row.targets)).toEqual(targets);
    for (const row of rows) {
      expect(row.target_volumes_gzip_base64.length).toBeLessThanOrEqual(60_000);
      expect(decodeNodeTestGroups(row.target_volumes_gzip_base64)).toHaveLength(row.targets.length);
    }
    expect(manifest.outputChars).toBeLessThan(262_144);
    const steps = Object.fromEntries(
      Object.entries<Record<string, string>>({
        manifest: manifest.outputs,
        checkout_ref: { sha: "a".repeat(40) },
        checkout_base: { sha: "b".repeat(40) },
        diff_base: { sha: "b".repeat(40), head_sha: "a".repeat(40) },
        candidate_trust: {
          trust: "pull-request",
          cache_mode: "read-only",
          cache_write_allowed: "false",
        },
        changed_scope: {
          strict_control_ui_i18n: "false",
          strict_native_i18n: "false",
          run_ios_screenshots: "false",
        },
        runner_profile: {
          hosted_runner_profile_contract: "true",
          runner_profile: "blacksmith",
          node_runner_backend: "blacksmith",
          ci_qualification: "false",
          ci_shape: "default",
          qualification_runner_backend: "",
          effective_runner_backend: "blacksmith",
          placement_runner_backend: "blacksmith",
        },
      }).map(([name, outputs]) => [name, { outputs }]),
    );
    const combined = Object.entries(readCiWorkflow().jobs.preflight.outputs)
      .map(([name, expression]) => {
        const value = evaluateWorkflowExpression(String(expression), {
          ...planningContext("pull_request"),
          steps,
        });
        return `${name}=${value ?? ""}\n`;
      })
      .join("");
    expect(combined.length).toBeLessThan(524_288);
  });

  it.each([
    { policy: "node", fullPlan: true },
    { policy: "dual-all", fullPlan: true },
    { policy: "node", fullPlan: false },
  ])(
    "carries direct-target volume without changing $policy execution (full plan=$fullPlan)",
    async ({ policy, fullPlan }) => {
      const byText = (a: unknown, b: unknown) => String(a).localeCompare(String(b));
      const expectUnknown = (rows: { full: unknown; selected: unknown }[]) =>
        expect(rows.every((row) => row.full === null && row.selected === null)).toBe(true);
      const runtimes = policy === "dual-all" ? ["node", "bun"] : ["node"];
      const config = "test/vitest/vitest.utils.config.ts";
      const targets = expectDefined(listNodeTestConfigFiles(config), "config targets").slice(0, 2);
      expect(targets).toHaveLength(2);
      const planner = pathToFileURL(path.resolve("scripts/lib/ci-changed-node-test-plan.mts")).href;
      const normalEnv = {
        CI: "true",
        GITHUB_ACTIONS: "true",
        OPENCLAW_CI_TEST_RUNTIME_POLICY: policy,
        OPENCLAW_VITEST_INCLUDE_FILE: "",
        OPENCLAW_VITEST_POST_SHARD_INCLUDE_FILE: "",
        OPENCLAW_NODE_TEST_VITEST_ARGS_JSON: "[]",
      };
      const manifest = runBundledManifest({
        bunTestRuntime: true,
        runtimeJobs: true,
        historicalCompatibility: false,
        eventName: "workflow_dispatch",
        releaseGate: true,
        changedPaths: targets,
        selectedTestTargets: targets,
        scopeEnv: { ...normalEnv, NODE_OPTIONS: "", OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40) },
        nodeTestShards: volumeFullPlan(targets, "blacksmith"),
        changedPlannerSource: `
          import { createChangedNodeTestShards as create } from ${JSON.stringify(planner)};
          export { hasQaSmokeAffectingChange, isCiDocumentationPath } from ${JSON.stringify(planner)};
          export function createChangedNodeTestShards(paths, options) {
            const previous = process.cwd();
            try {
              process.chdir(${JSON.stringify(process.cwd())});
              const baseline = create(paths, { ...options, volumeContext: undefined });
              const result = create(paths, { ...options, volumeContext: {
                ...options.volumeContext,
                fullPlan: ${fullPlan ? "options.volumeContext.fullPlan" : "undefined"},
              } });
              const stripped = result.map(({ targetVolumes, ...job }) => ({
                ...job, groups: job.groups?.map(({ volume, ...group }) => group),
              }));
              if (JSON.stringify(stripped) !== JSON.stringify(baseline)) {
                throw new Error("Target volume changed the execution plan");
              }
              return result;
            } finally { process.chdir(previous); }
          }
        `,
      });
      const rows: {
        targets?: string[];
        target_volumes_gzip_base64?: string;
        env?: Record<string, string>;
      }[] = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
      const direct = rows.filter((row) => row.targets?.some((target) => targets.includes(target)));
      expect(direct.flatMap((row) => row.targets).toSorted(byText)).toEqual(
        targets.toSorted(byText),
      );
      const records: {
        runtime: string;
        profile: string;
        full: { id: string } | null;
      }[] = [];
      for (const row of direct) {
        const packed = expectDefined(row.target_volumes_gzip_base64, "packed volume");
        const rowTargets = expectDefined(row.targets, "row targets");
        const env = {
          ...process.env,
          ...normalEnv,
          OPENCLAW_CI_TEST_RUNTIME: undefined,
          NODE_OPTIONS: "",
          OPENCLAW_NODE_TEST_ENV_JSON: JSON.stringify(row.env ?? {}),
          OPENCLAW_NODE_TEST_TARGETS_JSON: JSON.stringify(rowTargets),
          OPENCLAW_NODE_TEST_TARGET_VOLUMES_GZIP_BASE64: packed,
        };
        const plans = resolveShardPlans(env);
        expect(plans.map((plan) => plan.kind)).toEqual(rowTargets.map(() => "target"));
        const output: string[] = [];
        const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
          output.push(String(chunk));
          return true;
        });
        try {
          const scratchDir = tempDirs.make("openclaw-direct-volume-");
          const runChild = vi
            .fn<NonNullable<NonNullable<Parameters<typeof runShardPlans>[1]>["runChild"]>>()
            .mockResolvedValue(0);
          const run = async (
            input = plans,
            scenario = false,
            transport: string | null = packed,
          ) => {
            output.length = 0;
            runChild.mockClear();
            expect(
              await runShardPlans(input, {
                concurrency: 1,
                scratchDir,
                env: {
                  ...env,
                  OPENCLAW_NODE_TEST_TARGET_VOLUMES_GZIP_BASE64: transport ?? undefined,
                  ...(scenario ? { OPENCLAW_TEST_VOLUME_SCENARIO: "changed" } : {}),
                },
                runChild,
              }),
            ).toBe(0);
            return output
              .filter((line) => line.startsWith("[shard:volume] "))
              .map((line) => JSON.parse(line.slice("[shard:volume] ".length)));
          };
          const measured = await run();
          expect(measured).toHaveLength(rowTargets.length * runtimes.length);
          expect(measured.every((entry) => entry.config === config)).toBe(true);
          expect(
            measured.every((entry) => (entry.full !== null) === fullPlan),
            JSON.stringify(measured),
          ).toBe(true);
          expect(measured.map((entry) => entry.selected.count)).toEqual(measured.map(() => 1));
          records.push(...measured);
          const calls = [...runChild.mock.calls];
          expect(calls.map(([args]) => args[0]).toSorted(byText)).toEqual(
            rowTargets.flatMap((target) => runtimes.map(() => target)).toSorted(byText),
          );
          const bare = resolveShardPlans({
            OPENCLAW_NODE_TEST_TARGETS_JSON: env.OPENCLAW_NODE_TEST_TARGETS_JSON,
          });
          const unknown = await run(bare, false, null);
          expect(runChild.mock.calls).toEqual(calls);
          expectUnknown(unknown);
          for (const invalid of [
            "not-gzip",
            encodeNodeTestGroups([
              ...decodeNodeTestGroups(packed),
              ...rowTargets.map((target) => ({ target })),
            ]),
          ]) {
            const ambiguous = await run(
              resolveShardPlans({ ...env, OPENCLAW_NODE_TEST_TARGET_VOLUMES_GZIP_BASE64: invalid }),
              false,
              invalid,
            );
            expect(runChild.mock.calls).toEqual(calls);
            expect(ambiguous).toHaveLength(measured.length);
            expectUnknown(ambiguous);
          }
          const overridden = await run(plans, true);
          expectUnknown(overridden);
        } finally {
          stdout.mockRestore();
        }
      }
      for (const runtime of runtimes) {
        const matching = records.filter((record) => record.runtime === runtime);
        expect(matching).toHaveLength(targets.length);
        expect(new Set(matching.map((record) => record.full?.id)).size).toBe(1);
        expect(new Set(matching.map((record) => record.profile)).size).toBe(1);
      }
      if (policy === "dual-all") {
        expect(new Set(records.map((record) => record.full?.id)).size).toBe(2);
      }
    },
  );

  it("keeps the volume-enabled PR manifest within bounds and aligned through warm runtime admission", async () => {
    const databaseConfig = "test/vitest/vitest.gateway-database-workers.config.ts";
    const targets = listNodeTestConfigFiles(databaseConfig)!;
    const fullPlan = volumeFullPlan(targets, "blacksmith", true);
    const profileFiles = new Map<string, Set<string>>();
    for (const job of fullPlan) {
      for (const group of job.groups) {
        if (!group.configs.includes(databaseConfig)) {
          continue;
        }
        const environment = {
          OPENCLAW_E2E_USE_PREBUILT_DIST: job.pretestBuildMode === "private-qa" ? "1" : "",
          ...job.env,
          ...group.env,
        };
        const profile = nodeTestVolumeEnvironment(environment, Object.keys(environment)).semantic;
        const files = profileFiles.get(profile) ?? new Set<string>();
        for (const file of group.includePatterns ?? targets) {
          if (targets.includes(file)) {
            files.add(file);
          }
        }
        profileFiles.set(profile, files);
      }
    }
    expect(
      [...new Set([...profileFiles.values()].flatMap((files) => Array.from(files)))].toSorted(),
    ).toEqual([...targets].toSorted());
    const planner = pathToFileURL(path.resolve("scripts/lib/ci-changed-node-test-plan.mts")).href;
    const sourceRoot = process.cwd();
    const normalEnv = {
      CI: "true",
      GITHUB_ACTIONS: "true",
      OPENCLAW_CI_TEST_RUNTIME: "node",
      OPENCLAW_CI_TEST_RUNTIME_POLICY: "node",
      OPENCLAW_VITEST_INCLUDE_FILE: "",
      OPENCLAW_VITEST_POST_SHARD_INCLUDE_FILE: "",
      OPENCLAW_NODE_TEST_VITEST_ARGS_JSON: "[]",
    };
    const manifest = runBundledManifest({
      nodeTestShards: fullPlan,
      historicalCompatibility: false,
      eventName: "pull_request",
      changedPaths: targets,
      selectedTestTargets: targets,
      scopeEnv: { ...normalEnv, NODE_OPTIONS: "", OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40) },
      changedPlannerSource: `
        import { createChangedNodeTestShards as create } from ${JSON.stringify(planner)};
        export { hasQaSmokeAffectingChange, isCiDocumentationPath } from ${JSON.stringify(planner)};
        export function createChangedNodeTestShards(paths, options) {
          if (!options.volumeContext || options.volumeContext.revision !== "${"a".repeat(40)}") {
            throw new Error("Missing active volume context");
          }
          const previous = process.cwd();
          try {
            process.chdir(${JSON.stringify(sourceRoot)});
            const baseline = create(paths, { ...options, volumeContext: undefined });
            const result = create(paths, options);
            const stripped = result.map(({ targetVolumes, ...job }) => ({ ...job, groups: job.groups?.map(group => {
              const { volume, ...rest } = group;
              return rest;
            }) }));
            if (JSON.stringify(stripped) !== JSON.stringify(baseline)) {
              throw new Error("Volume metadata changed the execution plan");
            }
            return result;
          } finally { process.chdir(previous); }
        }
      `,
    });
    expect(manifest.outputChars).toBeLessThan(262_144);
    const pools = JSON.parse(manifest.outputs.node_test_group_pools_json || "{}");
    for (const encoded of Object.values(pools)) {
      expect(String(encoded).length).toBeLessThanOrEqual(60_000);
    }
    const denominators = new Map<string, string[]>();
    const runtimeRows: {
      row: Record<string, unknown>;
      plans: ReturnType<typeof resolveShardPlans>;
    }[] = [];
    for (const row of readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include) {
      const groups = row.groups_pool
        ? decodeNodeTestGroups(pools[row.groups_pool])[row.groups_index]
        : row.groups;
      if (row.groups_pool && !Array.isArray(groups)) {
        throw new Error("Missing pooled groups");
      }
      const plans = resolveShardPlans({
        OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: row.groups_pool
          ? encodeNodeTestGroups(groups)
          : row.groups_gzip_base64,
        OPENCLAW_NODE_TEST_GROUPS_JSON: JSON.stringify(groups),
        OPENCLAW_NODE_TEST_CONFIGS_JSON: JSON.stringify(row.configs),
      });
      if (plans.some((plan) => plan.kind === "group" && plan.plan.volume?.entries.length)) {
        runtimeRows.push({ row, plans });
      }
      for (const plan of plans) {
        if (plan.kind !== "group") {
          continue;
        }
        for (const entry of plan.plan.volume?.entries ?? []) {
          expect(entry.config).toBe(databaseConfig);
          expect(entry.runtime).toBe("node");
          const environment = {
            OPENCLAW_E2E_USE_PREBUILT_DIST: row.pretest_build_mode === "private-qa" ? "1" : "",
            ...row.env,
            ...plan.plan.env,
          };
          const profile = nodeTestVolumeEnvironment(environment, Object.keys(environment)).semantic;
          const files = profileFiles.get(profile);
          const selectedFiles = (plan.plan.includePatterns ?? targets).filter((file) =>
            targets.includes(file),
          );
          if (files && selectedFiles.every((file) => files.has(file))) {
            expect(entry.full).toMatchObject({
              count: files.size,
              digest: createHash("sha256")
                .update(JSON.stringify([...files].toSorted()))
                .digest("hex"),
            });
          } else {
            expect(entry.full).toBeNull();
          }
          if (entry.full) {
            const key = JSON.stringify([entry.config, entry.runtime, entry.profile]);
            denominators.set(key, [...(denominators.get(key) ?? []), entry.full.id]);
          }
        }
      }
    }
    expect(runtimeRows.length).toBeGreaterThan(0);
    expect([...denominators.values()].some((ids) => ids.length > 1)).toBe(true);
    for (const ids of denominators.values()) {
      expect(new Set(ids).size).toBe(1);
    }

    const output: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    try {
      for (const { row, plans } of runtimeRows) {
        const expected = plans.flatMap((plan) =>
          plan.kind === "group"
            ? (plan.plan.volume?.entries ?? []).map((entry) => ({
                config: entry.config,
                full: entry.full,
                selected: entry.selected,
                profile: entry.profile,
              }))
            : [],
        );
        const execute = async (warm: boolean, workers: number, scenario = false) => {
          output.length = 0;
          const runChild = vi
            .fn<NonNullable<NonNullable<Parameters<typeof runShardPlans>[1]>["runChild"]>>()
            .mockImplementation(async (args, env) => {
              expect(env.OPENCLAW_VITEST_MAX_WORKERS).toBe(String(workers));
              expect(env.OPENCLAW_VITEST_WORKER_CACHE).toBe(warm ? "1" : undefined);
              const files: string[] = JSON.parse(
                readFileSync(env.OPENCLAW_VITEST_INCLUDE_FILE!, "utf8"),
              );
              for (const config of args.slice(
                0,
                args.includes("--") ? args.indexOf("--") : args.length,
              )) {
                const owner = new Set(listNodeTestConfigFiles(config));
                const selected = files.filter((file) => owner.has(file)).toSorted();
                expect(expected).toContainEqual(
                  expect.objectContaining({
                    config,
                    selected: {
                      count: selected.length,
                      digest: createHash("sha256").update(JSON.stringify(selected)).digest("hex"),
                    },
                  }),
                );
              }
              return 0;
            });
          const admittedPlans = structuredClone(plans);
          for (const plan of admittedPlans) {
            if (plan.kind === "group") {
              plan.plan.fallbackMaxWorkers = workers;
              plan.plan.minTotalMemoryBytes = Number.MAX_SAFE_INTEGER;
            }
          }
          const code = await runShardPlans(admittedPlans, {
            concurrency: 1,
            scratchDir: tempDirs.make("openclaw-volume-runtime-"),
            env: {
              ...process.env,
              ...normalEnv,
              OPENCLAW_E2E_USE_PREBUILT_DIST: row.pretest_build_mode === "private-qa" ? "1" : "",
              RUNNER_ENVIRONMENT: "self-hosted",
              FROZEN_TARGET: "false",
              NODE_OPTIONS: "--max-old-space-size=8192",
              OPENCLAW_VITEST_MAX_WORKERS: "6",
              OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS: "300000",
              OPENCLAW_NODE_TEST_ENV_JSON: JSON.stringify(row.env ?? {}),
              OPENCLAW_VITEST_WORKER_CACHE: warm ? "1" : undefined,
              ...(scenario ? { OPENCLAW_TEST_VOLUME_SCENARIO: "different" } : {}),
            },
            runChild,
          });
          expect(code).toBe(0);
          const records = output
            .filter((line) => line.startsWith("[shard:volume] "))
            .map((line) => JSON.parse(line.slice("[shard:volume] ".length)));
          expect(records).toHaveLength(expected.length);
          expect(runChild).toHaveBeenCalled();
          return { records, commands: runChild.mock.calls.map(([args]) => args) };
        };
        const cold = await execute(false, 1);
        const warm = await execute(true, 1);
        const fallback = await execute(true, 2);
        for (const result of [cold, warm, fallback]) {
          expect(result.commands).toEqual(cold.commands);
          expect(
            result.records.map(({ config, full, selected, profile }) => ({
              config,
              full,
              selected,
              profile,
            })),
          ).toEqual(expected);
        }
        expect(warm.records.map((record) => record.admittedProfile)).not.toEqual(
          cold.records.map((record) => record.admittedProfile),
        );
        expect(fallback.records.map((record) => record.admittedProfile)).not.toEqual(
          warm.records.map((record) => record.admittedProfile),
        );
        const overridden = await execute(true, 2, true);
        expect(overridden.commands).toEqual(cold.commands);
        expect(
          overridden.records.every((record) => record.full === null && record.selected === null),
        ).toBe(true);
      }
    } finally {
      stdout.mockRestore();
    }
  });

  it("uses projected legacy groups for historical targets without the codec", () => {
    const groups = [
      {
        configs: ["test/vitest/vitest.infra.config.ts"],
        env: { OPENCLAW_CI_TEST_GROUP: "legacy" },
        includePatterns: ["src/legacy.test.ts"],
        requiresDist: false,
        runner: "ubuntu-24.04",
        shard_name: "core-legacy",
        timing_key: "core-legacy#include-1-abcd",
      },
    ];
    const ungrouped = runBundledManifest({
      historicalCompatibility: false,
      nodeTestGroupsCodec: false,
      nodeTestShards: [
        {
          checkName: "bundled-node-plan",
          configs: ["test/vitest/vitest.infra.config.ts"],
          env: { OPENCLAW_VITEST_MAX_WORKERS: "2" },
          includePatterns: ["src/legacy.test.ts"],
          requiresDist: false,
          runner: "ubuntu-24.04",
          shardName: "bundled-node-plan",
        },
      ],
    });
    expect(ungrouped.outputs.frozen_target).toBe("true");
    expect(ungrouped.outputs.compatibility_target).toBe("false");
    const rows = readJsonOutput(ungrouped.outputs, "checks_node_core_nondist_matrix").include;
    expect(rows).toEqual([expect.objectContaining({ check_name: "bundled-node-plan" })]);
    expect(rows[0]).not.toHaveProperty("groups_gzip_base64");
    expect(rows[0].includePatterns).toEqual(["src/legacy.test.ts"]);
    expect(rows[0].env).toEqual({ OPENCLAW_VITEST_MAX_WORKERS: "2" });

    const grouped = runBundledManifest({
      historicalCompatibility: true,
      nodeTestGroupsCodec: false,
      nodeTestShards: [
        {
          checkName: "checks-node-compact-small-1",
          groups,
          requiresDist: false,
          runner: "ubuntu-24.04",
          shardName: "compact-small-1",
        },
      ],
    });
    const [row] = readJsonOutput(grouped.outputs, "checks_node_core_nondist_matrix").include;
    expect(row).not.toHaveProperty("groups_gzip_base64");
    expect(Object.keys(row.groups[0]).toSorted()).toEqual([
      "configs",
      "env",
      "includePatterns",
      "shard_name",
      "timing_key",
    ]);
    const runStep = requiredWorkflowStep(
      readCiWorkflow().jobs["checks-node-core-test-nondist-shard"].steps,
      "Run Node test shard",
    );
    const context = {
      ...planningContext("workflow_dispatch"),
      matrix: row,
    };
    const packedEnv = evaluateWorkflowExpression(
      runStep.env.OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64,
      context,
    );
    const legacyEnv = evaluateWorkflowExpression(
      runStep.env.OPENCLAW_NODE_TEST_GROUPS_JSON,
      context,
    );
    expect(packedEnv).toBe("");
    expect(
      resolveShardPlans({ OPENCLAW_NODE_TEST_GROUPS_JSON: String(legacyEnv) }).map((plan) =>
        plan.kind === "group" ? plan.plan : plan,
      ),
    ).toEqual(row.groups);
  });

  it.each([
    { label: "verified release candidate", releaseCandidateCompatibility: true },
    { label: "unverified manual target", releaseCandidateCompatibility: false },
  ])("projects current-only test owners only for $label", ({ releaseCandidateCompatibility }) => {
    const currentConfig = "test/vitest/vitest.current.config.ts";
    const currentTest = "src/current.test.ts";
    const missingConfig = "test/vitest/vitest.future.config.ts";
    const missingTest = "src/future.test.ts";
    const result = runBundledManifest({
      historicalCompatibility: false,
      missingTargetFiles: [missingConfig],
      nodeTestGroupsCodec: false,
      releaseCandidateCompatibility,
      targetFiles: [currentConfig],
      nodeTestShards: [
        {
          checkName: "mixed-flat",
          configs: [currentConfig, missingConfig],
          includePatterns: [currentTest, missingTest, "src/**/*.integration.test.ts"],
          requiresDist: false,
          runner: "ubuntu-24.04",
          shardName: "mixed-flat",
        },
        {
          checkName: "missing-flat",
          configs: [missingConfig],
          includePatterns: [missingTest],
          requiresDist: false,
          runner: "ubuntu-24.04",
          shardName: "missing-flat",
        },
        {
          checkName: "mixed-groups",
          groups: [
            {
              configs: [currentConfig, missingConfig],
              includePatterns: [currentTest, missingTest],
              shard_name: "current-group",
            },
            {
              configs: [missingConfig],
              includePatterns: [missingTest],
              shard_name: "missing-group",
            },
          ],
          requiresDist: false,
          runner: "ubuntu-24.04",
          shardName: "mixed-groups",
        },
      ],
    });
    const rows = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include;
    expect(rows.map((row: { check_name: string }) => row.check_name)).toEqual(
      releaseCandidateCompatibility
        ? ["mixed-flat", "mixed-groups"]
        : ["mixed-flat", "missing-flat", "mixed-groups"],
    );
    expect(rows[0].configs).toEqual(
      releaseCandidateCompatibility ? [currentConfig] : [currentConfig, missingConfig],
    );
    expect(rows[0].includePatterns).toEqual([
      currentTest,
      missingTest,
      "src/**/*.integration.test.ts",
    ]);
    const groupedRow = releaseCandidateCompatibility ? rows[1] : rows[2];
    expect(groupedRow.groups).toEqual([
      expect.objectContaining({
        configs: releaseCandidateCompatibility ? [currentConfig] : [currentConfig, missingConfig],
        includePatterns: [currentTest, missingTest],
        shard_name: "current-group",
      }),
      ...(releaseCandidateCompatibility
        ? []
        : [
            expect.objectContaining({
              configs: [missingConfig],
              shard_name: "missing-group",
            }),
          ]),
    ]);
  });

  it.each([
    "src/agents/filesystem-tools-output-contract.test.ts",
    "test/scripts/pr-orphan-refs.test.ts",
    "test/scripts/shrink-ratchet.test.ts",
  ])("provisions ripgrep for %s without provisioning unrelated rows", (contract) => {
    const unrelated = "src/agents/run-wait.test.ts";
    const selections = [{ targets: [contract] }, { includePatterns: [unrelated] }];
    const result = runBundledManifest({
      nodeTestShards: selections.map((selection, index) =>
        Object.assign(
          {
            checkName: `grep-${index}`,
            configs: ["test/vitest/vitest.agents-core.config.ts"],
            requiresDist: false,
            runner: "ubuntu-24.04",
            shardName: "compact-small-1",
          },
          selection,
        ),
      ),
    });
    const matrix = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix") as {
      include: { requires_ripgrep?: boolean }[];
    };
    expect(matrix.include.map((row) => Boolean(row.requires_ripgrep))).toEqual([true, false]);
  });

  it("prepares the sandbox image for targeted workspace recovery tests", () => {
    const target = "test/e2e/qa-lab/runtime/managed-workspace-conflict-recovery.e2e.test.ts";
    const result = runBundledManifest({
      nodeTestShards: [
        { targets: [target] },
        { groups: [{ shard_name: "workspace", includePatterns: [target] }] },
        { targets: ["src/agents/run-wait.test.ts"] },
      ].map((selection, index) =>
        Object.assign(
          {
            checkName: `workspace-${index}`,
            configs: ["test/vitest/vitest.e2e.config.ts"],
            requiresDist: false,
            shardName: "changed",
          },
          selection,
        ),
      ),
    });
    const rows = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include;
    expect(
      rows.map((row: { requires_sandbox_image?: boolean }) => Boolean(row.requires_sandbox_image)),
    ).toEqual([true, true, false]);
  });

  it("provisions native OAuth binaries for selected Gateway proof rows", () => {
    const target = "test/e2e/qa-lab/runtime/codex-native-command-auth.e2e.test.ts";
    const result = runBundledManifest({
      nodeTestShards: [
        { targets: [target] },
        { groups: [{ shard_name: "native-auth", includePatterns: [target] }] },
        { targets: ["src/agents/run-wait.test.ts"] },
      ].map((selection, index) =>
        Object.assign(
          {
            checkName: `native-auth-${index}`,
            configs: ["test/vitest/vitest.e2e.config.ts"],
            requiresDist: false,
            shardName: "changed",
          },
          selection,
        ),
      ),
    });
    const rows = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include;
    expect(
      rows.map((row: { requires_native_secret_service?: boolean }) =>
        Boolean(row.requires_native_secret_service),
      ),
    ).toEqual([true, true, false]);
    const setup = requiredWorkflowStep(
      readCiWorkflow().jobs["checks-node-core-test-nondist-shard"].steps,
      "Setup Node environment",
    );
    expect(setup.with?.["native-secret-service"]).toBe(
      "${{ matrix.requires_native_secret_service == true && 'true' || 'false' }}",
    );
    const action = parse(readFileSync(".github/actions/setup-node-env/action.yml", "utf8"));
    const install = requiredWorkflowStep(
      action.runs.steps,
      "Prepare native Secret Service fixture binaries",
    );
    expect(install.if).toBe("runner.os == 'Linux' && inputs.native-secret-service == 'true'");
    expect(install.run).toContain(
      "sudo -n apt-get install -y --no-install-recommends dbus gnome-keyring libglib2.0-bin",
    );
  });
});

it("places reused preflight outputs on the first-attempt or retry runner", () => {
  const workflow = readCiWorkflow();
  const { outputs, status, output } = runCiManifestFixture({
    bundledPlanner: true,
    eventName: "push",
    runnerBackend: "hybrid",
    nodeRunnerBackend: "runson",
    nodeTestShards: [
      { shardName: "retry-probe", checkName: "retry-probe", runner: "runson-c8i-8xlarge" },
    ],
    scopeEnv: { GITHUB_RUN_ID: "42" },
  });
  expect(status, output).toBe(0);
  const matrix = expectDefined(
    readJsonOutput(outputs, "checks_node_core_nondist_matrix").include[0],
    "planned Node row",
  );
  const place = (jobName: string, runAttempt: number) =>
    evaluateWorkflowExpression(workflow.jobs[jobName]["runs-on"], {
      eventName: "push",
      repository: "openclaw/openclaw",
      runnerBackend: "hybrid",
      runAttempt,
      preflightOutputs: outputs,
      runnerMap: expectDefined(outputs.runners, "runner map"),
      matrix,
    });
  expect(place("build-artifacts", 1)).toBe("blacksmith-4vcpu-ubuntu-2404");
  expect(place("checks-node-core-test-nondist-shard", 1)).toBe(
    "runs-on=42-retry-probe/family=c8i.8xlarge/cpu=32/ram=64/spot=true/retry=false/image=ubuntu24-full-x64/volume=80gb",
  );
  for (const runAttempt of [2, 3]) {
    expect(place("build-artifacts", runAttempt)).toBe("ubuntu-24.04");
    expect(place("checks-node-core-test-nondist-shard", runAttempt)).toBe("ubuntu-24.04");
  }
});
