import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { minimatch } from "minimatch";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import type { createChangedCiLintPlan } from "../../scripts/check-changed.mts";
import {
  detectChangedScope,
  detectNodeFastScope,
  shouldRunNativeI18n,
  writeGitHubOutput,
} from "../../scripts/ci-changed-scope.mjs";
import { resolveShardPlans, runShardPlans } from "../../scripts/ci-run-node-test-shard.mts";
import { routeBoatNodeTestJobs } from "../../scripts/lib/ci-node-test-capacity.mts";
import {
  decodeNodeTestGroups,
  encodeNodeTestGroups,
} from "../../scripts/lib/ci-node-test-groups-codec.mts";
import { listNodeTestConfigFiles } from "../../scripts/lib/ci-node-test-inventory.mts";
import {
  createNodeTestShardBundles,
  createSelectedNodeTestShardBundles,
} from "../../scripts/lib/ci-node-test-plan.mts";
import { NODE_WORKER_E2E_TEST_FILES } from "../../scripts/lib/ci-node-worker-e2e-inventory.mts";
import { createWindowsTestShards } from "../../scripts/lib/ci-windows-test-plan.mts";
import {
  BOUNDARY_CHECKS,
  selectChecksForShard,
} from "../../scripts/run-additional-boundary-checks.mts";
import { buildVitestRunPlans } from "../../scripts/test-projects.test-support.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  startupCorpusTestFiles,
  stateStartupCorpusTestFiles,
} from "../vitest/vitest.startup-corpus-paths.mjs";
import { assertStartupCorpusCommand } from "./ci-startup-corpus.test-support.js";
import {
  CI_MANIFEST_FIXTURE_TARGETS,
  runCiManifestFixture as runManifestFixture,
} from "./ci-workflow-manifest.test-support.js";
import {
  AMBIGUOUS_MAIN_PUSH_DIAGNOSTIC,
  CACHE_SAVE_V5,
  CACHE_V5,
  SETUP_GO_V6,
  UPLOAD_ARTIFACT_V7,
  evaluateWorkflow,
  evaluateWorkflowCondition,
  evaluateWorkflowExpression,
  quoteShell,
  readAndroidToolchainAction,
  readBuildArtifactsTestboxWorkflow,
  readCiWorkflow,
  readTrackedText,
  readWorkflow,
  readWorkflowOutputs,
  requiredWorkflowStep,
  runControlUiE2eWorkflow,
  runGit,
  runWorkflowCommand,
  runWorkflowShellScript,
  testNodeExecPath,
  type WorkflowStep,
  writeExecutable,
} from "./ci-workflow.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
// Reuse content-keyed compiler artifacts; each manifest still gets fresh files and processes.
const compilerTempDir = useAutoCleanupTempDirTracker(afterAll).make(
  "openclaw-ci-manifest-compiler-",
);
const runCiManifestFixture = (options: Parameters<typeof runManifestFixture>[0]) =>
  runManifestFixture(options, compilerTempDir);

const volumeFullPlan = (changedPaths: string[], runnerBackend?: "blacksmith") =>
  createNodeTestShardBundles({
    changedPaths,
    includeReleaseOnlyRuntimeTests: false,
    includePrExemptRuntimeTests: false,
    includeReleaseOnlyPluginShards: false,
    includeReleaseOnlyToolingShards: false,
    includeProofTests: false,
    compactMode: "pull-request",
    runnerBackend,
  });

function readJsonOutput(outputs: Record<string, string>, key: string) {
  return JSON.parse(expectDefined(outputs[key], key));
}

function installCollectChecks(root: string) {
  mkdirSync(path.join(root, ".ci-harness/scripts"), { recursive: true });
  copyFileSync(
    "scripts/ci-collect-checks.sh",
    path.join(root, ".ci-harness/scripts/ci-collect-checks.sh"),
  );
}

function successfulNativeSetup() {
  return Object.fromEntries(
    [
      "select-xcode",
      "node-env",
      "macos-swift-tools",
      "macos-native-assets",
      "swift-test-build",
      "native-test-cli",
      "macos-node-assets",
      "macos-node-tooling",
      "ios-swift-tools",
      "watch-rust-toolchain",
      "ios-configure",
      "ios-simulator",
      "ios-app-build",
    ].map((id) => [id, { outputs: {}, outcome: "success" as const }]),
  );
}

describe("PostgreSQL conformance selection", () => {
  it("lets every PR conformance row run in parallel under the existing aggregate gate", () => {
    const workflow = readCiWorkflow();
    const job = workflow.jobs["postgres-conformance"];
    expect(job.strategy["fail-fast"]).toBe(false);
    expect(job.strategy["max-parallel"]).toBeGreaterThanOrEqual(job.strategy.matrix.shard.length);
    expect(job.strategy.matrix.shard).toEqual([
      "1/6",
      "2/6",
      "3/6",
      "4/6",
      "5/6",
      "6/6",
      "pg16-smoke",
    ]);
    expect(evaluateWorkflow(job.strategy.matrix.exclude)).toEqual([]);
    for (const eventName of ["push", "schedule", "workflow_dispatch"] as const) {
      expect(evaluateWorkflow(job.strategy.matrix.exclude, { eventName })).toEqual([
        { shard: "pg16-smoke" },
      ]);
    }
    expect(evaluateWorkflow(job["timeout-minutes"], { matrix: { shard: "1/6" } })).toBe(30);
    expect(evaluateWorkflow(job["timeout-minutes"], { matrix: { shard: "pg16-smoke" } })).toBe(15);
    expect(evaluateWorkflow(job["runs-on"])).toBe("ubuntu-24.04");
    const conformance = requiredWorkflowStep(job.steps, "Run PostgreSQL conformance");
    expect(conformance.uses).toBe("./.ci-harness/.github/actions/postgres-conformance");
    expect(conformance.with).toEqual({
      image:
        "pgvector/pgvector:pg17@sha256:ac08538c6f8b9904c33c8224c5e5706dbe760aca29db1d096972b4052c22a75d",
      shard: "${{ matrix.shard }}",
    });
    expect(workflow.jobs["ci-gate"].needs).toContain("postgres-conformance");
    const smoke = requiredWorkflowStep(job.steps, "Run PostgreSQL 16 Gateway cron smoke");
    expect(smoke.uses).toBe(conformance.uses);
    expect(smoke.with).toEqual({
      image:
        "pgvector/pgvector:pg16@sha256:7b822b0aac60967beb1ea5e576b8602c94c300a157d187f385ae3e0da199b90a",
      target: "src/gateway/server-database-engine-cron.postgres.test.ts",
    });
  });

  it.each([
    ["", "", []],
    ["2/3", "", ["--shard", "2/3"]],
    [
      "",
      "gateway fixtures/cron.postgres.test.ts",
      ["--", "gateway fixtures/cron.postgres.test.ts"],
    ],
  ])(
    "forwards the conformance shard %j and target %j as separate arguments",
    (shard, target, args) => {
      const action = parse(readFileSync(".github/actions/postgres-conformance/action.yml", "utf8"));
      const step = requiredWorkflowStep(action.runs.steps, "Run PostgreSQL conformance");
      const result = runWorkflowShellScript(`node() { printf '<%s>\\n' "$@"; }\n${step.run}`, {
        env: { ...process.env, CONFORMANCE_SHARD: shard, CONFORMANCE_TARGET: target },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim().split("\n")).toEqual(
        [
          "scripts/test-database-conformance.mjs",
          "--engine",
          "postgres",
          "--connection",
          "postgresql://postgres@127.0.0.1:5432/postgres",
          ...args,
        ].map((arg) => `<${arg}>`),
      );
    },
  );

  it("qualifies pg17 daily and pg16/pg18 weekly in four shards each on main", () => {
    const workflow = parse(
      readFileSync(".github/workflows/postgres-conformance-weekly.yml", "utf8"),
    );
    expect(Object.keys(workflow.on).toSorted()).toEqual(["schedule", "workflow_dispatch"]);
    expect(workflow.on.schedule).toEqual([{ cron: "17 7 * * *" }, { cron: "43 6 * * 1" }]);
    expect(workflow.concurrency).toEqual({
      group: "postgres-conformance-weekly",
      queue: "max",
      "cancel-in-progress": false,
    });
    const versions = workflow.on.workflow_dispatch.inputs.versions;
    expect(versions.default).toBe("all");
    expect(versions.options).toEqual(["all", "pg16", "pg17", "pg18"]);
    const job = workflow.jobs["postgres-conformance"];
    expect(job.strategy["max-parallel"]).toBe(4);
    expect(job.strategy["fail-fast"]).toBe(false);
    for (const [eventName, schedule, input, expected] of [
      ["schedule", "17 7 * * *", undefined, ["pg17"]],
      ["schedule", "43 6 * * 1", undefined, ["pg16", "pg18"]],
      ["workflow_dispatch", undefined, versions.default, ["pg16", "pg17", "pg18"]],
      ...["pg16", "pg17", "pg18"].map(
        (version) => ["workflow_dispatch", undefined, version, [version]] as const,
      ),
    ] as const) {
      expect(
        evaluateWorkflow(job.strategy.matrix.version, {
          eventName,
          githubEvent: { schedule },
          inputs: { versions: input },
        }),
      ).toEqual(expected);
    }
    expect(job.strategy.matrix.shard).toEqual(["1/4", "2/4", "3/4", "4/4"]);
    expect(job["timeout-minutes"]).toBe(50);
    expect(job.name).toBe("PostgreSQL conformance (${{ matrix.version }}, ${{ matrix.shard }})");
    for (const [repository, ref, admitted] of [
      ["openclaw/openclaw", "refs/heads/main", true],
      ["openclaw/openclaw", "refs/heads/topic", false],
      ["fork/openclaw", "refs/heads/main", false],
    ] as const) {
      expect(
        evaluateWorkflow(job.if, {
          eventName: "workflow_dispatch",
          repository,
          ref,
        }),
      ).toBe(admitted);
    }
    const conformance = requiredWorkflowStep(job.steps, "Run PostgreSQL conformance");
    expect(conformance.uses).toBe("./.github/actions/postgres-conformance");
    expect(conformance.with.shard).toBe("${{ matrix.shard }}");
    const prConformance = requiredWorkflowStep(
      readCiWorkflow().jobs["postgres-conformance"].steps,
      "Run PostgreSQL conformance",
    );
    for (const [version, image] of [
      [
        "pg16",
        "pgvector/pgvector:pg16@sha256:7b822b0aac60967beb1ea5e576b8602c94c300a157d187f385ae3e0da199b90a",
      ],
      ["pg17", prConformance.with.image],
      [
        "pg18",
        "pgvector/pgvector:pg18@sha256:2358fcba361ed2233a5ed81b5fe4ca779ccb304120ce531a3bf51c0ed7e2bc11",
      ],
    ]) {
      expect(
        evaluateWorkflow(conformance.with.image, {
          eventName: "workflow_dispatch",
          matrix: { version },
        }),
      ).toBe(image);
    }
  });

  it.each<[string[] | null, boolean, Partial<Parameters<typeof runCiManifestFixture>[0]>?]>([
    [["extensions/workboard/README.md", "src/utils/absolute-deadline.test.ts"], false],
    [["extensions/workboard/README.md", "extensions/workboard/src/store.ts"], true],
    [["extensions/workboard/test/fixtures/README.md", "src/utils/absolute-deadline.test.ts"], true],
    [["src/infra/database-engine/open.ts"], true],
    [["package.json"], true],
    [["pnpm-lock.yaml"], true],
    ...[
      "src/cron/store/row-codec.ts",
      "src/cron/store/runtime-rows.kernel.ts",
      "src/cron/store/run-finalization.worker.ts",
      "src/cron/store/run-queue.worker.ts",
      "src/cron/service.ts",
      "src/cron/service/ops-run.ts",
      "src/gateway/server-methods/cron.ts",
      "src/gateway/server-methods/cron-add.ts",
      "src/gateway/server-methods/cron-run.ts",
    ].map((file): [string[], boolean] => [[file], true]),
    [["src/commands/doctor-database-port-migrations.ts"], true],
    [["src/infra/database-engine/matrix-roots.postgres.test.ts"], true],
    [["src/infra/database-engine/deleted.test.ts"], true],
    [["src/infra/database-engine/deleted.test.ts", "src/unrelated/renamed.test.ts"], true],
    [["src/infra/database-engine/unrelated.spec.ts"], false],
    [["src/transcripts/meeting-chronology.postgres.test.ts"], true],
    [["src/new-owner/future.postgres.test.ts"], true],
    [["src/infra/postgres-sync/locks.test.ts"], true],
    [["src/infra/postgres-sync/nested/renamed.spec.ts"], true],
    [["src/infra/exec-approvals-native.test.ts"], true],
    [["src/infra/client-credential-update.test.ts"], true],
    [["src/infra/update-managed-service-handoff-engine.test.ts"], true],
    ...[
      "src/infra/gateway-lock.ts",
      "src/infra/gateway-lock-payload.ts",
      "src/infra/gateway-lock-recovery.ts",
      "src/infra/gateway-lock-recovery-lease.ts",
      "src/infra/gateway-lock-recovery-postgres.ts",
      "src/infra/gateway-owner-lease.ts",
      "src/infra/gateway-owner-lease.read.ts",
      "src/infra/gateway-postgres-custody.ts",
      "src/infra/gateway-postgres-owner.ts",
      "src/channels/message/ingress-monitor.scheduling.test.ts",
      "src/gateway/github-publication-runtime.test.ts",
      "src/plugin-state/plugin-state-worker.test.ts",
    ].map((file): [string[], boolean] => [[file], true]),
    [["src/infra/gateway-lock.test.ts"], false],
    [["src/infra/sql-connection.ts"], true],
    [["src/infra/sql-query-compiler.ts"], true],
    [["src/infra/kysely-sync.ts"], true],
    [["src/infra/kysely-sync-queries.ts"], true],
    [["src/infra/sqlite-transaction.ts"], true],
    [["extensions/workboard/src/store.test.ts"], true],
    [["extensions/workboard/src/nested/renamed.spec.ts"], true],
    [["test/scripts/generate-postgres-schema.test.ts"], true],
    [["extensions/logbook/src/postgres-store.test.ts"], true],
    [["extensions/team-reports/src/postgres-store.test.ts"], true],
    [["src/gateway/server.hooks.test.ts"], false],
    [["src/config/sessions/artifacts.test.ts"], false],
    [["extensions/memory-core/src/config.test.ts"], false],
    [["extensions/team-reports/src/store-read-budget.test.ts"], false],
    [["src/agents/harness/context-engine-turn-outbox.test.ts"], false],
    [["src/state/openclaw-agent-db-disposal.test.ts"], false],
    [["src/gateway/server-test-support.ts"], true],
    [["src/gateway/server.hooks.test.ts", "src/gateway/server.ts"], true],
    [
      ["src/gateway/server.hooks.test.ts"],
      false,
      { eventName: "workflow_dispatch", releaseGate: true },
    ],
    [
      ["src/infra/exec-approvals-native.test.ts"],
      true,
      { eventName: "workflow_dispatch", releaseGate: true },
    ],
    [
      ["src/infra/database-engine/deleted.test.ts"],
      true,
      { eventName: "workflow_dispatch", releaseGate: true },
    ],
    [["src/config/zod-schema.database.ts"], true],
    [["scripts/test-database-conformance.mjs"], true],
    [[".github/actions/postgres-conformance/action.yml"], true],
    [["scripts/test-database-conformance-preload.mjs"], true],
    [["scripts/lib/postgres-conformance-shards.mts"], true],
    [["config/postgres-conformance-timings.json"], true],
    [["src/infra/unrelated.ts"], false],
    [["docs/help/testing/suites.md"], false],
    [null, false, { scopeEnv: { OPENCLAW_CI_DOCS_ONLY: "true" } }],
    [["extensions/workboard/README.md"], false, { scopeEnv: { OPENCLAW_CI_DOCS_ONLY: "true" } }],
    [[], true, { runNode: false, eventName: "schedule" }],
    [[], true, { runNode: false, eventName: "workflow_dispatch" }],
    [null, true, { runNode: false }],
    [[], false, { runNode: false, eventName: "schedule", targetFiles: [] }],
    [[], false, { runNode: false, eventName: "workflow_dispatch", targetFiles: [] }],
    [["extensions/workboard/src/store.ts"], false, { runNode: false, eventName: "push" }],
  ])("selects conformance for %j: %s (%j)", (changedPaths, selected, options) => {
    const result = runCiManifestFixture({
      bundledPlanner: true,
      eventName: "pull_request",
      changedPaths,
      targetFiles: ["scripts/test-database-conformance.mjs"],
      changedPlannerDependencies: [
        "scripts/lib/postgres-conformance-shards.mts",
        "scripts/lib/changed-path-facts.mjs",
      ],
      ...options,
    });
    expect(result.status, result.output).toBe(0);
    expect(result.outputs.run_postgres_conformance).toBe(String(selected));
  });

  it.each([
    { label: "missing module", source: null, error: "" },
    { label: "missing export", source: "export {};", error: "" },
    {
      label: "undefined export",
      source: "export const isPostgresConformanceTestTarget = undefined;",
      error: "test ownership must be a function",
    },
    {
      label: "malformed export",
      source: "export const isPostgresConformanceTestTarget = 0;",
      error: "test ownership must be a function",
    },
    {
      label: "failed import",
      source: 'throw new Error("postgres ownership import failed");',
      error: "postgres ownership import failed",
    },
  ])(
    "retains old PostgreSQL admission only for an absent capability: $label",
    ({ source, error }) => {
      const result = runCiManifestFixture({
        bundledPlanner: true,
        runNode: false,
        eventName: "pull_request",
        changedPaths: ["src/gateway/server.hooks.test.ts"],
        targetFiles: ["scripts/test-database-conformance.mjs"],
        changedPlannerSource: `
        import { writeFileSync } from "node:fs";
        ${source === null ? "" : `writeFileSync(new URL("./postgres-conformance-shards.mts", import.meta.url), ${JSON.stringify(source)});`}
        export const createChangedNodeTestShards = () => [];
      `,
      });
      expect(result.status, result.output).toBe(error ? 1 : 0);
      if (error) {
        expect(result.output).toContain(error);
        expect(result.outputs.run_postgres_conformance).toBeUndefined();
      } else {
        expect(result.outputs.run_postgres_conformance).toBe("true");
      }
    },
  );
});

function resolveSelectedUiIncludes(encoded: string): string[][] {
  const decoded = decodeNodeTestGroups(encoded);
  if (decoded.length === 0) {
    return [];
  }
  const plans = resolveShardPlans({ OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: encoded });
  expect(plans).toHaveLength(decoded.length);
  return plans.map((entry) => {
    if (entry.kind !== "group" || !entry.plan.includePatterns) {
      throw new Error("Selected UI plans require an explicit group file filter");
    }
    return entry.plan.includePatterns;
  });
}

function runCiGateFixture(jobResults: string, env: Record<string, string> = {}) {
  const gateStep = requiredWorkflowStep(
    readCiWorkflow().jobs["ci-gate"].steps,
    "Verify selected CI lanes",
  );
  return runWorkflowCommand("bash", ["-c", gateStep.run], {
    env: {
      ...process.env,
      JOB_RESULTS: jobResults,
      ...env,
    },
  });
}

function renderCiGateEnvironment(
  context: Partial<Parameters<typeof evaluateWorkflowExpression>[1]> = {},
  results: Record<string, string> = {},
) {
  const workflow = readCiWorkflow();
  const step = requiredWorkflowStep(workflow.jobs["ci-gate"].steps, "Verify selected CI lanes");
  const preflightOutputs = {
    ...Object.fromEntries(
      Object.keys(workflow.jobs.preflight.outputs)
        .filter((key) => key.startsWith("run_"))
        .map((key) => [key, "true"]),
    ),
    run_check_plan: "false",
    reuse_browser_extension_build: "false",
    reuse_control_ui_i18n_setup: "false",
    shared_sdk_declarations: "false",
    compatibility_target: "false",
    release_scope: "full",
    ...context.preflightOutputs,
  };
  const jobResults: string = step.env.JOB_RESULTS;
  return jobResults.replace(/\$\{\{[\s\S]*?\}\}/gu, (expression) => {
    const rendered = expression.replace(/\bneeds\.([\w-]+)\.result\b/gu, (_, job: string) =>
      JSON.stringify(results[job] ?? "success"),
    );
    return String(
      evaluateWorkflow(rendered, {
        eventName: "workflow_dispatch",
        failureReportResult: results["pr-failure-report"] ?? "success",
        jobResults: results,
        ...context,
        additionalNeeds: {
          "build-artifacts": {
            result: "success",
            outputs: { control_ui_i18n_result: "success" },
          },
          ...context.additionalNeeds,
        },
        preflightOutputs,
      }) ?? "",
    );
  });
}

function evaluateSdkCachePublication(
  writer: WorkflowStep,
  context: Parameters<typeof evaluateWorkflowExpression>[1],
) {
  const sdkAction = readWorkflow(".github/actions/sdk-declarations/action.yml");
  const packMain = sdkAction.runs.steps.find((step: WorkflowStep) => step.id === "main-pack");
  const inputs = Object.fromEntries(
    Object.entries(expectDefined(writer.with, "SDK publication inputs")).map(([key, value]) => [
      key,
      typeof value === "string" && value.startsWith("${{")
        ? String(evaluateWorkflowExpression(value, context))
        : String(value),
    ]),
  );
  const policy = packMain.if.replace(/inputs\.([a-z][a-z-]*)/gu, (_: string, name: string) =>
    JSON.stringify(inputs[name] ?? ""),
  );
  return (
    evaluateWorkflowCondition(expectDefined(writer.if, "SDK writer condition"), context) &&
    evaluateWorkflowExpression(`\${{ ${policy} }}`, {
      ...context,
      steps: {
        ...context.steps,
        identity: {
          outputs: {
            enabled: context.steps?.["extension-boundary-inputs"]?.outputs?.enabled ?? "true",
          },
        },
      },
    })
  );
}

function runPreflightNodeInvocation(
  script: string,
  options: {
    checkoutRevision: string;
    eventName: "pull_request" | "push" | "workflow_dispatch";
    workflowRevision: string;
  },
) {
  const root = tempDirs.make("openclaw-preflight-runtime-");
  const binDir = path.join(root, "bin");
  const argsPath = path.join(root, "node-args");
  mkdirSync(binDir, { recursive: true });
  const nodePath = path.join(binDir, "node");
  writeFileSync(
    nodePath,
    '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$OPENCLAW_NODE_ARGS"\ncat >/dev/null\n',
  );
  chmodSync(nodePath, 0o755);
  const result = runWorkflowCommand("bash", ["-c", script], {
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: options.eventName,
      OPENCLAW_CI_CHECKOUT_REVISION: options.checkoutRevision,
      OPENCLAW_CI_WORKFLOW_REVISION: options.workflowRevision,
      OPENCLAW_NODE_ARGS: argsPath,
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    },
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  return readFileSync(argsPath, "utf8").trim().split("\n");
}

function runCiChangedScopeFixture(
  changedPaths: string[],
  workflowEventName = "",
): Record<string, string> {
  const outputPath = path.join(tempDirs.make("openclaw-ci-scope-"), "scope.out");
  writeGitHubOutput(
    detectChangedScope(changedPaths),
    outputPath,
    detectNodeFastScope(changedPaths),
    shouldRunNativeI18n(changedPaths),
    changedPaths,
    workflowEventName,
  );
  return Object.fromEntries(
    readFileSync(outputPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
  );
}

const readFullCheckOutputs = (() => {
  const outputs = new Map<boolean, Record<string, string>>();
  return (frozenTarget = true) => {
    if (!outputs.has(frozenTarget)) {
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        eventName: frozenTarget ? "workflow_dispatch" : "push",
        historicalCompatibility: frozenTarget,
        changedPaths: [],
        scopeEnv: {
          OPENCLAW_CI_CHECKOUT_REVISION: "a".repeat(40),
          OPENCLAW_CI_WORKFLOW_REVISION: "b".repeat(40),
        },
      });
      expect(manifest.status, manifest.output).toBe(0);
      outputs.set(frozenTarget, manifest.outputs);
    }
    return { ...expectDefined(outputs.get(frozenTarget), "full check outputs") };
  };
})();

function readFrozenAdditionalCheckRows(): Array<{
  check_name: string;
  group: string;
  runner: string;
}> {
  return readJsonOutput(readFullCheckOutputs(), "check_additional_matrix").include;
}

function runRunnerProfileFixture(options: {
  authorAssociation?: string;
  configuredProfile?: string;
  author?: string;
  starter?: string;
  eventName: "pull_request" | "push" | "schedule" | "workflow_dispatch";
  headRepository?: string;
  repository?: string;
  runAttempt?: number;
  requestedProfile?: "default" | "hybrid" | "runson" | "boat";
  ciShape?: "default" | "main";
  qualificationDispatch?: boolean;
  boatLimits?: unknown;
  targetSupportsRunson?: boolean;
  targetSupportsContract: boolean;
}) {
  const root = mkdtempSync(path.join(tmpdir(), "openclaw-ci-runner-profile-"));
  try {
    const workflowPath = path.join(root, ".github", "workflows", "ci.yml");
    mkdirSync(path.dirname(workflowPath), { recursive: true });
    writeFileSync(
      workflowPath,
      [
        options.targetSupportsContract ? "hosted-runner-profile-contract-v1" : "name: legacy",
        ...(options.targetSupportsRunson ? ["runson-runner-profile-contract-v1"] : []),
      ].join("\n"),
      "utf8",
    );
    const harnessScripts = path.join(root, ".ci-harness", "scripts");
    mkdirSync(harnessScripts, { recursive: true });
    copyFileSync(
      "scripts/ci-resolve-runner-profile.sh",
      path.join(harnessScripts, "ci-resolve-runner-profile.sh"),
    );
    if (options.boatLimits !== undefined) {
      const lib = path.join(harnessScripts, "lib");
      mkdirSync(lib);
      for (const file of ["ci-node-test-capacity.mts", "vitest-shard-metadata.mts"]) {
        copyFileSync(path.join("scripts/lib", file), path.join(lib, file));
      }
    }
    const outputPath = path.join(root, "profile.out");
    writeFileSync(outputPath, "", "utf8");
    const step = requiredWorkflowStep(
      readCiWorkflow().jobs.preflight.steps,
      "Resolve logical runner profile",
    );
    const result = runWorkflowShellScript(expectDefined(step.run, "runner profile script"), {
      cwd: root,
      env: {
        ...process.env,
        AUTHOR_ASSOCIATION: options.authorAssociation ?? "",
        CONFIGURED_RUNNER_PROFILE: options.configuredProfile ?? "",
        GITHUB_EVENT_NAME: options.eventName,
        GITHUB_ACTOR: options.starter ?? "vincentkoc",
        GITHUB_TRIGGERING_ACTOR: options.starter ?? "vincentkoc",
        SOURCE_AUTHOR: options.author ?? "vincentkoc",
        RUNNER_TEMP: root,
        GITHUB_OUTPUT: outputPath,
        GITHUB_REPOSITORY: options.repository ?? "openclaw/openclaw",
        HEAD_REPOSITORY: options.headRepository ?? options.repository ?? "openclaw/openclaw",
        GITHUB_RUN_ATTEMPT: String(options.runAttempt ?? 1),
        REQUESTED_RUNNER_PROFILE: options.requestedProfile ?? "default",
        QUALIFICATION_DISPATCH: String(options.qualificationDispatch ?? false),
        CI_SHAPE: options.ciShape ?? "default",
        BOAT_API_KEY: options.boatLimits === undefined ? "" : "fixture-key",
        BOAT_ORG: options.boatLimits === undefined ? "" : "fixture-org",
        ...(options.boatLimits === undefined
          ? {}
          : {
              FORCE_COLOR: "0",
              NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(
                `globalThis.fetch = async () => ({ ok: true, json: async () => (${JSON.stringify(options.boatLimits)}) });`,
              )}`,
            }),
      },
    });
    const outputs = Object.fromEntries(
      readFileSync(outputPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const separator = line.indexOf("=");
          return [line.slice(0, separator), line.slice(separator + 1)];
        }),
    );
    return { output: `${result.stdout}${result.stderr}`, outputs, status: result.status };
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

function runCandidateTrustClassification(options: {
  checkoutRevision: string;
  defaultRevision?: string;
  eventName: "pull_request" | "push" | "schedule" | "workflow_dispatch";
  ref?: string;
  releaseGate?: boolean;
  targetContextTarget?: boolean;
  targetRef?: string;
  workflowRevision?: string;
}) {
  const root = tempDirs.make("openclaw-ci-candidate-trust-");
  const outputPath = path.join(root, "github-output");
  const binPath = path.join(root, "bin");
  const defaultRevision = options.defaultRevision ?? "b".repeat(40);
  mkdirSync(binPath);
  writeFileSync(outputPath, "", "utf8");
  for (const command of ["git", "gh"]) {
    writeExecutable(path.join(binPath, command), [
      "#!/bin/sh",
      "echo 'Cache trust must consume the resolved default SHA without another lookup' >&2",
      "exit 128",
    ]);
  }
  const step = requiredWorkflowStep(
    readCiWorkflow().jobs.preflight.steps,
    "Classify candidate cache trust",
  );
  const script = expectDefined(step.run, "candidate cache trust script");
  const run = runWorkflowCommand("bash", ["-c", script], {
    env: {
      ...process.env,
      CHECKOUT_REVISION: options.checkoutRevision,
      DEFAULT_SHA: defaultRevision,
      GITHUB_EVENT_NAME: options.eventName,
      GITHUB_OUTPUT: outputPath,
      GITHUB_REF: options.ref ?? "",
      HISTORICAL_TARGET: "false",
      RUNNER_TEMP: root,
      PATH: `${binPath}:${process.env.PATH ?? ""}`,
      RELEASE_CANDIDATE_TARGET: "false",
      RELEASE_GATE: String(options.releaseGate ?? false),
      TARGET_CONTEXT_TARGET: String(options.targetContextTarget ?? false),
      TARGET_REF: options.targetRef ?? "",
      WORKFLOW_REVISION: options.workflowRevision ?? "a".repeat(40),
    },
  });
  return {
    output: `${run.stdout}${run.stderr}`,
    outputs: readWorkflowOutputs(outputPath),
    status: run.status,
  };
}

function runDiffBaseFixture(options: {
  commitCount: 1 | 2 | 3;
  eventBaseSha: string;
  defaultBranch?: string;
  manual?: boolean;
  scheduled?: boolean;
  apiError?: "ref" | "comparison";
}) {
  const root = tempDirs.make("openclaw-ci-diff-base-");
  runGit(root, ["init", "-q", "-b", "main"]);
  runGit(root, ["config", "commit.gpgsign", "false"]);
  runGit(root, ["config", "user.email", "ci-fixture@example.com"]);
  runGit(root, ["config", "user.name", "CI Fixture"]);
  for (let index = 1; index <= options.commitCount; index += 1) {
    writeFileSync(path.join(root, "fixture.txt"), `commit ${index}\n`, "utf8");
    runGit(root, ["add", "fixture.txt"]);
    runGit(root, ["commit", "-q", "-m", `fixture ${index}`]);
  }

  const headSha = runGit(root, ["rev-parse", "HEAD"]);
  const parentSha =
    options.commitCount > 1 ? runGit(root, ["rev-parse", "--verify", "HEAD^1"]) : null;
  const eventBaseSha = options.eventBaseSha === "parent" ? parentSha! : options.eventBaseSha;
  const outputPath = path.join(root, "github-output");
  writeFileSync(outputPath, "", "utf8");
  const diffBaseStep = requiredWorkflowStep(
    readCiWorkflow().jobs.preflight.steps,
    "Resolve exact diff base",
  );
  const defaultBranch = options.defaultBranch ?? "main";
  const fixtureEnv: NodeJS.ProcessEnv = {};
  if (options.manual) {
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(root, "ci-git-owner.py"),
      readFileSync(".github/actions/git-owner/owner.py"),
    );
    writeExecutable(path.join(bin, "git"), [
      "#!/bin/sh",
      'if [ "$1" = -C ]; then shift 2; fi',
      `[ "$*" = 'rev-parse HEAD' ] || { echo 'Anonymous Git transport is unavailable' >&2; exit 128; }`,
      `printf '%s\\n' '${headSha}'`,
    ]);
    writeExecutable(path.join(bin, "gh"), [
      "#!/bin/sh",
      '[ "$GH_TOKEN" = test-token ] || exit 4',
      '[ "$1" = api ] || exit 64',
      "shift",
      'if [ "$1" = --method ]; then [ "$2" = GET ] || exit 64; shift 2; fi',
      'case "$*" in',
      `  'repos/openclaw/openclaw/commits/${encodeURIComponent(`refs/heads/${defaultBranch}`)} --jq .sha') kind=ref ;;`,
      `  'repos/openclaw/openclaw/compare/${parentSha}...${headSha} --jq .merge_base_commit.sha') kind=comparison ;;`,
      "  *) exit 64 ;;",
      "esac",
      `printf '%s\\n' '${parentSha}'`,
      'if [ "$MOCK_API_ERROR" = "$kind" ]; then echo "gh: Service Unavailable (HTTP 503)" >&2; exit 1; fi',
    ]);
    fixtureEnv.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
    fixtureEnv.GH_TOKEN = evaluateWorkflow(diffBaseStep.env.GH_TOKEN, {
      eventName: "workflow_dispatch",
      workflowToken: "test-token",
    });
    fixtureEnv.RUNNER_TEMP = root;
    fixtureEnv.MOCK_API_ERROR = options.apiError ?? "";
  }
  const run = runWorkflowShellScript(diffBaseStep.run, {
    cwd: root,
    env: {
      ...process.env,
      DEFAULT_BRANCH: defaultBranch,
      EVENT_BASE_SHA: eventBaseSha,
      GITHUB_EVENT_NAME: options.scheduled
        ? "schedule"
        : options.manual
          ? "workflow_dispatch"
          : "push",
      GITHUB_OUTPUT: outputPath,
      GITHUB_REPOSITORY: "openclaw/openclaw",
      PULL_REQUEST_NUMBER: "",
      RELEASE_GATE: "false",
      ...fixtureEnv,
    },
  });
  const rawOutputs = readFileSync(outputPath, "utf8").trim();
  const outputs: Record<string, string> =
    rawOutputs === ""
      ? {}
      : Object.fromEntries(
          rawOutputs.split("\n").map((line) => {
            const separator = line.indexOf("=");
            return [line.slice(0, separator), line.slice(separator + 1)];
          }),
        );
  const emittedBaseIsCommit =
    typeof outputs.sha === "string" &&
    runWorkflowCommand("git", ["cat-file", "-e", `${outputs.sha}^{commit}`], { cwd: root })
      .status === 0;
  return {
    emittedBaseIsCommit,
    eventBaseSha,
    headSha,
    output: `${run.stdout}${run.stderr}`,
    outputs,
    parentSha,
    status: run.status,
  };
}

function runCheckShardFixture(options: {
  frozenTarget: boolean;
  scripts: string[];
  reportCommand?: string;
  task?:
    | "guards"
    | "guards-architecture"
    | "npm-lock"
    | "prod-types"
    | "test-types"
    | "dependencies";
  releaseToolingEntry?: boolean;
  earlyGuards?: boolean;
  splitPrGuards?: boolean;
  madgeImportCycles?: boolean;
  kyselyGuardrails?: boolean;
  failPackageScript?: string;
  checkoutBase?: string;
  types?: {
    compose?: boolean;
    profile?: "blacksmith" | "github" | "hybrid";
    eventName?: "pull_request" | "push" | "workflow_dispatch" | "schedule";
    stripeSupport?: boolean;
    rootStripeSupport?: boolean;
    hostedContract?: boolean;
    failStripe?: string;
    failPackageScript?: string;
    changedPathsJson?: string;
    narrowPathsJson?: string;
    preflightOutputs?: Record<string, string>;
    checkPlanOutputs?: Record<string, string>;
    matrix?: Record<string, unknown>;
    boundary?: boolean;
  };
}): {
  calls: string[];
  output: string;
  status: number | null;
  typeCalls: { row: string; command: string; localCheck: string | null }[];
  rows: { name: string; status: number | null }[];
} {
  const root = tempDirs.make("openclaw-ci-guards-");
  const fakeBin = path.join(root, "bin");
  const callsPath = path.join(root, "pnpm-calls.txt");
  const typeCallsPath = path.join(root, "type-calls.txt");
  const typeCheck = options.task === "test-types" || options.task === "prod-types";
  const additionalCheck = options.earlyGuards || options.task === "dependencies";
  mkdirSync(fakeBin);
  installCollectChecks(root);
  if (typeCheck) {
    mkdirSync(path.join(root, "scripts"));
    mkdirSync(path.join(root, ".ci-harness/scripts"), { recursive: true });
    copyFileSync(
      new URL("../../scripts/ci-static-step.sh", import.meta.url),
      path.join(root, ".ci-harness/scripts/ci-static-step.sh"),
    );
    copyFileSync(
      new URL("../../scripts/ci-additional-checks.sh", import.meta.url),
      path.join(root, ".ci-harness/scripts/ci-additional-checks.sh"),
    );
    writeFileSync(
      path.join(root, "scripts/run-tsgo-core-test-shards.mts"),
      options.types?.stripeSupport === false
        ? "// legacy runner\n"
        : `// --stripe${options.types?.rootStripeSupport ? " --root-stripe" : ""}\n`,
    );
    // This leaf only records routing; package probes and boundary runners still use Node.
    writeExecutable(path.join(fakeBin, "node"), [
      "#!/bin/sh",
      'if [ "${1-}" != scripts/run-tsgo-core-test-shards.mjs ]; then',
      `  exec ${quoteShell(testNodeExecPath)} "$@"`,
      "fi",
      "shift",
      'printf "%s\\t%s\\tnode %s\\n" "$TYPE_ROW" "${OPENCLAW_LOCAL_CHECK-<unset>}" "$*" >> "$TYPE_CALLS"',
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = --stripe ]; then',
      "    shift",
      '    [ "${1-}" != "${FAIL_TYPE_STRIPE-}" ] || exit 17',
      "    break",
      "  fi",
      "  shift",
      "done",
      "exit 0",
    ]);
  }
  if (options.types?.boundary) {
    // Routing proof records native leaves without executing repository checks.
    writeFileSync(
      path.join(root, "scripts/run-additional-boundary-checks.mts"),
      readFileSync("scripts/run-additional-boundary-checks.mts"),
    );
    for (const directory of ["scripts/lib", "packages", "node_modules"]) {
      symlinkSync(path.resolve(directory), path.join(root, directory), "dir");
    }
    copyFileSync("scripts/tsx.mjs", path.join(root, "scripts/tsx.mjs"));
    writeFileSync(
      path.join(root, "scripts/check-extension-plugin-sdk-boundary.mts"),
      `
import { appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const imports = process.execArgv.map((arg) => arg.startsWith("file:") ? "./" + path.relative(process.cwd(), fileURLToPath(arg)) : arg);
const command = ["node", ...imports, path.relative(process.cwd(), process.argv[1]), ...process.argv.slice(2)].join(" ");
appendFileSync(process.env.TYPE_CALLS, [process.env.TYPE_ROW, process.env.OPENCLAW_LOCAL_CHECK ?? "<unset>", command].join("\\t") + "\\n");
`,
    );
    writeFileSync(
      path.join(root, "scripts/check-native-state-schema-version.mjs"),
      `
import { appendFileSync } from "node:fs";
appendFileSync(process.env.TYPE_CALLS, [process.env.TYPE_ROW, process.env.OPENCLAW_LOCAL_CHECK ?? "<unset>", "node scripts/check-native-state-schema-version.mjs"].join("\\t") + "\\n");
`,
    );
  }
  const scripts = Object.fromEntries(options.scripts.map((name) => [name, "true"]));
  if (options.reportCommand) {
    scripts["deadcode:report"] = options.reportCommand;
  }
  if (options.types?.compose) {
    // The full-path root-coverage probe must see the actual package alias.
    scripts["tsgo:test"] = (
      JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> }
    ).scripts["tsgo:test"]!;
  }
  writeFileSync(path.join(root, "package.json"), `${JSON.stringify({ scripts })}\n`);
  if (options.releaseToolingEntry) {
    mkdirSync(path.join(root, "config"), { recursive: true });
    mkdirSync(path.join(root, "scripts"), { recursive: true });
    writeFileSync(
      path.join(root, "config/knip.config.ts"),
      "const repositoryScriptEntries = [\n] as const;\n",
    );
    writeFileSync(path.join(root, "scripts/generate-dependency-release-evidence.mts"), "");
  }
  writeExecutable(path.join(fakeBin, "pnpm"), [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'if [ "$*" = "run --silent" ]; then exit 1; fi',
    'if [ "${EXPECT_RELEASE_TOOLING_ENTRY:-false}" = "true" ] &&',
    "  ! grep -Fq '\"scripts/generate-dependency-release-evidence.mts!\"' config/knip.config.ts; then",
    '  echo "release-only helper is missing from Knip entries" >&2',
    "  exit 1",
    "fi",
    'printf "%s\\n" "$*" >> "$PNPM_CALLS"',
    ...(typeCheck
      ? [
          'printf "%s\\t%s\\tpnpm %s\\n" "$TYPE_ROW" "${OPENCLAW_LOCAL_CHECK-<unset>}" "$*" >> "$TYPE_CALLS"',
        ]
      : []),
    'if [ "$*" = "${FAIL_PACKAGE_SCRIPT:-}" ]; then exit 17; fi',
  ]);
  const workflow = readCiWorkflow();
  const checkShardStep = additionalCheck
    ? requiredWorkflowStep(workflow.jobs["check-additional-shard"].steps, "Run independent checks")
    : requiredWorkflowStep(workflow.jobs["check-shard"].steps, "Run check shard");
  const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
    eventName:
      options.types?.eventName ?? (options.frozenTarget ? "workflow_dispatch" : "pull_request"),
    repository: "openclaw/openclaw",
    runAttempt: 1,
    frozenTarget: options.frozenTarget,
    hostedRunnerProfileContract: options.types?.hostedContract ?? true,
    runnerProfile: options.types?.profile ?? "hybrid",
    additionalNeeds: options.types?.checkPlanOutputs
      ? { "check-plan": { outputs: options.types.checkPlanOutputs, result: "success" } }
      : undefined,
    steps: { "npm-lock-scope": { outputs: { skip: "false" } } },
    preflightOutputs: {
      compatibility_target: String(options.frozenTarget),
      run_format_check: "false",
      run_pr_madge_import_cycles: String(options.madgeImportCycles ?? false),
      run_pr_kysely_guardrails: String(options.kyselyGuardrails ?? false),
      split_pr_guards: String(options.splitPrGuards ?? false),
      changed_core_test_paths_json: options.types?.changedPathsJson ?? "",
      narrow_check_paths_json:
        options.types?.narrowPathsJson ?? (additionalCheck ? '["src/shared/runtime.ts"]' : ""),
      ...(options.types?.compose
        ? {
            core_type_matrix: expectDefined(
              readFullCheckOutputs(options.frozenTarget).core_type_matrix,
              "full core type matrix",
            ),
          }
        : {}),
      ...options.types?.preflightOutputs,
    },
  };
  const rows: { name: string; step: WorkflowStep; matrix: Record<string, unknown> }[] = [];
  const coreJob = workflow.jobs["check-test-types-hosted-core-shard"];
  if (options.types?.compose && evaluateWorkflowExpression(coreJob.if, context)) {
    const stripes = evaluateWorkflowExpression(coreJob.strategy.matrix, context).include;
    for (const matrix of stripes) {
      rows.push({
        name: `core-${matrix.stripe}`,
        step: requiredWorkflowStep(coreJob.steps, "Run hosted core test-types stripe"),
        matrix,
      });
    }
  }
  rows.push({
    name: "central",
    step: checkShardStep,
    matrix: {
      task: options.task ?? "guards",
      ...(additionalCheck ? { group: options.task ?? "guards" } : {}),
      ...options.types?.matrix,
    },
  });
  if (options.types?.boundary) {
    rows.push({
      name: "boundary",
      step: requiredWorkflowStep(
        workflow.jobs["check-additional-shard"].steps,
        "Run additional check shard",
      ),
      matrix: { group: "boundaries" },
    });
  }
  // Rows are independent (matrix fail-fast:false); each real Bash body owns its halt.
  const runs = rows.map((row) => {
    const resolveValue = (value: unknown) =>
      typeof value === "string" && value.startsWith("${{")
        ? evaluateWorkflowExpression(value, { ...context, matrix: row.matrix })
        : value;
    const command = typeCheck
      ? row.step.run!.replace(/\$\{\{[\s\S]*?\}\}/gu, (expression) =>
          String(resolveValue(expression)),
        )
      : row.step.run!;
    return Object.assign(
      runWorkflowShellScript(command, {
        cwd: root,
        linuxWorkflow: true,
        env: {
          ...process.env,
          EXPECT_RELEASE_TOOLING_ENTRY: options.releaseToolingEntry ? "true" : "false",
          FROZEN_TARGET: options.frozenTarget ? "true" : "false",
          FORMAT_CHECK: "false",
          HISTORICAL_TARGET: options.frozenTarget ? "true" : "false",
          HOSTED_RUNNER_STRIPES: "true",
          CHECKOUT_BASE_SHA: options.checkoutBase ?? "",
          SKIP_NPM_LOCK: "false",
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          PNPM_CALLS: callsPath,
          TASK: options.task ?? "guards",
          RUN_PR_MADGE_IMPORT_CYCLES: String(
            resolveValue(row.step.env?.RUN_PR_MADGE_IMPORT_CYCLES) ?? "",
          ),
          RUN_PR_KYSELY_GUARDRAILS: String(
            resolveValue(row.step.env?.RUN_PR_KYSELY_GUARDRAILS) ?? "",
          ),
          SPLIT_PR_GUARDS: String(resolveValue(row.step.env?.SPLIT_PR_GUARDS) ?? ""),
          ...(typeCheck || additionalCheck
            ? {
                OPENCLAW_LOCAL_CHECK: undefined,
                TYPE_ROW: row.name,
                TYPE_CALLS: typeCallsPath,
                FAIL_TYPE_STRIPE: options.types?.failStripe,
                FAIL_PACKAGE_SCRIPT: options.types?.failPackageScript,
                ...Object.fromEntries(
                  Object.entries(row.step.env ?? {}).map(([key, value]) => [
                    key,
                    String(resolveValue(value) ?? ""),
                  ]),
                ),
              }
            : {}),
          FAIL_PACKAGE_SCRIPT: options.failPackageScript ?? options.types?.failPackageScript,
        },
      }),
      { name: row.name },
    );
  });
  const failed = runs.find((run) => run.status !== 0);
  return {
    calls: existsSync(callsPath)
      ? readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean)
      : [],
    output: runs.map((run) => `${run.stdout}${run.stderr}`).join("\n"),
    status: failed ? failed.status : 0,
    typeCalls: existsSync(typeCallsPath)
      ? readFileSync(typeCallsPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [row, localCheck, command] = line.split("\t");
            return {
              row: row!,
              command: command!,
              localCheck: localCheck === "<unset>" ? null : localCheck!,
            };
          })
      : [],
    rows: runs.map(({ name, status }) => ({ name, status })),
  };
}

function runControlUiI18nSourceFixture(options: {
  compatibilityTarget: boolean;
  hasVerifyScript: boolean;
}): { calls: string[]; output: string; summary: string; status: number | null } {
  const root = mkdtempSync(path.join(tmpdir(), "openclaw-ci-control-ui-i18n-"));
  try {
    const fakeBin = path.join(root, "bin");
    const callsPath = path.join(root, "pnpm-calls.txt");
    const summaryPath = path.join(root, "summary.md");
    mkdirSync(fakeBin);
    writeFileSync(
      path.join(root, "package.json"),
      `${JSON.stringify({
        scripts: options.hasVerifyScript ? { "ui:i18n:verify": "true" } : {},
      })}\n`,
    );
    writeExecutable(path.join(fakeBin, "pnpm"), [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      'printf "%s\\n" "$*" >> "$PNPM_CALLS"',
    ]);
    const sourceStep = requiredWorkflowStep(
      readCiWorkflow().jobs["control-ui-i18n"].steps,
      "Verify Control UI i18n source",
    );
    const run = runWorkflowCommand("bash", ["-c", sourceStep.run], {
      cwd: root,
      env: {
        ...process.env,
        COMPATIBILITY_TARGET: options.compatibilityTarget ? "true" : "false",
        GITHUB_STEP_SUMMARY: summaryPath,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        PNPM_CALLS: callsPath,
      },
    });
    return {
      calls: existsSync(callsPath)
        ? readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean)
        : [],
      output: `${run.stdout}${run.stderr}`,
      status: run.status,
      summary: existsSync(summaryPath) ? readFileSync(summaryPath, "utf8") : "",
    };
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}
describe("native runtime artifact CI selection", () => {
  it.each([false, true])(
    "selects the runtime producer for native policy tests (owner=%s)",
    (owner) => {
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        eventName: "schedule",
        runNode: false,
        publishedDriverUpdateCapability: false,
        targetFiles: owner ? ["apps/macos/Sources/OpenClaw/NativeExecPolicyOwner.swift"] : [],
      });
      expect(manifest.status, manifest.output).toBe(0);
      expect(manifest.outputs.run_macos_swift).toBe("true");
      expect(manifest.outputs.run_build_artifacts).toBe(String(owner));
    },
  );
});

describe("channel detail presentation CI selection", () => {
  it.each([
    ["extensions/telegram/control-ui.channel-detail.json", true],
    ["extensions/telegram/unrelated.json", false],
  ] as const)("selects UI proof for %s: %s", (file, selected) => {
    expect(detectChangedScope([file]).runUiTests).toBe(selected);
  });
});

describe("curated plugin settings CI selection", () => {
  it.each([
    "extensions/memory-core/control-ui.settings-presentation.json",
    "extensions/acpx/control-ui.session-source.json",
  ])("selects the actual consumer proof for %s", (file) => {
    expect(detectChangedScope([file]).runUiTests).toBe(true);
  });
});

describe("changed-path transport", () => {
  it("plans current PR tests from the complete manifest above the output size limit", () => {
    const changedPaths = [
      ...Array.from(
        { length: 1_000 },
        (_, index) => `docs/generated/${index}-${"x".repeat(100)}.md`,
      ),
      "src/focused.ts",
    ];
    const outputs = runCiChangedScopeFixture(changedPaths);
    const manifestStep = requiredWorkflowStep(
      readCiWorkflow().jobs.preflight.steps,
      "Build CI manifest",
    );
    const scopeEnv = Object.fromEntries(
      Object.entries(manifestStep.env)
        .filter(([key]) => key.startsWith("OPENCLAW_CI_CHANGED_PATHS_"))
        .map(([key, value]) => [
          key,
          String(
            evaluateWorkflow(value, {
              steps: { changed_scope: { outputs } },
            }),
          ),
        ]),
    );
    expect(Buffer.byteLength(JSON.stringify(changedPaths))).toBeGreaterThan(64 * 1024);
    expect(outputs.changed_paths_json).toBe("null");
    const manifest = runCiManifestFixture({
      bundledPlanner: true,
      eventName: "pull_request",
      scopeEnv,
    });
    expect(manifest.status, manifest.output).toBe(0);
    expect(readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include).toEqual([
      expect.objectContaining({
        check_name: "changed-node-plan",
        targets: ["src/focused.test.ts"],
      }),
    ]);
    expect(
      JSON.parse(readFileSync(expectDefined(outputs.changed_paths_file, "manifest file"), "utf8")),
    ).toEqual(changedPaths);
  });

  it.each([undefined, "{", "[42]"])("rejects an unusable manifest file: %s", (contents) => {
    const manifestPath = path.join(tempDirs.make("openclaw-ci-paths-"), "paths.json");
    if (contents !== undefined) {
      writeFileSync(manifestPath, contents);
    }
    const manifest = runCiManifestFixture({
      bundledPlanner: true,
      eventName: "pull_request",
      changedPaths: ["src/focused.ts"],
      scopeEnv: { OPENCLAW_CI_CHANGED_PATHS_FILE: manifestPath },
    });
    expect(manifest.status).not.toBe(0);
    expect(manifest.output).toContain("Current PR CI requires complete changed paths");
  });
});

describe("release fast lane", () => {
  const scopeEnv = {
    OPENCLAW_CI_RELEASE_FAST_LANE_LABEL: "true",
    OPENCLAW_CI_RUN_WINDOWS: "true",
    OPENCLAW_CI_RUN_UI_TESTS: "true",
    OPENCLAW_CI_RUN_MACOS_NODE: "true",
  };
  const fixture = {
    bundledPlanner: true,
    releaseFastLaneSelection: true,
    eventName: "pull_request" as const,
    changedPaths: ["scripts/openclaw-release-ready.mjs"],
    scopeEnv,
  };
  function expectNonNodeLanesSkipped(outputs: Record<string, string>) {
    for (const key of [
      "run_checks_fast_core",
      "run_baseline_ratchets",
      "run_plugin_contracts_shards",
      "run_channel_contracts_shards",
      "run_check_additional",
      "run_prompt_snapshots",
      "run_control_ui_performance",
      "run_ui_tests",
      "run_ui_e2e",
      "run_control_ui_i18n",
      "run_native_i18n",
      "run_windows",
      "run_checks_windows",
      "run_macos",
      "run_macos_node",
      "run_macos_swift",
      "run_openclawkit_tests",
      "run_ios_build",
      "run_android",
      "run_android_job",
      "run_android_access_native",
      "run_skills_python",
      "run_skills_python_job",
      "run_sqlite_session_lifecycle",
      "run_qa_smoke_ci",
      "run_docker_seed_e2e",
      "run_published_driver_update",
    ]) {
      expect(outputs[key], key).toBe("false");
    }
    for (const key of [
      "checks_fast_core_matrix",
      "plugin_contracts_matrix",
      "channel_contracts_matrix",
      "check_additional_matrix",
      "checks_windows_matrix",
      "macos_node_matrix",
      "android_matrix",
    ]) {
      expect(readJsonOutput(outputs, key), key).toEqual({ include: [] });
    }
  }

  it.each([false, true])(
    "admits tooling PRs with changed Node rows and required checks (legacy fast-only=%s)",
    (nodeFastOnly) => {
      const result = runCiManifestFixture({ ...fixture, nodeFastOnly });
      expect(result.status, result.output).toBe(0);
      expect(result.outputs.release_fast_lane).toBe("true");
      for (const key of [
        "run_check",
        "run_check_docs",
        "run_format_check",
        "run_protocol_event_coverage",
        "run_checks_node_core_nondist",
      ]) {
        expect(result.outputs[key], key).toBe("true");
      }
      expectNonNodeLanesSkipped(result.outputs);
      expect(result.outputs.run_build_artifacts).toBe("false");
      expect(result.outputs.run_checks_node_core_dist).toBe("false");
      expect(readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include).toEqual([
        expect.objectContaining({
          check_name: "changed-node-plan",
          requires_dist: false,
          targets: ["test/scripts/openclaw-release-ready.test.ts"],
        }),
      ]);
      expect(result.output).toContain("changed-node-plan-options:");
      expect(result.output).toContain('"releaseFastLane":true');
      expect(result.output).toContain("::notice title=Release fast lane::Admitted");
      expect(result.summary).toContain("### Release fast lane");
      expect(result.summary).toContain("Admitted by label `release-fast-lane`");
      expect(result.summary).toContain("and 1 changed Node rows.");
      expect(result.summary).not.toContain("build-artifacts for built-CLI rows");
    },
  );

  it("retains build artifacts when a changed Node row requires dist", () => {
    const result = runCiManifestFixture({
      ...fixture,
      changedPlannerSource: `
        export const createChangedNodeTestShards = () => [{
          checkName: "changed-built-cli", configs: [], requiresDist: true,
          runner: "ubuntu-24.04", shardName: "changed-built-cli",
          targets: ["test/scripts/fixture.built-cli.test.ts"],
        }];
        export const createChangedExtensionFallbackShards = () => [];
        export const hasBuildArtifactAffectingChange = () => false;
        export const hasQaSmokeAffectingChange = () => false;
        export const hasSqliteSessionLifecycleAffectingChange = () => false;
      `,
      scopeEnv: { ...scopeEnv, OPENCLAW_CI_DOCS_CHANGED: "false" },
    });
    expect(result.status, result.output).toBe(0);
    expect(result.outputs.release_fast_lane).toBe("true");
    expect(result.outputs.run_build_artifacts).toBe("true");
    expect(result.outputs.run_checks_node_core_dist).toBe("true");
    expect(result.outputs.run_checks_node_core_nondist).toBe("false");
    expect(result.outputs.run_check_docs).toBe("false");
    expectNonNodeLanesSkipped(result.outputs);
    expect(result.summary).toContain(
      "and 1 changed Node rows, build-artifacts for selected owners.",
    );
  });

  it("skips fast-core routing when a tooling owner promotes the PR to full Node", () => {
    const result = runCiManifestFixture({
      ...fixture,
      changedPaths: ["scripts/ci-changed-scope.mjs"],
      toolingOwnerSelection: true,
      nodeFastOnly: true,
      nodeFastCiRouting: true,
    });
    expect(result.status, result.output).toBe(0);
    expect(result.outputs.release_fast_lane).toBe("true");
    expectNonNodeLanesSkipped(result.outputs);
  });

  it.each<{
    name: string;
    options: Partial<Parameters<typeof runCiManifestFixture>[0]>;
    reason?: string;
  }>([
    {
      name: "out-of-scope paths",
      options: { changedPaths: ["scripts/openclaw-release-ready.mjs", "src/focused.ts"] },
      reason: "outside the release tooling scope: src/focused.ts",
    },
    {
      name: "global execution inputs",
      options: { changedPaths: ["scripts/run-vitest.mts"] },
      reason: "global execution or resolution input: scripts/run-vitest.mts",
    },
    {
      name: "empty changed paths",
      options: { changedPaths: [] },
      reason: "missing changed paths",
    },
    ...(["push", "workflow_dispatch"] as const).map((eventName) => ({
      name: eventName,
      options: {
        eventName,
        historicalCompatibility: false,
        scopeEnv: { OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40) },
      },
    })),
    { name: "fork repositories", options: { repository: "contributor/openclaw" } },
    {
      name: "fork heads on the canonical base",
      options: { scopeEnv: { OPENCLAW_CI_HEAD_REPOSITORY: "contributor/openclaw" } },
    },
    {
      name: "docs-only PRs",
      options: { changedPaths: ["docs/ci.md"], scopeEnv: { OPENCLAW_CI_DOCS_ONLY: "true" } },
    },
    {
      name: "fast-only noncanonical Node PRs",
      options: {
        repository: "fixture/openclaw",
        nodeFastOnly: true,
        nodeFastPluginContracts: true,
        nodeFastCiRouting: true,
      },
    },
    {
      name: "release gates",
      options: { eventName: "workflow_dispatch" as const, releaseGate: true },
    },
    {
      name: "frozen targets",
      options: { eventName: "workflow_dispatch" as const, historicalCompatibility: false },
    },
    {
      name: "compatibility targets",
      options: { eventName: "workflow_dispatch" as const, targetContextCompatibility: true },
    },
    {
      name: "targets without the selector",
      options: { releaseFastLaneSelection: false },
      reason: "CI target lacks the release fast lane selector",
    },
  ])("declines $name without changing ordinary outputs", ({ options, reason }) => {
    const inputs = { ...fixture, ...options, scopeEnv: { ...scopeEnv, ...options.scopeEnv } };
    const result = runCiManifestFixture(inputs);
    const { OPENCLAW_CI_RELEASE_FAST_LANE_LABEL: _label, ...unlabeledEnv } = inputs.scopeEnv;
    const ordinary = runCiManifestFixture({ ...inputs, scopeEnv: unlabeledEnv });
    expect(result.status, result.output).toBe(0);
    expect(ordinary.status, ordinary.output).toBe(0);
    expect(result.outputs.release_fast_lane).toBe("false");
    expect(result.outputs).toEqual(ordinary.outputs);
    const declinedReason =
      reason ?? "applies only to same-repository pull request CI with full Node routing";
    expect(result.output).toContain(
      `::warning title=Release fast lane declined::${declinedReason}`,
    );
    expect(result.summary).toContain(
      `### Release fast lane\n\n- Declined: ${declinedReason}. Ordinary CI selection applies.`,
    );
    expect(ordinary.summary).not.toContain("### Release fast lane");
    expect(ordinary.output).not.toContain("Release fast lane");
  });

  it("reports bounded owner selection without admitting the broad Node plan", () => {
    const result = runCiManifestFixture({
      ...fixture,
      changedPaths: ["scripts/lib/ci-node-test-plan.mts"],
    });
    expect(result.status, result.output).toBe(0);
    expect(result.outputs.release_fast_lane).toBe("true");
    expect(readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include).toEqual([
      expect.objectContaining({ check_name: "changed-owner-plan" }),
    ]);
    expectNonNodeLanesSkipped(result.outputs);
    expect(result.outputs.run_build_artifacts).toBe("false");
    expect(result.output).toContain("Node test plan owner selection: stub owner selection");
    expect(result.output).not.toContain("node-test-plan-options:");
    expect(result.summary).toContain("Node plan: bounded owner selection (stub owner selection).");
  });

  it("retains Docker and QA owners for labeled release tooling changes", () => {
    const result = runCiManifestFixture({
      ...fixture,
      changedPaths: [".github/workflows/ci.yml"],
    });
    expect(result.status, result.output).toBe(0);
    expect(result.outputs.release_fast_lane).toBe("true");
    expect(result.outputs.run_docker_seed_e2e).toBe("true");
    expect(result.outputs.docker_seed_lanes).toBe(
      "mcp-channels cron-mcp-cleanup mcp-code-mode-gateway",
    );
    expect(result.outputs.run_qa_smoke_ci).toBe("true");
    expect(result.outputs.run_check).toBe("true");
    expect(result.outputs.run_checks_node_core_nondist).toBe("true");
  });
});

describe("ci workflow guards", () => {
  describe("conditional check families", () => {
    it.each([false, true])(
      "keeps narrow global guards required after dependency setup (failure=%s)",
      (failure) => {
        const root = tempDirs.make("ci-narrow-global-guards-");
        const bin = path.join(root, "bin");
        mkdirSync(bin);
        const calls = path.join(root, "calls");
        writeExecutable(path.join(bin, "pnpm"), [
          "#!/bin/sh",
          'printf "%s\\n" "$*" >> "$CALLS"',
          '[ "$*" != "${FAIL_TASK:-}" ]',
        ]);
        const planner = readCiWorkflow().jobs["check-plan"];
        const step = requiredWorkflowStep(planner.steps, "Check narrow PR global guards");
        const setup = planner.steps.findIndex(
          (candidate: WorkflowStep) => candidate.name === "Setup Node environment",
        );
        const guard = planner.steps.indexOf(step);
        const plan = planner.steps.findIndex((candidate: WorkflowStep) => candidate.id === "plan");
        expect(setup).toBeGreaterThanOrEqual(0);
        expect(guard).toBeGreaterThan(setup);
        expect(guard).toBeGreaterThan(plan);
        expect(step.if).toBe("${{ !cancelled() && steps.check_setup.outcome == 'success' }}");
        mkdirSync(path.join(root, ".ci-harness/scripts"), { recursive: true });
        copyFileSync(
          new URL("../../scripts/ci-collect-checks.sh", import.meta.url),
          path.join(root, ".ci-harness/scripts/ci-collect-checks.sh"),
        );
        const condition = planner.if.startsWith("${{") ? planner.if : `\${{ ${planner.if} }}`;
        for (const selected of [true, false]) {
          expect(
            evaluateWorkflow(condition, {
              preflightOutputs: { run_check_plan: String(selected) },
            }),
          ).toBe(selected);
        }
        const result = runWorkflowShellScript(step.run, {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
            CALLS: calls,
            FAIL_TASK: failure ? "check:no-conflict-markers" : "",
          },
        });
        expect(result.status, result.stderr).toBe(failure ? 1 : 0);
        expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
          "check:no-conflict-markers",
          "check:doctor-deprecation-registry",
        ]);
      },
    );

    const changedPlannerSource = (requiresDist = false) => `
      export const createChangedNodeTestShards = (_paths, options) => {
        console.log("build-owner:" + JSON.stringify(options.dedicatedBuildArtifacts));
        return [{ checkName: "selected-test", shardName: "selected-test",
          configs: [], targets: ["src/selected.test.ts"], requiresDist: ${requiresDist},
          runner: "ubuntu-24.04" }];
      };
      export const hasBuildArtifactAffectingChange = () => true;
      export const hasSqliteSessionLifecycleAffectingChange = () => false;
      export const hasPromptSnapshotAffectingChange = () => false;
      export const hasControlUiPerformanceAffectingChange = (paths) => paths.includes("packages/ui-shared/index.ts");
    `;

    it.each([
      {
        path: "src/shared/runtime.ts",
        tasks: ["guards", "prod-types", "lint", "test-types", "guards-architecture"],
        fastTasks: [],
        baselineRatchets: true,
        contracts: false,
        channelContracts: false,
        performance: false,
        coreStripes: [1],
        lintCoreStripes: [1, 2],
        lintExtensionStripes: [],
        lintCentralScripts: true,
      },
      {
        path: "src/agents/session.test.ts",
        tasks: ["guards", "lint", "test-types", "guards-architecture"],
        fastTasks: [],
        baselineRatchets: true,
        contracts: false,
        channelContracts: false,
        performance: false,
        coreStripes: [1],
        lintCoreStripes: [1, 2],
        lintExtensionStripes: [],
        lintCentralScripts: true,
        graphs: ["core-test-agents-root", "test-root-tooling"],
      },
      {
        path: "ui/src/styles/chat.css",
        tasks: ["lint"],
        fastTasks: [],
        baselineRatchets: false,
        contracts: false,
        channelContracts: false,
        performance: false,
        coreStripes: [],
        lintCoreStripes: [],
        lintExtensionStripes: [],
        lintCentralScripts: false,
      },
      {
        path: "packages/ui-shared/index.ts",
        tasks: ["guards", "prod-types", "lint", "test-types", "guards-architecture"],
        fastTasks: [],
        baselineRatchets: true,
        contracts: false,
        channelContracts: false,
        performance: true,
        coreStripes: [1],
        lintCoreStripes: [1],
        lintExtensionStripes: [],
        lintCentralScripts: false,
      },
      {
        path: "extensions/telegram/src/send.ts",
        boundaryOwner: "additional-checks",
        tasks: ["guards", "prod-types", "lint", "test-types", "guards-architecture"],
        fastTasks: [],
        baselineRatchets: true,
        contracts: false,
        channelContracts: false,
        performance: false,
        coreStripes: [],
        lintCoreStripes: [],
        lintExtensionStripes: [3],
        lintCentralScripts: false,
        graphs: ["extensions", "extensions-test", "test-root-tooling"],
      },
      {
        path: "src/wizard/i18n/locales/en.ts",
        nodeDataOnly: true,
        tasks: ["guards", "prod-types", "lint", "test-types", "guards-architecture"],
        fastTasks: [],
        baselineRatchets: false,
        contracts: false,
        channelContracts: false,
        performance: false,
        coreStripes: [1],
        lintCoreStripes: [1, 2],
        lintExtensionStripes: [],
        lintCentralScripts: true,
      },
    ])(
      "emits and wires narrow families for $path",
      ({
        path: changedPath,
        tasks,
        fastTasks,
        baselineRatchets,
        contracts,
        channelContracts,
        performance,
        coreStripes,
        lintCoreStripes,
        lintExtensionStripes,
        lintCentralScripts,
        graphs,
        boundaryOwner,
        nodeDataOnly = false,
      }) => {
        const paths = [changedPath];
        const lintPlan: NonNullable<Awaited<ReturnType<typeof createChangedCiLintPlan>>> = {
          core: lintCoreStripes.map((stripe) => ({
            stripe,
            lint_selection_json: JSON.stringify({
              files: [changedPath],
              coreStripes: stripe === 1 ? [1, 2] : [3, 4, 5],
              extensionStripes: [],
              groups: [],
              central: false,
            }),
          })),
          extensions: lintExtensionStripes.map((stripe) => ({
            stripe,
            lint_selection_json: JSON.stringify({
              files: [changedPath],
              coreStripes: [],
              extensionStripes: [stripe],
              groups: [],
              central: false,
            }),
          })),
          central: {
            files: lintCentralScripts ? ["scripts/selected-lint.mts"] : [],
            coreStripes: [],
            extensionStripes: [],
            groups: lintCentralScripts ? ["scripts"] : [],
            central: true,
          },
        };
        const manifest = runCiManifestFixture({
          bundledPlanner: true,
          checkFamilyScope: true,
          eventName: "pull_request",
          runnerProfile: "hybrid",
          changedPaths: paths,
          ciTypeGraphNames: graphs,
          scopeEnv: { OPENCLAW_CI_NODE_TEST_DATA_ONLY: String(nodeDataOnly) },
          ciLintPlan: lintPlan,
          changedPlannerSource: changedPlannerSource(),
        });
        expect(manifest.status, manifest.output).toBe(0);
        const workflow = readCiWorkflow();
        const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
          eventName: "pull_request" as const,
          repository: "openclaw/openclaw",
          runAttempt: 1,
          runnerProfile: "hybrid",
          runnerBackend: "blacksmith",
          preflightOutputs: manifest.outputs,
          additionalNeeds: {
            "check-plan": { outputs: manifest.checkPlanOutputs, result: "success" },
          },
          steps: { manifest: { outputs: manifest.outputs } },
        };
        expect(
          evaluateWorkflowExpression(workflow.jobs.preflight.outputs.check_matrix, context),
        ).toBe(manifest.outputs.check_matrix);
        expect(
          evaluateWorkflowExpression(
            workflow.jobs["check-shard"].strategy.matrix,
            context,
          ).include.map((row: { task: string }) => row.task),
        ).toEqual(
          nodeDataOnly
            ? tasks
            : tasks.filter(
                (task) => !["guards", "guards-architecture", "dependencies"].includes(task),
              ),
        );
        const additional = workflow.jobs["check-additional-shard"];
        const independentRows = evaluateWorkflowExpression(
          additional.strategy.matrix,
          context,
        ).include.filter((row: { group: string }) =>
          ["guards", "guards-architecture", "dependencies"].includes(row.group),
        );
        expect(independentRows).toEqual(
          nodeDataOnly
            ? []
            : tasks
                .filter((task) => ["guards", "guards-architecture", "dependencies"].includes(task))
                .map((group) => ({
                  check_name: `check-${group}`,
                  group,
                  runner: `blacksmith-${group === "dependencies" ? 16 : 4}vcpu-ubuntu-2404`,
                  runner_label: `blacksmith-${group === "dependencies" ? 4 : 2}vcpu-ubuntu-2404`,
                })),
        );
        expect(manifest.outputs.split_pr_guards).toBe(
          String(tasks.includes("guards-architecture")),
        );
        if (nodeDataOnly) {
          expect(manifest.outputs.run_check).toBe("true");
          expect(manifest.outputs.run_check_additional).toBe("false");
        }
        for (const matrix of independentRows) {
          // These gates must start while the installed compiler planner is pending.
          expect(additional.needs).toEqual(["preflight"]);
          expect(
            evaluateWorkflowExpression(additional.if, {
              ...context,
              additionalNeeds: { "check-plan": { outputs: {}, result: "skipped" } },
            }),
          ).toBe(true);
          expect(
            evaluateWorkflowExpression(additional["runs-on"], {
              ...context,
              matrix,
            }),
          ).toBe(matrix.runner_label ?? matrix.runner);
          const independentStep = requiredWorkflowStep(additional.steps, "Run independent checks");
          const rowContext = { ...context, matrix };
          expect(evaluateWorkflowCondition(independentStep.if, rowContext)).toBe(true);
          const otherStep = requiredWorkflowStep(additional.steps, "Run additional check shard");
          expect(evaluateWorkflowCondition(otherStep.if, rowContext)).toBe(false);
          expect(evaluateWorkflowExpression(independentStep.env.TASK, rowContext)).toBe(
            matrix.group,
          );
          expect(evaluateWorkflowExpression(independentStep.env.SPLIT_PR_GUARDS, rowContext)).toBe(
            manifest.outputs.split_pr_guards,
          );
          expect(
            evaluateWorkflowExpression(independentStep.env.NARROW_CHECK_PATHS_JSON, rowContext),
          ).toBe(JSON.stringify(paths));
          const baseSha = "a".repeat(40);
          expect(
            evaluateWorkflowExpression(additional.env.CHECKOUT_BASE_SHA, {
              ...rowContext,
              preflightOutputs: { ...manifest.outputs, diff_base_revision: baseSha },
            }),
          ).toBe(matrix.group === "guards" ? baseSha : "");
        }
        expect(
          readJsonOutput(manifest.outputs, "checks_fast_core_matrix").include.map(
            (row: { task: string }) => row.task,
          ),
        ).toEqual(fastTasks);
        expect(manifest.outputs.run_baseline_ratchets).toBe(String(baselineRatchets));
        expect(manifest.outputs.run_plugin_contracts_shards).toBe(String(contracts));
        expect(manifest.outputs.run_channel_contracts_shards).toBe(String(channelContracts));
        expect(
          evaluateWorkflowExpression(
            workflow.jobs.preflight.outputs.narrow_check_paths_json,
            context,
          ),
        ).toBe(JSON.stringify(paths));
        const step = requiredWorkflowStep(workflow.jobs["check-shard"].steps, "Run check shard");
        expect(evaluateWorkflowExpression(step.env.NARROW_CHECK_PATHS_JSON, context)).toBe(
          JSON.stringify(paths),
        );
        expect(manifest.outputs.changed_core_test_paths_json).toBe("");
        const boundaryStep = requiredWorkflowStep(
          workflow.jobs["check-additional-shard"].steps,
          "Run additional check shard",
        );
        expect(
          evaluateWorkflowExpression(boundaryStep.env.TYPE_GRAPH_BOUNDARY_OWNER, context),
        ).toBe(boundaryOwner ?? (tasks.includes("test-types") ? "check-plan" : ""));
        expect(
          evaluateWorkflowExpression(
            workflow.jobs["check-test-types-hosted-core-shard"].if,
            context,
          ),
        ).toBe(coreStripes.length > 0);
        expect(
          evaluateWorkflowExpression(
            workflow.jobs["check-test-types-hosted-core-shard"].strategy.matrix,
            context,
          ).include.map((row: { stripe: number }) => row.stripe),
        ).toEqual(coreStripes);
        for (const [job, rows] of [
          ["check-lint-hosted-core-shard", lintPlan.core],
          ["check-lint-hosted-extension-shard", lintPlan.extensions],
        ] as const) {
          expect(evaluateWorkflowExpression(workflow.jobs[job].if, context), job).toBe(
            rows.length > 0,
          );
          expect(
            evaluateWorkflowExpression(workflow.jobs[job].strategy.matrix, context).include,
          ).toEqual(rows);
        }
        expect(readJsonOutput(manifest.checkPlanOutputs, "central_lint_selection_json")).toEqual(
          lintPlan.central,
        );
        expect(manifest.outputs.run_build_artifacts).toBe("false");
        expect(manifest.outputs.run_control_ui_performance).toBe(String(performance));
      },
    );

    it.each([false, true])(
      "keeps JSON compiler boundary proof in the required planner (fails=%s)",
      (ciTypeBoundaryFailure) => {
        const manifest = runCiManifestFixture({
          bundledPlanner: true,
          checkFamilyScope: true,
          eventName: "pull_request",
          runnerProfile: "hybrid",
          changedPaths: ["ui/src/settings.json"],
          changedPlannerSource: changedPlannerSource(),
          ciTypeBoundaryFailure,
        });
        expect(manifest.outputs.run_check_plan).toBe("true");
        expect(manifest.outputs.run_checks_node_core_nondist).toBe("true");
        expect(manifest.outputs.type_graph_boundary_owner).toBe("check-plan");
        expect(manifest.outputs.run_check_additional).toBe("false");
        expect(manifest.output).toContain("fixture: core compiler boundary checked");
        expect(manifest.status, manifest.output).toBe(ciTypeBoundaryFailure ? 1 : 0);
        if (ciTypeBoundaryFailure) {
          expect(manifest.output).toContain("core compiler graph includes a bundled extension");
          expect(manifest.checkPlanOutputs).toEqual({});
        }
        const plannerResult = manifest.status === 0 ? "success" : "failure";
        const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
          eventName: "pull_request",
          repository: "openclaw/openclaw",
          runAttempt: 1,
          runnerProfile: "hybrid",
          preflightOutputs: manifest.outputs,
          additionalNeeds: {
            "check-plan": { outputs: manifest.checkPlanOutputs, result: plannerResult },
          },
        };
        expect(
          evaluateWorkflowExpression(readCiWorkflow().jobs["check-additional-shard"].if, context),
        ).toBe(false);
        const gate = runCiGateFixture(
          renderCiGateEnvironment(context, {
            "check-plan": plannerResult,
            "check-additional-shard": "skipped",
          }),
        );
        expect(gate.status, `${gate.stdout}${gate.stderr}`).toBe(ciTypeBoundaryFailure ? 1 : 0);
      },
    );

    it.each([
      { paths: ["src/config/settings.json"], owner: "check-plan", boundaryRow: false },
      {
        paths: ["extensions/telegram/src/send.ts"],
        owner: "additional-checks",
        boundaryRow: true,
      },
      {
        paths: ["extensions/telegram/src/send.ts", "docs/plugins/example.md", "ui/styles/chat.css"],
        owner: "additional-checks",
        boundaryRow: true,
      },
      {
        paths: ["src/shared/runtime.ts", "src/config/settings.json"],
        owner: "additional-checks",
        boundaryRow: true,
      },
    ])(
      "retains full compiler proof without adding a boundary row for $paths",
      ({ paths, owner, boundaryRow }) => {
        const manifest = runCiManifestFixture({
          bundledPlanner: true,
          checkFamilyScope: true,
          eventName: "pull_request",
          runnerProfile: "hybrid",
          changedPaths: paths,
          ciTypeGraphNames: paths[0]?.startsWith("extensions/")
            ? ["extensions", "extensions-test", "test-root-tooling"]
            : undefined,
          changedPlannerSource: changedPlannerSource(),
        });
        expect(manifest.status, manifest.output).toBe(0);
        expect(manifest.outputs.type_graph_boundary_owner).toBe(owner);
        if (paths[0]?.startsWith("extensions/")) {
          expect(JSON.parse(manifest.checkPlanOutputs.core_type_matrix!).include).toEqual([]);
        }
        expect(
          readJsonOutput(manifest.outputs, "check_plan_input_json").typeGraphBoundaryOwner,
        ).toBe(owner);
        const rows = readJsonOutput(manifest.outputs, "check_additional_matrix").include;
        expect(rows.some((row: { group: string }) => row.group === "boundaries")).toBe(boundaryRow);
        expect(manifest.output.includes("fixture: core compiler boundary checked")).toBe(
          owner === "check-plan",
        );
        const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
          eventName: "pull_request",
          repository: "openclaw/openclaw",
          runAttempt: 1,
          runnerProfile: "hybrid",
          preflightOutputs: manifest.outputs,
          additionalNeeds: {
            "check-plan": { outputs: manifest.checkPlanOutputs, result: "success" },
          },
        };
        const ownerJob = owner === "check-plan" ? "check-plan" : "check-additional-shard";
        for (const result of ["success", "failure", "cancelled", "skipped"] as const) {
          const gate = runCiGateFixture(renderCiGateEnvironment(context, { [ownerJob]: result }));
          expect(gate.status, `${gate.stdout}${gate.stderr}`).toBe(result === "success" ? 0 : 1);
        }
      },
    );

    it.each(["push", "schedule"] as const)(
      "keeps full families on %s when narrowing is unavailable",
      (eventName) => {
        const manifest = runCiManifestFixture({
          bundledPlanner: true,
          checkFamilyScope: true,
          eventName,
          runnerProfile: "hybrid",
          changedPaths: ["ui/src/styles/chat.css"],
          changedPlannerSource: changedPlannerSource(),
        });
        expect(manifest.status, manifest.output).toBe(0);
        const workflow = readCiWorkflow();
        const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
          eventName,
          repository: "openclaw/openclaw",
          runAttempt: 1,
          preflightOutputs: manifest.outputs,
          runnerProfile: "hybrid",
        };
        expect(
          evaluateWorkflowExpression(
            workflow.jobs["check-shard"].strategy.matrix,
            context,
          ).include.map((row: { task: string }) => row.task),
        ).toEqual([
          "guards",
          "npm-lock",
          "bundled-channel-config-metadata",
          "prod-types",
          "lint",
          "dependencies",
          "test-types",
        ]);
        expect(
          readJsonOutput(manifest.outputs, "checks_fast_core_matrix").include.some(
            (row: { task: string }) => row.task === "coercion-helpers",
          ),
        ).toBe(false);
        expect(manifest.outputs.narrow_check_paths_json).toBe("");
        expect(manifest.outputs.split_pr_guards).toBe("false");
        expect(manifest.outputs.run_baseline_ratchets).toBe("true");
        expect(manifest.outputs.run_plugin_contracts_shards).toBe("true");
        expect(manifest.outputs.run_channel_contracts_shards).toBe("true");
        expect(manifest.outputs.run_build_artifacts).toBe("true");
        for (const job of [
          "check-lint-hosted-core-shard",
          "check-lint-hosted-extension-shard",
          "check-test-types-hosted-core-shard",
        ]) {
          expect(evaluateWorkflowExpression(workflow.jobs[job].if, context), job).toBe(true);
        }
      },
    );

    it("requires selected planner outputs before admitting its consumers", () => {
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        checkFamilyScope: true,
        eventName: "pull_request",
        runnerProfile: "hybrid",
        changedPaths: ["src/shared/runtime.ts"],
        ciLintPlan: {
          core: [{ stripe: 1, lint_selection_json: "{}" }],
          extensions: [{ stripe: 1, lint_selection_json: "{}" }],
          central: {
            files: ["scripts/selected-lint.mts"],
            coreStripes: [],
            extensionStripes: [],
            groups: ["scripts"],
            central: true,
          },
        },
        changedPlannerSource: changedPlannerSource(),
      });
      expect(manifest.status, manifest.output).toBe(0);
      expect(manifest.outputs.run_check_plan).toBe("true");
      const workflow = readCiWorkflow();
      for (const result of ["success", "failure", "cancelled", "skipped"] as const) {
        const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
          eventName: "pull_request",
          repository: "openclaw/openclaw",
          runAttempt: 1,
          runnerProfile: "hybrid",
          preflightOutputs: manifest.outputs,
          additionalNeeds: {
            "check-plan": {
              outputs: result === "success" ? manifest.checkPlanOutputs : {},
              result,
            },
          },
        };
        for (const job of [
          "check-shard",
          "check-test-types-hosted-core-shard",
          "check-lint-hosted-core-shard",
          "check-lint-hosted-extension-shard",
        ]) {
          expect(workflow.jobs[job].needs, job).toContain("check-plan");
          expect(
            evaluateWorkflowExpression(workflow.jobs[job].if, context),
            `${job}: ${result}`,
          ).toBe(result === "success");
        }
        const additional = workflow.jobs["check-additional-shard"];
        expect(additional.needs).toEqual(["preflight"]);
        expect(evaluateWorkflowExpression(additional.if, context)).toBe(true);
        const additionalStep = requiredWorkflowStep(additional.steps, "Run additional check shard");
        expect(
          evaluateWorkflowExpression(additionalStep.env.TYPE_GRAPH_BOUNDARY_OWNER, context),
        ).toBe("check-plan");
        const gate = runCiGateFixture(renderCiGateEnvironment(context, { "check-plan": result }));
        expect(gate.status, `${gate.stdout}${gate.stderr}`).toBe(result === "success" ? 0 : 1);
      }
    });

    it.each(["check-shard", "check-additional-shard"])(
      "retains full %s diagnostics after preflight fails without a selected planner",
      (job) => {
        const workflow = readCiWorkflow();
        const preflightOutputs = readFullCheckOutputs(false);
        expect(preflightOutputs.run_check_plan).toBe("false");
        for (const cancelled of [false, true]) {
          const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
            eventName: "push",
            repository: "openclaw/openclaw",
            runAttempt: 1,
            failed: true,
            cancelled,
            preflightOutputs,
            additionalNeeds: { "check-plan": { outputs: {}, result: "skipped" } },
          };
          expect(evaluateWorkflowExpression(workflow.jobs[job].if, context), job).toBe(!cancelled);
        }
      },
    );

    it.each([
      { label: "hybrid PR", options: { eventName: "pull_request" }, expected: [1, 2] },
      { label: "hybrid main", options: { eventName: "push" }, expected: [1, 2] },
      {
        label: "GitHub PR",
        options: { eventName: "pull_request", runnerProfile: "github" },
        expected: [1, 2, 3, 4, 5],
      },
      {
        label: "ordinary manual",
        options: { eventName: "workflow_dispatch" },
        expected: [1, 2, 3, 4, 5],
      },
      {
        label: "historical manual",
        options: { eventName: "workflow_dispatch", historicalCompatibility: true },
        expected: [1, 2, 3, 4, 5],
      },
      {
        label: "release gate",
        options: { eventName: "workflow_dispatch", releaseGate: true },
        expected: [1, 2, 3, 4, 5],
      },
      {
        label: "RunsOn release gate",
        options: {
          eventName: "workflow_dispatch",
          releaseGate: true,
          nodeRunnerBackend: "runson",
          selectedTestTargets: ["src/cron/schedule.test.ts"],
          changedPlannerSource: undefined,
        },
        expected: [1, 2],
      },
    ] satisfies Array<{
      label: string;
      options: Omit<Parameters<typeof runCiManifestFixture>[0], "bundledPlanner">;
      expected: number[];
    }>)("preserves full check layout for $label", ({ options, expected }) => {
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        checkFamilyScope: true,
        historicalCompatibility: false,
        runnerProfile: "hybrid",
        changedPaths: ["tsconfig.json"],
        changedPlannerSource: changedPlannerSource(),
        ...options,
      });
      expect(manifest.status, manifest.output).toBe(0);
      expect(manifest.outputs.run_check_plan).toBe("false");
      const workflow = readCiWorkflow();
      const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
        eventName: options.eventName ?? "workflow_dispatch",
        repository: "openclaw/openclaw",
        runAttempt: 1,
        preflightOutputs: manifest.outputs,
        additionalNeeds: {
          "check-plan": { outputs: manifest.checkPlanOutputs, result: "success" },
        },
      };
      const checkRows = evaluateWorkflowExpression(
        workflow.jobs["check-shard"].strategy.matrix,
        context,
      ).include;
      expect(checkRows.filter((row: { task: string }) => row.task === "dependencies")).toEqual(
        options.eventName === "pull_request"
          ? []
          : [
              {
                check_name: "check-dependencies",
                task: "dependencies",
                runner: "blacksmith-16vcpu-ubuntu-2404",
                runner_label: "blacksmith-4vcpu-ubuntu-2404",
              },
            ],
      );
      expect(checkRows).toContainEqual({
        check_name: "check-npm-lock",
        task: "npm-lock",
        runner: "blacksmith-4vcpu-ubuntu-2404",
        runner_label: "blacksmith-2vcpu-ubuntu-2404",
      });
      const compactExtensions =
        options.runnerProfile !== "github" &&
        !options.historicalCompatibility &&
        (options.eventName !== "workflow_dispatch" || options.nodeRunnerBackend === "runson") &&
        (!options.releaseGate || options.nodeRunnerBackend === "runson");
      for (const [job, rows] of [
        ["check-lint-hosted-core-shard", expected.map((stripe) => ({ stripe }))],
        [
          "check-lint-hosted-extension-shard",
          compactExtensions
            ? [1, 2, 3].map((stripe) => ({ stripe, stripe_count: 3 }))
            : [1, 2, 3, 4, 5, 6].map((stripe) => ({ stripe })),
        ],
      ] as const) {
        expect(
          evaluateWorkflowExpression(workflow.jobs[job].strategy.matrix, context).include,
        ).toEqual(rows);
      }
      expect(manifest.outputs.central_lint_selection_json).toBe("");
    });

    it.each([
      {
        label: "ordinary PR",
        eventName: "pull_request" as const,
        releaseGate: false,
        qualification: false,
      },
      {
        label: "manual release gate",
        eventName: "workflow_dispatch" as const,
        releaseGate: true,
        qualification: false,
      },
      {
        label: "PR-shaped qualification",
        eventName: "workflow_dispatch" as const,
        releaseGate: true,
        qualification: true,
      },
    ])(
      "preserves changed root-test lint for $label",
      ({ eventName, releaseGate, qualification }) => {
        const roots = [
          "test/scripts/ios-release-e2e.test.ts",
          "test/scripts/ios-release-e2e-diagnostics.test.ts",
          "test/scripts/simslim.test.ts",
        ];
        const paths = [
          "scripts/ios-release-e2e.ts",
          "scripts/ios-simulator-prepare.sh",
          "scripts/lib/ios-release-e2e-diagnostics.ts",
          "scripts/lib/ios-release-e2e-native.ts",
          ...roots,
          "docs/ci/runners.md",
        ];
        const manifest = runCiManifestFixture({
          bundledPlanner: true,
          checkFamilyScope: true,
          extensionLintCapability: true,
          historicalCompatibility: false,
          runnerProfile: "hybrid",
          eventName,
          releaseGate,
          changedPaths: paths,
          changedPlannerSource: changedPlannerSource(),
          ciLintPlan: {
            core: [],
            extensions: [],
            central: {
              files: [],
              rootTestFiles: roots,
              coreStripes: [],
              extensionStripes: [],
              groups: [],
              central: true,
            },
          },
          scopeEnv: {
            OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40),
            OPENCLAW_CI_QUALIFICATION: String(qualification),
          },
        });
        expect(manifest.status, manifest.output).toBe(0);
        expect(readJsonOutput(manifest.outputs, "changed_root_test_paths_json")).toEqual(roots);
        const workflow = readCiWorkflow();
        const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
          eventName,
          repository: "openclaw/openclaw",
          runAttempt: 1,
          preflightOutputs: manifest.outputs,
          additionalNeeds: {
            "check-plan": { outputs: manifest.checkPlanOutputs, result: "success" },
          },
          matrix: { task: "lint" },
          steps: {
            check_setup: { outcome: "success", outputs: {} },
            bun_setup: { outcome: "success", outputs: {} },
          },
        };
        const changed = requiredWorkflowStep(
          workflow.jobs["check-shard"].steps,
          "Run changed lint",
        );
        const fallback = requiredWorkflowStep(
          workflow.jobs["check-shard"].steps,
          "Run fallback root-test lint",
        );
        // The ordinary selected path owns its full inputs. Manual fallback owns
        // only the missing root tests and leaves the existing full shards alone.
        expect(Boolean(evaluateWorkflowCondition(changed.if, context))).toBe(
          eventName === "pull_request",
        );
        expect(Boolean(evaluateWorkflowCondition(fallback.if, context))).toBe(
          eventName !== "pull_request",
        );
        expect(evaluateWorkflowExpression(fallback.env.ROOT_TEST_PATHS_JSON, context)).toBe(
          JSON.stringify(roots),
        );
        expect(
          evaluateWorkflowExpression(workflow.jobs.preflight.outputs.changed_root_test_paths_json, {
            ...context,
            steps: { manifest: { outputs: manifest.outputs } },
          }),
        ).toBe(JSON.stringify(roots));
        if (eventName !== "pull_request") {
          expect(manifest.outputs.run_check_plan).toBe("false");
          expect(manifest.outputs.narrow_check_paths_json).toBe("");
          expect(
            Boolean(
              evaluateWorkflowCondition(
                requiredWorkflowStep(workflow.jobs["check-shard"].steps, "Run check shard").if,
                context,
              ),
            ),
          ).toBe(true);
        }
      },
    );

    it("keeps root-test fallback out of historical targets and selected lint", () => {
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        checkFamilyScope: true,
        historicalCompatibility: true,
        eventName: "workflow_dispatch",
        releaseGate: false,
        changedPaths: ["test/scripts/simslim.test.ts"],
        changedPlannerSource: changedPlannerSource(),
      });
      expect(manifest.status, manifest.output).toBe(0);
      expect(manifest.outputs.changed_root_test_paths_json).toBe("[]");
      const fallback = requiredWorkflowStep(
        readCiWorkflow().jobs["check-shard"].steps,
        "Run fallback root-test lint",
      );
      for (const central of ["", '{"central":true}']) {
        const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
          eventName: "pull_request",
          repository: "openclaw/openclaw",
          runAttempt: 1,
          matrix: { task: "lint" },
          preflightOutputs: {
            changed_root_test_paths_json: central ? '["test/scripts/simslim.test.ts"]' : "[]",
            central_lint_selection_json: central,
          },
          steps: {
            check_setup: { outcome: "success", outputs: {} },
            bun_setup: { outcome: "success", outputs: {} },
          },
        };
        expect(Boolean(evaluateWorkflowCondition(fallback.if, context))).toBe(false);
      }
    });

    it.each([false, true])(
      "lets selected dist consumers own artifact admission (requiresDist=%s)",
      (requiresDist) => {
        const manifest = runCiManifestFixture({
          bundledPlanner: true,
          checkFamilyScope: true,
          eventName: "pull_request",
          changedPaths: ["src/shared/runtime.ts"],
          changedPlannerSource: changedPlannerSource(requiresDist),
        });
        expect(manifest.status, manifest.output).toBe(0);
        expect(manifest.output).toContain("build-owner:false");
        expect(manifest.outputs.run_build_artifacts).toBe(String(requiresDist));
        expect(manifest.outputs.run_checks_node_core_dist).toBe(String(requiresDist));
        expect(
          readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include,
        ).toHaveLength(requiresDist ? 0 : 1);
      },
    );

    it.each([
      { profile: "blacksmith" as const, changedCorePaths: false },
      { profile: "blacksmith" as const, changedCorePaths: true },
      { profile: "hybrid" as const, changedCorePaths: false },
      { profile: "hybrid" as const, changedCorePaths: true },
    ])(
      "preserves compiler placement and concurrency ($profile, changed-core=$changedCorePaths)",
      ({ profile, changedCorePaths }) => {
        const centralCorePaths = profile === "blacksmith" && changedCorePaths;
        const graphs = [
          "core",
          "ui",
          "extensions",
          "core-test-agents-root",
          "core-test-gateway-root",
          "extensions-test",
          "scripts",
          "test-root-tooling",
        ];
        const paths = ["src/shared/runtime.ts"];
        const manifest = runCiManifestFixture({
          bundledPlanner: true,
          checkFamilyScope: true,
          changedCoreTestSupport: changedCorePaths,
          ciTypeGraphNames: graphs,
          eventName: "pull_request",
          runnerProfile: profile,
          changedPaths: paths,
          changedPlannerSource: changedPlannerSource(),
        });
        expect(manifest.status, manifest.output).toBe(0);
        expect(manifest.outputs.changed_core_test_paths_json).toBe(
          changedCorePaths ? JSON.stringify(paths) : "",
        );
        expect(manifest.outputs.type_graph_boundary_owner).toBe("check-plan");
        const workflow = readCiWorkflow();
        const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
          eventName: "pull_request" as const,
          repository: "openclaw/openclaw",
          runAttempt: 1,
          runnerProfile: profile,
          preflightOutputs: manifest.outputs,
          additionalNeeds: {
            "check-plan": { outputs: manifest.checkPlanOutputs, result: "success" },
          },
        };
        const checkRows = evaluateWorkflowExpression(
          workflow.jobs["check-shard"].strategy.matrix,
          context,
        ).include;
        const production = expectDefined(
          checkRows.find((row: { task: string }) => row.task === "prod-types"),
          "production compiler row",
        );
        const central = expectDefined(
          checkRows.find((row: { task: string }) => row.task === "test-types"),
          "central compiler row",
        );
        expect(production.runner).toBe("blacksmith-4vcpu-ubuntu-2404");
        expect(central.runner).toBe("blacksmith-16vcpu-ubuntu-2404");
        expect(JSON.parse(production.type_graph_names_json)).toEqual(["core", "ui", "extensions"]);
        expect(JSON.parse(central.type_graph_names_json)).toEqual(
          profile === "blacksmith" && !centralCorePaths
            ? ["extensions-test", "test-root-tooling", "scripts"]
            : ["extensions-test", "scripts", "test-root-tooling"],
        );
        const hosted = profile === "hybrid";
        const coreNames = ["core-test-agents-root", "core-test-gateway-root"];
        expect(JSON.parse(central.core_type_graph_names_json)).toEqual(hosted ? [] : coreNames);
        expect(central.core_type_concurrency).toBe(centralCorePaths ? 2 : 1);
        const hostedJob = workflow.jobs["check-test-types-hosted-core-shard"];
        expect(evaluateWorkflowExpression(hostedJob.if, context)).toBe(hosted);
        expect(evaluateWorkflowExpression(hostedJob.strategy.matrix, context).include).toEqual(
          hosted ? [{ stripe: 1, type_graph_names_json: JSON.stringify(coreNames) }] : [],
        );
        const prodRun = runCheckShardFixture({
          frozenTarget: false,
          scripts: [],
          task: "prod-types",
          types: {
            profile,
            preflightOutputs: manifest.outputs,
            checkPlanOutputs: manifest.checkPlanOutputs,
            matrix: production,
          },
        });
        expect(prodRun.status, prodRun.output).toBe(0);
        expect(prodRun.typeCalls).toEqual([
          {
            row: "central",
            localCheck: "0",
            command: `node --ci-graphs-json ${production.type_graph_names_json}`,
          },
        ]);
        const result = runCheckShardFixture({
          frozenTarget: false,
          scripts: [],
          task: "test-types",
          types: {
            compose: true,
            profile,
            preflightOutputs: manifest.outputs,
            checkPlanOutputs: manifest.checkPlanOutputs,
            matrix: central,
            boundary: hosted,
          },
        });
        expect(result.status, result.output).toBe(0);
        expect(result.typeCalls.filter(({ row }) => row !== "boundary")).toEqual([
          {
            row: hosted ? "core-1" : "central",
            localCheck: hosted || centralCorePaths ? null : "0",
            command: `node --ci-graphs-json ${JSON.stringify(coreNames)} --concurrency ${hosted || centralCorePaths ? 2 : 1}`,
          },
          {
            row: "central",
            localCheck: "0",
            command: `node --ci-graphs-json ${central.type_graph_names_json}`,
          },
        ]);
        if (hosted) {
          expect(result.rows).toContainEqual({ name: "boundary", status: 0 });
          expect(result.calls).not.toContain("run lint:tmp:tsgo-core-boundary");
        }
      },
    );
  });

  it("credits the max-lines baseline only through an emitted required ratchet guard", () => {
    const manifest = runCiManifestFixture({
      bundledPlanner: true,
      eventName: "pull_request",
      changedPaths: ["config/max-lines-baseline.txt"],
      changedPlannerSource: `
        export const hasBuildArtifactAffectingChange = () => false;
        export const createChangedNodeTestShards = (_paths, options) => {
          console.log("max-lines-guard:" + JSON.stringify(options.dedicatedMaxLinesRatchet));
          return [];
        };
        export const createChangedExtensionFallbackShards = () => { throw new Error("Unexpected fallback"); };
      `,
    });
    expect(manifest.status, manifest.output).toBe(0);
    expect(manifest.output).toContain("max-lines-guard:true");
    expect(manifest.outputs.run_baseline_ratchets).toBe("true");
    const context = { preflightOutputs: manifest.outputs };
    expect(runCiGateFixture(renderCiGateEnvironment(context)).status).toBe(0);
    for (const result of ["failure", "skipped"]) {
      expect(
        runCiGateFixture(renderCiGateEnvironment(context, { "checks-baseline-ratchets": result }))
          .status,
      ).toBe(1);
    }
  });

  it("keeps activity unit proof without unrelated dedicated UI E2E on a PR", () => {
    const manifest = runCiManifestFixture({
      bundledPlanner: true,
      eventName: "pull_request",
      changedPaths: ["ui/src/pages/activity/activity-page.test.ts"],
      scopeEnv: { OPENCLAW_CI_RUN_UI_TESTS: "true" },
      changedPlannerSource: `
        export const hasUiE2eAffectingChange = () => false;
        export const hasBuildArtifactAffectingChange = () => false;
        export const createChangedNodeTestShards = (_paths, options) => [{
          checkName: "dedicated-ui-" + options.dedicatedUiE2e,
          configs: [], requiresDist: false, runner: "ubuntu-24.04", shardName: "unit",
        }];
        export const createChangedExtensionFallbackShards = () => [];
      `,
    });
    expect(manifest.status, manifest.output).toBe(0);
    const workflow = readCiWorkflow();
    const context = {
      eventName: "pull_request" as const,
      repository: "openclaw/openclaw",
      runAttempt: 1,
      preflightOutputs: manifest.outputs,
    };
    for (const name of ["checks-ui", "control-ui-performance"]) {
      expect(evaluateWorkflowCondition(workflow.jobs[name].if, context)).toBe(true);
    }
    for (const name of ["checks-ui-e2e", "checks-ui-e2e-real-gateway"]) {
      expect(evaluateWorkflowCondition(workflow.jobs[name].if, context)).toBe(false);
    }
    expect(JSON.stringify(manifest.outputs)).toContain("dedicated-ui-false");
    expect(
      runCiGateFixture(
        renderCiGateEnvironment(
          { preflightOutputs: manifest.outputs },
          {
            "checks-ui-e2e": "skipped",
            "checks-ui-e2e-real-gateway": "skipped",
          },
        ),
      ).status,
    ).toBe(0);
    expect(
      runCiGateFixture(
        renderCiGateEnvironment(
          { preflightOutputs: manifest.outputs },
          {
            "checks-ui": "skipped",
          },
        ),
      ).status,
    ).toBe(1);
  });

  it.each([
    {
      name: "pull requests",
      eventName: "pull_request" as const,
      changedPaths: ["ui/src/components/app-sidebar.ts"],
      includeReleaseOnlyTests: false,
    },
    {
      name: "main pushes",
      eventName: "push" as const,
      changedPaths: ["ui/src/components/app-sidebar.ts"],
      includeReleaseOnlyTests: false,
    },
    {
      name: "full release dispatches",
      eventName: "workflow_dispatch" as const,
      changedPaths: ["ui/src/components/app-sidebar.ts"],
      includeReleaseOnlyTests: true,
    },
    {
      name: "older manual Tooling without the real-Gateway shard helper",
      eventName: "workflow_dispatch" as const,
      changedPaths: ["ui/src/components/app-sidebar.ts"],
      includeReleaseOnlyTests: true,
      uiRealGatewayShards: false,
    },
  ])(
    "projects selected targets from UI descriptors while retaining release tiers for $name",
    (scenario) => {
      const uiRealGatewayShards =
        !("uiRealGatewayShards" in scenario) || scenario.uiRealGatewayShards;
      const selectedTestTargets = [
        ...CI_MANIFEST_FIXTURE_TARGETS.ui,
        ...CI_MANIFEST_FIXTURE_TARGETS.mocked,
        ...CI_MANIFEST_FIXTURE_TARGETS.real,
        ...CI_MANIFEST_FIXTURE_TARGETS.browser,
      ];
      const manifest = runCiManifestFixture({
        selectedTestTargets,
        bundledPlanner: true,
        uiReleaseTier: true,
        uiRealGatewayShards,
        historicalCompatibility: false,
        eventName: scenario.eventName,
        changedPaths: scenario.changedPaths,
        scopeEnv: {
          OPENCLAW_CI_RUN_UI_TESTS: "true",
          OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40),
        },
      });
      expect(manifest.status, manifest.output).toBe(0);
      const workflow = readCiWorkflow();
      const context = {
        eventName: scenario.eventName,
        repository: "openclaw/openclaw",
        runAttempt: 1,
        preflightOutputs: manifest.outputs,
        steps: { manifest: { outputs: manifest.outputs } },
      };
      const fixtureTier = JSON.stringify({
        includeReleaseOnlyTests: scenario.includeReleaseOnlyTests,
        includePrExemptRuntimeTests: true,
        changedPaths: scenario.changedPaths,
      });
      for (const [name, config, output, job, stepName] of [
        ["ui", "ui/vitest.config.ts", "ui_test_groups_gzip_base64", "checks-ui", "Test Control UI"],
        [
          "e2e",
          "test/vitest/vitest.ui-e2e.config.ts",
          "ui_e2e_test_groups_gzip_base64",
          "checks-ui-e2e",
          "Decode Control UI E2E selection",
        ],
      ] as const) {
        const packed = expectDefined(manifest.outputs[output], `${name} packed test selection`);
        expect(decodeNodeTestGroups(packed)).toEqual([
          {
            configs: [config],
            shard_name: name,
            includePatterns:
              name === "ui"
                ? CI_MANIFEST_FIXTURE_TARGETS.ui
                : [
                    ...CI_MANIFEST_FIXTURE_TARGETS.mocked,
                    ...(scenario.eventName === "pull_request"
                      ? []
                      : CI_MANIFEST_FIXTURE_TARGETS.real),
                  ],
            env: { fixtureTier },
          },
        ]);
        expect(evaluateWorkflowExpression(workflow.jobs.preflight.outputs[output], context)).toBe(
          packed,
        );
        const step = expectDefined(
          workflow.jobs[job].steps.find((candidate: WorkflowStep) => candidate.name === stepName),
          `${name} test command`,
        );
        expect(
          evaluateWorkflowExpression(step.env.OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64, context),
        ).toBe(packed);
      }
      const packedMatrix = expectDefined(
        manifest.outputs.ui_real_gateway_matrix,
        "real-Gateway matrix",
      );
      expect(
        evaluateWorkflowExpression(workflow.jobs.preflight.outputs.ui_real_gateway_matrix, context),
      ).toBe(packedMatrix);
      const matrix: {
        include: Array<{
          shard: number;
          shard_count: number;
          run_desktop: boolean;
          test_groups_gzip_base64: string;
        }>;
      } = JSON.parse(packedMatrix);
      const sharded = uiRealGatewayShards;
      expect(matrix.include.map(({ test_groups_gzip_base64: _groups, ...row }) => row)).toEqual(
        scenario.eventName === "pull_request"
          ? []
          : sharded
            ? [
                { shard: 1, shard_count: 2, run_desktop: true, run_tests: true },
                { shard: 2, shard_count: 2, run_desktop: false, run_tests: true },
              ]
            : [{ shard: 1, shard_count: 1, run_desktop: true, run_tests: true }],
      );
      const job = workflow.jobs["checks-ui-e2e-real-gateway"];
      const step = requiredWorkflowStep(job.steps, "Test Control UI suites with a real Gateway");
      for (const row of matrix.include) {
        const packed = row.test_groups_gzip_base64;
        expect(decodeNodeTestGroups(packed)).toEqual(
          sharded
            ? [
                {
                  configs: ["test/vitest/vitest.ui-e2e-prebuilt.config.ts"],
                  shard_name: `real-gateway-${row.shard}`,
                  includePatterns: [CI_MANIFEST_FIXTURE_TARGETS.real[row.shard - 1]],
                  env: { fixtureTier },
                },
              ]
            : decodeNodeTestGroups(
                expectDefined(
                  manifest.outputs.ui_e2e_test_groups_gzip_base64,
                  "real-Gateway test groups",
                ),
              ),
        );
        expect(
          evaluateWorkflowExpression(step.env.OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64, {
            ...context,
            matrix: row,
          }),
        ).toBe(packed);
      }
    },
  );

  it.each([
    { eventName: "push" as const },
    { eventName: "workflow_dispatch" as const, historicalCompatibility: false },
    { eventName: "workflow_dispatch" as const, historicalCompatibility: true },
    { eventName: "pull_request" as const, repository: "example/openclaw" },
    { eventName: "pull_request" as const, missingSelector: true },
  ])("retains UI E2E outside current known unit-only PR selection %j", (options) => {
    const manifest = runCiManifestFixture({
      bundledPlanner: true,
      selectedTestTargets: [
        ...CI_MANIFEST_FIXTURE_TARGETS.ui,
        ...CI_MANIFEST_FIXTURE_TARGETS.mocked,
      ],
      changedPaths: ["ui/src/pages/activity/activity-page.test.ts"],
      scopeEnv: { OPENCLAW_CI_RUN_UI_TESTS: "true" },
      ...options,
      changedPlannerSource: `
        ${"missingSelector" in options && options.missingSelector ? "" : "export const hasUiE2eAffectingChange = () => false;"}
        export const createChangedNodeTestShards = () => [];
        export const createChangedExtensionFallbackShards = () => [];
      `,
    });
    expect(manifest.status, manifest.output).toBe(0);
    expect(manifest.outputs.run_ui_tests).toBe("true");
    expect(manifest.outputs.run_ui_e2e).toBe("true");
  });

  it.each<Record<string, string>>([
    { OPENCLAW_CI_WORKFLOW_REVISION: "b".repeat(40) },
    { OPENCLAW_CI_RELEASE_GATE: "true" },
    { OPENCLAW_CI_RELEASE_SCOPE: "npm-stable" },
  ])("rejects main-tier release substitutions: %j", (overrides) => {
    const manifest = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: false,
      scopeEnv: {
        OPENCLAW_CI_VALIDATION_TIER: "main",
        OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40),
        ...overrides,
      },
    });
    expect(manifest.status).not.toBe(0);
    expect(manifest.output).toContain(
      "main validation tier requires canonical same-revision manual or scheduled validation",
    );
  });

  it("projects admitted exact main onto scheduled-main coverage despite empty or docs-only scope", () => {
    const workflow = readCiWorkflow();
    const sha = "a".repeat(40);
    const profile = runRunnerProfileFixture({
      configuredProfile: "hybrid",
      requestedProfile: "boat",
      qualificationDispatch: true,
      ciShape: "main",
      eventName: "workflow_dispatch",
      targetSupportsContract: true,
    });
    expect(profile.status, profile.output).toBe(0);
    const manifestStep = requiredWorkflowStep(workflow.jobs.preflight.steps, "Build CI manifest");
    const fixture = {
      bundledPlanner: true,
      historicalCompatibility: false,
      bunTestRuntime: true,
      uiE2eProjectsCapability: true,
      uiReleaseTier: true,
      androidCiCapabilities: true,
    };
    const projectEnv = (eventName: "schedule" | "workflow_dispatch", paths: string[] | null) =>
      Object.fromEntries(
        Object.entries(expectDefined(manifestStep.env, "manifest env"))
          // Neither scheduled nor exact-main qualification has PR labels or an author payload.
          .filter(
            ([key]) =>
              ![
                "OPENCLAW_CI_RELEASE_FAST_LANE_LABEL",
                "OPENCLAW_CI_FULL",
                "OPENCLAW_CI_HEAD_REPOSITORY",
                "OPENCLAW_CI_PR_AUTHOR_TYPE",
              ].includes(key),
          )
          .map(([key, value]) => [
            key,
            String(
              evaluateWorkflowExpression(value, {
                eventName,
                repository: "openclaw/openclaw",
                runAttempt: 1,
                workflowSha: sha,
                sha,
                targetRef: sha,
                validationTier: "main",
                requestedRunnerBackend: "boat",
                ciShape: "main",
                includeAndroid: true,
                steps: {
                  checkout_ref: { outputs: { sha } },
                  diff_base: { outputs: { sha } },
                  release_correction_base: { outputs: {} },
                  historical_target: { outputs: {} },
                  release_candidate_target: { outputs: {} },
                  target_context_target: { outputs: {} },
                  hosted_health: { outputs: {} },
                  runner_profile: {
                    outputs: {
                      ...profile.outputs,
                      ci_qualification: eventName === "schedule" ? "false" : "true",
                    },
                  },
                  qualification_dispatch: {
                    outputs: { eligible: eventName === "schedule" ? "false" : "true" },
                  },
                  docs_scope: { outputs: { docs_only: "true", docs_changed: "false" } },
                  changed_scope: {
                    outputs: { changed_paths_file: "", changed_paths_json: JSON.stringify(paths) },
                  },
                },
              }) ?? "",
            ),
          ]),
      );
    const scheduled = runCiManifestFixture({
      ...fixture,
      eventName: "schedule",
      changedPaths: null,
      scopeEnv: projectEnv("schedule", null),
    });
    expect(scheduled.status, scheduled.output).toBe(0);
    for (const changedPaths of [null, [], ["docs/help/fixture.md"]]) {
      const qualified = runCiManifestFixture({
        ...fixture,
        changedPaths,
        scopeEnv: projectEnv("workflow_dispatch", changedPaths),
      });
      expect(qualified.status, qualified.output).toBe(0);
      const coverageKeys = Object.keys(scheduled.outputs).filter(
        (key) =>
          key.startsWith("run_") ||
          key.endsWith("_matrix") ||
          ["docs_only", "docs_changed", "validation_tier", "docker_seed_lanes"].includes(key),
      );
      for (const key of coverageKeys) {
        expect(qualified.outputs[key], key).toEqual(scheduled.outputs[key]);
      }
      const plan = JSON.parse(
        expectDefined(
          qualified.output.match(/node-test-plan-options:(.+)/u)?.[1],
          "Node plan options",
        ),
      );
      expect(plan).toMatchObject({
        mainValidation: true,
        compactNodeJobCap: 77,
        compactMode: "pull-request",
        includeProofTests: true,
        includeReleaseOnlyToolingShards: true,
        includeReleaseOnlyRuntimeTests: false,
        includePrExemptRuntimeTests: true,
      });
      expect(readJsonOutput(qualified.outputs, "checks_node_core_nondist_matrix").include).toEqual([
        expect.objectContaining({ test_runtime_policy: "bun-all" }),
      ]);
      expect(qualified.outputs.docs_only).toBe("false");
      expect(qualified.outputs.docs_changed).toBe("true");
    }
  });

  it("rejects full-tier substitution for admitted exact main", () => {
    const manifest = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: false,
      scopeEnv: {
        OPENCLAW_CI_QUALIFICATION: "true",
        OPENCLAW_CI_SHAPE: "main",
        OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40),
      },
    });
    expect(manifest.status).not.toBe(0);
    expect(manifest.output).toContain("Exact main qualification requires validation_tier=main");
  });

  it.each([
    ["workflow_dispatch", "main"],
    ["workflow_dispatch", "full"],
    ["schedule", "main"],
  ] as const)(
    "keeps complete family coverage for %s with the %s validation tier",
    (eventName, tier) => {
      const release = tier === "full";
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        eventName,
        historicalCompatibility: false,
        uiE2eProjectsCapability: true,
        uiReleaseTier: true,
        changedPaths: null,
        scopeEnv: {
          OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40),
          ...(release ? {} : { OPENCLAW_CI_VALIDATION_TIER: tier }),
          OPENCLAW_CI_RUN_UI_TESTS: "true",
        },
      });
      expect(manifest.status, manifest.output).toBe(0);
      expect(manifest.outputs.validation_tier).toBe(tier);
      const controlRows = readJsonOutput(manifest.outputs, "ui_e2e_matrix").include.filter(
        (row: { task: string }) => row.task === "control-ui",
      ) as Array<{
        vitest_max_workers: number;
      }>;
      expect(controlRows).toHaveLength(release ? 12 : 9);
      expect(controlRows.reduce((total, row) => total + row.vitest_max_workers, 0)).toBe(
        release ? 24 : 36,
      );
      for (const family of [
        "run_build_artifacts",
        "run_macos_swift",
        "run_checks_windows",
        "run_ui_tests",
        "run_ui_e2e",
        "run_native_i18n",
        "run_qa_smoke_ci",
        "run_docker_seed_e2e",
      ]) {
        expect(manifest.outputs[family], family).toBe("true");
      }
      for (const family of [
        "run_ios_build",
        "run_ios_voice_cleanup_tests",
        "run_ios_lifecycle_tests",
      ]) {
        expect(manifest.outputs[family], family).toBe(String(!release));
      }
      const plannerLine = manifest.output
        .split("\n")
        .find((line) => line.startsWith("node-test-plan-options:"));
      const plan = JSON.parse(
        expectDefined(plannerLine, "Node plan options").slice("node-test-plan-options:".length),
      );
      expect(plan).toMatchObject({
        includeProofTests: true,
        includeReleaseOnlyToolingShards: true,
        includeReleaseOnlyRuntimeTests: release,
        includePrExemptRuntimeTests: true,
        includeReleaseOnlyPluginShards: false,
        compact: !release,
        compactNodeJobCap: release ? 70 : 77,
        mainValidation: !release,
      });
      expect(plan.compactMode).toBe(release ? undefined : "pull-request");
      expect(
        decodeNodeTestGroups(
          expectDefined(manifest.outputs.ui_test_groups_gzip_base64, "UI groups"),
        ),
      ).toEqual([
        expect.objectContaining({
          env: {
            fixtureTier: JSON.stringify({
              includeReleaseOnlyTests: release,
              includePrExemptRuntimeTests: true,
              changedPaths: [],
            }),
          },
        }),
      ]);
      const android = readJsonOutput(manifest.outputs, "android_matrix").include;
      expect(android.some((row: { task: string }) => row.task === "build-play")).toBe(false);
      expect(android.filter((row: { task: string }) => row.task.startsWith("test-"))).toHaveLength(
        release ? 0 : 3,
      );
      const dockerLanes = expectDefined(manifest.outputs.docker_seed_lanes, "Docker lanes").split(
        " ",
      );
      expect(dockerLanes).toHaveLength(release ? 6 : 1);
      expect(dockerLanes[0]).toBe("published-upgrade-survivor");
      const workflow = readCiWorkflow();
      const context = {
        eventName,
        repository: "openclaw/openclaw",
        runAttempt: 1,
        preflightOutputs: manifest.outputs,
      };
      for (const job of ["checks-node-compat"]) {
        const expression = workflow.jobs[job].if;
        expect(
          evaluateWorkflowExpression(
            expression.startsWith("${{") ? expression : "${{ " + expression + " }}",
            context,
          ),
          job,
        ).toBe(release);
      }
      expect(
        evaluateWorkflowExpression(workflow.jobs["ios-build"].strategy.matrix.phase, context),
      ).toEqual(release ? ["smoke"] : ["tests"]);
      for (const name of [
        "Test Watch RTC engine",
        "Run focused iOS voice cleanup simulator tests",
        "Run focused iOS lifecycle simulator tests",
      ]) {
        const step = workflow.jobs["ios-build"].steps.find(
          (candidate: WorkflowStep) => candidate.name === name,
        );
        expect(
          evaluateWorkflowCondition(step.if, {
            ...context,
            matrix: { phase: "tests" },
            env: { HISTORICAL_TARGET: "false" },
            steps: successfulNativeSetup(),
          }),
          name,
        ).toBe(true);
      }
      const packageStep = workflow.jobs["docker-seed-e2e"].steps.find((step: WorkflowStep) =>
        step.run?.includes("scripts/package-openclaw-for-docker.mjs"),
      );
      expect(evaluateWorkflowCondition(packageStep.if, context)).toBe(!release);
    },
  );

  it.skipIf(process.platform === "win32")(
    "hourly iOS executes the complete full-tier unit selection without launching Watch UI",
    () => {
      const root = tempDirs.make("openclaw-ios-tier-commands-");
      const bin = path.join(root, "bin");
      const helpers = path.join(root, ".ci-harness/scripts/lib");
      mkdirSync(bin, { recursive: true });
      mkdirSync(helpers, { recursive: true });
      installCollectChecks(root);
      copyFileSync("scripts/lib/swift-toolchain.sh", path.join(helpers, "swift-toolchain.sh"));
      writeExecutable(path.join(bin, "xcodebuild"), [
        `#!${testNodeExecPath}`,
        'import { appendFileSync } from "node:fs"; appendFileSync(process.env.COMMANDS, JSON.stringify(process.argv.slice(2)) + "\\n");',
      ]);
      writeExecutable(path.join(bin, "python3"), [
        `#!${testNodeExecPath}`,
        'import { appendFileSync } from "node:fs"; appendFileSync(process.env.RESTART_COMMANDS, JSON.stringify(process.argv.slice(2)) + "\\n");',
      ]);
      const job = readCiWorkflow().jobs["ios-build"];
      for (const name of [
        "Run focused iOS voice cleanup simulator tests",
        "Run focused iOS lifecycle simulator tests",
      ]) {
        const step = job.steps.find((candidate: WorkflowStep) => candidate.name === name);
        const commands: string[][][] = [];
        for (const tier of ["main"]) {
          const commandFile = path.join(root, "commands.jsonl");
          writeFileSync(commandFile, "");
          const restartFile = path.join(root, "restart-commands.jsonl");
          writeFileSync(restartFile, "");
          const result = runWorkflowShellScript(step.run, {
            cwd: root,
            env: {
              ...process.env,
              PATH: `${bin}${path.delimiter}${process.env.PATH}`,
              COMMANDS: commandFile,
              RESTART_COMMANDS: restartFile,
              IOS_CI_PHASE: "tests",
              IOS_MAIN_TIER: String(tier === "main"),
              IOS_FROZEN_TARGET: "false",
              HISTORICAL_TARGET: "false",
              IOS_SIMULATOR_ID: "fixture-phone",
            },
          });
          expect(result.status, result.stderr).toBe(0);
          const restarts = readFileSync(restartFile, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as string[]);
          expect(restarts).toEqual(
            name.includes("lifecycle")
              ? [["scripts/ios-access-restart-proof.py", "fixture-phone"]]
              : [],
          );
          const calls = readFileSync(commandFile, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as string[]);
          expect(calls[0]).toContain("never");
          commands.push(calls);
        }
        const main = expectDefined(commands[0], "main-tier commands");
        expect(main).toHaveLength(1);
        expect(
          expectDefined(main[0], "main-tier unit command").some((arg) =>
            arg.startsWith("-only-testing:"),
          ),
        ).toBe(true);
      }
    },
  );

  it.each([
    ["macos-swift", false, "workflow_dispatch", false, ["tests"]],
    ["macos-swift-packages", false, "workflow_dispatch", false, ["release", "packages", "mlx"]],
    ["ios-build", false, "pull_request", false, ["smoke"]],
    ["ios-build", false, "push", false, ["smoke"]],
    ["ios-build", false, "workflow_dispatch", true, ["smoke"]],
    ["ios-build", true, "workflow_dispatch", true, ["smoke"]],
  ] as const)(
    "runs %s native phases (historical=%s, event=%s, release_gate=%s)",
    (jobName, historical, eventName, releaseGate, phases) => {
      const workflow = readCiWorkflow();
      const job = workflow.jobs[jobName];
      const context = {
        eventName,
        releaseGate,
        repository: "openclaw/openclaw",
        runAttempt: 1,
        env: { HISTORICAL_TARGET: String(historical), MACOS_PRIMARY_PHASE: "release" },
        steps: successfulNativeSetup(),
        fileHashes: { "apps/shared/OpenClawWatchRTC/Cargo.toml": "present" },
        preflightOutputs: {
          compatibility_target: String(historical),
          run_openclawkit_tests: "true",
          run_ios_voice_cleanup_tests: "true",
          run_ios_lifecycle_tests: "true",
          release_scope: "full",
        },
      };
      const matrixPhases = job.strategy.matrix.phase;
      expect(
        Array.isArray(matrixPhases)
          ? matrixPhases
          : evaluateWorkflowExpression(matrixPhases, context),
      ).toEqual(phases);
      expect(job.strategy["fail-fast"]).toBe(false);
      expect(job.strategy["max-parallel"]).toBe(2);
      expect(job["continue-on-error"]).not.toBe(true);
      expect(job.needs).toEqual(
        jobName === "macos-swift" ? ["preflight", "build-artifacts"] : ["preflight"],
      );
      const workloads = jobName.startsWith("macos-swift")
        ? {
            smoke: [],
            release: [
              "Native state schema version contract",
              "Swift lint",
              "Swift build (release)",
            ],
            tests: ["Build Swift tests", "Swift test"],
            packages: [
              "OpenClawKit Talk-trait opt-out (no ElevenLabsKit when default traits disabled)",
              "OpenClawKit tests",
              "Swabble tests",
            ],
            mlx: ["MLX TTS helper build and tests"],
          }
        : {
            smoke: [
              ...(historical ? [] : ["Configure iOS build and report simulator selection"]),
              ...(historical ? [] : ["Prepare iOS simulator"]),
              "Build iOS app",
              ...(historical ? ["Swift lint"] : []),
              ...(historical ? [] : ["Run focused iOS voice cleanup simulator tests"]),
              ...(historical ? [] : ["Run focused iOS lifecycle simulator tests"]),
            ],
            tests: [
              "Test Watch RTC engine",
              "Configure iOS build and report simulator selection",
              "Prepare iOS simulator",
              "Build iOS app",
              "Run focused iOS voice cleanup simulator tests",
              "Run focused iOS lifecycle simulator tests",
            ],
          };
      const names = [];
      for (const phase of phases) {
        const phaseContext = { ...context, matrix: { phase } };
        const expected =
          historical && phase === "tests"
            ? ["Test Watch RTC engine", "Build iOS app", "Swift lint"]
            : workloads[phase];
        names.push(evaluateWorkflowExpression(job.name, phaseContext));
        const selected = job.steps
          .filter((step: WorkflowStep) =>
            Object.values(workloads)
              .flat()
              .concat("Swift lint")
              .includes(step.name ?? ""),
          )
          .filter(
            (step: WorkflowStep) => !step.if || evaluateWorkflowCondition(step.if, phaseContext),
          )
          .map((step: WorkflowStep) => step.name);
        expect(selected, phase).toEqual(expected);
        if (jobName === "ios-build") {
          for (const name of [
            "Select Xcode",
            "Setup Node environment",
            "Install Watch Rust toolchain",
            "Install iOS Swift tooling",
          ]) {
            const setup = expectDefined(
              job.steps.find((step: WorkflowStep) => step.name === name),
              name,
            );
            expect(!setup.if || evaluateWorkflowCondition(setup.if, phaseContext)).toBe(true);
          }
        }
      }
      // The release collector keys retained/rerun evidence by the displayed job name.
      expect(new Set(names).size).toBe(phases.length);
      expect(workflow.jobs["ci-gate"].needs).toContain(jobName);
      const gateStep = requiredWorkflowStep(
        workflow.jobs["ci-gate"].steps,
        "Verify selected CI lanes",
      );
      expect(gateStep.env.JOB_RESULTS).toContain(`${jobName}=\${{ needs.${jobName}.result }}`);
      for (const conclusion of ["failure", "cancelled", "skipped"]) {
        expect(
          runCiGateFixture(`preflight=success|true\n${jobName}=${conclusion}|true`).status,
        ).toBe(1);
      }
    },
  );

  it.each([
    { eventName: "pull_request", releaseGate: false, full: false },
    { eventName: "push", releaseGate: false, full: false },
    { eventName: "workflow_dispatch", releaseGate: true, full: false },
    { eventName: "workflow_dispatch", releaseGate: false, full: true },
    { eventName: "workflow_dispatch", releaseGate: false, full: true, historical: true },
  ] as const)(
    "retains macOS tests and one guard/cache owner for %j",
    ({ eventName, releaseGate, full, ...target }) => {
      const historical = "historical" in target && target.historical;
      const workflow = readCiWorkflow();
      const job = workflow.jobs["macos-swift"];
      const packages = workflow.jobs["macos-swift-packages"];
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        eventName,
        releaseGate,
        runNode: false,
        historicalCompatibility: historical,
      });
      expect(manifest.status, manifest.output).toBe(0);
      expect(manifest.outputs.release_scope).toBe("full");
      expect(manifest.outputs.run_macos_swift).toBe(String(eventName !== "pull_request"));
      const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
        eventName,
        releaseGate,
        releaseScope: "",
        repository: "openclaw/openclaw",
        runAttempt: 1,
        preflightOutputs: {
          ...manifest.outputs,
          cache_write_allowed: "true",
        },
        fileHashes: {
          "scripts/test-macos-health-render.sh": "present",
          "scripts/test-macos-app-host.sh": "present",
        },
      };
      const appPhases: string[] = Array.isArray(job.strategy.matrix.phase)
        ? job.strategy.matrix.phase
        : evaluateWorkflowExpression(job.strategy.matrix.phase, context);
      expect(appPhases).toEqual(["tests"]);
      const packagePhases = evaluateWorkflowExpression(packages.strategy.matrix.phase, context);
      expect(packagePhases).toEqual(full ? ["release", "packages", "mlx"] : ["packages", "mlx"]);
      const phases = [...appPhases, ...packagePhases];
      expect(job.strategy["max-parallel"]).toBe(2);
      const env = Object.fromEntries(
        Object.entries(job.env).map(([key, value]) => [
          key,
          String(evaluateWorkflowExpression(value, context)),
        ]),
      );
      const selectedPhases = (name: string, overrides: Partial<typeof context> = {}) => {
        const step: WorkflowStep = expectDefined(
          job.steps.find((candidate: WorkflowStep) => candidate.name === name),
          name,
        );
        expect(step["continue-on-error"] === true, name).toBe(name === "Save SwiftPM cache");
        return phases.filter((phase) =>
          evaluateWorkflowExpression(
            step.if?.startsWith("${{") ? step.if : `\${{ ${step.if ?? "true"} }}`,
            {
              ...context,
              env,
              matrix: { phase },
              steps: {
                ...successfulNativeSetup(),
                "swift-test": { outcome: "success", outputs: {} },
                "swift-test-build": {
                  outcome: "success",
                  outputs: { "debug-tests-built": phase === "tests" ? "true" : "" },
                },
                "swiftpm-cache": { outputs: { "cache-hit": "false" } },
                "swift-cache-budget": { outputs: { allowed: "true" } },
              },
              ...overrides,
            },
          ),
        );
      };
      for (const name of [
        "Install XcodeGen / SwiftLint / SwiftFormat",
        "Native state schema version contract",
        "Swift lint",
        "Save SwiftPM cache",
      ]) {
        expect(selectedPhases(name), name).toEqual([full ? "release" : "tests"]);
      }
      for (const name of [
        "OpenClawKit Talk-trait opt-out (no ElevenLabsKit when default traits disabled)",
        "OpenClawKit tests",
      ]) {
        expect(selectedPhases(name), name).toEqual(
          eventName === "pull_request" && name === "OpenClawKit tests" ? [] : ["packages"],
        );
      }
      expect(selectedPhases("Build Swift tests")).toEqual(["tests"]);
      expect(selectedPhases("Swift test")).toEqual(["tests"]);
      expect(
        selectedPhases("Swift test", {
          steps: {
            ...successfulNativeSetup(),
            "swift-test-build": { outcome: "failure", outputs: {} },
          },
        }),
      ).toEqual([]);
      expect(
        selectedPhases("Swift test", {
          fileHashes: { "apps/macos/Sources/OpenClaw/NativeExecPolicyOwner.swift": "present" },
          steps: {
            ...successfulNativeSetup(),
            "native-test-cli": { outcome: "failure", outputs: {} },
          },
        }),
      ).toEqual([]);
      expect(selectedPhases("Setup bundled recovery runtime build")).toEqual(
        full && !historical ? ["tests"] : [],
      );
      expect(selectedPhases("Setup bundled recovery runtime build", { cancelled: true })).toEqual(
        [],
      );
      expect(
        selectedPhases("Setup bundled recovery runtime build", {
          steps: {
            ...successfulNativeSetup(),
            "swift-test-build": { outcome: "success", outputs: { "debug-tests-built": "true" } },
            "swift-test": { outcome: "failure", outputs: {} },
          },
        }),
      ).toEqual([]);
      expect(
        selectedPhases("Setup bundled recovery runtime build", {
          fileHashes: { "scripts/test-macos-health-render.sh": "present" },
        }),
      ).toEqual([]);
      for (const phase of phases) {
        expect(
          evaluateWorkflowExpression(job["timeout-minutes"], { ...context, matrix: { phase } }),
        ).toBe(full && !historical && phase === "tests" ? 75 : 30);
      }

      expect(selectedPhases("Swabble tests")).toEqual(historical ? [] : ["packages"]);
      expect(selectedPhases("Swift build (release)")).toEqual(full ? ["release"] : []);
      for (const name of [
        "Detect Swift toolchain cache key",
        "Restore Swift build directory cache",
        "Validate Swift build cache",
      ]) {
        expect(selectedPhases(name), name).toEqual(full ? ["tests", "release"] : ["tests"]);
      }
      expect(selectedPhases("Render isolated macOS health fixtures")).toEqual(
        full ? ["tests"] : [],
      );
      expect(selectedPhases("Render isolated macOS health fixtures", { cancelled: true })).toEqual(
        [],
      );
      expect(
        selectedPhases("Save SwiftPM cache", {
          preflightOutputs: { ...context.preflightOutputs, cache_write_allowed: "false" },
        }),
      ).toEqual([]);
      expect(
        selectedPhases("Save SwiftPM cache", {
          steps: { "swiftpm-cache": { outputs: { "cache-hit": "true" } } },
        }),
      ).toEqual([]);
      for (const result of ["failure", "cancelled", "skipped"]) {
        expect(
          runCiGateFixture(renderCiGateEnvironment(context, { "macos-swift": result })).status,
        ).toBe(eventName === "pull_request" && result === "skipped" ? 0 : 1);
      }
    },
  );

  describe("bounded hybrid hosted offload", () => {
    function emittedHostedRows(
      outputs: Record<string, string>,
      overrides: Partial<Parameters<typeof evaluateWorkflowExpression>[1]> = {},
      rejectBlacksmith = false,
    ) {
      const context = {
        // Count full-manifest rows after admission, not a default security-only push.
        ciOnPush: "true",
        eventName: "push" as const,
        repository: "openclaw/openclaw",
        runAttempt: 1,
        runnerBackend: "hybrid" as const,
        // Reserve the reporter for unsuccessful checks when counting peak admission.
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
      const evaluate = (value: unknown, matrix: Record<string, unknown> = {}) =>
        typeof value === "string" && value.startsWith("${{")
          ? evaluateWorkflowExpression(value, Object.assign(context, { matrix }), sandbox)
          : value;
      const rows: string[] = [];
      const hostedLabels = new Set(["ubuntu-24.04", "windows-2025", "xcode-27", "xcode-27-xlarge"]);
      for (const [name, job] of Object.entries(readCiWorkflow().jobs)) {
        const definition = job as {
          if?: string;
          uses?: string;
          "runs-on": string;
          strategy?: {
            matrix: string | { include?: Record<string, unknown>[]; [key: string]: unknown };
          };
        };
        const condition = definition.if;
        if (
          condition &&
          !evaluate(condition.startsWith("${{") ? condition : `\${{ ${condition} }}`)
        ) {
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
        const runners = definition.uses?.startsWith("./.github/workflows/")
          ? Object.values(readWorkflow(definition.uses.slice(2)).jobs).map(
              (child) => (child as { "runs-on": string })["runs-on"],
            )
          : [definition["runs-on"]];
        for (const row of selectedRows) {
          for (const runner of runners) {
            const physicalRunner = evaluate(runner, row);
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

    it.each([
      { limit: 1, eventName: "push" as const },
      { limit: 20, eventName: "pull_request" as const },
      { limit: 1, eventName: "workflow_dispatch" as const },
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
        const targets = [
          "test/scripts/run-vitest-bounded.test.ts",
          "test/scripts/run-vitest-state-cleanup.test.ts",
          "test/scripts/vitest-worker-artifacts.test.ts",
          "test/scripts/test-projects-empty-native.test.ts",
          "src/gateway/board-store.test.ts",
          "src/node-host/node-worker-prepared-workspace.test.ts",
          "src/infra/sqlite-capabilities.test.ts",
        ];
        const options = {
          bundledPlanner: true,
          historicalCompatibility: false,
          eventName,
          checkFamilyScope: eventName === "pull_request",
          changedPaths:
            eventName === "pull_request" ? ["src/infra/sqlite-capabilities.ts"] : undefined,
          runnerBackend: "github" as const,
          nodeRunnerBackend: "github" as const,
          runtimeJobs: true,
          bunTestRuntime: true,
          nodeTestShards: expectDefined(
            createSelectedNodeTestShardBundles(targets, { runnerBackend: "github" }),
            "hosted selected plan",
          ),
          scopeEnv: {
            OPENCLAW_CI_EFFECTIVE_RUNNER_BACKEND: expectDefined(
              admitted.outputs.effective_runner_backend,
              "admitted runner backend",
            ),
            OPENCLAW_CI_TEST_RUNTIME_POLICY: "dual-all",
          },
        };
        const baseline = runCiManifestFixture(options);
        const routed = runCiManifestFixture({
          ...options,
          scopeEnv: { ...options.scopeEnv, OPENCLAW_CI_BOAT_NODE_JOB_LIMIT: String(limit) },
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
        expect(boatRows.length).toBeGreaterThan(0);
        expect(boatRows.length).toBeLessThanOrEqual(limit);
        if (eventName === "workflow_dispatch") {
          expect(boatRows).toHaveLength(1);
          const baseName = boatRows[0].base_check_name;
          const runtimeRows = rows.filter(
            (row: { base_check_name: string }) => row.base_check_name === baseName,
          );
          expect(
            runtimeRows.map((row: { test_runtime: string }) => row.test_runtime).toSorted(),
          ).toEqual(["bun", "node"]);
          expect(
            runtimeRows.filter((row: { runner: string }) => !row.runner.startsWith("boat")),
          ).toHaveLength(1);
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
        const workflow = readCiWorkflow();
        expect(workflow.jobs.preflight.outputs.boat_node_job_limit).toBe(
          "${{ steps.runner_profile.outputs.boat_node_job_limit }}",
        );
        const job = workflow.jobs["checks-node-core-test-nondist-shard"];
        for (const row of rows) {
          const context = {
            eventName: "pull_request" as const,
            repository: "openclaw/openclaw",
            headRepository: "openclaw/openclaw",
            runAttempt: 1,
            preflightOutputs: admitted.outputs,
            matrix: row,
          };
          const physical = evaluateWorkflowExpression(job["runs-on"], context);
          expect(physical).toBe(row.runner.startsWith("boat") ? row.runner : "ubuntu-24.04");
          expect(evaluateWorkflowExpression(job["runs-on"], { ...context, runAttempt: 2 })).toBe(
            "ubuntu-24.04",
          );
          expect(
            evaluateWorkflowExpression(job["runs-on"], {
              ...context,
              headRepository: "fork/openclaw",
            }),
          ).toBe("ubuntu-24.04");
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
            expect(resolveSelectedUiIncludes(row.groups_gzip_base64).flat()).not.toContain(
              "src/node-host/node-worker-prepared-workspace.test.ts",
            );
          }
        }
      },
    );

    it("counts hosted qualification controls and preflight without counting the AWS cron row", () => {
      const common = {
        bundledPlanner: true,
        historicalCompatibility: false,
        runnerBackend: "runson" as const,
        runnerProfile: "hybrid" as const,
        nodeRunnerBackend: "runson" as const,
        changedPaths: [".github/workflows/ci.yml"],
      };
      const ordinary = runCiManifestFixture({ ...common, eventName: "pull_request" });
      const qualification = runCiManifestFixture({
        ...common,
        eventName: "workflow_dispatch",
        releaseGate: true,
        scopeEnv: { OPENCLAW_CI_HEAD_REPOSITORY: "" },
      });
      expect(ordinary.status, ordinary.output).toBe(0);
      expect(qualification.status, qualification.output).toBe(0);
      const actual = emittedHostedRows(
        { ...qualification.outputs, node_runner_backend: "runson" },
        {
          eventName: "workflow_dispatch",
          releaseGate: true,
          runnerBackend: "runson",
          runnerProfile: "hybrid",
        },
      );
      expect(actual.filter((job) => job === "checks-node-core-test-nondist-shard")).toHaveLength(1);
      expect(actual).toContain("preflight");
      expect(actual).not.toContain("ci-gate");
      expect(actual).not.toContain("check-lint-hosted-core-shard");
      expect(actual).toContain("checks-baseline-ratchets");
      expect(actual).not.toContain("check-plan");
      expect(actual.filter((job) => job === "macos-swift")).toHaveLength(1);
      expect(actual.filter((job) => job === "macos-swift-packages")).toHaveLength(2);
      const ordinaryRows = emittedHostedRows(ordinary.outputs, {
        eventName: "pull_request",
        runnerBackend: "runson",
        runnerProfile: "hybrid",
      });
      expect(ordinaryRows.filter((job) => job.startsWith("macos-swift"))).toEqual([]);
      expect(ordinary.outputs.split_pr_guards).toBe("true");
      expect(qualification.outputs.split_pr_guards).toBe("false");
      for (const [manifest, eventName] of [
        [ordinary, "pull_request"],
        [qualification, "workflow_dispatch"],
      ] as const) {
        const { hybrid_hosted_base_rows: reportedBaseRows, ...inventoryOutputs } = manifest.outputs;
        const baseRows = emittedHostedRows(
          {
            ...inventoryOutputs,
            node_runner_backend: "runson",
            hybrid_hosted_offload: "false",
            hybrid_hosted_checks: "false",
            hybrid_hosted_main_checks: "false",
          },
          {
            eventName,
            releaseGate: eventName === "workflow_dispatch",
            runnerBackend: "runson",
            runnerProfile: "hybrid",
          },
        );
        expect(Number(reportedBaseRows)).toBe(baseRows.length);
      }
      expect(Number(qualification.outputs.hybrid_hosted_total_rows)).toBe(actual.length);
    });

    it.each([
      {
        eventName: "workflow_dispatch" as const,
        backend: "hybrid" as const,
        ref: "refs/heads/main",
      },
      {
        eventName: "workflow_dispatch" as const,
        backend: "runson" as const,
        ref: "refs/heads/main",
      },
      { eventName: "push" as const, backend: "hybrid" as const, ref: "refs/heads/feature" },
      { eventName: "push" as const, backend: "hybrid" as const, ref: "refs/heads/main" },
    ])("reserves the emitted Swift inventory for $eventName/$backend/$ref", (row) => {
      const releaseGate = row.eventName === "workflow_dispatch";
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        historicalCompatibility: false,
        eventName: row.eventName,
        releaseGate,
        runnerBackend: row.backend,
        runnerProfile: "hybrid",
        nodeRunnerBackend: "runson",
        changedPaths: [".github/workflows/ci.yml"],
        scopeEnv: {
          OPENCLAW_CI_QUALIFICATION: String(releaseGate),
          GITHUB_REF: row.ref,
        },
      });
      expect(manifest.status, manifest.output).toBe(0);
      expect(manifest.outputs.run_macos_swift).toBe("true");
      expect(manifest.outputs.run_mlx_native_proof).toBe("false");
      const hosted = emittedHostedRows(
        { ...manifest.outputs, node_runner_backend: "runson" },
        {
          eventName: row.eventName,
          releaseGate,
          runnerBackend: row.backend,
          runnerProfile: "hybrid",
          ref: row.ref,
        },
      );
      expect(hosted.filter((job) => job === "macos-swift")).toHaveLength(1);
      expect(hosted.filter((job) => job === "macos-swift-packages")).toHaveLength(2);
      expect(Number(manifest.outputs.hybrid_hosted_total_rows)).toBe(hosted.length);
    });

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
          // Keep room below the admission boundary before adding synthetic Node rows.
          OPENCLAW_CI_RUN_MACOS: "false",
          OPENCLAW_CI_RUN_NATIVE_I18N: "false",
          OPENCLAW_CI_RUN_UI_TESTS: "true",
          ...options.scopeEnv,
        },
      });
    }

    it("counts PostgreSQL conformance and the independent smoke in hosted admission", () => {
      const result = manifestWithHostedNodeRows(0, {
        eventName: "pull_request",
        changedPaths: ["src/infra/database-engine/open.ts"],
        targetFiles: ["scripts/test-database-conformance.mjs"],
      });
      expect(result.status, result.output).toBe(0);
      const rows = emittedHostedRows(
        {
          ...result.outputs,
          hybrid_hosted_offload: "false",
        },
        { eventName: "pull_request" },
      );
      expect(rows.filter((name) => name === "postgres-conformance")).toHaveLength(7);
      expect(Number(result.outputs.hybrid_hosted_base_rows)).toBe(rows.length);
    });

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

    it.each([
      [true, false],
      [false, false],
      [true, true],
      [false, true],
    ])("bounds hosted rows with Android=%s and macOS=%s", (androidSelected, nativeSelected) => {
      const scopeEnv = {
        OPENCLAW_CI_RUN_ANDROID: String(androidSelected),
        OPENCLAW_CI_RUN_MACOS: String(nativeSelected),
      };
      const baseline = manifestWithHostedNodeRows(0, { scopeEnv });
      expect(baseline.status, baseline.output).toBe(0);
      const baselineRows = emittedHostedRows({
        ...baseline.outputs,
        hybrid_hosted_offload: "false",
      });
      const originalBase = baselineRows.length;
      expect(baselineRows.filter((name) => name === "checks-windows")).toHaveLength(5);
      expect(Number(baseline.outputs.hybrid_hosted_base_rows)).toBe(originalBase);
      const withoutWindows = manifestWithHostedNodeRows(0, {
        scopeEnv: { ...scopeEnv, OPENCLAW_CI_RUN_WINDOWS: "false" },
      });
      expect(withoutWindows.status, withoutWindows.output).toBe(0);
      expect(emittedHostedRows(withoutWindows.outputs)).not.toContain("checks-windows");
      expect(Number(withoutWindows.outputs.hybrid_hosted_base_rows)).toBe(originalBase - 5);
      for (const baseRows of [40, 41, 45, 46]) {
        const manifest = manifestWithHostedNodeRows(baseRows - originalBase, { scopeEnv });
        expect(manifest.status, manifest.output).toBe(0);
        if (baseRows === 46) {
          expect(manifest.output).toContain(
            "::warning::Hybrid base manifest has 46 hosted jobs, above the 45-row offload budget; keeping optional offloads on Blacksmith.",
          );
        }
        const hosted = emittedHostedRows(manifest.outputs);
        expect(hosted.filter((name) => name === "macos-swift")).toHaveLength(
          nativeSelected ? 1 : 0,
        );
        expect(hosted.filter((name) => name === "macos-swift-packages")).toHaveLength(
          nativeSelected ? 2 : 0,
        );
        expect(hosted.filter((name) => name === "android-access-native")).toHaveLength(
          androidSelected ? 2 : 0,
        );
        expect(manifest.outputs.hybrid_hosted_offload).toBe(String(baseRows <= 40));
        expect(Number(manifest.outputs.hybrid_hosted_base_rows)).toBe(baseRows);
        expect(Number(manifest.outputs.hybrid_hosted_total_rows)).toBe(hosted.length);
        const standaloneBrowser = manifest.outputs.reuse_browser_extension_build !== "true";
        expect(hosted.length).toBe(
          baseRows <= 40 ? baseRows + 1 + Number(standaloneBrowser) : baseRows,
        );
        expect(hosted.includes("security-fast")).toBe(baseRows <= 40);
        expect(hosted.includes("checks-ui-e2e")).toBe(baseRows <= 40 && standaloneBrowser);
        for (const name of [
          "qa-smoke-ci-profile",
          "checks-ui-e2e-real-gateway",
          "build-artifacts",
          "android",
          "check-test-types-hosted-core-shard",
          "check-lint-hosted-core-shard",
        ]) {
          expect(hosted, name).not.toContain(name);
        }
        expect(hosted).toContain("preflight");
        expect(hosted).toContain("ci-gate");
        expect(hosted.filter((name) => name === "checks-ui")).toHaveLength(0);
      }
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
          // Missing credentials exercise the real fail-closed entry point without network.
          GH_TOKEN: "",
        },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(readFileSync(output, "utf8")).toBe("healthy=false\n");
      expect(readFileSync(summary, "utf8")).toContain("hosted-health-unavailable");
      for (const eventName of ["workflow_dispatch", "push", "pull_request"] as const) {
        expect(
          evaluateWorkflowCondition(step.if, {
            eventName,
            repository: "openclaw/openclaw",
            runAttempt: 1,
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
            eventName,
            ref,
            repository: "openclaw/openclaw",
            runAttempt: 1,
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

    it.each([
      { seconds: 499, concurrency: 1, changedPath: "src/infra/example.ts" },
      { seconds: 500, concurrency: 2, changedPath: "src/infra/example.ts" },
      { seconds: 500, concurrency: 1, changedPath: "src/focused.ts" },
    ])(
      "retains PR check capacity without a serial compact latency floor (%#)",
      ({ seconds, concurrency, changedPath }) => {
        const nativeTail = {
          checkName: "native-tail",
          shardName: "native-tail",
          configs: [],
          requiresDist: false,
          runner: "blacksmith-16vcpu-ubuntu-2404",
          planConcurrency: concurrency,
          predictedSeconds: seconds,
        };
        const manifest = manifestWithHostedNodeRows(0, {
          eventName: "pull_request",
          changedPaths: [changedPath],
          nodeTestShards: [nativeTail],
          changedPlannerSource:
            changedPath === "src/focused.ts"
              ? `export const createChangedNodeTestShards = () => [${JSON.stringify(nativeTail)}];
               export const createChangedExtensionFallbackShards = () => [];`
              : undefined,
          scopeEnv: {
            OPENCLAW_CI_RUN_WINDOWS: "true",
            OPENCLAW_CI_HOSTED_HEALTHY: "true",
          },
        });
        expect(manifest.status, manifest.output).toBe(0);
        expect(manifest.outputs.hybrid_hosted_checks).toBe("false");
      },
    );

    it("admits measured checks only with healthy assignment and space inside the existing budget", () => {
      const preflight = readCiWorkflow().jobs.preflight;
      const manifestStep = preflight.steps.find((step: WorkflowStep) => step.id === "manifest");
      expect(manifestStep.env.OPENCLAW_CI_HOSTED_HEALTHY).toBe(
        "${{ steps.hosted_health.outputs.healthy }}",
      );
      expect(preflight.outputs.hybrid_hosted_checks).toBe(
        "${{ steps.manifest.outputs.hybrid_hosted_checks }}",
      );
      expect(preflight.outputs.hybrid_hosted_main_checks).toBe(
        "${{ steps.manifest.outputs.hybrid_hosted_main_checks }}",
      );
      const boundaryRoute = readCiWorkflow().jobs["check-additional-shard"]["runs-on"];
      for (const runnerBackend of ["hybrid", "runson", "github"] as const) {
        for (const runAttempt of [1, 2]) {
          expect(
            evaluateWorkflow(boundaryRoute, {
              runnerBackend,
              runAttempt,
              preflightOutputs: { hybrid_hosted_checks: "true" },
              matrix: {
                group: "extension-package-boundary",
                runner: "blacksmith-32vcpu-ubuntu-2404",
                runner_label: "blacksmith-8vcpu-ubuntu-2404",
              },
            }),
          ).toBe(
            runnerBackend === "github" || runAttempt > 1
              ? "ubuntu-24.04"
              : "blacksmith-8vcpu-ubuntu-2404",
          );
        }
      }
      const baseline = manifestWithHostedNodeRows(0);
      const originalBase = Number(baseline.outputs.hybrid_hosted_base_rows);
      const offloadRows = 1 + Number(baseline.outputs.reuse_browser_extension_build !== "true");
      for (const healthy of ["true", "false", ""]) {
        for (const baseRows of [30, 31, 32, 33, 34, 35, 36, 37, 40, 41, 45, 46]) {
          const manifest = manifestWithHostedNodeRows(baseRows - originalBase, {
            scopeEnv: { OPENCLAW_CI_HOSTED_HEALTHY: healthy },
          });
          expect(manifest.status, manifest.output).toBe(0);
          // Reserve eight check rows even though one stays on Blacksmith; main adds two.
          const admitted = healthy === "true" && baseRows + offloadRows + 8 <= 45;
          const mainAdmitted = admitted && baseRows + offloadRows + 10 <= 45;
          expect(manifest.outputs.hybrid_hosted_checks).toBe(String(admitted));
          expect(manifest.outputs.hybrid_hosted_main_checks).toBe(String(mainAdmitted));
          const hosted = emittedHostedRows(manifest.outputs);
          const withoutChecks = emittedHostedRows({
            ...manifest.outputs,
            hybrid_hosted_checks: "false",
            hybrid_hosted_main_checks: "false",
          });
          expect(Number(manifest.outputs.hybrid_hosted_total_rows)).toBe(hosted.length);
          expect(hosted.length - withoutChecks.length).toBe(
            (admitted ? 7 : 0) + (mainAdmitted ? 2 : 0),
          );
          expect(hosted).not.toContain("build-artifacts");
          expect(
            hosted.filter((name) => name === "check-test-types-hosted-core-shard"),
          ).toHaveLength(admitted ? 5 : 0);
          for (const name of ["check-shard", "check-additional-shard"]) {
            expect(
              hosted.filter((row) => row === name).length -
                withoutChecks.filter((row) => row === name).length,
            ).toBe(admitted ? (name === "check-shard" ? 1 + (mainAdmitted ? 2 : 0) : 1) : 0);
          }
          // The security/browser decision remains independent of the new check admission.
          expect(manifest.outputs.hybrid_hosted_offload).toBe(String(baseRows <= 40));
          for (const name of [
            "checks-node-core-test-nondist-shard",
            "qa-smoke-ci-profile",
            "checks-ui-e2e-real-gateway",
            "android",
          ]) {
            expect(hosted.filter((row) => row === name)).toEqual(
              withoutChecks.filter((row) => row === name),
            );
          }
        }
      }
    });

    it.each([
      {
        label: "same-repo PR",
        eventName: "pull_request" as const,
        runnerProfile: "hybrid" as const,
        headRepository: "openclaw/openclaw",
      },
      {
        label: "main",
        eventName: "push" as const,
        runnerProfile: "hybrid" as const,
        headRepository: "openclaw/openclaw",
      },
    ])("counts all selected rows for $label", ({ eventName, runnerProfile, headRepository }) => {
      const manifest = manifestWithHostedNodeRows(0, {
        eventName,
        runnerProfile,
        changedPaths: ["apps/ios/Sources/Foo.swift"],
        scopeEnv: {
          OPENCLAW_CI_HEAD_REPOSITORY: headRepository,
          OPENCLAW_CI_RUN_MACOS_NODE: "true",
          OPENCLAW_CI_RUN_IOS_SCREENSHOTS: "true",
          OPENCLAW_CI_RUN_ANDROID_SCREENSHOTS: "true",
        },
      });
      expect(manifest.status, manifest.output).toBe(0);
      expect(manifest.outputs.hybrid_hosted_offload).toBe("true");
      const context = { eventName, runnerProfile, headRepository };
      const outputs = {
        ...manifest.outputs,
        run_ios_screenshots: "true",
      };
      const base = emittedHostedRows({ ...outputs, hybrid_hosted_offload: "false" }, context);
      expect(Number(manifest.outputs.hybrid_hosted_base_rows)).toBe(base.length);
      expect(Number(manifest.outputs.hybrid_hosted_total_rows)).toBe(
        emittedHostedRows(outputs, context).length,
      );
      expect(base.filter((name) => name === "macos-node")).toHaveLength(
        eventName === "pull_request" ? 0 : 3,
      );
      expect(base.filter((name) => name === "ios-screenshot-capture")).toHaveLength(1);
      expect(base.filter((name) => name === "ios-screenshot-evidence")).toHaveLength(1);
      expect(base.filter((name) => name === "android-screenshots")).toHaveLength(
        eventName === "pull_request" ? 0 : 1,
      );
      for (const job of ["preflight", "ci-gate"]) {
        expect(base.filter((name) => name === job)).toHaveLength(1);
      }
      expect(base.filter((name) => name === "pr-failure-report")).toHaveLength(
        eventName === "pull_request" ? 1 : 0,
      );
      expect(base).not.toContain("check-lint-hosted-core-shard");
      expect(base.filter((name) => name === "check-lint-hosted-extension-shard")).toHaveLength(
        runnerProfile === "hybrid" ? 3 : 0,
      );
    });

    it.each<{ label: string } & Partial<Parameters<typeof runCiManifestFixture>[0]>>([
      { label: "retry", scopeEnv: { GITHUB_RUN_ATTEMPT: "2" } },
      { label: "missing attempt", scopeEnv: { GITHUB_RUN_ATTEMPT: "" } },
      { label: "manual", eventName: "workflow_dispatch" as const },
      { label: "frozen", eventName: "workflow_dispatch" as const, historicalCompatibility: true },
      { label: "noncanonical", repository: "contributor/openclaw" },
      { label: "GitHub backend", runnerBackend: "github" as const },
      { label: "Blacksmith backend", runnerBackend: "blacksmith" as const },
    ])(
      "leaves $label routing outside optional offload admission",
      ({ label: _label, ...options }) => {
        const manifest = manifestWithHostedNodeRows(0, {
          ...options,
          scopeEnv: { OPENCLAW_CI_HOSTED_HEALTHY: "true", ...options.scopeEnv },
        });
        expect(manifest.status, manifest.output).toBe(0);
        expect(manifest.outputs.hybrid_hosted_offload).toBe("false");
        expect(manifest.outputs.hybrid_hosted_checks).toBe("false");
        expect(manifest.outputs.hybrid_hosted_main_checks).toBe("false");
      },
    );

    it("runs security after preflight failures and skips a cancelled workflow", () => {
      const job = readCiWorkflow().jobs["security-fast"];
      expect(job.needs).toEqual(["preflight"]);
      const context = {
        eventName: "push" as const,
        repository: "openclaw/openclaw",
        runAttempt: 1,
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
      const result = runCiManifestFixture({
        bundledPlanner: true,
        eventName: "push",
        repository,
        changedPaths: ["scripts/e2e/docker-openai-seed.ts"],
        scopeEnv: { GITHUB_REF: ref },
      });
      expect(result.status, result.output).toBe(0);
      expect(result.outputs.run_docker_seed_e2e).toBe(String(expected));
      expect(result.outputs.docker_seed_lanes).toBe(expected ? "published-upgrade-survivor" : "");
    },
  );

  it.each([
    {
      eventName: "push" as const,
      changedPaths: ["src/cli/cron-cli/shared.ts"],
      qa: false,
      performance: false,
    },
    {
      eventName: "pull_request" as const,
      changedPaths: ["src/cli/cron-cli/shared.ts"],
      qa: false,
      performance: false,
    },
    {
      eventName: "push" as const,
      changedPaths: ["extensions/qa-lab/src/ci-smoke-plan.ts"],
      qa: true,
      performance: false,
    },
    {
      eventName: "pull_request" as const,
      changedPaths: ["extensions/telegram/src/index.ts"],
      qa: true,
      performance: false,
    },
    {
      eventName: "pull_request" as const,
      changedPaths: ["extensions/qa-lab/src/ci-smoke-plan.ts"],
      qa: true,
      performance: false,
    },
    {
      eventName: "workflow_dispatch" as const,
      releaseGate: true,
      changedPaths: ["extensions/qa-lab/src/ci-smoke-plan.ts"],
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
    // Keep manifest routing isolated; the selector suite checks the real checkout's edges.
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
    const manifest = runCiManifestFixture({
      bundledPlanner: true,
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
    expect(manifest.status, manifest.output).toBe(0);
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
    const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
      eventName: "pull_request",
      repository: "openclaw/openclaw",
      runAttempt: 1,
      preflightOutputs: manifest.outputs,
    };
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
    { file: "src/unrelated.test.ts", output: null, build: false },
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
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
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
      expect(manifest.status, manifest.output).toBe(0);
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
        eventName,
        repository: "openclaw/openclaw",
        runAttempt: 1,
        preflightOutputs: manifest.outputs,
        steps: {
          dist_build: { outputs: {}, outcome: "success" as const },
          built_artifact_checks: { outputs: {}, outcome: "success" as const },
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
    const blacksmith = runCiManifestFixture({
      bundledPlanner: true,
      eventName: "push",
      historicalCompatibility: false,
      runnerBackend: "blacksmith",
    });
    const github = runCiManifestFixture({
      bundledPlanner: true,
      eventName: "push",
      historicalCompatibility: false,
      runnerBackend: "github",
    });
    const hybrid = runCiManifestFixture({
      bundledPlanner: true,
      eventName: "push",
      historicalCompatibility: false,
      runnerBackend: "hybrid",
    });
    const hybridDispatch = runCiManifestFixture({
      bundledPlanner: true,
      eventName: "workflow_dispatch",
      historicalCompatibility: false,
      runnerBackend: "hybrid",
    });

    expect(blacksmith.status, blacksmith.output).toBe(0);
    expect(github.status, github.output).toBe(0);
    expect(hybrid.status, hybrid.output).toBe(0);
    expect(hybridDispatch.status, hybridDispatch.output).toBe(0);
    const expectedWindowsMatrix = Array.from({ length: 5 }, (_, index) =>
      expect.objectContaining({
        check_name: `checks-windows-node-test-${index + 1}`,
        targets: [`test/windows-part-${index + 1}.test.ts`],
        predicted_seconds: 400,
      }),
    );
    for (const [label, manifest] of [
      ["Blacksmith", blacksmith],
      ["GitHub", github],
      ["hybrid", hybrid],
      ["hybrid dispatch", hybridDispatch],
    ] as const) {
      expect(readJsonOutput(manifest.outputs, "checks_windows_matrix").include, label).toEqual(
        expectedWindowsMatrix,
      );
    }
    const frozen = runCiManifestFixture({ bundledPlanner: true, windowsPlanner: false });
    expect(frozen.status, frozen.output).toBe(0);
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
      github,
      hybrid,
      hybridDispatch,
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
        const manifest = runCiManifestFixture({
          bundledPlanner: true,
          eventName: "workflow_dispatch",
          historicalCompatibility: !partsSupported,
          macosNodeParts: partsSupported,
          runnerBackend: "github",
        });
        expect(manifest.status, manifest.output).toBe(0);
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
    },
  );

  describe("Android validation tiers", () => {
    function runAndroidTask(
      row: Record<string, unknown>,
      context: Parameters<typeof evaluateWorkflowExpression>[1],
      failTask = "",
    ) {
      const step: WorkflowStep = requiredWorkflowStep(
        readCiWorkflow().jobs.android.steps,
        "Run Android ${{ matrix.task }}",
      );
      const repositoryRoot = tempDirs.make("openclaw-android-tier-");
      const root = path.join(repositoryRoot, "apps/android");
      mkdirSync(root, { recursive: true });
      installCollectChecks(repositoryRoot);
      const callsPath = path.join(root, "gradle-calls.jsonl");
      const clockPath = path.join(root, "clock-reads.jsonl");
      const gradleJavaHome = path.join(root, "gradle jdk");
      const action = readAndroidToolchainAction();
      const setupStep: WorkflowStep = requiredWorkflowStep(
        readCiWorkflow().jobs.android.steps,
        "Setup Android toolchain",
      );
      const gradleJavaOutputs = {
        path: gradleJavaHome,
        version: "21.0.12+101.0.LTS",
      };
      const setupOutputs = Object.fromEntries(
        ["gradle-java-home", "gradle-java-version"].map((key) => [
          key,
          String(
            evaluateWorkflowExpression(action.outputs[key].value, {
              ...context,
              steps: { "gradle-java": { outputs: gradleJavaOutputs } },
            }),
          ),
        ]),
      );
      writeExecutable(path.join(root, "date"), [
        "#!/usr/bin/env node",
        'import fs from "node:fs";',
        'const previous = fs.existsSync(process.env.CLOCK_READS) ? fs.readFileSync(process.env.CLOCK_READS, "utf8").trim().split("\\n") : [];',
        "const instant = new Date(1700000000000 + previous.length * 1000).toISOString();",
        'fs.appendFileSync(process.env.CLOCK_READS, instant + "\\n");',
        "console.log(instant);",
      ]);
      writeExecutable(path.join(root, "gradlew"), [
        "#!/usr/bin/env node",
        'import { appendFileSync } from "node:fs"; appendFileSync(process.env.GRADLE_CALLS, JSON.stringify({ args: process.argv.slice(2), javaHome: process.env.JAVA_HOME }) + "\\n");',
        "if (process.argv.includes(process.env.FAIL_GRADLE_TASK)) process.exit(23);",
      ]);
      const result = runWorkflowShellScript(expectDefined(step.run, "Android commands"), {
        linuxWorkflow: true,
        cwd: root,
        env: {
          ...process.env,
          JAVA_HOME: path.join(root, "sdk jdk 17"),
          ...Object.fromEntries(
            Object.entries(step.env ?? {}).map(([key, value]) => [
              key,
              String(
                evaluateWorkflowExpression(value, {
                  ...context,
                  matrix: row,
                  steps: {
                    ...context.steps,
                    [expectDefined(setupStep.id, "Android toolchain step id")]: {
                      outputs: setupOutputs,
                    },
                  },
                }),
              ),
            ]),
          ),
          GITHUB_EVENT_NAME: context.eventName,
          OPENCLAW_ROBOLECTRIC_INIT: "robolectric.gradle",
          GRADLE_CALLS: callsPath,
          FAIL_GRADLE_TASK: failTask,
          CLOCK_READS: clockPath,
          PATH: `${root}${path.delimiter}${process.env.PATH}`,
        },
      });
      const invocations: Array<{ args: string[]; javaHome: string }> = existsSync(callsPath)
        ? readFileSync(callsPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [];
      const calls = invocations.map(({ args }) => args);
      expect(invocations.map(({ javaHome }) => javaHome)).toEqual(calls.map(() => gradleJavaHome));
      const clockReads = existsSync(clockPath)
        ? readFileSync(clockPath, "utf8").trim().split("\n")
        : [];
      return {
        ...result,
        calls,
        clockReads,
        tasks: calls.flat().filter((arg) => arg.startsWith(":")),
      };
    }

    it.each([
      {
        task: "test-third-party",
        lint: false,
        app_lint: "third-party",
        build_benchmark: false,
        calls: 2,
      },
      { task: "test-wear", lint: true, app_lint: "third-party", build_benchmark: false, calls: 3 },
      { task: "ktlint", lint: false, app_lint: "play", build_benchmark: false, calls: 2 },
      { task: "ktlint", lint: false, app_lint: "play", build_benchmark: true, calls: 3 },
    ])(
      "reuses one build instant across every command in $task with benchmark=$build_benchmark",
      ({ calls, ...row }) => {
        const result = runAndroidTask(row, {
          eventName: "pull_request",
          repository: "openclaw/openclaw",
          runAttempt: 1,
        });
        expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
        expect(result.calls).toHaveLength(calls);
        const metadata = result.calls.map((call) =>
          call.filter((arg) => arg.startsWith("-PopenclawBuildTimestamp=")),
        );
        expect(result.clockReads).toHaveLength(1);
        expect(metadata).toEqual(
          result.calls.map(() => [`-PopenclawBuildTimestamp=${result.clockReads[0]}`]),
        );
      },
    );

    it.each([
      { eventName: "pull_request", releaseGate: false, full: false, legacy: false },
      { eventName: "push", releaseGate: false, full: false, legacy: false },
      { eventName: "workflow_dispatch", releaseGate: true, full: false, legacy: false },
    ] as const)(
      "executes Android test/lint and retained full-tier commands for %j",
      ({ eventName, releaseGate, full, legacy }) => {
        const manifest = runCiManifestFixture({
          bundledPlanner: !legacy,
          eventName,
          releaseGate,
          historicalCompatibility: !releaseGate,
          changedPaths: ["apps/android/app/src/main/java/ai/openclaw/app/Example.kt"],
        });
        expect(manifest.status, manifest.output).toBe(0);
        const rows: Record<string, unknown>[] = readJsonOutput(
          manifest.outputs,
          "android_matrix",
        ).include;
        expect(rows.map(({ task }) => task)).toEqual(
          legacy
            ? ["test-play-compat", "test-third-party", "build-play-compat"]
            : [
                "test-play",
                "test-third-party",
                "test-wear",
                ...(full ? ["build-play", "build-wear"] : []),
                "ktlint",
              ],
        );
        const context = {
          eventName,
          releaseGate,
          repository: "openclaw/openclaw",
          runAttempt: 1,
          preflightOutputs: manifest.outputs,
        };
        const tasks = rows.flatMap((row) => {
          const result = runAndroidTask(row, context);
          expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
          for (const call of result.calls) {
            expect(call).toContain("--no-daemon");
            expect(call).toContain("--build-cache");
            const testCall = call.some((arg) => arg.endsWith("UnitTest"));
            expect(call.includes("--init-script")).toBe(testCall);
          }
          if (row.lint !== true && !row.app_lint) {
            expect(result.clockReads).toEqual([]);
            expect(
              result.calls.flat().filter((arg) => arg.startsWith("-PopenclawBuildTimestamp=")),
            ).toEqual([]);
          }
          if (row.task === "build-play") {
            expect(result.calls.map((call) => call.filter((arg) => arg.startsWith(":")))).toEqual([
              [":app:assemblePlayDebug", ":app:lintPlayDebug"],
              [":app:assembleThirdPartyDebug", ":app:lintThirdPartyDebug"],
              [":benchmark:assembleDebug", ":wear-shared:assembleDebug", ":wear-shared:lintDebug"],
            ]);
          }
          return result.tasks;
        });
        expect(tasks.toSorted()).toEqual(
          (legacy
            ? [
                ":app:testPlayDebugUnitTest",
                ":app:testThirdPartyDebugUnitTest",
                ":app:assemblePlayDebug",
              ]
            : [
                ":app:testPlayDebugUnitTest",
                ":wear-shared:testDebugUnitTest",
                ":app:testThirdPartyDebugUnitTest",
                ":wear:testDebugUnitTest",
                ":app:lintPlayDebug",
                ":app:lintThirdPartyDebug",
                ":wear-shared:lintDebug",
                ":wear:lintDebug",
                ":app:ktlintCheck",
                ":benchmark:ktlintCheck",
                ":wear:ktlintCheck",
                ":wear-shared:ktlintCheck",
                ...(full
                  ? [
                      ":app:assemblePlayDebug",
                      ":app:assembleThirdPartyDebug",
                      ":benchmark:assembleDebug",
                      ":wear-shared:assembleDebug",
                      ":wear:assembleDebug",
                    ]
                  : []),
              ]
          ).toSorted(),
        );
        expect(new Set(tasks).size, "no duplicate lint or build invocations").toBe(tasks.length);
        for (const result of ["failure", "cancelled", "skipped"]) {
          expect(
            runCiGateFixture(renderCiGateEnvironment(context, { android: result })).status,
          ).toBe(1);
        }
      },
    );

    it.each([
      { paths: ["apps/android/app/src/main/Example.kt"], phone: true, wear: false },
      { paths: ["apps/android/wear/src/test/ExampleTest.kt"], phone: false, wear: true },
      {
        paths: [
          "apps/android/app/src/main/Example.kt",
          "apps/android/wear/src/test/ExampleTest.kt",
        ],
        phone: true,
        wear: true,
      },
      { paths: ["apps/android/wear/src/main/res/values/strings.xml"], phone: true, wear: true },
      { paths: ["apps/android/wear-shared/src/main/Example.kt"], phone: true, wear: true },
      { paths: ["apps/android/build.gradle.kts"], phone: true, wear: true },
      { paths: ["apps/android/app/src/main/Missing.kt"], phone: true, wear: true, missing: true },
      { paths: ["apps/android/app/src/main/Example.kt"], phone: true, wear: true, scheduled: true },
    ])(
      "preserves Android owners for $paths",
      ({ paths, phone, wear, missing = false, scheduled = false }) => {
        const eventName = scheduled ? "schedule" : "pull_request";
        const manifest = runCiManifestFixture({
          bundledPlanner: true,
          androidCiCapabilities: true,
          eventName,
          changedPaths: paths,
          targetFiles: missing ? [] : paths,
          scopeEnv: { OPENCLAW_CI_RUN_ANDROID: "true" },
        });
        expect(manifest.status, manifest.output).toBe(0);
        const rows = readJsonOutput(manifest.outputs, "android_matrix").include;
        const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
          eventName,
          repository: "openclaw/openclaw",
          runAttempt: 1,
          preflightOutputs: manifest.outputs,
        };
        const tasks = rows.flatMap((row: Record<string, unknown>) => {
          const result = runAndroidTask(row, context);
          expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
          return result.tasks;
        });
        expect(tasks.includes(":app:testPlayDebugUnitTest")).toBe(phone);
        expect(tasks.includes(":app:testThirdPartyDebugUnitTest")).toBe(phone);
        expect(tasks.includes(":wear:testDebugUnitTest")).toBe(wear);
        expect(tasks.filter((task: string) => task === ":app:lintThirdPartyDebug")).toHaveLength(1);
        expect(tasks.filter((task: string) => task === ":app:lintPlayDebug")).toHaveLength(1);
        expect(
          runAndroidTask(
            rows[0],
            context,
            phone ? ":app:testPlayDebugUnitTest" : ":wear:testDebugUnitTest",
          ).status,
        ).not.toBe(0);
        if (phone && !wear) {
          const lintOwner = rows.find(
            (row: Record<string, unknown>) => row.app_lint === "third-party",
          );
          expect(runAndroidTask(lintOwner, context, ":app:lintThirdPartyDebug").status).not.toBe(0);
        }
      },
    );

    it.each([
      { paths: ["apps/android/benchmark/src/main/Example.kt"], build: true },
      { paths: ["apps/android/build.gradle.kts"], build: true },
      { paths: ["apps/android/app/build.gradle.kts"], build: true },
      { paths: ["apps/android/settings.gradle.kts"], build: true },
      { paths: ["apps/android/gradle.properties"], build: true },
      { paths: ["apps/android/gradle/libs.versions.toml"], build: true },
      { paths: ["apps/android/gradle/wrapper/gradle-wrapper.properties"], build: true },
      { paths: ["apps/android/gradlew"], build: true },
      { paths: ["apps/android/Config/Version.properties"], build: true },
      { paths: ["apps/android/app/src/main/java/ai/openclaw/app/Example.kt"], build: false },
      { paths: ["apps/android/wear/src/main/Example.kt"], build: false },
      { paths: ["docs/ci.md"], build: false },
      { paths: [], build: true },
      { paths: [""], build: true },
      { paths: null, build: true },
      { paths: undefined, build: true },
      { paths: undefined, json: "{", build: true },
      { paths: undefined, json: "[42]", build: true },
    ])("retains benchmark assembly for changed or unknown inputs: %j", ({ paths, json, build }) => {
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        eventName: "pull_request",
        runNode: false,
        changedPaths: paths,
        ...(json ? { scopeEnv: { OPENCLAW_CI_CHANGED_PATHS_JSON: json } } : {}),
      });
      expect(manifest.status, manifest.output).toBe(0);
      const rows: Record<string, unknown>[] = readJsonOutput(
        manifest.outputs,
        "android_matrix",
      ).include;
      expect(rows).toHaveLength(4);
      const result = runAndroidTask(
        expectDefined(
          rows.find(({ task }) => task === "ktlint"),
          "Kotlin lint row",
        ),
        {
          eventName: "pull_request",
          repository: "openclaw/openclaw",
          runAttempt: 1,
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.tasks.includes(":benchmark:assembleDebug")).toBe(build);
    });

    it.each([
      { task: "test-play", failTask: ":app:testPlayDebugUnitTest", calls: 1 },
      { task: "test-third-party", failTask: ":app:testThirdPartyDebugUnitTest", calls: 1 },
      {
        task: "test-third-party",
        app_lint: "third-party",
        failTask: ":app:lintThirdPartyDebug",
        calls: 2,
      },
      {
        task: "test-wear",
        lint: true,
        app_lint: "third-party",
        failTask: ":wear:testDebugUnitTest",
        calls: 3,
      },
      {
        task: "test-wear",
        lint: true,
        app_lint: "third-party",
        failTask: ":wear:lintDebug",
        calls: 3,
      },
      {
        task: "test-wear",
        lint: true,
        app_lint: "third-party",
        failTask: ":app:lintThirdPartyDebug",
        calls: 3,
      },
      {
        task: "ktlint",
        app_lint: "play",
        build_benchmark: true,
        failTask: ":benchmark:assembleDebug",
        calls: 3,
      },
      {
        task: "ktlint",
        app_lint: "play",
        build_benchmark: true,
        failTask: ":app:lintPlayDebug",
        calls: 3,
      },
    ])("propagates $task failure from $failTask", ({ failTask, calls, ...row }) => {
      const result = runAndroidTask(
        row,
        { eventName: "pull_request", repository: "openclaw/openclaw", runAttempt: 1 },
        failTask,
      );
      expect(result.status).toBe(1);
      expect(result.calls).toHaveLength(calls);
      expect(result.calls.flat()).toContain(failTask);
      expect(result.calls.every((args) => args.includes("--continue"))).toBe(true);
    });
  });

  describe("CI workflow admission", () => {
    type EventContext = Parameters<typeof evaluateWorkflowExpression>[1];
    type AdmissionRun = {
      context: EventContext;
      group: string;
      state: "pending" | "running" | "cancelling" | "cancelled" | "completed" | "skipped";
      eligibleJobs?: string[];
    };
    const guardedJobs = ["preflight", "security-fast", "ci-gate"];
    const event = (runId: number, overrides: Partial<EventContext> = {}): EventContext => ({
      eventName: "pull_request",
      action: "ready_for_review",
      draft: false,
      pullRequestNumber: 7,
      headSha: "a".repeat(40),
      sha: "b".repeat(40),
      ref: "refs/pull/7/merge",
      repository: "openclaw/openclaw",
      workflow: "CI",
      runAttempt: 1,
      runId,
      runNumber: runId,
      ...overrides,
    });

    function admissionDriver() {
      const workflow = readCiWorkflow();
      const runs: AdmissionRun[] = [];
      const active = (run: AdmissionRun) => run.state === "running" || run.state === "cancelling";
      return {
        admit(context: EventContext): AdmissionRun {
          if (context.eventName === "pull_request") {
            expect(workflow.on.pull_request.types).toContain(context.action);
          }
          const group: string = evaluateWorkflowExpression(workflow.concurrency.group, context);
          const cancel = evaluateWorkflowExpression(
            workflow.concurrency["cancel-in-progress"],
            context,
          );
          // GitHub replaces pending work even without active cancellation:
          // https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency
          for (const previous of runs.filter(
            (run) => run.group.toLowerCase() === group.toLowerCase(),
          )) {
            if (previous.state === "pending") {
              previous.state = "cancelled";
            }
            if (active(previous) && cancel) {
              previous.state = "cancelling";
            }
          }
          const run: AdmissionRun = { context, group, state: "pending" };
          runs.push(run);
          return run;
        },
        start(run: AdmissionRun) {
          if (
            run.state !== "pending" ||
            runs.some((other) => other.group === run.group && active(other))
          ) {
            return;
          }
          // Admission precedes job conditions. This probes eligibility, not the job DAG.
          run.eligibleJobs = guardedJobs.filter((job) => {
            const condition: string = workflow.jobs[job].if;
            return evaluateWorkflowExpression(
              condition.startsWith("${{") ? condition : `\${{ ${condition} }}`,
              run.context,
            );
          });
          run.state = run.eligibleJobs.length ? "running" : "skipped";
        },
        finish(run: AdmissionRun) {
          expect(active(run)).toBe(true);
          run.state = run.state === "cancelling" ? "cancelled" : "completed";
        },
        cancel(run: AdmissionRun) {
          run.state = "cancelled";
        },
      };
    }

    // Synthetic admission orders, not recovered webhook payloads.
    it.each([
      { action: "opened", state: "pending" },
      { action: "reopened", state: "pending" },
      { action: "synchronize", state: "running" },
    ])("preserves $state ready CI after a delayed draft $action", ({ action, state }) => {
      const scheduler = admissionDriver();
      const predecessor = scheduler.admit(event(1, { action: "opened" }));
      scheduler.start(predecessor);
      const ready = scheduler.admit(event(2));
      if (state === "running") {
        scheduler.finish(predecessor);
        scheduler.start(ready);
      }
      expect(ready.state).toBe(state);
      const lateDraft = scheduler.admit(event(3, { action, draft: true }));
      expect(ready.state, "late draft displaced runnable ready CI").toBe(state);
      scheduler.start(lateDraft);
      expect(lateDraft.state).toBe("skipped");
      expect(lateDraft.eligibleJobs).toEqual([]);
      const anotherDraft = scheduler.admit(event(4, { action, draft: true }));
      expect(anotherDraft.group).not.toBe(lateDraft.group);
      expect(lateDraft.group).not.toBe(ready.group);
      if (state === "pending") {
        expect(ready.eligibleJobs).toBeUndefined();
        scheduler.start(ready);
        expect(ready.state).toBe("pending");
        scheduler.finish(predecessor);
        scheduler.start(ready);
      }
      expect(ready.state).toBe("running");
      expect(ready.eligibleJobs).toEqual(guardedJobs);
    });

    it("admits ready CI after the forward draft-to-ready sequence", () => {
      const scheduler = admissionDriver();
      const draft = scheduler.admit(event(1, { action: "opened", draft: true }));
      scheduler.start(draft);
      expect(draft.eligibleJobs).toEqual([]);
      expect(draft.state).toBe("skipped");
      const ready = scheduler.admit(event(2));
      scheduler.start(ready);
      expect(ready.group).toBe("CI-v7-7");
      expect(ready.eligibleJobs).toEqual(guardedJobs);
    });

    it.each(["pending", "running"])(
      "converted_to_draft cancels %s CI and skips its jobs",
      (state) => {
        const scheduler = admissionDriver();
        const previous = scheduler.admit(event(1));
        scheduler.start(previous);
        const ready = state === "pending" ? scheduler.admit(event(2)) : previous;
        const converted = scheduler.admit(event(3, { action: "converted_to_draft", draft: true }));
        expect(converted.group).toBe("CI-v7-7");
        expect(ready.state).toBe(state === "pending" ? "cancelled" : "cancelling");
        expect(previous.state).toBe("cancelling");
        scheduler.finish(previous);
        scheduler.start(converted);
        expect(converted.state).toBe("skipped");
        expect(converted.eligibleJobs).toEqual([]);
      },
    );

    it.each(["pending", "running"])(
      "a newer non-draft head supersedes %s CI only for its PR",
      (state) => {
        const scheduler = admissionDriver();
        const otherPr = scheduler.admit(
          event(1, { pullRequestNumber: 8, ref: "refs/pull/8/merge" }),
        );
        scheduler.start(otherPr);
        const old = scheduler.admit(event(2));
        if (state === "running") {
          scheduler.start(old);
        }
        const next = scheduler.admit(
          event(3, {
            action: "synchronize",
            headSha: "c".repeat(40),
            sha: "d".repeat(40),
          }),
        );
        expect(next.group).toBe(old.group);
        expect(old.state).toBe(state === "pending" ? "cancelled" : "cancelling");
        expect(otherPr.state).toBe("running");
        if (state === "running") {
          scheduler.finish(old);
        }
        scheduler.start(next);
        expect(next.eligibleJobs).toEqual(guardedJobs);
      },
    );

    it("isolates manual dispatches on the same target from each other and PR CI", () => {
      const scheduler = admissionDriver();
      const ready = scheduler.admit(event(1));
      scheduler.start(ready);
      const manual = [2, 3].map((runId) =>
        scheduler.admit(
          event(runId, {
            eventName: "workflow_dispatch",
            targetRef: "a".repeat(40),
          }),
        ),
      );
      for (const run of manual) {
        scheduler.start(run);
        expect(run.state).toBe("running");
        expect(run.eligibleJobs).toEqual(guardedJobs);
      }
      expect(manual.map((run) => run.group)).toEqual(["CI-manual-v1-2", "CI-manual-v1-3"]);
      expect(ready.state).toBe("running");
    });

    it.each(["pending", "running"])(
      "passive drafts do not resurrect explicitly cancelled %s CI",
      (state) => {
        const scheduler = admissionDriver();
        const ready = scheduler.admit(event(1));
        if (state === "running") {
          scheduler.start(ready);
        }
        scheduler.cancel(ready);
        const draft = scheduler.admit(event(2, { action: "synchronize", draft: true }));
        scheduler.start(draft);
        scheduler.start(ready);
        expect(ready.state).toBe("cancelled");
        expect(draft.state).toBe("skipped");
        expect(draft.eligibleJobs).toEqual([]);
        expect(
          evaluateWorkflowExpression(readCiWorkflow().jobs["ci-gate"].if, {
            ...ready.context,
            cancelled: ready.state === "cancelled",
          }),
        ).toBe(false);
      },
    );

    it("pipelines opted-in canonical main across two non-canceling slots with coalesced pending work", () => {
      const workflow = readCiWorkflow();
      const scheduler = admissionDriver();
      const push = (runId: number) =>
        event(runId, {
          ciOnPush: "true",
          eventName: "push",
          ref: "refs/heads/main",
          sha: runId.toString(16).padStart(40, "0"),
        });
      for (let digit = 0; digit < 10; digit++) {
        expect(evaluateWorkflowExpression(workflow.concurrency.group, push(100 + digit))).toBe(
          `CI-v8-refs/heads/main-${digit % 2 === 0 ? "a" : "b"}`,
        );
        expect(
          evaluateWorkflowExpression(workflow.concurrency["cancel-in-progress"], push(100 + digit)),
        ).toBe(false);
      }
      const active = [20, 21].map((id) => scheduler.admit(push(id)));
      active.forEach((run) => scheduler.start(run));
      const pending = [22, 23].map((id) => scheduler.admit(push(id)));
      const newest = [24, 25].map((id) => scheduler.admit(push(id)));
      expect(active.map((run) => run.state)).toEqual(["running", "running"]);
      expect(pending.map((run) => run.state)).toEqual(["cancelled", "cancelled"]);
      for (const run of newest) {
        scheduler.start(run);
        expect(run.state).toBe("pending");
        expect(run.eligibleJobs).toBeUndefined();
      }
      scheduler.finish(active[0]!);
      newest.forEach((run) => scheduler.start(run));
      expect(newest.map((run) => run.state)).toEqual(["running", "pending"]);
      scheduler.finish(active[1]!);
      scheduler.start(newest[1]!);
      expect(newest.map((run) => run.state)).toEqual(["running", "running"]);
      expect(workflow.jobs["runner-admission"]).toBeUndefined();
      expect(workflow.jobs.preflight.needs).toBeUndefined();
      expect(workflow.jobs["security-fast"].needs).toEqual(["preflight"]);
    });

    it.each([
      ["openclaw/openclaw", "refs/heads/topic", "CI-v7-refs/heads/topic"],
      ["contributor/fork", "refs/heads/main", `CI-v7-refs/heads/main-${"b".repeat(40)}`],
      ["contributor/fork", "refs/heads/topic", `CI-v7-refs/heads/topic-${"b".repeat(40)}`],
    ])("preserves push grouping for %s on %s", (repository, ref, group) => {
      const workflow = readCiWorkflow();
      const context = event(1, { eventName: "push", repository, ref });
      expect(evaluateWorkflowExpression(workflow.concurrency.group, context)).toBe(group);
      expect(evaluateWorkflowExpression(workflow.concurrency["cancel-in-progress"], context)).toBe(
        false,
      );
    });
  });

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
      const dedicated = ["plugin", "channel"].flatMap((family) => {
        expect(manifest.outputs[`run_${family}_contracts_shards`]).toBe("false");
        const rows = readJsonOutput(manifest.outputs, `${family}_contracts_matrix`).include;
        expect(rows).toHaveLength(0);
        return rows.flatMap((row: { groups: unknown[] }) => row.groups);
      });
      expect(dedicated).toHaveLength(0);
      const coverage = expectDefined(
        manifest.output.split("\n").find((line) => line.startsWith("dedicated-coverage:")),
        "precise planner coverage input",
      );
      expect(JSON.parse(coverage.slice("dedicated-coverage:".length))).toEqual({
        compactNodeJobCap: 130,
        includeReleaseOnlyToolingShards: false,
        includeReleaseOnlyRuntimeTests: false,
        includePrExemptRuntimeTests: false,
        releaseFastLane: false,
        runnerBackend: runnerProfile,
        dedicatedContractShards: dedicated,
        dedicatedCoreTypeChecks: true,
        dedicatedBuildArtifacts: false,
        dedicatedNativeChecks: { ...nativeChecks, macos: false, ios: false },
        dedicatedUiTests: uiE2e,
        dedicatedUiE2e: uiE2e,
        selectedTestTargets: selectedTestTargets.filter(
          (file) => !CI_MANIFEST_FIXTURE_TARGETS.real.includes(file),
        ),
        dedicatedMaxLinesRatchet: true,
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
        eventName: "pull_request",
        repository: "openclaw/openclaw",
        runAttempt: 1,
        runnerProfile,
        preflightOutputs: manifest.outputs,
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
          evaluateWorkflowCondition(readCiWorkflow().jobs[job].if, {
            eventName: "pull_request",
            repository: "openclaw/openclaw",
            runAttempt: 1,
            preflightOutputs: manifest.outputs,
          }),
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

  it.each([
    ["push", "blacksmith", false],
    ["workflow_dispatch", "github", true],
  ] as const)(
    "shares contract setup while retaining process envelopes (%s, %s, frozen=%s)",
    (eventName, runnerProfile, frozenTarget) => {
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        changedPaths: ["package.json"],
        eventName,
        runnerProfile,
        scopeEnv: {
          OPENCLAW_CI_WORKFLOW_REVISION: (frozenTarget ? "b" : "a").repeat(40),
        },
      });
      expect(manifest.status, manifest.output).toBe(0);
      for (const family of ["plugin", "channel"] as const) {
        const outputName = `${family}_contracts_matrix`;
        const rows = readJsonOutput(manifest.outputs, outputName).include;
        const expected = ["a", "b"].map((suffix) => ({
          checkName: `${family}-contracts-${suffix}`,
          includePatterns: [
            `${family === "plugin" ? "src/plugins" : "src/channels/plugins"}/contracts/fixture-${suffix}.test.ts`,
          ],
          runtime: "node",
          task: `contracts-${family}s`,
        }));
        expect(rows).toHaveLength(frozenTarget ? 2 : 1);
        expect(rows.flatMap((row: { groups: unknown[] }) => row.groups)).toEqual(expected);
        expect(rows.map((row: { checkName: string }) => row.checkName)).toEqual(
          frozenTarget
            ? expected.map((shard) => shard.checkName)
            : [`checks-fast-contracts-${family}s`],
        );
      }
    },
  );

  it("resolves event-aware check and Node profiles independently of the author", () => {
    const scenarios: {
      expected: string;
      expectedNode?: string;
      name: string;
      options: Parameters<typeof runRunnerProfileFixture>[0];
    }[] = [
      {
        expected: "github",
        name: "current manual dispatch ignores configured Blacksmith",
        options: {
          configuredProfile: "blacksmith",
          eventName: "workflow_dispatch" as const,
          targetSupportsContract: true,
        },
      },
      {
        expected: "blacksmith",
        name: "canonical trusted push keeps the default",
        options: {
          eventName: "push" as const,
          targetSupportsContract: true,
        },
      },
      {
        expected: "github",
        name: "canonical trusted push keeps configured GitHub",
        options: {
          configuredProfile: "github",
          eventName: "push" as const,
          targetSupportsContract: true,
        },
      },
      {
        expected: "hybrid",
        name: "canonical trusted hybrid retry keeps the hybrid workload shape",
        options: {
          authorAssociation: "CONTRIBUTOR",
          configuredProfile: "hybrid",
          eventName: "pull_request" as const,
          runAttempt: 2,
          targetSupportsContract: true,
        },
      },
      {
        expected: "github",
        name: "untrusted fork first attempt keeps hosted Node shards with configured hybrid",
        options: {
          authorAssociation: "NONE",
          configuredProfile: "hybrid",
          eventName: "pull_request" as const,
          headRepository: "contributor/openclaw",
          targetSupportsContract: true,
        },
      },
      {
        expected: "github",
        name: "untrusted fork first attempt keeps hosted Node shards without repository variables",
        options: {
          authorAssociation: "FIRST_TIME_CONTRIBUTOR",
          eventName: "pull_request" as const,
          headRepository: "contributor/openclaw",
          targetSupportsContract: true,
        },
      },
      {
        expected: "github",
        name: "trusted fork first attempt keeps hosted Node shards without repository variables",
        options: {
          authorAssociation: "CONTRIBUTOR",
          eventName: "pull_request" as const,
          headRepository: "contributor/openclaw",
          targetSupportsContract: true,
        },
      },
      {
        expected: "github",
        name: "trusted fork first attempt keeps hosted Node shards with configured hybrid",
        options: {
          authorAssociation: "CONTRIBUTOR",
          configuredProfile: "hybrid",
          eventName: "pull_request" as const,
          headRepository: "contributor/openclaw",
          targetSupportsContract: true,
        },
      },
      {
        expected: "github",
        name: "trusted fork retry plans for its hosted runners",
        options: {
          authorAssociation: "CONTRIBUTOR",
          eventName: "pull_request" as const,
          headRepository: "contributor/openclaw",
          runAttempt: 2,
          targetSupportsContract: true,
        },
      },
      {
        expected: "github",
        name: "frozen fork without the marker still uses hosted runners",
        options: {
          eventName: "pull_request" as const,
          headRepository: "contributor/openclaw",
          targetSupportsContract: false,
        },
      },
      {
        expected: "blacksmith",
        name: "untrusted same-repository pull request keeps the configured profile",
        options: {
          authorAssociation: "NONE",
          configuredProfile: "blacksmith",
          eventName: "pull_request" as const,
          targetSupportsContract: true,
        },
      },
      {
        expected: "github",
        name: "noncanonical repository is hosted",
        options: {
          configuredProfile: "blacksmith",
          eventName: "push" as const,
          repository: "fork/openclaw",
          targetSupportsContract: true,
        },
      },
      {
        expected: "blacksmith",
        name: "frozen target without the marker keeps legacy dispatch behavior",
        options: {
          configuredProfile: "blacksmith",
          eventName: "workflow_dispatch" as const,
          targetSupportsContract: false,
        },
      },
      {
        expected: "github",
        name: "frozen target with the marker uses event-aware dispatch behavior",
        options: {
          configuredProfile: "blacksmith",
          eventName: "workflow_dispatch" as const,
          targetSupportsContract: true,
        },
      },
      ...[
        { name: "trusted canonical PR", expected: "hybrid", expectedNode: "runson" },
        { name: "PR retry", expected: "hybrid", expectedNode: "hybrid", runAttempt: 2 },
        // Forks keep hosted runners; RunsOn stays same-repository.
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

    const dispatchManifest = runCiManifestFixture({
      bundledPlanner: true,
      eventName: "workflow_dispatch",
      historicalCompatibility: false,
      runnerBackend: "blacksmith",
      runnerProfile: "github",
      scopeEnv: { OPENCLAW_CI_RUN_UI_TESTS: "true" },
    });
    expect(dispatchManifest.status, dispatchManifest.output).toBe(0);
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
        // Bash 3.2 does not honor errexit for the final false term in this [[ ... && ... ]].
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
            author: "pr-author",
            state: scenario.prState ?? "open",
            head: scenario.prHead ?? sha,
            repository: scenario.prRepository ?? "openclaw/openclaw",
            branch: scenario.prBranch ?? "qualification-branch",
            base: scenario.prBase ?? "main",
            baseRepository: scenario.baseRepository ?? "openclaw/openclaw",
          }),
        },
      });
      expect(result.status === 0, `${scenario.name}: ${result.stderr}`).toBe(scenario.admitted);
      const outputs = readWorkflowOutputs(output);
      expect(outputs, scenario.name).toEqual(
        scenario.admitted
          ? {
              eligible: "true",
              source_author: scenario.releaseGate === false ? "maintainer" : "pr-author",
            }
          : {},
      );
      if (scenario.admitted) {
        const profile = requiredWorkflowStep(
          readCiWorkflow().jobs.preflight.steps,
          "Resolve logical runner profile",
        );
        expect(
          evaluateWorkflowExpression(expectDefined(profile.env, "profile env").SOURCE_AUTHOR, {
            eventName: "workflow_dispatch",
            repository: "openclaw/openclaw",
            runAttempt: 1,
            actor: "maintainer",
            steps: { qualification_dispatch: { outputs } },
          }),
        ).toBe(outputs.source_author);
      }
    }
  });

  it.each([
    { event: "pull_request", docsOnly: "true", root: "true", expected: "false" },
    { event: "pull_request", docsOnly: "true", root: "", expected: "true" },
    { event: "pull_request", docsOnly: "false", root: "true", expected: "true" },
    { event: "schedule", docsOnly: "true", root: "true", expected: "true" },
    { event: "workflow_dispatch", docsOnly: "true", root: "true", expected: "true" },
  ] as const)(
    "keeps docs content conservative for $event/$docsOnly/$root",
    ({ event, docsOnly, root, expected }) => {
      const result = runCiManifestFixture({
        bundledPlanner: true,
        changedPaths: docsOnly === "false" ? ["VISION.md", "src/focused.ts"] : ["VISION.md"],
        eventName: event,
        scopeEnv: {
          OPENCLAW_CI_DOCS_ONLY: docsOnly,
          OPENCLAW_CI_DOCS_CHANGED: "true",
          OPENCLAW_CI_DOCS_ROOT_PROSE_ONLY: root,
        },
      });
      expect(result.status, result.output).toBe(0);
      expect(result.outputs).toMatchObject({
        run_docs_content: expected,
        run_check_docs: "true",
        run_format_check: "true",
      });
    },
  );

  it.each([
    ...[
      { author: "vincentkoc", starter: "vincentkoc", admitted: true },
      { author: "jalehman", starter: "davemorin", admitted: true },
      { author: "other-maintainer", starter: "vincentkoc", admitted: false },
      { author: "vincentkoc", starter: "other-maintainer", admitted: false },
      { author: "vincentkoc", starter: "vincentkoc", runAttempt: 2, admitted: false },
    ].map((scenario) =>
      Object.assign(scenario, {
        eventName: "workflow_dispatch" as const,
        configuredProfile: "hybrid",
        requestedProfile: "boat" as const,
        ciShape: "main" as const,
        qualificationDispatch: true,
      }),
    ),
    ...["davemorin", "jalehman", "joshavant", "steipete"].flatMap((owner) => [
      { author: owner, starter: "vincentkoc", admitted: true },
      { author: "vincentkoc", starter: owner, admitted: true },
    ]),
    { author: "vincentkoc", starter: "vincentkoc", admitted: true },
    { author: "steipete", starter: "joshavant", admitted: true },
    { author: "github-actions[bot]", starter: "vincentkoc", admitted: false },
    { author: "vincentkoc", starter: "github-actions[bot]", admitted: false },
    { author: "vincent", starter: "vincentkoc", admitted: false },
    { author: "", starter: "steipete", eventName: "schedule" as const, admitted: false },
    { author: "contributor", starter: "vincentkoc", admitted: false },
    { author: "vincentkoc", starter: "contributor", admitted: false },
    { author: "vincentkoc", starter: "vincentkoc", runAttempt: 2, admitted: false },
    {
      author: "vincentkoc",
      starter: "vincentkoc",
      headRepository: "fork/openclaw",
      admitted: false,
    },
    { author: "", starter: "vincentkoc", eventName: "workflow_dispatch" as const, admitted: false },
  ])("admits the Boat backend only for the trusted author and starter: %j", (scenario) => {
    const result = runRunnerProfileFixture({
      configuredProfile: "boat",
      eventName: "pull_request",
      targetSupportsContract: true,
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
    if (scenario.admitted && !fullBoat) {
      expect(result.outputs.boat_node_job_limit).toBe("0");
    }
  });

  it("routes retained Boat plans and retries without pilot exceptions", () => {
    const admitted = runRunnerProfileFixture({
      configuredProfile: "boat",
      eventName: "pull_request",
      targetSupportsContract: true,
    });
    const workflow = readCiWorkflow();
    const context = {
      eventName: "pull_request" as const,
      repository: "openclaw/openclaw",
      headRepository: "openclaw/openclaw",
      runnerBackend: "boat" as const,
      runAttempt: 1,
      runnerEnvironment: "self-hosted" as const,
      // Already-emitted plans and explicit qualifications keep the full Boat route.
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
      ["dependencies", ["linux-hosted", "macos"]],
      ["warm", ["linux-hosted"]],
    ] as const) {
      expect(
        evaluateWorkflowExpression(warmer.jobs[job].strategy.matrix.platform, context),
      ).toEqual(expected);
    }
  });

  it.each(["push", "workflow_dispatch"] as const)(
    "preserves appended worker capacity in the final Boat %s manifest",
    (eventName) => {
      const result = runCiManifestFixture({
        bundledPlanner: true,
        historicalCompatibility: false,
        eventName,
        releaseGate: eventName === "workflow_dispatch",
        runnerBackend: "hybrid",
        nodeRunnerBackend: "hybrid",
        changedPlannerSource: `export { createNodeWorkerE2eTestShards } from ${JSON.stringify(pathToFileURL(path.resolve("scripts/lib/ci-changed-node-test-plan.mts")).href)};`,
        targetFiles: [...NODE_WORKER_E2E_TEST_FILES],
        scopeEnv: {
          OPENCLAW_CI_EFFECTIVE_RUNNER_BACKEND: "boat",
          OPENCLAW_CI_QUALIFICATION: String(eventName === "workflow_dispatch"),
          ...(eventName === "workflow_dispatch" ? { OPENCLAW_CI_SHAPE: "main" } : {}),
        },
      });
      expect(result.status, result.output).toBe(0);
      const rows = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include;
      const workers = rows.filter((row: { check_name: string }) =>
        row.check_name.startsWith("checks-node-worker-e2e-"),
      );
      expect(workers).toHaveLength(2);
      expect(workers.flatMap((row: { targets: string[] }) => row.targets).toSorted()).toEqual(
        [...NODE_WORKER_E2E_TEST_FILES].toSorted(),
      );
      const job = readCiWorkflow().jobs["checks-node-core-test-nondist-shard"];
      const resources = requiredWorkflowStep(job.steps, "Configure Node test resources");
      for (const matrix of workers) {
        expect(matrix).toMatchObject({ runner: "boat", cpu_budget: 2, plan_concurrency: 1 });
        expect(
          evaluateWorkflowExpression(resources.env.OPENCLAW_NODE_TEST_CPU_BUDGET, {
            eventName,
            repository: "openclaw/openclaw",
            runAttempt: 2,
            runnerBackend: "boat",
            preflightOutputs: { effective_runner_backend: "boat" },
            matrix,
          }),
        ).toBe("");
      }
    },
  );

  it("preserves selected board-store memory through the packed Boat manifest", () => {
    const selected = expectDefined(
      createSelectedNodeTestShardBundles(["src/gateway/board-store.test.ts"], {
        runnerBackend: "hybrid",
      }),
      "selected board-store plan",
    );
    const result = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: false,
      eventName: "push",
      runnerBackend: "hybrid",
      nodeRunnerBackend: "hybrid",
      nodeTestShards: selected,
      scopeEnv: { OPENCLAW_CI_EFFECTIVE_RUNNER_BACKEND: "boat" },
    });
    expect(result.status, result.output).toBe(0);
    const rows = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      runner: "boat-xlarge",
      runner_label: "boat-xlarge",
      cpu_budget: 4,
    });
    expect(decodeNodeTestGroups(rows[0].groups_gzip_base64)).toMatchObject([
      { minTotalMemoryBytes: 28 * 1024 ** 3 },
    ]);
  });

  it("preserves prepared compiler capacity through the packed Boat manifest", () => {
    const targets = [
      "test/scripts/run-vitest-bounded.test.ts",
      "test/scripts/run-vitest-state-cleanup.test.ts",
      "test/scripts/vitest-worker-artifacts.test.ts",
      "test/scripts/test-projects-empty-native.test.ts",
    ];
    const selected = expectDefined(
      createSelectedNodeTestShardBundles(targets, { runnerBackend: "hybrid" }),
      "selected compiler plan",
    );
    const result = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: false,
      eventName: "push",
      runnerBackend: "hybrid",
      nodeRunnerBackend: "hybrid",
      nodeTestShards: selected,
      scopeEnv: { OPENCLAW_CI_EFFECTIVE_RUNNER_BACKEND: "boat" },
    });
    expect(result.status, result.output).toBe(0);
    const rows = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include;
    expect(rows).toHaveLength(selected.length);
    for (const row of rows) {
      expect(row).toMatchObject({
        runner: "boat-large",
        runner_label: "boat-large",
        cpu_budget: 2,
      });
    }
    expect(
      rows.flatMap((row: { groups_gzip_base64: string }) =>
        decodeNodeTestGroups(row.groups_gzip_base64),
      ),
    ).toMatchObject(
      selected.flatMap((shard) => shard.groups.map(({ includePatterns }) => ({ includePatterns }))),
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
    const result = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: false,
      eventName: "push",
      runnerBackend: "hybrid",
      nodeRunnerBackend: "hybrid",
      nodeTestShards: routed,
      scopeEnv: { OPENCLAW_CI_EFFECTIVE_RUNNER_BACKEND: "boat" },
    });
    expect(result.status, result.output).toBe(0);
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
      eventName: "pull_request" as const,
      repository: "openclaw/openclaw",
      headRepository: "openclaw/openclaw",
      runnerBackend: "boat" as const,
      preflightResult: "failure",
      runAttempt: 1,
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

  it.each([2, 4, 8])(
    "applies the %s CPU budget through self-hosted worker scheduling",
    (budget) => {
      const step = requiredWorkflowStep(
        readCiWorkflow().jobs["checks-node-core-test-nondist-shard"].steps,
        "Configure Node test resources",
      );
      const root = tempDirs.make("node-resource-budget-");
      const bin = path.join(root, "bin");
      mkdirSync(bin);
      writeExecutable(path.join(bin, "nproc"), ["#!/bin/sh", "echo 16"]);
      const output = path.join(root, "env");
      writeFileSync(output, "");
      const result = runWorkflowShellScript(step.run, {
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
          GITHUB_ENV: output,
          CI: "true",
          RUNNER_ENVIRONMENT: "self-hosted",
          FROZEN_TARGET: "false",
          RUNSON_JOB: "false",
          SHARD_PLAN_CONCURRENCY: "1",
          PREDICTED_TEST_SECONDS: "",
          OPENCLAW_NODE_TEST_CPU_BUDGET: String(budget),
        },
      });
      expect(result.status, result.stderr).toBe(0);
      const env = readWorkflowOutputs(output);
      expect(env.OPENCLAW_NODE_TEST_CPU_BUDGET).toBe(String(budget));
      expect(Number(env.OPENCLAW_VITEST_MAX_WORKERS)).toBeGreaterThan(0);
      expect(Number(env.OPENCLAW_VITEST_MAX_WORKERS)).toBeLessThanOrEqual(budget);
    },
  );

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
    const result = runCiManifestFixture({
      bundledPlanner: true,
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
    expect(result.status, result.output).toBe(0);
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
        eventName: "workflow_dispatch" as const,
        repository: "openclaw/openclaw",
        runnerBackend: configuredProfile,
        runAttempt: 1,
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
            // Failed-job-only retries retain the successful preflight's first-attempt outputs.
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
      eventName: "workflow_dispatch" as const,
      repository: "openclaw/openclaw",
      runAttempt: 1,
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
    const result = runCiManifestFixture({
      bundledPlanner: true,
      eventName: "workflow_dispatch",
      historicalCompatibility: false,
      releaseGate: true,
      runnerBackend: "hybrid",
      runnerProfile: "hybrid",
      nodeRunnerBackend: "hybrid",
      changedPaths,
      scopeEnv: { ...scopeEnv, OPENCLAW_CI_QUALIFICATION: "true", OPENCLAW_CI_SHAPE: "default" },
    });
    expect(result.status, result.output).toBe(0);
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
      // Main-shaped dispatches keep push coverage and add the exact-head SDK report.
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
              key !== "reuse_control_ui_i18n_setup",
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
      includeReleaseOnlyToolingShards: false,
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

  it("uses bundled Node shards and telemetry-backed runner sizes", () => {
    const workflow = readCiWorkflow();
    const fourCpu = "blacksmith-4vcpu-ubuntu-2404";
    const buildArtifactsTestbox = readBuildArtifactsTestboxWorkflow();
    const plannerRunner = workflow.jobs["check-plan"]["runs-on"];
    const plannerContext = {
      eventName: "pull_request" as const,
      repository: "openclaw/openclaw",
      runAttempt: 1,
      runnerBackend: "hybrid" as const,
      runnerProfile: "hybrid" as const,
    };
    for (const eventName of ["pull_request", "push", "schedule"] as const) {
      expect(evaluateWorkflowExpression(plannerRunner, { ...plannerContext, eventName })).toBe(
        eventName === "pull_request" ? "ubuntu-24.04" : fourCpu,
      );
    }
    const typeRunner = workflow.jobs["check-test-types-hosted-core-shard"]["runs-on"];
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
          const manifest = runCiManifestFixture({
            bundledPlanner: true,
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
          expect(manifest.status, manifest.output).toBe(0);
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
    const qualification = {
      ...plannerContext,
      eventName: "workflow_dispatch" as const,
      preflightOutputs: { ci_qualification: "true", qualification_runner_backend: "hybrid" },
    };
    for (const runner of [plannerRunner, typeRunner]) {
      expect(evaluateWorkflowExpression(runner, qualification)).toBe(fourCpu);
      expect(
        evaluateWorkflowExpression(runner, {
          ...qualification,
          dispatchId: "full-release-validation-test",
          releaseRunnerGroup: "test-group",
        }),
      ).toEqual({ group: "test-group", labels: fourCpu });
    }
    for (const override of [
      { runnerBackend: "github" },
      { runnerBackend: "runson" },
      { preflightOutputs: { node_runner_backend: "runson" } },
      { repository: "contributor/openclaw" },
      { runAttempt: 2 },
      { frozenTarget: true },
      { eventName: "workflow_dispatch" },
    ] as const) {
      expect(
        evaluateWorkflowExpression(plannerRunner, { ...plannerContext, ...override }),
        JSON.stringify(override),
      ).toBe("ubuntu-24.04");
    }
    const artifactRunner = workflow.jobs["build-artifacts"]["runs-on"];
    for (const frozenTarget of ["false", "true", ""]) {
      const context = {
        eventName: "push",
        repository: "openclaw/openclaw",
        runAttempt: 1,
        preflightOutputs: { frozen_target: frozenTarget },
      } as const;
      const runOn = (override: Partial<Parameters<typeof evaluateWorkflowExpression>[1]>) =>
        evaluateWorkflowExpression(artifactRunner, { ...context, ...override });
      for (const runnerBackend of ["", "blacksmith", "hybrid"] as const) {
        for (const eventName of ["push", "pull_request"] as const) {
          expect(
            runOn({ runnerBackend, eventName }),
            `build-artifacts: ${runnerBackend || "default"}/${eventName}/frozen=${frozenTarget}`,
          ).toBe(fourCpu);
        }
      }
      expect(
        runOn({
          eventName: "pull_request",
          authorAssociation: "NONE",
          headRepository: "fork/openclaw",
          preflightOutputs: {
            effective_runner_backend: "github",
            placement_runner_backend: "github",
          },
        }),
        "build-artifacts: untrusted fork first attempt",
      ).toBe("ubuntu-24.04");
      for (const override of [
        { runnerBackend: "github" },
        { runnerBackend: "hybrid", runAttempt: 2 },
        { eventName: "workflow_dispatch" },
        { eventName: "pull_request", headRepository: "fork/openclaw", runAttempt: 2 },
      ] as const) {
        expect(runOn(override)).toBe("ubuntu-24.04");
      }
    }
    expect(
      evaluateWorkflow(workflow.jobs["build-artifacts"]["timeout-minutes"], {
        runnerBackend: "hybrid",
        runAttempt: 2,
      }),
    ).toBe(35);

    // PR events validate the artifact build on hosted runners (landing gate
    // stays satisfiable during Blacksmith outages); Testbox leases are
    // dispatch-only, mirroring ci-check-testbox.yml.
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
    expect(
      requiredWorkflowStep(
        buildArtifactsTestbox.jobs["build-artifacts"].steps,
        "Build dist on cache miss",
      ).env.NODE_OPTIONS,
    ).toBe(
      "${{ github.event_name == 'pull_request' && '--max-old-space-size=8192' || '--max-old-space-size=16384' }}",
    );
    expect(workflow.jobs["checks-node-core-test-nondist-shard"]["runs-on"]).toContain(fourCpu);
    const fullCheckRows = evaluateWorkflow(workflow.jobs["check-shard"].strategy.matrix, {
      eventName: "workflow_dispatch",
      preflightOutputs: readFullCheckOutputs(),
    }).include;
    for (const task of ["dependencies", "test-types"]) {
      expect(fullCheckRows).toContainEqual({
        check_name: `check-${task}`,
        task,
        runner: "blacksmith-16vcpu-ubuntu-2404",
        runner_label: fourCpu,
      });
    }
    expect(workflow.jobs["check-additional-shard"]["runs-on"]).toContain("matrix.runner");
    for (const [group, checkName, logical, physical] of [
      ["runtime-topology-architecture", "check-additional-runtime-topology-architecture", 16, 4],
      ["session-accessor-boundary", "check-session-accessor-boundary", 4, 2],
      ["export-name-collisions", "check-export-name-collisions", 4, 2],
      ["sqlite-session-schema-baseline", "check-sqlite-session-schema-baseline", 4, 2],
    ] as const) {
      expect(readFrozenAdditionalCheckRows()).toContainEqual({
        check_name: checkName,
        group,
        runner: `blacksmith-${logical}vcpu-ubuntu-2404`,
        runner_label: `blacksmith-${physical}vcpu-ubuntu-2404`,
      });
    }
  });

  it.each(["restore-main", "save-main", "publish-run", "restore-run"])(
    "computes the %s SDK identity only in its authoritative operation",
    (mode) => {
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
            SDK_OPERATION: mode,
            SDK_NODE_CALLS: calls,
            GITHUB_OUTPUT: output,
          },
        });
        expect(result.status, result.stderr).toBe(0);
        steps[id].outputs = readWorkflowOutputs(output);
      };
      run("identity");
      expect(steps.identity.outputs).toMatchObject({ enabled: "true" });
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
      ["true", undefined, "", ["restore-main"]],
      ["true", undefined, "{}", []],
      ["false", true, "", ["restore-main"]],
      ["false", true, "{}", ["restore-main"]],
      ["false", undefined, "", ["restore-main"]],
      ["false", undefined, "{}", ["restore-main"]],
    ] as const) {
      const selected = coreRestores.filter((step: WorkflowStep) =>
        evaluateWorkflowCondition(expectDefined(step.if, "SDK restore condition"), {
          eventName: "pull_request",
          repository: "openclaw/openclaw",
          runAttempt: 1,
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
          eventName: "pull_request",
          repository: "openclaw/openclaw",
          runAttempt: 1,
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

    // Frozen targets retain the runner used with their historical compiler policy.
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
    ).toEqual(["Save hosted SDK boundary cache"]);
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
      eventName: "schedule",
      repository: "openclaw/openclaw",
      ref: "refs/heads/main",
      runAttempt: 1,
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
      eventName: "schedule",
      repository: "openclaw/openclaw",
      ref: "refs/heads/main",
      runAttempt: 1,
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
    expect(additionalJob.strategy.matrix).toBe(
      "${{ fromJSON(needs.preflight.outputs.check_additional_matrix) }}",
    );
    expect(workflow.jobs.preflight.outputs.check_additional_matrix).toBe(
      "${{ steps.manifest.outputs.check_additional_matrix }}",
    );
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
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        eventName,
        historicalCompatibility: frozen,
        changedPaths: [],
        scopeEnv: {
          OPENCLAW_CI_CHECKOUT_REVISION: "a".repeat(40),
          OPENCLAW_CI_WORKFLOW_REVISION: (frozen ? "b" : "a").repeat(40),
        },
      });
      expect(manifest.status, manifest.output).toBe(0);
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
        } else {
          expect(readFrozenAdditionalCheckRows()).toContainEqual(row);
        }
      }
    }
    for (const selection of [{ runNode: false }, { nodeFastOnly: true }]) {
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        eventName: "pull_request",
        changedPaths: [],
        ...selection,
      });
      expect(manifest.status, manifest.output).toBe(0);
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
        ["push", "extension-package-boundary", false],
        ["schedule", "extension-package-boundary", false],
        ["workflow_dispatch", "extension-package-boundary", false],
        ["push", "plugin-sdk-api-diff", false],
        ["workflow_dispatch", "plugin-sdk-api-diff", true],
        ["workflow_dispatch", "boundaries", false],
      ] as const) {
        expect(
          evaluateWorkflowCondition(ensureRevisionStep.if, {
            eventName,
            matrix: { group },
            repository: "openclaw/openclaw",
            runAttempt: 1,
          }),
          `${revision} preparation for ${eventName}/${group}`,
        ).toBe(eligible);
      }
    }

    const runStep = requiredWorkflowStep(additionalJob.steps, "Run additional check shard");
    expect(runStep.run).toBe("bash .ci-harness/scripts/ci-additional-checks.sh");
    const owner = readTrackedText("scripts/ci-additional-checks.sh");
    expect(owner).toContain("plugin-sdk-api-diff)");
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
        eventName,
        releaseGate,
        repository: "openclaw/openclaw",
        runAttempt: 1,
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
    const cases = [
      {
        expected: { cache_mode: "off", cache_write_allowed: "false", trust: "untrusted" },
        options: {
          checkoutRevision: arbitraryRevision,
          eventName: "workflow_dispatch" as const,
          targetRef: arbitraryRevision,
          workflowRevision,
        },
      },
      {
        expected: { cache_mode: "restore", cache_write_allowed: "false", trust: "workflow" },
        options: {
          checkoutRevision: workflowRevision,
          eventName: "workflow_dispatch" as const,
          workflowRevision,
        },
      },
      {
        expected: { cache_mode: "restore", cache_write_allowed: "false", trust: "workflow" },
        options: {
          checkoutRevision: workflowRevision,
          defaultRevision,
          eventName: "workflow_dispatch" as const,
          targetRef: workflowRevision,
          workflowRevision,
        },
      },
      {
        expected: { cache_mode: "off", cache_write_allowed: "false", trust: "untrusted" },
        options: {
          checkoutRevision: workflowRevision,
          defaultRevision,
          eventName: "workflow_dispatch" as const,
          targetRef: "release-candidate",
          workflowRevision,
        },
      },
      {
        expected: { cache_mode: "restore", cache_write_allowed: "true", trust: "main" },
        options: {
          checkoutRevision: defaultRevision,
          defaultRevision,
          eventName: "workflow_dispatch" as const,
          targetRef: defaultRevision,
          workflowRevision,
        },
      },
      {
        expected: { cache_mode: "restore", cache_write_allowed: "true", trust: "release" },
        options: {
          checkoutRevision: arbitraryRevision,
          eventName: "workflow_dispatch" as const,
          targetContextTarget: true,
          targetRef: arbitraryRevision,
          workflowRevision,
        },
      },
      {
        expected: {
          cache_mode: "restore",
          cache_write_allowed: "false",
          trust: "pull-request",
        },
        options: {
          checkoutRevision: arbitraryRevision,
          eventName: "workflow_dispatch" as const,
          releaseGate: true,
          targetRef: arbitraryRevision,
          workflowRevision,
        },
      },
      {
        expected: {
          cache_mode: "restore",
          cache_write_allowed: "false",
          trust: "pull-request",
        },
        options: {
          checkoutRevision: arbitraryRevision,
          eventName: "pull_request" as const,
          workflowRevision,
        },
      },
      {
        expected: { cache_mode: "restore", cache_write_allowed: "true", trust: "main" },
        options: {
          checkoutRevision: defaultRevision,
          eventName: "schedule" as const,
          ref: "refs/heads/main",
          workflowRevision,
        },
      },
      {
        expected: { cache_mode: "restore", cache_write_allowed: "true", trust: "main" },
        options: {
          checkoutRevision: defaultRevision,
          eventName: "push" as const,
          ref: "refs/heads/main",
          workflowRevision,
        },
      },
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
      // Dependency setup remains restore-only; publication consumes the same producer facts.
      const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
        eventName: testCase.options.eventName,
        releaseGate: "releaseGate" in testCase.options && testCase.options.releaseGate,
        repository: "openclaw/openclaw",
        ref,
        runAttempt: 1,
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
    expect(current.calls).toContain("check:temp-path-guardrails");
    expect(current.calls.indexOf("check:temp-path-guardrails")).toBeLessThan(
      current.calls.indexOf("dup:check"),
    );
    expect(current.calls).toEqual([
      "tool-display:check",
      "check:host-env-policy:swift",
      "check:browser-inspect-script:swift",
      "check:temp-path-guardrails",
      "dup:check",
      "check:coercion-helpers",
      "deps:patches:check",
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
    const manifest = runCiManifestFixture({
      bundledPlanner: true,
      changedCoreTestSupport: true,
      changedPlannerDependencies: paths,
      eventName: "pull_request",
      runnerProfile: profile,
      changedPaths: [...paths, "docs/ci.md"],
      changedPlannerSource: `
        export const createChangedNodeTestShards = (_paths, options) => {
          console.log("dedicated-core-types:" + JSON.stringify(options.dedicatedCoreTypeChecks));
          return [];
        };
        export const createChangedExtensionFallbackShards = () => { throw new Error("Unexpected broad fallback"); };
      `,
    });
    expect(manifest.status, manifest.output).toBe(0);
    expect(manifest.outputs.changed_core_test_paths_json).toBe(JSON.stringify(compilerPaths));
    expect(manifest.output).toContain("dedicated-core-types:true");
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
                eventName: "pull_request",
                repository: "openclaw/openclaw",
                runAttempt: 1,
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
      eventName: "schedule" as const,
      repository: "openclaw/openclaw",
      runAttempt: 1,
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

  it.each([false, true])(
    "uses combined finding coverage only with the exact target capability (frozen=%s)",
    (frozenTarget) => {
      const scripts = ["deadcode:dependencies", "deadcode:unused-files", "deadcode:exports"];
      const combined = runCheckShardFixture({
        task: "dependencies",
        frozenTarget,
        scripts,
        reportCommand: "node --import ./scripts/tsx.mjs scripts/check-deadcode-exports.mts --all",
      });
      expect(combined.status, combined.output).toBe(0);
      expect(combined.calls).toEqual(["deadcode:report"]);
      const oldReport = runCheckShardFixture({
        task: "dependencies",
        frozenTarget,
        scripts,
        reportCommand: "pnpm deadcode:full && pnpm deadcode:exports",
      });
      expect(oldReport.status, oldReport.output).toBe(0);
      expect(oldReport.calls.toSorted()).toEqual(scripts.toSorted());
    },
  );

  it.each([false, true])("uses all three stable deadcode checks for frozen=%s", (frozenTarget) => {
    const result = runCheckShardFixture({
      task: "dependencies",
      frozenTarget,
      releaseToolingEntry: frozenTarget,
      scripts: ["deadcode:dependencies", "deadcode:unused-files", "deadcode:exports"],
    });
    expect(result.status, result.output).toBe(0);
    // The scripts launch concurrently; completion order is nondeterministic.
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
    // The missing-script contract violation now fails fast before launching
    // the concurrent scans instead of wasting two Knip runs first.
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
    { runnerBackend: "github", releaseScope: "full" },
    { runnerBackend: "github", releaseScope: "npm-stable" },
    { runnerBackend: "blacksmith", releaseScope: "full" },
  ] as const)(
    "isolates the timed-out Node groups only in the hosted $releaseScope matrix ($runnerBackend)",
    ({ runnerBackend, releaseScope }) => {
      const names = [
        "agentic-gateway-server-isolated-hosted-1",
        "core-runtime-infra-storage-state-hosted-5",
        "other-group-1",
        "other-group-2",
      ];
      const groups = names.map((shard_name, index) => ({
        shard_name,
        timing_key: `timing-${index}`,
        configs: ["fixture-bun.config.ts"],
        includePatterns: [`src/utils/fixture-${index}.test.ts`],
        env: { OPENCLAW_VITEST_MAX_WORKERS: String(index + 1) },
      }));
      const base = "checks-node-compact-fixture";
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        bunTestRuntime: true,
        runtimeJobs: true,
        historicalCompatibility: false,
        eventName: "workflow_dispatch",
        releaseGate: false,
        runnerBackend,
        packageVersion: "2026.12.4",
        scopeEnv:
          releaseScope === "npm-stable"
            ? {
                OPENCLAW_CI_RELEASE_SCOPE: releaseScope,
                OPENCLAW_CI_TARGET_REF: "a".repeat(40),
                OPENCLAW_CI_TARGET_CONTEXT_REF: "release/2026.12.4",
                OPENCLAW_CI_TARGET_CONTEXT_TARGET: "true",
              }
            : {},
        nodeTestShards: [
          {
            checkName: base,
            shardName: "compact-fixture",
            groups,
            requiresDist: false,
            runner: "ubuntu-24.04",
            pretestBuildMode: "runtime",
            planConcurrency: 1,
          },
        ],
      });
      expect(manifest.status, manifest.output).toBe(0);
      const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
      expect(rows.map((row: { check_name: string }) => row.check_name)).toEqual(
        runnerBackend === "github"
          ? [`${base} (node)`, `${base}-gateway (node)`, `${base}-storage (node)`, `${base} (bun)`]
          : [`${base} (node)`, `${base} (bun)`],
      );
      expect(
        rows.every(
          (row: { pretest_build_mode: string; plan_concurrency: number }) =>
            row.pretest_build_mode === "runtime" && row.plan_concurrency === 1,
        ),
      ).toBe(true);
      const plans = rows.map((row: { groups_gzip_base64: string }) =>
        decodeNodeTestGroups(row.groups_gzip_base64),
      );
      expect(plans).toEqual(
        runnerBackend === "github"
          ? [groups.slice(2), [groups[0]], [groups[1]], groups]
          : [groups, groups],
      );
    },
  );

  it.each(["bun-all", "dual-all"])("schedules independent required %s runtime jobs", (policy) => {
    const targets = ["src/cli/cli-process-diagnostics.test.ts", "src/utils/fixture.test.ts"];
    const manifest = runCiManifestFixture({
      bundledPlanner: true,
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
    expect(manifest.status, manifest.output).toBe(0);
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
          repository: "openclaw/openclaw",
          eventName: "workflow_dispatch",
          runAttempt: 1,
        }),
      ).toBe(row.test_runtime);
    }
    expect(readJsonOutput(manifest.outputs, "ui_test_matrix").include).toHaveLength(3);
    const gate = readCiWorkflow().jobs["ci-gate"];
    expect(gate.needs).toContain("checks-node-core-test-nondist-shard");
    expect(gate.needs).toContain("checks-ui");
  });

  it.each([
    {
      eventName: "pull_request",
      capability: true,
      uiCapability: true,
      policy: "bun-all",
      uiPolicy: "bun-all",
      bun: true,
    },
    {
      eventName: "workflow_dispatch",
      capability: true,
      uiCapability: true,
      policy: "dual-all",
      uiPolicy: "dual-all",
      bun: true,
    },
    {
      eventName: "workflow_dispatch",
      releaseGate: true,
      capability: true,
      uiCapability: true,
      policy: "dual-all",
      uiPolicy: "dual-all",
      bun: true,
    },
    {
      eventName: "push",
      capability: true,
      uiCapability: true,
      policy: "bun-all",
      uiPolicy: "bun-all",
      bun: true,
    },
    {
      eventName: "workflow_dispatch",
      capability: false,
      uiCapability: false,
      policy: "node",
      uiPolicy: "node",
      bun: false,
    },
    {
      eventName: "pull_request",
      capability: true,
      uiCapability: false,
      policy: "bun-all",
      uiPolicy: "node",
      bun: true,
    },
    {
      eventName: "workflow_dispatch",
      capability: true,
      uiCapability: "requires-ftl-flag",
      policy: "dual-all",
      uiPolicy: "node",
      bun: true,
    },
    {
      eventName: "workflow_dispatch",
      historicalCompatibility: true,
      capability: true,
      uiCapability: true,
      policy: "dual-all",
      uiPolicy: "node",
      bun: true,
    },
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
        eventName,
        repository: "openclaw/openclaw",
        matrix: rows[0],
        runAttempt: 1,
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
    const manifest = runCiManifestFixture({
      bundledPlanner: true,
      eventName: "pull_request",
      nodeTestShards: shards,
      startupCorpusCoverage: true,
      changedPaths: ["scripts/lib/ci-node-test-plan.mts"],
      scopeEnv: { OPENCLAW_CI_WORKFLOW_REVISION: revision },
    });
    expect(manifest.status, manifest.output).toBe(0);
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
        eventName: "pull_request",
        repository: "openclaw/openclaw",
        matrix: { task: "startup-corpus" },
        runAttempt: 1,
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
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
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
      expect(manifest.status, manifest.output).toBe(0);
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
          eventName: "pull_request",
          repository: "openclaw/openclaw",
          matrix: { task: "startup-corpus" },
          runAttempt: 1,
          preflightOutputs: {
            startup_corpus_node_revision: revision,
            checkout_revision: "a".repeat(40),
          },
        }),
      ).toBe(true);
    },
  );

  it("runs the regular startup corpus once on full canonical main pushes", () => {
    const files = ["src/config/config-startup-corpus.test.ts"];
    const groups = createNodeTestShardBundles({
      compactMode: "push",
      includeReleaseOnlyPluginShards: false,
      includeReleaseOnlyRuntimeTests: false,
    }).flatMap((shard) => shard.groups);
    const steps: WorkflowStep[] = readCiWorkflow().jobs["checks-fast-core"].steps;
    for (const file of files) {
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
              eventName: "push",
              repository: "openclaw/openclaw",
              ref: "refs/heads/main",
              matrix: { task: "startup-corpus" },
              runCheck: true,
              runAttempt: 1,
            })),
      );
      expect(nodeOwners.length + extraOwners.length, file).toBe(1);
    }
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
    const manifest = runCiManifestFixture({
      bundledPlanner: true,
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
    expect(manifest.status, manifest.output).toBe(0);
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
    { cpus: 2, slots: 1 },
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

  it("starts Node fanout after preflight while ratchets remain required by the final gate", () => {
    const workflow = readCiWorkflow();
    const nodeJob = workflow.jobs["checks-node-core-test-nondist-shard"];
    expect(nodeJob.needs).toEqual(["preflight"]);
    expect(workflow.jobs["checks-fast-core"].needs).toEqual(["preflight"]);
    const ratchet = workflow.jobs["checks-baseline-ratchets"];
    expect(ratchet.steps.some((step: WorkflowStep) => step.name === "Check startup corpus")).toBe(
      false,
    );
    expect(ratchet.env.CHECKOUT_BASE_SHA).toBe("${{ needs.preflight.outputs.diff_base_revision }}");
    for (const selected of ["true", "false"]) {
      for (const result of ["success", "failure", "cancelled", "skipped", "in_progress"]) {
        for (const nodeSelected of ["true", "false"]) {
          for (const cancelled of [true, false]) {
            const admitted = evaluateWorkflow(nodeJob.if, {
              cancelled,
              preflightOutputs: {
                run_baseline_ratchets: selected,
                run_checks_node_core_nondist: nodeSelected,
              },
              jobResults: { "checks-baseline-ratchets": result },
            });
            expect(admitted).toBe(!cancelled && nodeSelected === "true");
          }
        }
      }
    }
    expect(
      evaluateWorkflow(nodeJob.if, {
        preflightOutputs: { run_baseline_ratchets: "true", run_checks_node_core_nondist: "true" },
        jobResults: { preflight: "failure" },
      }),
    ).toBe(false);
    const ratchetContext = {
      preflightOutputs: { run_baseline_ratchets: "true", shared_sdk_declarations: "false" },
      additionalNeeds: {
        "check-extension-package-boundary": { result: "success" as const, outputs: {} },
      },
    };
    expect(runCiGateFixture(renderCiGateEnvironment(ratchetContext)).status).toBe(0);
    for (const result of ["failure", "cancelled", "skipped"]) {
      expect(
        runCiGateFixture(
          renderCiGateEnvironment(ratchetContext, { "checks-baseline-ratchets": result }),
        ).status,
      ).toBe(1);
    }
  });

  it("runs all baseline ratchets against the exact tested tree", () => {
    const workflow = readCiWorkflow();
    const maxLinesRatchet = readFileSync("scripts/check-max-lines-ratchet.mts", "utf8");
    const checksFastJob = workflow.jobs["checks-fast-core"];
    const checksFastSteps = checksFastJob.steps;
    const ratchetJob = workflow.jobs["checks-baseline-ratchets"];
    const ratchetRun = requiredWorkflowStep(ratchetJob.steps, "Run baseline ratchets");
    const checkout = requiredWorkflowStep(checksFastSteps, "Checkout");
    const checksFastRun = requiredWorkflowStep(
      checksFastSteps,
      "Run ${{ matrix.task }} (${{ matrix.runtime }})",
    );
    const releaseGateMerge = requiredWorkflowStep(
      checksFastSteps,
      "Prepare release-gate ratchet merge tree",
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
      "(matrix.task == 'startup-corpus' || startsWith(matrix.task, 'release-lint-')) && github.event_name == 'workflow_dispatch' && inputs.release_gate",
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
    expect(ratchetRun.run).toContain(
      "for required_script in check:max-lines-ratchet check:assertion-safety check:test-timeout-race-ratchet check:test-mock-exports config:docs:check plugins:inventory:check; do",
    );
    expect(ratchetRun.run).toContain('has_package_script "$required_script"');
    expect(ratchetRun.env.RATCHET_PR_HEAD_SHA).toBe(
      "${{ github.event_name == 'pull_request' && github.event.pull_request.head.sha || '' }}",
    );
    expect(ratchetRun.env).not.toHaveProperty("RATCHET_EVENT_BASE_SHA");
    expect(ratchetRun.env).not.toHaveProperty("RATCHET_MANUAL_TARGET_SHA");
    expect(ratchetRun.env).not.toHaveProperty("GH_TOKEN");
    expect(ratchetRun.env).not.toHaveProperty("PROTOCOL_MANUAL_BASE_SHA");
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
      '"+refs/pull/${PULL_REQUEST_NUMBER}/merge:refs/remotes/origin/ci-ratchet-merge"',
    );
    expect(releaseGateMerge.run).toContain('"$merge_head" == "$TARGET_SHA"');
    expect(releaseGateMerge.run).toContain('git show -s --format=%P "$merge_sha"');
    expect(releaseGateMerge.run).toContain(
      "Freeze GitHub's canonical merge snapshot once it contains the exact head",
    );
    expect(releaseGateMerge.run).toContain(
      "Base freshness belongs to the landing gate; chasing moving main here can never converge",
    );
    expect(releaseGateMerge.run).toContain(
      "release-gate merge tree did not refresh to the target head",
    );
    expect(releaseGateMerge.run).not.toContain(".base.sha");
    expect(releaseGateMerge.run).toContain('--git 0 checkout --detach "$merge_sha"');
    expect(releaseGateMerge.run).toContain(
      'echo "RATCHET_BASE_REF=${frozen_base_sha}" >> "$GITHUB_ENV"',
    );
    expect(checksFastRun.run).not.toContain("PROTOCOL_MANUAL_BASE_SHA");
    expect(checksFastRun.run).not.toContain("protocol-since-base");
    expect(checksFastRun.run).toContain(
      'test "$(git rev-parse refs/remotes/origin/ci-ratchet-base^{commit})" = "$PROTOCOL_SINCE_BASE_SHA"',
    );
    expect(ratchetRun.run).toContain(
      'base_ref="${RATCHET_BASE_REF:-refs/remotes/origin/ci-ratchet-base}"',
    );
    expect(ratchetRun.run).toContain('git cat-file -e "${base_ref}^{commit}"');
    expect(ratchetRun.run).toContain(
      "mapfile -t merge_parents < <(git cat-file -p HEAD | sed -n 's/^parent //p')",
    );
    expect(ratchetRun.run).toContain('"${#merge_parents[@]}" != "2"');
    expect(ratchetRun.run).toContain('"${merge_parents[1]:-}" != "$RATCHET_PR_HEAD_SHA"');
    expect(ratchetRun.run).toContain('prepared_base="$(git rev-parse "$base_ref")"');
    expect(ratchetRun.run).toContain('"${merge_parents[0]}" != "$prepared_base"');
    expect(ratchetRun.run).not.toContain("ci-ratchet-target^");
    expect(ratchetRun.run).not.toContain("resolve_manual_merge_base");
    expect(ratchetRun.run).not.toContain("+${merge_base}:refs/remotes/origin/ci-ratchet-base");
    expect(ratchetRun.run).toContain('prepare_ratchet_base_args "$base_ref"');
    expect(ratchetRun.run).toContain('pnpm check:max-lines-ratchet "${ratchet_base_args[@]}"');
    expect(ratchetRun.run).toMatch(
      /if \[\[ -n "\$\{RATCHET_PR_HEAD_SHA:-\}" \]\]; then\s+run_check line-cap pnpm check:line-cap-ratchet "\$\{ratchet_base_args\[@\]\}"\s+fi/u,
    );
    expect(ratchetRun.run).toContain('pnpm check:assertion-safety "${ratchet_base_args[@]}"');
    expect(ratchetRun.run).toContain(
      'pnpm check:test-timeout-race-ratchet "${ratchet_base_args[@]}"',
    );
    expect(ratchetRun.run).toContain('pnpm check:test-mock-exports "${ratchet_base_args[@]}"');
    const mainPushRatchets = requiredWorkflowStep(
      workflow.jobs["security-fast"].steps,
      "Check main push ratchets and protocol additions",
    );
    expect(mainPushRatchets.env.BASE_SHA).toBe("${{ steps.diff_base.outputs.sha }}");
    expect(mainPushRatchets.run).toBe("source scripts/ci-main-push-checks.sh ratchets");
    const mainPushChecks = readFileSync("scripts/ci-main-push-checks.sh", "utf8");
    expect(mainPushChecks).toContain('prepare_ratchet_base_args "$BASE_SHA"');
    expect(mainPushChecks).toContain(
      'pnpm check:test-timeout-race-ratchet "${ratchet_base_args[@]}"',
    );
    expect(ratchetRun.run).toContain("pnpm config:docs:check");
    expect(ratchetRun.run).toContain("pnpm plugins:inventory:check");
    expect(maxLinesRatchet).toContain('} from "./check-env-var-count.mts";');
    expect(maxLinesRatchet).toContain(
      "checkEnvVarCount(envVarCountArgs(argv), root, envVarNames);",
    );
    expect(checksFastRun.run).toContain(
      '--only=core --split-core --core-stripe="${stripe}/5" --threads=1',
    );
    expect(checksFastRun.run).toContain(
      "node --import tsx scripts/run-oxlint-shards.mts --only=extensions --threads=1",
    );
    expect(checksFastRun.run).not.toContain(
      "node scripts/run-oxlint.mjs src ui/src packages extensions",
    );

    const fastOnly = runCiManifestFixture({
      bundledPlanner: true,
      eventName: "pull_request",
      historicalCompatibility: false,
      changedPaths: ["scripts/lib/changed-path-facts.mjs"],
      nodeFastOnly: true,
      nodeFastPluginContracts: true,
    });
    expect(fastOnly.status, fastOnly.output).toBe(0);
    expect(fastOnly.outputs.run_check).toBe("true");
    expect(fastOnly.outputs.run_checks_fast_core).toBe("true");
    expect(readJsonOutput(fastOnly.outputs, "checks_fast_core_matrix").include).toContainEqual({
      check_name: "checks-fast-bundled-protocol",
      runtime: "node",
      task: "bundled-protocol",
    });

    const releaseGate = runCiManifestFixture({
      bundledPlanner: true,
      eventName: "workflow_dispatch",
      historicalCompatibility: false,
      releaseGate: true,
      changedPaths: ["scripts/lib/changed-path-facts.mjs"],
      runnerProfile: "github",
    });
    expect(releaseGate.status, releaseGate.output).toBe(0);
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
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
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
      expect(manifest.status, manifest.output).toBe(0);
      for (const flag of [
        "run_baseline_ratchets",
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
      // Historical release checkouts retain these tasks; current PRs select the owner row above.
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

  it.each([
    ["apps/android/app/src/main/java/ai/openclaw/app/MainActivity.kt", true],
    ["apps/android/app/src/play/java/ai/openclaw/app/Play.kt", true],
    ["apps/android/app/src/debug/java/ai/openclaw/app/ScreenshotFixtures.kt", true],
    ["apps/android/wear/src/main/java/ai/openclaw/wear/MainActivity.kt", true],
    ["apps/android/wear-shared/src/main/java/ai/openclaw/wear/State.kt", true],
    ["apps/android/gradle/libs.versions.toml", true],
    ["apps/android/app/build.gradle.kts", true],
    ["apps/android/fastlane/Fastfile", true],
    ["scripts/android-screenshots.sh", true],
    ["scripts/android-sips-linux.sh", true],
    [".github/actions/setup-android-toolchain/action.yml", true],
    [".github/workflows/ci.yml", true],
    ["scripts/ci-changed-scope.mjs", true],
    ["packages/mermaid-renderer/src/index.ts", true],
    ["apps/shared/mermaid/assets/index.html", true],
    ["packages/gateway-protocol/src/schema.ts", true],
    ["scripts/protocol-gen-kotlin.ts", true],
    ["scripts/android-app-i18n.ts", true],
    ["apps/.i18n/native/en-US.json", true],
    ["package.json", true],
    ["pnpm-lock.yaml", true],
    ["apps/android/app/src/test/java/ai/openclaw/app/StateTest.kt", false],
    ["apps/android/wear/src/test/java/ai/openclaw/wear/StateTest.kt", false],
    ["apps/android/benchmark/build.gradle.kts", false],
    ["apps/android/fastlane/metadata/android/en-US/full_description.txt", false],
    ["apps/android/fastlane/metadata/android/en-US/images/icon.png", false],
    ["apps/android/README.md", false],
    ["docs/ci.md", false],
    ["apps/ios/Sources/Main.swift", false],
    ["src/channels/example.ts", false],
  ] as const)(
    "retains Android capture scope for dispatch fallbacks: %s",
    (changedPath, selected) => {
      const workflow = readCiWorkflow();
      const scopeOutputs = runCiChangedScopeFixture([changedPath], "workflow_dispatch");
      const runScreenshots = evaluateWorkflow(
        workflow.jobs.preflight.outputs.run_android_screenshots,
        {
          eventName: "workflow_dispatch",
          steps: { manifest: { outputs: scopeOutputs } },
        },
      );
      expect(runScreenshots).toBe(String(selected));
      expect(
        evaluateWorkflow(workflow.jobs["android-screenshots"].if, {
          eventName: "workflow_dispatch",
          releaseGate: true,
          preflightOutputs: {
            validation_tier: "pr",
            release_scope: "full",
            compatibility_target: "false",
            run_android_screenshots: String(runScreenshots),
          },
        }),
      ).toBe(selected);
    },
  );

  it.each<{
    label: string;
    changedPath: string;
    eventName?: "pull_request" | "push" | "workflow_dispatch" | "schedule";
    releaseGate?: boolean;
    legacyOutput?: boolean;
    selectedJobs: string[];
    screenshots?: boolean;
  }>([
    {
      label: "Git-owner action",
      changedPath: ".github/actions/git-owner/owner.py",
      selectedJobs: [],
    },
    {
      label: "Android toolchain action",
      changedPath: ".github/actions/setup-android-toolchain/action.yml",
      selectedJobs: ["android"],
    },
    {
      label: "Docs Agent",
      changedPath: ".github/workflows/docs-agent.yml",
      selectedJobs: [],
    },
    {
      label: "Mac app",
      changedPath: "apps/macos/Sources/Foo.swift",
      selectedJobs: [],
    },
    {
      label: "Mac artifact proof",
      changedPath: "test/scripts/mac-elevation-artifact.test.ts",
      selectedJobs: [],
    },
    {
      label: "iOS app pull request",
      screenshots: true,
      changedPath: "apps/ios/Sources/Foo.swift",
      selectedJobs: [],
    },
    {
      label: "iOS app main push",
      screenshots: true,
      changedPath: "apps/ios/Sources/Foo.swift",
      eventName: "push",
      selectedJobs: ["ios-build"],
    },
    {
      label: "iOS app exact-head release gate",
      screenshots: true,
      changedPath: "apps/ios/Sources/Foo.swift",
      eventName: "workflow_dispatch",
      releaseGate: true,
      selectedJobs: ["ios-build", "android"],
    },
    {
      label: "shared native",
      screenshots: true,
      changedPath: "apps/shared/OpenClawKit/Sources/Foo.swift",
      selectedJobs: ["android"],
    },
    ...["apps/ios/UITests/SnapshotTests.swift", "apps/ios/fastlane/Fastfile"].map(
      (changedPath) => ({
        label: `Screenshot input ${changedPath}`,
        changedPath,
        screenshots: true,
        selectedJobs: [],
      }),
    ),
    ...["scripts/lib/ios-test-results.mjs", "scripts/lib/ios-test-results.d.mts"].map(
      (changedPath) => ({
        label: `Screenshot input ${changedPath}`,
        changedPath,
        eventName: "push" as const,
        screenshots: true,
        selectedJobs: ["ios-build"],
      }),
    ),
    {
      label: "iOS unit tests do not select screenshot capture",
      changedPath: "apps/ios/Tests/SettingsTests.swift",
      selectedJobs: [],
    },
    { label: "docs", changedPath: "docs/ci.md", selectedJobs: [] },
    {
      label: "unrelated CI workflow",
      changedPath: ".github/workflows/ci.yml",
      selectedJobs: [],
    },
    {
      label: "ordinary manual",
      changedPath: ".github/actions/git-owner/owner.py",
      eventName: "workflow_dispatch",
      selectedJobs: ["macos-node", "macos-swift", "macos-swift-packages", "checks-windows"],
    },
    {
      label: "historical manual Mac source without native Node output",
      changedPath: "apps/macos/Sources/Foo.swift",
      eventName: "workflow_dispatch",
      releaseGate: false,
      legacyOutput: true,
      selectedJobs: ["macos-node", "macos-swift", "macos-swift-packages", "checks-windows"],
    },
    {
      label: "historical manual config source without native Node output",
      changedPath: "src/config/defaults.ts",
      eventName: "workflow_dispatch",
      releaseGate: false,
      legacyOutput: true,
      selectedJobs: ["macos-node", "macos-swift", "macos-swift-packages", "checks-windows"],
    },
  ])(
    "routes native CI jobs through scope output and manifest ($label)",
    ({
      changedPath,
      eventName = "pull_request",
      releaseGate = false,
      legacyOutput,
      selectedJobs,
      screenshots = false,
    }) => {
      const workflow = readCiWorkflow();
      const manifestStep = requiredWorkflowStep(workflow.jobs.preflight.steps, "Build CI manifest");
      const changedPaths = [changedPath];
      const scopeOutputs = runCiChangedScopeFixture(changedPaths);
      if (legacyOutput) {
        delete scopeOutputs.run_macos_node;
      }
      const context = {
        eventName,
        releaseGate,
        repository: "openclaw/openclaw",
        runAttempt: 1,
        steps: { changed_scope: { outputs: scopeOutputs } },
      };
      const scopeEnv = Object.fromEntries(
        Object.entries(manifestStep.env)
          .filter(([key]) => key.startsWith("OPENCLAW_CI_RUN_"))
          .map(([key, expression]) => [
            key,
            String(evaluateWorkflowExpression(expression, context)),
          ]),
      );
      const manifest = runCiManifestFixture({
        bundledPlanner: !legacyOutput,
        selectedTestTargets: CI_MANIFEST_FIXTURE_TARGETS.windows,
        historicalCompatibility: Boolean(legacyOutput),
        changedPaths,
        eventName,
        releaseGate,
        scopeEnv,
      });
      expect(manifest.status, manifest.output).toBe(0);
      const preflightOutputs = Object.fromEntries(
        Object.entries(workflow.jobs.preflight.outputs)
          .filter(([, expression]) => String(expression).includes("steps.manifest.outputs."))
          .map(([key, expression]) => [
            key,
            String(
              evaluateWorkflowExpression(expression, {
                ...context,
                steps: { manifest: { outputs: manifest.outputs } },
              }),
            ),
          ]),
      );
      for (const jobName of [
        "macos-node",
        "macos-swift",
        "macos-swift-packages",
        "checks-windows",
        "ios-build",
        "android",
      ]) {
        const job = workflow.jobs[jobName];
        const expression = job.if.startsWith("${{") ? job.if : `\${{ ${job.if} }}`;
        expect(
          evaluateWorkflowExpression(expression, {
            ...context,
            preflightOutputs,
            additionalNeeds: {
              "build-artifacts": {
                result: manifest.outputs.run_build_artifacts === "true" ? "success" : "skipped",
                outputs: {},
              },
            },
          }),
          jobName,
        ).toBe(selectedJobs.includes(jobName));
      }
      for (const jobName of ["ios-screenshot-capture", "ios-screenshot-evidence"]) {
        expect(
          evaluateWorkflowExpression(workflow.jobs[jobName].if, {
            ...context,
            preflightOutputs: {
              ...preflightOutputs,
              run_ios_screenshots: expectDefined(
                scopeOutputs.run_ios_screenshots,
                "screenshot scope output",
              ),
            },
          }),
          jobName,
        ).toBe(screenshots);
      }
      expect(readJsonOutput(manifest.outputs, "macos_node_matrix").include).toEqual(
        selectedJobs.includes("macos-node")
          ? legacyOutput
            ? [{ check_name: "macos-node", runtime: "node", task: "test" }]
            : [1, 2, 3].map((part) => ({
                check_name: `macos-node-${part}`,
                runtime: "node",
                task: `test-${part}`,
              }))
          : [],
      );
      expect(readJsonOutput(manifest.outputs, "checks_windows_matrix").include).toHaveLength(
        selectedJobs.includes("checks-windows") ? (legacyOutput ? 2 : 5) : 0,
      );
      if (eventName === "pull_request" && selectedJobs.includes("android")) {
        expect(readJsonOutput(preflightOutputs, "android_matrix").include).toEqual([
          { check_name: "android-test-play", task: "test-play" },
          {
            check_name: "android-test-third-party",
            task: "test-third-party",
          },
          {
            check_name: "android-test-wear",
            task: "test-wear",
            lint: true,
            app_lint: "third-party",
          },
          { check_name: "android-ktlint", task: "ktlint", app_lint: "play" },
        ]);
      }
    },
  );

  it.each(
    [
      { scope: "npm-beta", packageVersion: "2026.9.1-beta.1", branch: "release/2026.9.1" },
      { scope: "npm-stable", packageVersion: "2026.9.1", branch: "release/2026.9.1" },
      { scope: "npm-stable", packageVersion: "2026.9.1-1", branch: "release/2026.9.1-1" },
    ].flatMap(({ scope, packageVersion, branch }) =>
      ["release branch", "release tag"].map((context) => ({
        scope,
        packageVersion,
        branch,
        context,
      })),
    ),
  )(
    "qualifies $scope $packageVersion with deferred native app jobs through a validated $context",
    ({ scope, packageVersion, branch, context }) => {
      const options = {
        bundledPlanner: true,
        packageVersion,
        scopeEnv: {
          OPENCLAW_CI_TARGET_REF: "a".repeat(40),
          OPENCLAW_CI_TARGET_CONTEXT_REF: context === "release branch" ? branch : "",
          OPENCLAW_CI_TARGET_CONTEXT_TARGET: String(context === "release branch"),
          OPENCLAW_CI_HISTORICAL_TARGET_TAG: context === "release tag" ? `v${packageVersion}` : "",
          OPENCLAW_CI_HISTORICAL_TARGET: String(context === "release tag"),
          OPENCLAW_CI_RUN_UI_TESTS: "true",
        },
      };
      const full = runCiManifestFixture(options);
      const qualification = runCiManifestFixture({
        ...options,
        scopeEnv: { ...options.scopeEnv, OPENCLAW_CI_RELEASE_SCOPE: scope },
      });
      expect(full.status, full.output).toBe(0);
      expect(qualification.status, qualification.output).toBe(0);
      expect(qualification.output).toContain(`CI release scope: ${scope}`);
      expect(qualification.summary).toContain(`Scope: \`${scope}\``);
      // Stable tags also ship the macOS app, so only beta defers its Swift proof.
      const macosSwiftDeferred = scope === "npm-beta";
      expect(qualification.summary).toContain(
        macosSwiftDeferred
          ? "Native app qualification: deferred;"
          : "Native app qualification: deferred except macOS Swift;",
      );
      expect(full.outputs.run_macos_swift).toBe("true");
      expect(qualification.outputs).toEqual({
        ...full.outputs,
        release_scope: scope,
        run_macos_swift: String(!macosSwiftDeferred),
        run_openclawkit_tests: macosSwiftDeferred ? "false" : full.outputs.run_openclawkit_tests,
        run_ios_build: "false",
        run_ios_voice_cleanup_tests: "false",
        run_ios_lifecycle_tests: "false",
        ios_simulator_selection: JSON.stringify({
          mode: "not-selected",
          voice: { selected: false, reasons: ["iOS job not selected"] },
          lifecycle: { selected: false, reasons: ["iOS job not selected"] },
        }),
        run_android: "false",
        run_android_job: "false",
        run_android_access_native: "false",
        run_native_i18n: "false",
        android_matrix: JSON.stringify({ include: [] }),
      });
      for (const output of [
        "run_node",
        "run_macos_node",
        "run_checks_windows",
        "run_build_artifacts",
        "run_check_additional",
        "run_protocol_event_coverage",
        "run_ui_tests",
      ]) {
        expect(qualification.outputs[output], output).toBe("true");
      }
      for (const jobName of ["ios-screenshot-capture", "ios-screenshot-evidence"]) {
        expect(
          evaluateWorkflow(readCiWorkflow().jobs[jobName].if, {
            eventName: "workflow_dispatch",
            preflightOutputs: {
              ...qualification.outputs,
              compatibility_target: "false",
              run_ios_screenshots: "true",
            },
          }),
          jobName,
        ).toBe(false);
      }
    },
  );

  it.each(["2026.9.1", "2026.9.33"])(
    "omits mobile qualification from every Gateway validation for %s",
    (packageVersion) => {
      const options = {
        bundledPlanner: true,
        historicalCompatibility: true,
        scopeEnv: {
          OPENCLAW_CI_WORKFLOW_REVISION: "b".repeat(40),
          OPENCLAW_CI_RUN_UI_TESTS: "true",
          OPENCLAW_CI_RUN_ANDROID_SCREENSHOTS: "true",
        },
      };
      const native = runCiManifestFixture({ ...options, packageVersion });
      const gateway = runCiManifestFixture({
        ...options,
        packageVersion,
        scopeEnv: {
          ...options.scopeEnv,
          OPENCLAW_CI_DISPATCH_ID: "full-release-validation-1-1-ci",
        },
      });
      expect(native.status, native.output).toBe(0);
      expect(gateway.status, gateway.output).toBe(0);
      expect(native.outputs.run_ios_build).toBe("false");
      expect(native.outputs.run_android_job).toBe("false");
      expect(gateway.outputs).toEqual(native.outputs);
      expect(
        Object.keys(readCiWorkflow().jobs).filter((name) =>
          /(?:ios|android)-release-e2e/u.test(readCiWorkflow().jobs[name].uses ?? ""),
        ),
      ).toEqual([]);
      const context = { preflightOutputs: gateway.outputs };
      for (const job of [
        "ios-build",
        "android",
        "ios-screenshot-capture",
        "ios-screenshot-evidence",
        "android-screenshots",
      ]) {
        const condition = readCiWorkflow().jobs[job].if;
        expect(
          evaluateWorkflow(
            condition.startsWith("${{") ? condition : `\${{ ${condition} }}`,
            context,
          ),
          job,
        ).toBe(false);
      }
    },
  );

  it.skipIf(process.platform === "win32").each([
    { label: "base branch correction", context: "branch", direct: "a", accepted: true },
    { label: "base tag correction", context: "tag", direct: "a", accepted: true },
    { label: "annotated base tag", context: "tag", direct: "c", peeled: "a", accepted: true },
    {
      label: "versioned correction without a base lookup",
      context: "branch",
      packageVersion: "2026.9.1-1",
      accepted: true,
    },
    { label: "missing base tag", context: "branch", accepted: false },
    { label: "different base source", context: "branch", direct: "c", accepted: false },
    { label: "different peeled source", context: "tag", direct: "a", peeled: "c", accepted: false },
  ])(
    "binds npm stable $label to the exact source",
    ({ context, direct, peeled, packageVersion, accepted }) => {
      const result = runCiManifestFixture({
        bundledPlanner: true,
        packageVersion: packageVersion ?? "2026.9.1",
        remoteTagRefs: {
          ...(direct ? { "refs/tags/v2026.9.1": direct.repeat(40) } : {}),
          ...(peeled ? { "refs/tags/v2026.9.1^{}": peeled.repeat(40) } : {}),
        },
        scopeEnv: {
          OPENCLAW_CI_RELEASE_SCOPE: "npm-stable",
          OPENCLAW_CI_TARGET_REF: "a".repeat(40),
          OPENCLAW_CI_TARGET_CONTEXT_REF: context === "branch" ? "release/2026.9.1-1" : "",
          OPENCLAW_CI_TARGET_CONTEXT_TARGET: String(context === "branch"),
          OPENCLAW_CI_HISTORICAL_TARGET_TAG: context === "tag" ? "v2026.9.1-1" : "",
          OPENCLAW_CI_HISTORICAL_TARGET: String(context === "tag"),
        },
      });
      expect(result.status === 0, result.output).toBe(accepted);
      if (accepted) {
        expect(result.outputs.run_ios_build).toBe("false");
        expect(result.outputs.run_node).toBe("true");
      } else {
        expect(result.output).toContain(
          direct ? "correction base v2026.9.1 does not resolve" : "HTTP 404",
        );
        expect(result.outputs).not.toHaveProperty("run_node");
      }
    },
  );

  it.each<{ label: string } & Omit<Parameters<typeof runCiManifestFixture>[0], "bundledPlanner">>([
    { label: "stable target", packageVersion: "2026.9.1" },
    { label: "alpha target", packageVersion: "2026.9.1-alpha.1" },
    { label: "PR event", eventName: "pull_request" as const },
    { label: "fork repository", repository: "example/openclaw" },
    { label: "PR release gate", releaseGate: true },
    { label: "PR number", scopeEnv: { OPENCLAW_CI_PULL_REQUEST_NUMBER: "123" } },
    { label: "mutable target", scopeEnv: { OPENCLAW_CI_TARGET_REF: "release/2026.9.1" } },
    { label: "wrong target", scopeEnv: { OPENCLAW_CI_TARGET_REF: "c".repeat(40) } },
    { label: "unvalidated branch", scopeEnv: { OPENCLAW_CI_TARGET_CONTEXT_TARGET: "false" } },
    {
      label: "wrong release train",
      scopeEnv: { OPENCLAW_CI_TARGET_CONTEXT_REF: "release/2026.9.2" },
    },
    {
      label: "wrong release tag",
      scopeEnv: {
        OPENCLAW_CI_TARGET_CONTEXT_TARGET: "false",
        OPENCLAW_CI_HISTORICAL_TARGET: "true",
        OPENCLAW_CI_HISTORICAL_TARGET_TAG: "v2026.9.2-beta.1",
      },
    },
    { label: "unknown scope", scopeEnv: { OPENCLAW_CI_RELEASE_SCOPE: "package" } },
    ...["2026.9.1-beta.1", "2026.9.1-alpha.1", "2026.9.33", "2026.9.33-1"].map(
      (packageVersion) => ({
        label: `npm-stable with ${packageVersion}`,
        packageVersion,
        scopeEnv: { OPENCLAW_CI_RELEASE_SCOPE: "npm-stable" },
      }),
    ),
    {
      label: "correction package in a different release context",
      packageVersion: "2026.9.1-1",
      scopeEnv: { OPENCLAW_CI_RELEASE_SCOPE: "npm-stable" },
    },
  ])(
    "rejects scoped npm CI qualification for $label",
    ({ label: _label, scopeEnv, ...options }) => {
      const result = runCiManifestFixture({
        bundledPlanner: true,
        historicalCompatibility: false,
        packageVersion: "2026.9.1-beta.1",
        ...options,
        scopeEnv: {
          OPENCLAW_CI_RELEASE_SCOPE: "npm-beta",
          OPENCLAW_CI_TARGET_REF: "a".repeat(40),
          OPENCLAW_CI_TARGET_CONTEXT_REF: "release/2026.9.1",
          OPENCLAW_CI_TARGET_CONTEXT_TARGET: "true",
          ...scopeEnv,
        },
      });
      expect(result.status, result.output).not.toBe(0);
      expect(result.output).toContain("release_scope");
      expect(result.outputs).not.toHaveProperty("run_node");
    },
  );

  it.each([
    { changedPath: "scripts/lib/ci-changed-node-test-plan.mts", docsOnly: false },
    { changedPath: "scripts/README.md", docsOnly: true },
    { changedPath: "test/scripts/changed-lanes.test.ts", docsOnly: false },
  ])(
    "retains executable tooling owners without overriding docs-only scope for $changedPath",
    ({ changedPath, docsOnly }) => {
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        toolingOwnerSelection: true,
        changedPaths: [changedPath],
        eventName: "pull_request",
        nodeFastOnly: true,
        runNode: !docsOnly,
        scopeEnv: { OPENCLAW_CI_DOCS_ONLY: String(docsOnly) },
      });
      expect(manifest.status, manifest.output).toBe(0);
      expect(manifest.outputs.run_node).toBe(String(!docsOnly));
      expect(manifest.outputs.run_checks_node_core_nondist).toBe(String(!docsOnly));
      const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
      expect(rows).toHaveLength(docsOnly ? 0 : 1);
      if (!docsOnly) {
        expect(rows[0].check_name).toBe("changed-owner-plan");
      }
    },
  );

  it.each(
    (["pull_request", "push", "workflow_dispatch"] as const).flatMap((eventName) =>
      [
        "ui/src/i18n/locales/de.ts",
        "src/wizard/i18n/locales/zh-CN.ts",
        "ui/src/i18n/.i18n/catalog-fallbacks.json",
      ].map((changedPath) => ({
        eventName,
        changedPath,
      })),
    ),
  )(
    "keeps catalog-only PRs out of Node rows while $eventName retains its tier: $changedPath",
    ({ eventName, changedPath }) => {
      const changedPaths = [changedPath];
      const runUiVerification = changedPath.startsWith("ui/") || eventName === "workflow_dispatch";
      const workflow = readCiWorkflow();
      const manifestStep = requiredWorkflowStep(workflow.jobs.preflight.steps, "Build CI manifest");
      const scopeOutputs = runCiChangedScopeFixture(changedPaths);
      const context = {
        eventName,
        repository: "openclaw/openclaw",
        runAttempt: 1,
        steps: { changed_scope: { outputs: scopeOutputs } },
      };
      const scopeEnv = Object.fromEntries(
        [
          "OPENCLAW_CI_NODE_TEST_DATA_ONLY",
          "OPENCLAW_CI_RUN_UI_TESTS",
          "OPENCLAW_CI_RUN_CONTROL_UI_I18N",
        ].map((key) => [key, String(evaluateWorkflowExpression(manifestStep.env[key], context))]),
      );
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        eventName,
        changedPaths,
        changedPlannerSource: `
          export const createChangedNodeTestShards = () => { throw new Error("catalog PR must not enter the Node planner"); };
          export const createChangedExtensionFallbackShards = () => [];
        `,
        scopeEnv,
      });
      expect(manifest.status, manifest.output).toBe(0);
      expect(manifest.outputs.run_control_ui_i18n).toBe(String(runUiVerification));
      expect(manifest.outputs.reuse_control_ui_i18n_setup).toBe(
        String(
          runUiVerification &&
            manifest.outputs.run_build_artifacts === "true" &&
            eventName !== "workflow_dispatch",
        ),
      );
      expect(manifest.outputs.run_node).toBe(String(eventName !== "pull_request"));
      expect(manifest.outputs.run_check).toBe(
        String(eventName !== "pull_request" || changedPath.endsWith(".ts")),
      );
      expect(manifest.outputs.run_ui_tests).toBe(
        String(eventName !== "pull_request" && runUiVerification),
      );
    },
  );

  it.each([
    ["pull_request", "openclaw/openclaw", true, false],
    ["pull_request", "example/openclaw", false, false],
    ["push", "openclaw/openclaw", false, false],
    ["push", "example/openclaw", false, false],
    ["workflow_dispatch", "openclaw/openclaw", false, false],
    ["workflow_dispatch", "openclaw/openclaw", true, true],
  ] as const)(
    "forwards release tiers and canonical PR changed paths (%s, %s, changed paths=%s, release gate=%s)",
    (eventName, repository, forwardsChangedPaths, releaseGate) => {
      const changedPaths = [
        "src/plugins/manifest-tool-availability.ts",
        "src/plugins/tools.optional.test.ts",
      ];
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        changedPlannerSource: `
          export const createChangedNodeTestShards = (_paths, options) => {
            if (options.includeReleaseOnlyToolingShards !== false) {
              throw new Error("automatic precise plan must defer unrelated tooling");
            }
            if (options.includeReleaseOnlyRuntimeTests !== false) {
              throw new Error("automatic precise plan must defer release-only runtime tests");
            }
            if (options.includePrExemptRuntimeTests !== false) {
              throw new Error("automatic precise plan must defer unrelated PR-exempt tests");
            }
            console.log("changed-node-plan-options:" + JSON.stringify(options));
            return [{ checkName: "changed-owner-plan", shardName: "changed-owner-plan",
              configs: ["test/vitest/owner.config.ts"], includePatterns: _paths,
              requiresDist: false, runner: "ubuntu-24.04" }];
          };
          export const createChangedExtensionFallbackShards = () => [];
        `,
        changedPaths,
        eventName,
        repository,
        releaseGate,
      });
      expect(manifest.status, manifest.output).toBe(0);
      const prefix = forwardsChangedPaths
        ? "changed-node-plan-options:"
        : "node-test-plan-options:";
      const plannerOptions = JSON.parse(
        expectDefined(
          manifest.output.split("\n").find((line) => line.startsWith(prefix)),
          "Node planner invocation",
        ).slice(prefix.length),
      );
      expect(plannerOptions).toMatchObject({
        ...(!forwardsChangedPaths ? { includeReleaseOnlyPluginShards: false } : {}),
        includeReleaseOnlyToolingShards:
          (eventName === "workflow_dispatch" && !releaseGate) || repository !== "openclaw/openclaw",
        includeReleaseOnlyRuntimeTests:
          (eventName === "workflow_dispatch" && !releaseGate) || repository !== "openclaw/openclaw",
        includePrExemptRuntimeTests:
          (eventName !== "pull_request" && !releaseGate) || repository !== "openclaw/openclaw",
      });
      const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
      expect(rows).toHaveLength(1);
      expect(rows[0].check_name).toBe(
        forwardsChangedPaths ? "changed-owner-plan" : "bundled-node-plan",
      );
      const plans = resolveShardPlans({
        OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: rows[0].groups_gzip_base64,
        OPENCLAW_NODE_TEST_CONFIGS_JSON: JSON.stringify(rows[0].configs),
        OPENCLAW_NODE_TEST_INCLUDE_PATTERNS_JSON: JSON.stringify(rows[0].includePatterns),
      });
      expect(plans).toHaveLength(1);
      const plan = expectDefined(plans[0], "resolved selected plan");
      expect(plan.kind === "group" ? (plan.plan.includePatterns ?? null) : undefined).toEqual(
        forwardsChangedPaths ? changedPaths : null,
      );
    },
  );

  it.each([false, true])(
    "projects immutable reader history only when the selected target has the reader (present=%s)",
    (historicalReader) => {
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        changedPaths: ["src/audit/message-delivery-progress-store.test.ts"],
        eventName: "pull_request",
        historicalReader,
      });
      expect(manifest.status, manifest.output).toBe(0);
      const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
      expect(rows).toHaveLength(1);
      expect(rows[0].git_commits).toEqual(
        historicalReader ? ["5dc4cf602bc5e263e83cd16a12bb1e100544f4c3"] : undefined,
      );
    },
  );

  it.each([
    ["pull_request", "selected", "blacksmith", 130, "full"],
    ["pull_request", "precise", "github", 130, "full"],
    ["push", "compact", "hybrid", 70, "full"],
    ["schedule", "compact", "hybrid", 77, "main"],
    ["workflow_dispatch", "compact", "blacksmith", 77, "main"],
    ["workflow_dispatch", "compact", "blacksmith", null, "full"],
  ] as const)(
    "bounds the final Node matrix for %s %s plans (%s, cap %s, tier %s)",
    (eventName, selection, runnerProfile, limit, validationTier) => {
      for (const count of [limit ?? 130, (limit ?? 130) + 1]) {
        const nodeTestShards = Array.from({ length: count }, (_, index) => ({
          checkName: `node-admission-${index}`,
          shardName: `node-admission-${index}`,
          configs: ["test/vitest/vitest.infra.config.ts"],
          runner: "blacksmith-8vcpu-ubuntu-2404",
          requiresDist: false,
        }));
        const result = runCiManifestFixture({
          bundledPlanner: true,
          changedPaths: ["extensions/matrix/src/channel.ts"],
          changedPlannerSource:
            selection === "precise"
              ? `export { createNodeTestShards as createChangedNodeTestShards } from "./ci-node-test-plan.mts";
                 export const createChangedExtensionFallbackShards = () => [];`
              : undefined,
          eventName,
          historicalCompatibility: validationTier === "main" ? false : undefined,
          scopeEnv:
            validationTier === "main"
              ? {
                  OPENCLAW_CI_VALIDATION_TIER: validationTier,
                  OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40),
                }
              : undefined,
          nodeTestShards: [
            ...nodeTestShards,
            {
              checkName: "node-admission-dist",
              shardName: "node-admission-dist",
              configs: ["test/vitest/vitest.infra.config.ts"],
              runner: "blacksmith-8vcpu-ubuntu-2404",
              requiresDist: true,
            },
          ],
          runnerProfile,
        });
        if (limit !== null && count > limit) {
          expect(result.status, result.output).toBe(1);
          expect(result.output).toContain(
            `Canonical ${eventName} Node matrix has ${count} jobs, exceeding limit ${limit}`,
          );
          expect(result.outputs.checks_node_core_nondist_matrix).toBeUndefined();
          expect(result.outputs.run_checks_node_core_nondist).toBeUndefined();
        } else {
          expect(result.status, result.output).toBe(0);
          const rows = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include;
          expect(rows.map((row: { check_name: string }) => row.check_name)).toEqual(
            nodeTestShards.map((shard) => shard.checkName),
          );
          expect(result.outputs.run_checks_node_core_dist).toBe("true");
        }
      }
    },
  );

  it("admits slower selected owner rows before shorter work", () => {
    const result = runCiManifestFixture({
      bundledPlanner: true,
      changedPaths: ["extensions/matrix/src/channel.ts"],
      eventName: "pull_request",
      nodeTestShards: [30, 240, 240].map((predictedSeconds, index) => ({
        checkName: `compact-${index}`,
        shardName: `compact-${index}`,
        configs: ["test/vitest/vitest.infra.config.ts"],
        runner: "ubuntu-24.04",
        requiresDist: false,
        predictedSeconds,
      })),
    });
    expect(result.status, result.output).toBe(0);
    const rows = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include;
    expect(rows.map((row: { check_name: string }) => row.check_name)).toEqual([
      "compact-1",
      "compact-2",
      "compact-0",
    ]);
    expect(rows.map((row: { predicted_seconds: number }) => row.predicted_seconds)).toEqual([
      240, 240, 30,
    ]);
  });

  it("records Node selection provenance without changing selected targets", () => {
    const target = "src/owner.test.ts";
    const selections = [
      { rule: "reverse-import", input: "src/first.ts", targets: [target] },
      { rule: "reverse-import", input: "src/second.ts\n::error::fixture", targets: [target] },
      {
        rule: "adaptive-qualified-unchanged",
        input: "README.md",
        targets: ["test/omitted.test.ts"],
      },
    ];
    const result = runCiManifestFixture({
      bundledPlanner: true,
      targetSelector: false,
      eventName: "pull_request",
      changedPaths: ["src/first.ts"],
      changedPlannerSource: `
        export const resolveChangedNodeTestTargets = (_paths, { onSelection }) => {
          ${JSON.stringify(selections)}.forEach(onSelection);
          return [${JSON.stringify(target)}];
        };
        export const createChangedNodeTestShards = (_paths, { selectedTestTargets }) => [{
          checkName: "selected", runner: "ubuntu-24.04", requiresDist: false,
          targets: selectedTestTargets,
        }];
      `,
    });
    expect(result.status, result.output).toBe(0);
    const prefix = "Node test selection provenance: ";
    expect(
      result.manifestStdout
        .split("\n")
        .filter((line) => line.startsWith(prefix))
        .map((line) => JSON.parse(line.slice(prefix.length))),
    ).toEqual(selections);
    expect(result.manifestStdout).not.toContain("\n::error::fixture");
    expect(
      readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include.flatMap(
        (row: { targets: string[] }) => row.targets,
      ),
    ).toEqual([target]);
  });

  it("partitions grant-only target-context UI only with target native sharding", () => {
    const run = (uiNativeSharding: boolean) =>
      runCiManifestFixture({
        bundledPlanner: false,
        historicalCompatibility: false,
        targetContextCompatibility: true,
        uiNativeSharding,
        scopeEnv: {
          OPENCLAW_CI_CHECKOUT_REVISION: "6c6ae42ea8c3b17d092cd62027ba8962cb23c805",
          OPENCLAW_CI_WORKFLOW_REVISION: "a4b20f00709b83d193946f6451d2f3569374549f",
          OPENCLAW_CI_RUN_UI_TESTS: "true",
        },
      });
    const supported = run(true);
    const unknown = run(false);
    for (const result of [supported, unknown]) {
      expect(result.status, result.output).toBe(0);
      expect(result.outputs.compatibility_target).toBe("true");
      expect(result.outputs.ui_test_groups_gzip_base64).toBe("");
    }
    expect(supported.outputs.ui_test_shard_count).toBe("3");
    expect(readJsonOutput(supported.outputs, "ui_test_matrix").include).toEqual([
      { shard: 1 },
      { shard: 2 },
      { shard: 3 },
    ]);
    expect(unknown.outputs.ui_test_shard_count).toBe("1");
    const nonUiOutputs = (outputs: Record<string, string>) =>
      Object.fromEntries(Object.entries(outputs).filter(([key]) => !key.startsWith("ui_test_")));
    expect(nonUiOutputs(supported.outputs)).toEqual(nonUiOutputs(unknown.outputs));
  });

  it.each(["node", "bun-all", "dual-all"])(
    "retains singleton compatibility for an explicit %s runtime override",
    (policy) => {
      const result = runCiManifestFixture({
        bundledPlanner: true,
        historicalCompatibility: false,
        targetContextCompatibility: true,
        uiNativeSharding: true,
        bunTestRuntime: true,
        bunUiTestRuntime: true,
        runtimeJobs: true,
        scopeEnv: { OPENCLAW_CI_TEST_RUNTIME_POLICY: policy, OPENCLAW_CI_RUN_UI_TESTS: "true" },
      });
      expect(result.status, result.output).toBe(0);
      expect(result.outputs.compatibility_target).toBe("true");
      expect(result.outputs.ui_test_shard_count).toBe("1");
      expect(result.outputs.ui_test_runtime_policy).toBe(policy);
    },
  );

  it("uses target-owned CI plans and capabilities for older release checkouts", () => {
    const androidRun = requiredWorkflowStep(
      readCiWorkflow().jobs.android.steps,
      "Run Android ${{ matrix.task }}",
    ).run;
    expect(androidRun).toContain("build-play-compat)");
    expect(androidRun).toContain("test-play-compat)");
    expect(androidRun).toContain(":app:assemblePlayDebug");

    const legacy = runCiManifestFixture({ bundledPlanner: false });
    expect(legacy.status, legacy.output).toBe(0);
    expect(legacy.outputs.historical_target).toBe("true");
    expect(legacy.outputs.use_compatible_android_ci).toBe("true");
    expect(legacy.outputs.run_ios_build).toBe("false");
    expect(legacy.outputs.run_native_i18n).toBe("false");
    expect(legacy.outputs.run_openclawkit_tests).toBe("false");
    expect(legacy.outputs.run_qa_smoke_ci).toBe("false");
    expect(legacy.outputs.run_docker_seed_e2e).toBe("false");
    expect(legacy.outputs.docker_seed_lanes).toBe("");
    expect(legacy.outputs.run_channel_contracts_shards).toBe("false");
    expect(legacy.outputs.run_plugin_contracts_shards).toBe("true");
    expect(
      readJsonOutput(legacy.outputs, "plugin_contracts_matrix").include.flatMap(
        (shard: { groups: unknown[] }) => shard.groups,
      ),
    ).toEqual([
      {
        checkName: "checks-fast-contracts-plugins-legacy",
        includePatterns: ["src/plugins/contracts/**/*.test.ts"],
        runtime: "node",
        task: "contracts-plugins",
      },
    ]);
    expect(legacy.outputs.run_protocol_event_coverage).toBe("false");
    expect(readJsonOutput(legacy.outputs, "android_matrix").include).toEqual([]);
    expect(
      readJsonOutput(legacy.outputs, "checks_node_core_nondist_matrix").include,
    ).toContainEqual(
      expect.objectContaining({
        check_name: "legacy-node-plan",
        shard_name: "legacy-node-plan",
      }),
    );

    const current = runCiManifestFixture({ bundledPlanner: true });
    expect(current.status, current.output).toBe(0);
    expect(current.outputs.use_compatible_android_ci).toBe("false");
    expect(current.outputs.run_ios_build).toBe("false");
    expect(current.outputs.run_native_i18n).toBe("true");
    expect(current.outputs.run_openclawkit_tests).toBe("true");
    expect(current.outputs.run_qa_smoke_ci).toBe("true");
    expect(current.outputs.run_docker_seed_e2e).toBe("true");
    expect(current.outputs.docker_seed_lanes).toBe(
      "published-upgrade-survivor mcp-channels cron-mcp-cleanup mcp-code-mode-gateway mcp-docker-custody update-channel-switch",
    );
    expect(current.outputs.run_sqlite_session_lifecycle).toBe("true");
    expect(current.outputs.run_channel_contracts_shards).toBe("true");
    expect(current.outputs.run_protocol_event_coverage).toBe("true");
    expect(current.outputs.run_format_check).toBe("true");
    expect(readJsonOutput(current.outputs, "android_matrix").include).toEqual([]);

    const currentMissingAndroidCapabilities = runCiManifestFixture({
      androidCiCapabilities: false,
      bundledPlanner: true,
      changedPaths: ["package.json"],
      eventName: "pull_request",
    });
    expect(currentMissingAndroidCapabilities.status, currentMissingAndroidCapabilities.output).toBe(
      0,
    );
    expect(
      readJsonOutput(currentMissingAndroidCapabilities.outputs, "android_matrix").include,
    ).toEqual([
      { check_name: "android-test-play", task: "test-play" },
      {
        check_name: "android-test-third-party",
        task: "test-third-party",
      },
      {
        check_name: "android-test-wear",
        task: "test-wear",
        lint: true,
        app_lint: "third-party",
      },
      { check_name: "android-ktlint", task: "ktlint", app_lint: "play" },
    ]);

    expect(
      readJsonOutput(current.outputs, "checks_node_core_nondist_matrix").include,
    ).toContainEqual(
      expect.objectContaining({
        check_name: "bundled-node-plan",
        env: {
          OPENCLAW_CI_TEST_COMPACT_MODE: "full",
          OPENCLAW_CI_TEST_COMPACT_NODE_JOB_CAP: "70",
          OPENCLAW_CI_TEST_RUNNER_BACKEND: "blacksmith",
          OPENCLAW_CI_TEST_PROOF_TIER: "true",
        },
        shard_name: "bundled-node-plan",
      }),
    );

    for (const runnerBackend of [undefined, "github", "hybrid"] as const) {
      const push = runCiManifestFixture({
        bundledPlanner: true,
        eventName: "push",
        runnerBackend,
      });
      expect(push.status, push.output).toBe(0);
      expect(
        readJsonOutput(push.outputs, "checks_node_core_nondist_matrix").include,
      ).toContainEqual(
        expect.objectContaining({
          check_name: "bundled-node-plan",
          env: {
            OPENCLAW_CI_TEST_COMPACT_MODE: "push",
            OPENCLAW_CI_TEST_COMPACT_NODE_JOB_CAP: "70",
            OPENCLAW_CI_TEST_RUNNER_BACKEND: runnerBackend ?? "blacksmith",
            OPENCLAW_CI_TEST_PROOF_TIER: "true",
          },
        }),
      );
    }

    const dockerSeedPath = "scripts/e2e/docker-openai-seed.ts";
    const changedPullRequest = runCiManifestFixture({
      bundledPlanner: true,
      changedPaths: ["src/focused.ts", "extensions/codex/src/focused.ts", dockerSeedPath],
      eventName: "pull_request",
    });
    expect(changedPullRequest.status, changedPullRequest.output).toBe(0);
    expect(
      readJsonOutput(changedPullRequest.outputs, "checks_node_core_nondist_matrix").include,
    ).toEqual([
      expect.objectContaining({
        check_name: "changed-node-plan",
        shard_name: "changed-node-plan",
        targets: ["src/focused.test.ts"],
      }),
    ]);
    expect(
      readJsonOutput(changedPullRequest.outputs, "checks_node_core_nondist_matrix").include,
    ).not.toContainEqual(expect.objectContaining({ check_name: "changed-extension-owner-plan" }));
    expect(changedPullRequest.outputs.run_checks_node_core_dist).toBe("false");
    expect(changedPullRequest.outputs.run_sqlite_session_lifecycle).toBe("false");
    expect(changedPullRequest.outputs.run_docker_seed_e2e).toBe("true");
    expect(changedPullRequest.outputs.docker_seed_lanes).toBe(
      "mcp-channels cron-mcp-cleanup mcp-code-mode-gateway",
    );

    const mixedOwnerPullRequest = runCiManifestFixture({
      bundledPlanner: true,
      changedPaths: [
        "packages/gateway-protocol/src/frame-guards.ts",
        "extensions/codex/src/focused.ts",
      ],
      eventName: "pull_request",
    });
    expect(mixedOwnerPullRequest.status, mixedOwnerPullRequest.output).toBe(0);
    expect(
      readJsonOutput(mixedOwnerPullRequest.outputs, "checks_node_core_nondist_matrix").include.map(
        (row: { requires_dist?: boolean }) =>
          Object.assign(row, {
            requires_dist: row.requires_dist === undefined ? false : row.requires_dist,
          }),
      ),
    ).toEqual([
      expect.objectContaining({ check_name: "changed-extension-owner-plan" }),
      expect.objectContaining({ check_name: "changed-owner-plan", requires_dist: false }),
    ]);
    expect(mixedOwnerPullRequest.output).not.toContain("\nnode-test-plan-options:");

    const matrixOwnerPullRequest = runCiManifestFixture({
      bundledPlanner: true,
      changedPaths: [
        "packages/gateway-protocol/src/frame-guards.ts",
        "extensions/matrix/src/channel.ts",
      ],
      eventName: "pull_request",
    });
    expect(matrixOwnerPullRequest.status, matrixOwnerPullRequest.output).toBe(0);
    const matrixOwnerRows = readJsonOutput(
      matrixOwnerPullRequest.outputs,
      "checks_node_core_nondist_matrix",
    ).include;
    const matrixOwnerRow = expectDefined(
      matrixOwnerRows.find(
        (row: { check_name: string }) => row.check_name === "changed-extension-owner-plan",
      ),
      "Matrix owner row",
    );
    expect(
      resolveShardPlans({
        OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: matrixOwnerRow.groups_gzip_base64,
        OPENCLAW_NODE_TEST_GROUPS_JSON: JSON.stringify(matrixOwnerRow.groups),
        OPENCLAW_NODE_TEST_CONFIGS_JSON: JSON.stringify(matrixOwnerRow.configs),
        OPENCLAW_NODE_TEST_ENV_JSON: JSON.stringify(matrixOwnerRow.env),
        OPENCLAW_NODE_TEST_INCLUDE_PATTERNS_JSON: JSON.stringify(matrixOwnerRow.includePatterns),
        OPENCLAW_NODE_TEST_TARGETS_JSON: JSON.stringify(matrixOwnerRow.targets),
        OPENCLAW_VITEST_SHARD_NAME: matrixOwnerRow.shard_name,
      }),
    ).toEqual([
      expect.objectContaining({
        kind: "group",
        plan: expect.objectContaining({
          configs: ["test/vitest/vitest.extension-matrix.config.ts"],
          includePatterns: [
            "extensions/matrix/src/client.test.ts",
            "extensions/matrix/src/monitor.test.ts",
          ],
        }),
      }),
    ]);

    const sqliteLifecycleTestPullRequest = runCiManifestFixture({
      bundledPlanner: true,
      changedPaths: ["test/scripts/sqlite-sessions-transcripts-flip-proof.built-cli.e2e.test.ts"],
      eventName: "pull_request",
    });
    expect(sqliteLifecycleTestPullRequest.status, sqliteLifecycleTestPullRequest.output).toBe(0);
    expect(sqliteLifecycleTestPullRequest.outputs.run_sqlite_session_lifecycle).toBe("true");
    expect(sqliteLifecycleTestPullRequest.outputs.run_build_artifacts).toBe("true");
    expect(sqliteLifecycleTestPullRequest.outputs.run_checks_node_core_dist).toBe("false");

    const emptyPullRequest = runCiManifestFixture({
      bundledPlanner: true,
      changedPaths: [],
      eventName: "pull_request",
    });
    expect(emptyPullRequest.status, emptyPullRequest.output).toBe(0);
    const emptyRows = readJsonOutput(
      emptyPullRequest.outputs,
      "checks_node_core_nondist_matrix",
    ).include;
    expect(emptyRows).toEqual([expect.objectContaining({ check_name: "changed-owner-plan" })]);
    const [emptyRow] = emptyRows;
    expect(
      resolveShardPlans({
        OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: emptyRow.groups_gzip_base64,
        OPENCLAW_NODE_TEST_GROUPS_JSON: JSON.stringify(emptyRow.groups),
        OPENCLAW_NODE_TEST_CONFIGS_JSON: JSON.stringify(emptyRow.configs),
        OPENCLAW_NODE_TEST_ENV_JSON: JSON.stringify(emptyRow.env),
        OPENCLAW_NODE_TEST_INCLUDE_PATTERNS_JSON: JSON.stringify(emptyRow.includePatterns),
        OPENCLAW_NODE_TEST_TARGETS_JSON: JSON.stringify(emptyRow.targets),
        OPENCLAW_VITEST_SHARD_NAME: emptyRow.shard_name,
      }),
    ).toEqual([
      expect.objectContaining({
        kind: "group",
        plan: expect.objectContaining({ includePatterns: ["src/smoke.test.ts"] }),
      }),
    ]);

    for (const [changedPlannerSource, error] of [
      [null, "Current CI target does not provide ./scripts/lib/ci-changed-node-test-plan.mjs"],
      ['throw new Error("planner import failure");', "planner import failure"],
      [
        "export const createChangedExtensionFallbackShards = () => [];",
        "Current PR CI target does not export createChangedNodeTestShards",
      ],
      [
        'export const createChangedNodeTestShards = (_paths, options) => { options.onFallback("unresolved owner"); return null; };',
        "Current PR CI requires a bounded changed-owner Node plan: unresolved owner",
      ],
      [
        `export const createChangedNodeTestShards = () => { throw new Error("precise planning failure"); };
         export const createChangedExtensionFallbackShards = () => [];`,
        "precise planning failure",
      ],
      [
        `export const createChangedNodeTestShards = () => null;
         export const createChangedExtensionFallbackShards = () => { throw new Error("fallback planning failure"); };`,
        "Current PR CI requires a bounded changed-owner Node plan",
      ],
    ] as const) {
      for (const releaseGate of [false, true]) {
        const failure = runCiManifestFixture({
          bundledPlanner: true,
          changedPaths: ["package.json", "extensions/codex/src/focused.ts"],
          changedPlannerSource,
          eventName: releaseGate ? "workflow_dispatch" : "pull_request",
          releaseGate,
        });
        expect(failure.status, failure.output).toBe(1);
        expect(failure.output).toContain(error);
        expect(failure.outputs.checks_node_core_nondist_matrix).toBeUndefined();
      }
    }
    for (const releaseGate of [false, true]) {
      const missingSelector = runCiManifestFixture({
        bundledPlanner: true,
        targetSelector: false,
        changedPaths: ["src/owner.ts"],
        eventName: releaseGate ? "workflow_dispatch" : "pull_request",
        releaseGate,
      });
      expect(missingSelector.status, missingSelector.output).toBe(1);
      expect(missingSelector.output).toContain(
        "Current PR CI requires a bounded changed-owner target selector",
      );
      expect(missingSelector.outputs.checks_node_core_nondist_matrix).toBeUndefined();
    }
    for (const changedPaths of [undefined, null]) {
      const failure = runCiManifestFixture({
        bundledPlanner: true,
        changedPaths,
        eventName: "pull_request",
      });
      expect(failure.status, failure.output).toBe(1);
      expect(failure.output).toContain(
        "Current PR CI requires complete changed paths for Node test planning",
      );
      expect(failure.outputs.checks_node_core_nondist_matrix).toBeUndefined();
    }

    const currentMissingIos = runCiManifestFixture({
      bundledPlanner: true,
      changedPaths: ["package.json"],
      eventName: "pull_request",
      iosCapabilities: false,
    });
    expect(currentMissingIos.status, currentMissingIos.output).toBe(0);
    expect(currentMissingIos.outputs.historical_target).toBe("false");
    expect(currentMissingIos.outputs.run_ios_build).toBe("false");
    expect(currentMissingIos.outputs.run_macos_swift).toBe("false");

    const currentMissingQaPlan = runCiManifestFixture({
      bundledPlanner: true,
      changedPaths: ["package.json"],
      eventName: "pull_request",
      qaSmokePlan: false,
    });
    expect(currentMissingQaPlan.status, currentMissingQaPlan.output).toBe(0);
    expect(currentMissingQaPlan.outputs.run_qa_smoke_ci).toBe("false");

    const frozenMissingCurrentCapabilities = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: false,
      iosCapabilities: false,
      iosBuildCapability: true,
      nativeI18nCapabilities: false,
      protocolCoverage: false,
      qaSmokePlan: false,
      formatCheck: false,
    });
    expect(frozenMissingCurrentCapabilities.status, frozenMissingCurrentCapabilities.output).toBe(
      0,
    );
    expect(frozenMissingCurrentCapabilities.outputs.historical_target).toBe("false");
    expect(frozenMissingCurrentCapabilities.outputs.frozen_target).toBe("true");
    expect(frozenMissingCurrentCapabilities.outputs.run_ios_build).toBe("false");
    expect(frozenMissingCurrentCapabilities.outputs.run_macos_swift).toBe("false");
    expect(frozenMissingCurrentCapabilities.outputs.run_native_i18n).toBe("false");
    expect(frozenMissingCurrentCapabilities.outputs.run_qa_smoke_ci).toBe("false");
    expect(frozenMissingCurrentCapabilities.outputs.run_protocol_event_coverage).toBe("false");
    expect(frozenMissingCurrentCapabilities.outputs.run_format_check).toBe("false");

    const frozenUiPlannerWithoutGroupsCodec = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: false,
      nodeTestGroupsCodec: false,
      uiReleaseTier: true,
      scopeEnv: { OPENCLAW_CI_RUN_UI_TESTS: "true" },
    });
    expect(frozenUiPlannerWithoutGroupsCodec.status, frozenUiPlannerWithoutGroupsCodec.output).toBe(
      0,
    );
    expect(frozenUiPlannerWithoutGroupsCodec.outputs.frozen_target).toBe("true");
    expect(frozenUiPlannerWithoutGroupsCodec.outputs.ui_test_groups_gzip_base64).toBe("");
    expect(frozenUiPlannerWithoutGroupsCodec.outputs.ui_e2e_test_groups_gzip_base64).toBe("");

    const releaseCandidateMissingSwiftWrappers = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: false,
      iosCapabilities: false,
      iosBuildCapability: true,
      releaseCandidateCompatibility: true,
    });
    expect(releaseCandidateMissingSwiftWrappers.status).toBe(0);
    expect(releaseCandidateMissingSwiftWrappers.outputs.compatibility_target).toBe("true");
    expect(releaseCandidateMissingSwiftWrappers.outputs.use_compatible_android_ci).toBe("false");
    expect(releaseCandidateMissingSwiftWrappers.outputs.run_ios_build).toBe("false");
    expect(releaseCandidateMissingSwiftWrappers.outputs.run_macos_swift).toBe("true");

    const releaseCandidateMissingIosBuild = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: false,
      iosCapabilities: false,
      iosBuildCapability: false,
      releaseCandidateCompatibility: true,
    });
    expect(releaseCandidateMissingIosBuild.status).toBe(0);
    expect(releaseCandidateMissingIosBuild.outputs.run_ios_build).toBe("false");

    const frozenTargetContext = runCiManifestFixture({
      bundledPlanner: false,
      historicalCompatibility: false,
      targetContextCompatibility: true,
    });
    expect(frozenTargetContext.status, frozenTargetContext.output).toBe(0);
    expect(frozenTargetContext.outputs.compatibility_target).toBe("true");
    expect(
      readJsonOutput(frozenTargetContext.outputs, "checks_node_core_nondist_matrix").include,
    ).toContainEqual(expect.objectContaining({ check_name: "legacy-node-plan" }));

    const pullRequestMissingProtocolCoverage = runCiManifestFixture({
      bundledPlanner: true,
      changedPaths: ["package.json"],
      eventName: "pull_request",
      protocolCoverage: false,
    });
    expect(
      pullRequestMissingProtocolCoverage.status,
      pullRequestMissingProtocolCoverage.output,
    ).toBe(0);
    expect(pullRequestMissingProtocolCoverage.outputs.historical_target).toBe("false");
    expect(pullRequestMissingProtocolCoverage.outputs.run_protocol_event_coverage).toBe("true");

    const currentMissingPlanner = runCiManifestFixture({
      bundledPlanner: false,
      eventName: "pull_request",
    });
    expect(currentMissingPlanner.status).not.toBe(0);
    expect(currentMissingPlanner.output).toContain(
      "CI target does not export a supported Node test shard planner",
    );

    const workflow = readCiWorkflow();
    const historicalTargetStep = requiredWorkflowStep(
      workflow.jobs.preflight.steps,
      "Validate historical release target",
    );
    expect(historicalTargetStep.if).toBe("inputs.historical_target_tag != ''");
    expect(historicalTargetStep.run).toContain('[[ "$tag_sha" != "$EXPECTED_SHA" ]]');
    const releaseCandidateStep = requiredWorkflowStep(
      workflow.jobs.preflight.steps,
      "Validate release candidate target",
    );
    expect(releaseCandidateStep.if).toBe("inputs.release_candidate_ref != ''");
    expect(releaseCandidateStep.run).toContain('[[ "$branch_sha" != "$EXPECTED_SHA" ]]');
    expect(workflow.jobs["qa-smoke-ci-profile"].if).toBe(
      "needs.preflight.outputs.run_qa_smoke_ci == 'true'",
    );
    expect(workflow.jobs["checks-fast-channel-contracts-shard"].if).toBe(
      "needs.preflight.outputs.run_channel_contracts_shards == 'true'",
    );
    const swiftInstall = requiredWorkflowStep(
      workflow.jobs["macos-swift"].steps,
      "Install XcodeGen / SwiftLint / SwiftFormat",
    );
    const swiftLint = requiredWorkflowStep(workflow.jobs["macos-swift"].steps, "Swift lint");
    const openClawKitTests = requiredWorkflowStep(
      workflow.jobs["macos-swift"].steps,
      "OpenClawKit tests",
    );
    expect(swiftInstall.run).toContain("brew install xcodegen swiftlint");
    expect(swiftInstall.run).not.toContain("brew install xcodegen swiftlint swiftformat");
    expect(swiftInstall.run).toContain(
      "https://github.com/nicklockwood/SwiftFormat/releases/download/$swiftformat_version/swiftformat.zip",
    );
    expect(swiftInstall.run).toContain(
      'swiftformat_checksum="b990400779aceb7d7020796eb9ba814d4480543f671d38fc0ff48cb72f04c584"',
    );
    expect(swiftInstall.run).toContain(
      'swiftformat_checksum="7cb1cb1fae04932047c7015441c543848e8e60e1572d808d080e0a1f1661114a"',
    );
    expect(swiftInstall.run).toContain(
      'swiftformat_min_version="$(awk \'$1 == "--min-version" { print $2; exit }\' config/swiftformat)"',
    );
    expect(swiftInstall.run).toContain(
      'echo "Unsupported frozen-target SwiftFormat minimum: $swiftformat_min_version" >&2',
    );
    expect(swiftInstall.run).toContain('echo "$swift_tools_dir" >> "$GITHUB_PATH"');
    expect(swiftInstall.run).toContain(
      '[[ "$("$swift_tools_dir/swiftformat" --version)" == "$swiftformat_version" ]]',
    );
    expect(workflow.jobs["macos-swift"].env.HISTORICAL_TARGET).toBe(
      "${{ needs.preflight.outputs.compatibility_target }}",
    );
    expect(swiftInstall.run).toContain('elif [[ "$HISTORICAL_TARGET" == "true" ]]');
    expect(swiftLint.run).toContain("swiftlint lint --config config/swiftlint.yml");
    expect(swiftLint.run).toContain('elif [[ "$HISTORICAL_TARGET" == "true" ]]');
    expect(openClawKitTests.if).toContain("!cancelled()");
    expect(openClawKitTests.if).toContain("steps.select-xcode.outcome == 'success'");
    expect(openClawKitTests.if).toContain(
      "matrix.phase == 'packages' && needs.preflight.outputs.run_openclawkit_tests == 'true'",
    );

    const checkShard = requiredWorkflowStep(workflow.jobs["check-shard"].steps, "Run check shard");
    expect(checkShard.env.HISTORICAL_TARGET).toBe(
      "${{ needs.preflight.outputs.compatibility_target }}",
    );
    const uiInstall = requiredWorkflowStep(
      workflow.jobs["checks-ui"].steps,
      "Install Playwright Chromium",
    );
    const uiTest = requiredWorkflowStep(workflow.jobs["checks-ui"].steps, "Test Control UI");
    expect(workflow.jobs["checks-ui"].env.COMPATIBILITY_TARGET).toBe(
      "${{ needs.preflight.outputs.compatibility_target }}",
    );
    expect(uiInstall).toMatchObject({
      uses: "./.ci-harness/.github/actions/setup-playwright-chromium",
      with: {
        "cache-mode": "${{ needs.preflight.outputs.cache_mode }}",
        "compatibility-target": "${{ needs.preflight.outputs.compatibility_target }}",
      },
    });
    const commandRoot = tempDirs.make("openclaw-ui-runtime-command-");
    for (const command of ["node", "pnpm"]) {
      writeExecutable(path.join(commandRoot, command), [
        "#!/bin/sh",
        `printf '%s' '${command}'`,
        'printf " %s" "$@"',
        'printf "\\n"',
      ]);
    }
    for (const compatibilityTarget of [false, true]) {
      for (const policy of ["node", "bun-all", "dual-all"]) {
        const result = runWorkflowShellScript(uiTest.run, {
          cwd: commandRoot,
          env: {
            ...process.env,
            PATH: `${commandRoot}${path.delimiter}${process.env.PATH ?? ""}`,
            COMPATIBILITY_TARGET: String(compatibilityTarget),
            OPENCLAW_CI_TEST_RUNTIME_POLICY: policy,
          },
        });
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toBe(
          compatibilityTarget && policy !== "bun-all" && policy !== "dual-all"
            ? "pnpm --dir ui test --testTimeout=30000 --isolate\n"
            : "node --import tsx scripts/ci-run-node-test-shard.mts\n",
        );
      }
    }
  });

  it.each<
    { label: string; selected: boolean; frozen: boolean } & Partial<
      Parameters<typeof runCiManifestFixture>[0]
    >
  >([
    { label: "frozen target without native test", selected: false, frozen: true },
    {
      label: "frozen target with native test",
      androidAccessNativeCapability: true,
      selected: false,
      frozen: true,
    },
    {
      label: "current PR without native test",
      eventName: "pull_request",
      selected: true,
      frozen: false,
    },
    { label: "current push without native test", eventName: "push", selected: true, frozen: false },
    {
      label: "same-source dispatch without native test",
      scopeEnv: { OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40) },
      selected: false,
      frozen: false,
    },
    {
      label: "Android disabled",
      androidAccessNativeCapability: true,
      scopeEnv: { OPENCLAW_CI_RUN_ANDROID: "false" },
      selected: false,
      frozen: true,
    },
    {
      label: "noncanonical repository",
      androidAccessNativeCapability: true,
      repository: "fixture/openclaw",
      selected: false,
      frozen: true,
    },
    {
      label: "docs-only target",
      androidAccessNativeCapability: true,
      scopeEnv: { OPENCLAW_CI_DOCS_ONLY: "true" },
      selected: false,
      frozen: true,
    },
    {
      label: "historical compatibility",
      androidAccessNativeCapability: true,
      historicalCompatibility: true,
      selected: false,
      frozen: true,
    },
    {
      label: "release-candidate compatibility",
      androidAccessNativeCapability: true,
      releaseCandidateCompatibility: true,
      selected: false,
      frozen: true,
    },
    {
      label: "target-context compatibility",
      androidAccessNativeCapability: true,
      targetContextCompatibility: true,
      selected: false,
      frozen: true,
    },
  ])(
    "binds native Access job and gate selection to $label",
    ({ label: _label, selected, frozen, ...options }) => {
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        eventName: "workflow_dispatch",
        historicalCompatibility: false,
        androidAccessNativeCapability: false,
        changedPaths: [],
        ...options,
      });
      expect(manifest.status, manifest.output).toBe(0);
      expect(manifest.outputs.frozen_target).toBe(String(frozen));
      const context = {
        eventName: options.eventName ?? ("workflow_dispatch" as const),
        repository: options.repository ?? "openclaw/openclaw",
        runAttempt: 1,
        preflightOutputs: manifest.outputs,
      };
      const job = readCiWorkflow().jobs["android-access-native"];
      expect(evaluateWorkflowCondition(job.if, context)).toBe(selected);
      expect(manifest.outputs.run_android_access_native).toBe(String(selected));
      for (const result of ["success", "skipped", "failure", "cancelled"]) {
        const gate = runCiGateFixture(
          renderCiGateEnvironment(context, { "android-access-native": result }),
        );
        expect(gate.status, `${result}: ${gate.stdout}${gate.stderr}`).toBe(
          result === "success" || (!selected && result === "skipped") ? 0 : 1,
        );
      }
    },
  );

  it.each([
    { patterns: ["ui/src/e2e/connection-settings.e2e.test.ts"], discover: false },
    { patterns: [], discover: false },
    { patterns: ["ui/src/e2e/logs-scroll.e2e.test.ts"], discover: true },
    { patterns: ["ui/src/e2e/stale-build-recovery.production.e2e.test.ts"], discover: true },
    { patterns: ["ui/src/e2e/*.e2e.test.ts"], discover: true },
    { patterns: null, discover: true },
  ])(
    "discovers E2E requirements only for potentially selected suites: $patterns",
    ({ patterns, discover }) => {
      const root = tempDirs.make("openclaw-ui-e2e-requirements-");
      for (const file of [
        "ui/src/e2e/logs-scroll.e2e.test.ts",
        "ui/src/e2e/stale-build-recovery.production.e2e.test.ts",
        "node_modules/vitest/node.mjs",
      ]) {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        writeFileSync(path.join(root, file), 'throw new Error("discovery required");');
      }
      writeFileSync(
        path.join(root, "node_modules/vitest/package.json"),
        JSON.stringify({
          type: "module",
          exports: { "./node": "./node.mjs" },
        }),
      );
      mkdirSync(path.join(root, "test/vitest"), { recursive: true });
      symlinkSync(
        path.resolve("test/vitest/vitest.pattern-file.ts"),
        path.join(root, "test/vitest/vitest.pattern-file.ts"),
      );
      const includeFile = path.join(root, "include.json");
      if (patterns !== null) {
        writeFileSync(includeFile, JSON.stringify(patterns));
      }
      const outputFile = path.join(root, "output");
      const discovery = requiredWorkflowStep(
        readCiWorkflow().jobs["checks-ui-e2e"].steps,
        "Discover Control UI E2E requirements",
      );
      const result = runWorkflowShellScript(`set -e\n${discovery.run}`, {
        cwd: root,
        env: {
          ...process.env,
          GITHUB_OUTPUT: outputFile,
          OPENCLAW_VITEST_INCLUDE_FILE: patterns === null ? "" : includeFile,
        },
      });
      if (discover) {
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("discovery required");
      } else {
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(readFileSync(outputFile, "utf8")).toBe("requirements=\n");
      }
    },
  );

  it("uses the target-owned UI project capability for frozen manual matrices and commands", () => {
    for (const [runnerBackend, legacyJobCount] of [
      ["blacksmith", 4],
      ["github", 14],
      ["hybrid", 14],
    ] as const) {
      for (const uiE2eProjectsCapability of [false, true]) {
        const jobCount = uiE2eProjectsCapability ? 13 : legacyJobCount;
        const manifest = runCiManifestFixture({
          bundledPlanner: true,
          eventName: "workflow_dispatch",
          historicalCompatibility: false,
          runnerBackend,
          uiE2eProjectsCapability,
          scopeEnv: { OPENCLAW_CI_RUN_UI_TESTS: "true" },
        });
        expect(manifest.status, manifest.output).toBe(0);
        expect(manifest.outputs.frozen_target).toBe("true");
        expect(manifest.outputs.compatibility_target).toBe("false");
        expect(manifest.outputs.ui_test_groups_gzip_base64).toBe("");
        expect(manifest.outputs.ui_e2e_test_groups_gzip_base64).toBe("");
        expect(readJsonOutput(manifest.outputs, "ui_real_gateway_matrix")).toEqual({
          include: [
            {
              shard: 1,
              shard_count: 1,
              run_desktop: true,
              run_tests: true,
              test_groups_gzip_base64: "",
            },
          ],
        });
        expect(readJsonOutput(manifest.outputs, "ui_e2e_matrix")).toEqual({
          include: Array.from({ length: jobCount }, (_, index) => {
            const shard = index + 1;
            return {
              shard,
              shard_count: jobCount,
              task: shard === jobCount ? "browser-extension" : "control-ui",
              vitest_shard_count: jobCount - 1,
              vitest_max_workers: 2,
            };
          }),
        });
      }
    }

    const uiE2E = readCiWorkflow().jobs["checks-ui-e2e"];
    const scenario = requiredWorkflowStep(uiE2E.steps, "Test Control UI end-to-end");
    const commandRoot = tempDirs.make("openclaw-ui-e2e-project-command-");
    const commandBin = path.join(commandRoot, "bin");
    const commandArgs = path.join(commandRoot, "args");
    const commandInclude = path.join(commandRoot, "include-path");
    const commandNativeWorkers = path.join(commandRoot, "native-workers");
    const workerEnvKey = expectDefined(
      Object.entries(scenario.env ?? {}).find(
        ([, value]) => value === "${{ matrix.vitest_max_workers || 2 }}",
      )?.[0],
      "Control UI E2E worker count",
    );
    mkdirSync(commandBin);
    mkdirSync(path.join(commandRoot, "test/vitest"), { recursive: true });
    symlinkSync(
      path.resolve("test/vitest/vitest.pattern-file.ts"),
      path.join(commandRoot, "test/vitest/vitest.pattern-file.ts"),
    );
    writeExecutable(path.join(commandBin, "node"), [
      "#!/bin/sh",
      'printf "%s\\n" "$@" > "$UI_E2E_COMMAND_ARGS"',
      'printf "%s" "${OPENCLAW_VITEST_INCLUDE_FILE:-}" > "$UI_E2E_COMMAND_INCLUDE"',
      'printf "%s" "${VITEST_MAX_WORKERS:-}" > "$UI_E2E_COMMAND_NATIVE_WORKERS"',
    ]);
    const runCommand = (env: Record<string, string>) => {
      const result = runControlUiE2eWorkflow({
        cwd: commandRoot,
        env: {
          ...process.env,
          OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: "",
          OPENCLAW_VITEST_INCLUDE_FILE: "",
          OPENCLAW_VITEST_MAX_WORKERS: undefined,
          VITEST_MAX_WORKERS: undefined,
          RUNNER_TEMP: commandRoot,
          ...env,
          PATH: `${commandBin}:${process.env.PATH ?? ""}`,
          UI_E2E_COMMAND_ARGS: commandArgs,
          UI_E2E_COMMAND_INCLUDE: commandInclude,
          UI_E2E_COMMAND_NATIVE_WORKERS: commandNativeWorkers,
        },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      // Vitest's native env override defeats the source-server project's serial limit.
      expect(readFileSync(commandNativeWorkers, "utf8")).toBe("");
      return readFileSync(commandArgs, "utf8").trim().split("\n");
    };
    const shardEnv = { VITEST_SHARD_COUNT: "3", VITEST_SHARD_INDEX: "1" };
    const expectedArgs = [
      "scripts/run-vitest.mjs",
      "run",
      "--config",
      "test/vitest/vitest.ui-e2e.config.ts",
      "--configLoader",
      "runner",
      "--maxWorkers",
      "2",
      "--shard",
      "1/3",
    ];
    expect(runCommand(shardEnv)).toEqual(expectedArgs);
    expect(runCommand({ ...shardEnv, [workerEnvKey]: "3" })).toEqual(
      expectedArgs.with(expectedArgs.indexOf("--maxWorkers") + 1, "3"),
    );
    expect(readFileSync(commandInclude, "utf8")).toBe("");

    const codec = "scripts/lib/ci-node-test-groups-codec.mts";
    mkdirSync(path.dirname(path.join(commandRoot, codec)), { recursive: true });
    copyFileSync(codec, path.join(commandRoot, codec));
    const group = {
      configs: ["test/vitest/vitest.ui-e2e.config.ts"],
      shard_name: "test/vitest/vitest.ui-e2e.config.ts",
    };
    const includePatterns = [
      "ui/src/e2e/chat-flow.navigation-presentation.e2e.test.ts",
      "ui/src/e2e/chat-session-entry.e2e.test.ts",
    ];
    expect(
      runCommand({
        ...shardEnv,
        OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: encodeNodeTestGroups([
          { ...group, includePatterns },
        ]),
      }),
    ).toEqual(expectedArgs);
    const includeFile = readFileSync(commandInclude, "utf8");
    expect(includeFile).toBe(path.join(commandRoot, "ui-e2e-include.json"));
    expect(JSON.parse(readFileSync(includeFile, "utf8"))).toEqual(includePatterns);
    expect(
      runCommand({
        ...shardEnv,
        OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: encodeNodeTestGroups([group]),
        OPENCLAW_VITEST_INCLUDE_FILE: includeFile,
      }),
    ).toEqual(expectedArgs);
    expect(readFileSync(commandInclude, "utf8")).toBe("");

    expect(
      evaluateWorkflowCondition(uiE2E.if, {
        eventName: "workflow_dispatch",
        preflightOutputs: { compatibility_target: "true", run_ui_tests: "true" },
        repository: "openclaw/openclaw",
        runAttempt: 1,
      }),
    ).toBe(false);
  });

  it.each([
    { files: 4, rows: 2 },
    { files: 6, rows: 2 },
    { files: 10, rows: 3 },
  ])("packs partial UI unit selections: $files files into $rows rows", ({ files, rows }) => {
    const selected = Array.from({ length: files }, (_, index) => `ui/src/unit-${index}.test.ts`);
    const manifest = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: false,
      eventName: "pull_request",
      changedPaths: ["src/owner.ts"],
      selectedTestTargets: selected,
      targetFiles: selected,
      uiTestGroupsSource: `export const createUiTestShardGroups = () => ({
        ui: [{configs: ["ui/vitest.config.ts"], includePatterns: ${JSON.stringify(selected)}}], e2e: [],
      });`,
    });
    expect(manifest.status, manifest.output).toBe(0);
    expect(readJsonOutput(manifest.outputs, "ui_test_matrix").include).toHaveLength(rows);
    expect(
      resolveSelectedUiIncludes(
        expectDefined(manifest.outputs.ui_test_groups_gzip_base64, "UI selection"),
      ).flat(),
    ).toEqual(selected);
  });

  it.each(
    [
      {
        label: "all selected families",
        emptyDesktopCarrier: true,
        windowsArea: true,
        unitOwner: false,
        ui: [0],
        mocked: [2],
        real: [1],
        browser: [0],
        windows: [2],
      },
      {
        label: "small unit selection without Windows ownership",
        windowsArea: false,
        unitOwner: false,
        ui: [0, 1, 2],
        mocked: [],
        real: [],
        browser: [],
        windows: [0],
      },
      {
        label: "Windows owner without UI",
        windowsArea: true,
        unitOwner: false,
        ui: [],
        mocked: [],
        real: [],
        browser: [],
        windows: [],
      },
      {
        label: "full unit owner with one selected test",
        windowsArea: false,
        unitOwner: true,
        ui: [0],
        mocked: [],
        real: [],
        browser: [],
        windows: [],
      },
    ].flatMap((scenario) =>
      (["pull_request", "workflow_dispatch"] as const).map((eventName) =>
        Object.assign({}, scenario, { eventName }),
      ),
    ),
  )("projects one selected test set into dedicated jobs: $label $eventName", (scenario) => {
    const isPr = scenario.eventName === "pull_request";
    const selected = {
      ui: scenario.ui.map((index) =>
        expectDefined(CI_MANIFEST_FIXTURE_TARGETS.ui[index], "UI fixture"),
      ),
      mocked: scenario.mocked.map((index) =>
        expectDefined(CI_MANIFEST_FIXTURE_TARGETS.mocked[index], "mocked fixture"),
      ),
      real: scenario.real.map((index) =>
        expectDefined(CI_MANIFEST_FIXTURE_TARGETS.real[index], "real-Gateway fixture"),
      ),
      browser: scenario.browser.map((index) =>
        expectDefined(CI_MANIFEST_FIXTURE_TARGETS.browser[index], "browser fixture"),
      ),
      windows: scenario.windows.map((index) =>
        expectDefined(CI_MANIFEST_FIXTURE_TARGETS.windows[index], "Windows fixture"),
      ),
    };
    const selectedTestTargets = ["src/owner.test.ts", ...Object.values(selected).flat()];
    const manifest = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: false,
      eventName: scenario.eventName,
      releaseGate: !isPr,
      changedPaths: ["src/owner.ts"],
      selectedTestTargets,
      scopeEnv: {
        OPENCLAW_CI_RUN_WINDOWS: String(!isPr && scenario.windowsArea),
        OPENCLAW_CI_RUN_UI_TESTS: String(scenario.unitOwner),
      },
      changedPlannerSource: `
      export const hasUiE2eAffectingChange = () => false;
      export const createChangedNodeTestShards = (_paths, options) => {
        console.log("selected-projection:" + JSON.stringify(options));
        return [];
      };`,
    });
    expect(manifest.status, manifest.output).toBe(0);
    const plannerOptions = JSON.parse(
      expectDefined(
        manifest.output.match(/selected-projection:(.+)/u)?.[1],
        "Node selection receipt",
      ),
    );
    expect(plannerOptions.selectedTestTargets).toEqual(
      isPr
        ? selectedTestTargets.filter((file) => !selected.real.includes(file))
        : selectedTestTargets,
    );
    const expectedUi = scenario.unitOwner ? CI_MANIFEST_FIXTURE_TARGETS.ui : selected.ui;
    expect(plannerOptions.dedicatedUiTests).toBe(expectedUi.length > 0);
    expect(manifest.outputs.run_ui_tests).toBe(String(expectedUi.length > 0));
    expect(
      manifest.outputs.run_ui_e2e === "true" ||
        manifest.outputs.reuse_browser_extension_build === "true",
    ).toBe(selected.mocked.length + selected.browser.length > 0);
    expect(manifest.outputs.run_ui_real_gateway).toBe(String(!isPr && selected.real.length > 0));
    const expectedUiRows =
      isPr && !scenario.unitOwner && expectedUi.length > 0 ? 1 : Math.min(3, expectedUi.length);
    expect(readJsonOutput(manifest.outputs, "ui_test_matrix").include).toEqual(
      Array.from({ length: expectedUiRows }, (_, index) => ({ shard: index + 1 })),
    );
    expect(manifest.outputs.ui_test_shard_count).toBe(String(expectedUiRows));
    expect(
      resolveSelectedUiIncludes(
        expectDefined(manifest.outputs.ui_test_groups_gzip_base64, "UI selection"),
      ).flat(),
    ).toEqual(expectedUi);
    expect(
      resolveSelectedUiIncludes(
        expectDefined(manifest.outputs.ui_e2e_test_groups_gzip_base64, "E2E selection"),
      ).flat(),
    ).toEqual([...selected.mocked, ...(isPr ? [] : selected.real)]);
    const e2eRows = readJsonOutput(manifest.outputs, "ui_e2e_matrix").include;
    expect(e2eRows.map((row: { task: string }) => row.task)).toEqual([
      ...selected.mocked.map(() => "control-ui"),
      ...(manifest.outputs.reuse_browser_extension_build === "true"
        ? []
        : selected.browser.map(() => "browser-extension")),
    ]);
    const realRows = readJsonOutput(manifest.outputs, "ui_real_gateway_matrix").include as Array<{
      run_desktop: boolean;
      run_tests: boolean;
      test_groups_gzip_base64: string;
    }>;
    expect(
      realRows.flatMap((row) => resolveSelectedUiIncludes(row.test_groups_gzip_base64).flat()),
    ).toEqual(isPr ? [] : selected.real);
    if ("emptyDesktopCarrier" in scenario) {
      expect(realRows.some((row) => row.run_desktop && !row.run_tests)).toBe(!isPr);
    }
    const realJob = readCiWorkflow().jobs["checks-ui-e2e-real-gateway"];
    const suiteStep = requiredWorkflowStep(
      realJob.steps,
      "Test Control UI suites with a real Gateway",
    );
    const desktopStep = requiredWorkflowStep(
      realJob.steps,
      "Prove desktop resize over node and SSH",
    );
    for (const row of realRows) {
      const groups = resolveSelectedUiIncludes(row.test_groups_gzip_base64);
      const hasSuiteTargets = groups.some((files) => files.length > 0);
      expect(row.run_tests).toBe(hasSuiteTargets);
      expect(groups.every((files) => files.length > 0)).toBe(true);
      const context = {
        eventName: scenario.eventName,
        repository: "openclaw/openclaw",
        runAttempt: 1,
        matrix: row,
        steps: {
          real_gateway_build: { outputs: {}, outcome: "success" as const },
          ui_chromium: { outputs: {}, outcome: "success" as const },
        },
      };
      expect(evaluateWorkflowCondition(suiteStep.if, context)).toBe(hasSuiteTargets);
      expect(evaluateWorkflowCondition(desktopStep.if, context)).toBe(
        row.run_desktop && !hasSuiteTargets,
      );
      if (!hasSuiteTargets) {
        expect(row.run_desktop).toBe(true);
      }
    }
    const windowsRows = readJsonOutput(manifest.outputs, "checks_windows_matrix").include as Array<{
      targets: string[];
    }>;
    expect(windowsRows.flatMap((row) => row.targets)).toEqual(
      !isPr && scenario.windowsArea ? CI_MANIFEST_FIXTURE_TARGETS.windows : [],
    );
    expect(windowsRows).toHaveLength(
      !isPr && scenario.windowsArea ? CI_MANIFEST_FIXTURE_TARGETS.windows.length : 0,
    );
    expect(manifest.outputs.run_checks_windows).toBe(String(!isPr && scenario.windowsArea));
  });

  it.each(
    [
      { control: false, browser: false, real: false },
      { control: true, browser: false, real: true },
      { control: false, browser: true, real: false },
      { control: true, browser: true, real: true },
      { control: false, browser: false, real: true },
    ].flatMap((scenario) =>
      (["pull_request", "workflow_dispatch"] as const).map((eventName) =>
        Object.assign({}, scenario, { eventName }),
      ),
    ),
  )(
    "routes browser owners independently (control=$control, browser=$browser, real=$real, event=$eventName)",
    ({ control, browser, real, eventName }) => {
      const admittedReal = eventName !== "pull_request" && real;
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        selectedTestTargets: ["src/owner.test.ts"],
        eventName,
        releaseGate: eventName === "workflow_dispatch",
        changedPaths: ["src/gateway/control-ui.ts"],
        uiE2eProjectsCapability: true,
        uiReleaseTier: true,
        nodeTestGroupsCodec: true,
        scopeEnv: { OPENCLAW_CI_RUN_UI_TESTS: "false" },
        changedPlannerSource: `
        export const hasUiE2eAffectingChange = (_paths, { family }) => family === "browser-extension" ? ${browser} : family === "real-gateway" ? ${real} : ${control};
        export const createChangedNodeTestShards = () => [];
        export const createChangedExtensionFallbackShards = () => [];
      `,
      });
      expect(manifest.status, manifest.output).toBe(0);
      expect(manifest.outputs.run_ui_tests).toBe("false");
      expect(
        manifest.outputs.run_ui_e2e === "true" ||
          manifest.outputs.reuse_browser_extension_build === "true",
      ).toBe(control || browser);
      expect(manifest.outputs.run_ui_real_gateway).toBe(String(admittedReal));
      expect(
        resolveSelectedUiIncludes(
          expectDefined(manifest.outputs.ui_e2e_test_groups_gzip_base64, "owned E2E inventory"),
        ).flat(),
      ).toEqual([
        ...(control ? CI_MANIFEST_FIXTURE_TARGETS.mocked : []),
        ...(admittedReal ? CI_MANIFEST_FIXTURE_TARGETS.real : []),
      ]);
      if (real) {
        expect(manifest.outputs.ui_e2e_test_groups_gzip_base64).not.toBe("");
      }
      const rows = readJsonOutput(manifest.outputs, "ui_e2e_matrix").include;
      expect(rows.map((row: { shard: number }) => row.shard)).toEqual([
        ...(control ? [1, 2, 3, 4, 5, 6, 7, 8, 9] : []),
        ...(browser && manifest.outputs.reuse_browser_extension_build !== "true"
          ? [control ? 10 : 1]
          : []),
      ]);
      for (const row of rows) {
        expect(row).toMatchObject({
          shard_count: control ? 10 : 1,
          vitest_shard_count: control ? 9 : 0,
          vitest_max_workers: 4,
        });
      }
      for (const name of ["checks-ui-e2e", "checks-ui-e2e-real-gateway"]) {
        expect(
          evaluateWorkflowCondition(readCiWorkflow().jobs[name].if, {
            eventName,
            repository: "openclaw/openclaw",
            runAttempt: 1,
            preflightOutputs: manifest.outputs,
          }),
        ).toBe(
          name === "checks-ui-e2e"
            ? control || (browser && manifest.outputs.reuse_browser_extension_build !== "true")
            : admittedReal,
        );
      }
    },
  );

  it.each([
    { paths: ["extensions/telegram/src/send.ts"], selected: false },
    { paths: ["src/process/exec.ts", "ui/src/styles/chat.css"], selected: true },
  ])(
    "keeps exact-head PR Windows/browser jobs scoped to their owners ($selected)",
    ({ paths, selected }) => {
      const scope = detectChangedScope(paths);
      const step = readCiWorkflow().jobs.preflight.steps.find(
        (candidate: WorkflowStep) => candidate.id === "manifest",
      );
      const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
        eventName: "workflow_dispatch",
        releaseGate: true,
        repository: "openclaw/openclaw",
        runAttempt: 1,
        steps: {
          changed_scope: {
            outputs: {
              run_windows: String(scope.runWindows),
              run_ui_tests: String(scope.runUiTests),
            },
          },
          runner_profile: {
            outputs: { node_runner_backend: "blacksmith", ci_qualification: "false" },
          },
        },
      };
      const scopeEnv = Object.fromEntries(
        ["OPENCLAW_CI_RUN_WINDOWS", "OPENCLAW_CI_RUN_UI_TESTS"].map((key) => [
          key,
          String(evaluateWorkflowExpression(step.env[key], context)),
        ]),
      );
      expect(Object.values(scopeEnv)).toEqual([String(selected), String(selected)]);
      const planner = pathToFileURL(path.resolve("scripts/lib/ci-changed-node-test-plan.mts")).href;
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        selectedTestTargets: selected
          ? Object.values(CI_MANIFEST_FIXTURE_TARGETS).flat()
          : ["src/owner.test.ts"],
        checkFamilyScope: true,
        historicalCompatibility: false,
        eventName: "workflow_dispatch",
        releaseGate: true,
        changedPaths: paths,
        scopeEnv,
        changedPlannerSource: `export { hasUiE2eAffectingChange } from ${JSON.stringify(planner)};
          export const createChangedNodeTestShards = () => [];`,
      });
      expect(manifest.status, manifest.output).toBe(0);
      expect(manifest.outputs.run_checks_windows).toBe(String(selected));
      expect(manifest.outputs.run_ui_e2e).toBe(String(selected));
      expect(manifest.outputs.run_ui_real_gateway).toBe(String(selected));
      expect(manifest.outputs.run_check_plan).toBe("true");
    },
  );

  // Runtime-owner changes keep complete Bun UI proof in the affected PR plan.
  it.each([
    { paths: ["scripts/lib/ci-test-runtime.mts"], selected: true },
    { paths: ["scripts/lib/ci-test-native-bun-qualification.json"], selected: false },
  ])(
    "selects the complete Bun UI unit shards for the UI runtime owner ($selected)",
    ({ paths, selected }) => {
      const workflow = readCiWorkflow();
      const step = workflow.jobs.preflight.steps.find(
        (candidate: WorkflowStep) => candidate.id === "manifest",
      );
      const runUiTests = evaluateWorkflow(step.env.OPENCLAW_CI_RUN_UI_TESTS, {
        steps: {
          changed_scope: {
            outputs: { run_ui_tests: String(detectChangedScope(paths).runUiTests) },
          },
          runner_profile: {
            outputs: { node_runner_backend: "blacksmith", ci_qualification: "false" },
          },
        },
      });
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        bunTestRuntime: true,
        bunUiTestRuntime: true,
        historicalCompatibility: false,
        eventName: "pull_request",
        changedPaths: paths,
        selectedTestTargets: ["src/owner.test.ts"],
        scopeEnv: { OPENCLAW_CI_RUN_UI_TESTS: String(runUiTests) },
      });
      expect(manifest.status, manifest.output).toBe(0);
      const expectedUi = selected ? CI_MANIFEST_FIXTURE_TARGETS.ui : [];
      expect(manifest.outputs.run_ui_tests).toBe(String(selected));
      expect(readJsonOutput(manifest.outputs, "ui_test_matrix").include).toEqual(
        expectedUi.slice(0, 3).map((_, index) => ({ shard: index + 1 })),
      );
      expect(
        resolveSelectedUiIncludes(
          expectDefined(manifest.outputs.ui_test_groups_gzip_base64, "UI selection"),
        ).flat(),
      ).toEqual(expectedUi);
      expect(manifest.outputs.ui_test_runtime_policy).toBe("bun-all");
      const ui = workflow.jobs["checks-ui"];
      const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
        eventName: "pull_request",
        repository: "openclaw/openclaw",
        runAttempt: 1,
        preflightOutputs: manifest.outputs,
        steps: { node_setup: { outputs: {}, outcome: "success" } },
      };
      const bunSetup = requiredWorkflowStep(ui.steps, "Setup pinned Bun test runtime");
      expect(evaluateWorkflowCondition(ui.if, context)).toBe(selected);
      expect(evaluateWorkflowCondition(bunSetup.if, context)).toBe(true);
    },
  );

  it.each([
    { eventName: "pull_request" as const, buildSelected: true, reuse: true },
    { eventName: "pull_request" as const, buildSelected: false, reuse: false },
  ])(
    "keeps one browser proof with $eventName build=$buildSelected",
    ({ eventName, buildSelected, reuse }) => {
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        historicalCompatibility: false,
        eventName,
        changedPaths: ["extensions/browser/chrome-extension/bootstrap.chromium.test.ts"],
        selectedTestTargets: [
          ...CI_MANIFEST_FIXTURE_TARGETS.browser,
          ...(buildSelected
            ? ["extensions/browser/src/browser/extension-install.native-host.e2e.test.ts"]
            : []),
        ],
        scopeEnv: { OPENCLAW_CI_RUN_UI_TESTS: "false" },
      });
      expect(manifest.status, manifest.output).toBe(0);
      expect(manifest.outputs.reuse_browser_extension_build).toBe(String(reuse));
      const rows = readJsonOutput(manifest.outputs, "ui_e2e_matrix").include as Array<{
        task: string;
      }>;
      expect(rows.filter((row) => row.task === "browser-extension")).toHaveLength(reuse ? 0 : 1);
      const workflow = readCiWorkflow();
      const browserProof = requiredWorkflowStep(
        workflow.jobs["build-artifacts"].steps,
        "Test browser extension bootstrap end-to-end",
      );
      expect(browserProof.env?.OPENCLAW_VITEST_WORKER_CACHE).toBe("1");
      for (const [buildOutcome, cacheHit, chromiumOutcome, expected] of [
        ["success", "false", "success", reuse],
        ["skipped", "true", "success", reuse],
        ["failure", "false", "success", false],
        ["success", "false", "failure", false],
      ] as const) {
        expect(
          evaluateWorkflowCondition(browserProof.if, {
            eventName,
            repository: "openclaw/openclaw",
            runAttempt: 1,
            preflightOutputs: manifest.outputs,
            steps: {
              dist_build: { outputs: {}, outcome: buildOutcome },
              dist_build_cache: { outputs: { "cache-hit": cacheHit } },
              browser_chromium: { outputs: {}, outcome: chromiumOutcome },
            },
          }),
        ).toBe(expected);
      }
    },
  );

  it.each([false, true])(
    "runs production artifact fixtures only when the target owns the split (supported: %s)",
    (supported) => {
      const step = requiredWorkflowStep(
        readCiWorkflow().jobs["build-artifacts"].steps,
        "Test production Control UI deployment fixtures",
      );
      const root = tempDirs.make("openclaw-production-artifact-command-");
      mkdirSync(path.join(root, "test/vitest"), { recursive: true });
      mkdirSync(path.join(root, "scripts"), { recursive: true });
      writeFileSync(
        path.join(root, "test/vitest/vitest.ui-e2e.config.ts"),
        supported ? "// ui-e2e-production-artifact-contract-v1" : "export default {};",
      );
      const receipt = path.join(root, "invocation.json");
      writeFileSync(
        path.join(root, "scripts/run-vitest.mjs"),
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ args: process.argv.slice(2), cache: process.env.OPENCLAW_VITEST_WORKER_CACHE }));`,
      );
      const result = runWorkflowShellScript(step.run, {
        cwd: root,
        env: { ...process.env, ...step.env },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(existsSync(receipt)).toBe(supported);
      if (supported) {
        expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual({
          cache: "1",
          args: [
            "run",
            "--config",
            "test/vitest/vitest.ui-e2e.config.ts",
            "--configLoader",
            "runner",
            "--maxWorkers",
            "2",
          ],
        });
      }
    },
  );

  it.each([true, false])(
    "caches Discord workers while validating its proof report (passed: %s)",
    (passed) => {
      const run = requiredWorkflowStep(
        readCiWorkflow().jobs["build-artifacts"].steps,
        "Run built artifact checks",
      ).run;
      const start = run.indexOf("run_discord_component_attachments() {");
      const end = run.indexOf("\n# A missing startup asset", start);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      const root = tempDirs.make("openclaw-discord-cache-command-");
      mkdirSync(path.join(root, "scripts"), { recursive: true });
      const file = "test/e2e/qa-lab/plugins/discord-show-widget-contextual-presenter.e2e.test.ts";
      const fullName =
        "Discord show_widget contextual presenter process proof preserves component attachment filenames through the public Gateway message action";
      const report = {
        success: passed,
        numFailedTestSuites: passed ? 0 : 1,
        numFailedTests: passed ? 0 : 1,
        numPassedTests: passed ? 1 : 0,
        testResults: [
          {
            name: path.join(root, file),
            status: passed ? "passed" : "failed",
            assertionResults: [{ fullName, status: passed ? "passed" : "failed" }],
          },
        ],
      };
      writeFileSync(
        path.join(root, "scripts/run-vitest.mjs"),
        `
      import { writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      writeFileSync("invocation.json", JSON.stringify({ args, cache: process.env.OPENCLAW_VITEST_WORKER_CACHE }));
      writeFileSync(args[args.indexOf("--outputFile.json") + 1], ${JSON.stringify(JSON.stringify(report))});
    `,
      );
      const result = runWorkflowShellScript(
        `${run.slice(start, end)}\nrun_discord_component_attachments`,
        {
          cwd: root,
          env: { ...process.env, RUNNER_TEMP: root, FROZEN_TARGET: "false" },
        },
      );
      expect(result.status, result.stdout + result.stderr).toBe(passed ? 0 : 1);
      expect(JSON.parse(readFileSync(path.join(root, "invocation.json"), "utf8"))).toEqual({
        cache: "1",
        args: [
          "run",
          "--config",
          "test/vitest/vitest.e2e.config.ts",
          file,
          "--testNamePattern",
          fullName.replace("Discord show_widget contextual presenter process proof ", ""),
          "--reporter=default",
          "--reporter=json",
          "--outputFile.json",
          path.join(root, "discord-component-attachments.json"),
        ],
      });
    },
  );

  it("gates current Control UI changes on ordinary and real-Gateway Chromium E2E", () => {
    const workflow = readCiWorkflow();
    const ui = workflow.jobs["checks-ui"];
    const uiE2e = workflow.jobs["checks-ui-e2e"];
    const uiE2eRealGateway = workflow.jobs["checks-ui-e2e-real-gateway"];

    expect(readFileSync("test/vitest/vitest.ui-e2e.config.ts", "utf8")).toContain(
      "ui-e2e-projects-contract-v1",
    );

    expect(uiE2e.permissions).toEqual({ contents: "read" });
    expect(uiE2e.needs).toEqual(["preflight"]);
    expect(uiE2e.if).toBe(
      "needs.preflight.outputs.run_ui_e2e == 'true' && needs.preflight.outputs.compatibility_target != 'true'",
    );
    expect(uiE2e["runs-on"]).not.toBe(ui["runs-on"]);
    expect(uiE2e["timeout-minutes"]).toBe(25);
    expect(uiE2e.env).toEqual({
      OPENCLAW_UI_E2E_SKIP_REAL_GATEWAY: "1",
      OPENCLAW_UI_E2E_SKIP_PRODUCTION_ARTIFACT:
        "${{ needs.preflight.outputs.reuse_browser_extension_build == 'true' && needs.preflight.outputs.run_ui_e2e == 'true' && needs.preflight.outputs.compatibility_target != 'true' && '1' || '0' }}",
    });
    expect(uiE2e.strategy["fail-fast"]).toBe(false);
    expect(uiE2e.strategy["max-parallel"]).toBe(14);
    expect(uiE2e.strategy.matrix).toBe("${{ fromJson(needs.preflight.outputs.ui_e2e_matrix) }}");
    const expectedUiE2eMatrices = (
      [
        [8, 3],
        [9, 4],
        [12, 2],
      ] as const
    ).map(([vitestShardCount, workers]) => ({
      include: Array.from({ length: vitestShardCount + 1 }, (_, index) => {
        const shard = index + 1;
        return {
          shard,
          shard_count: vitestShardCount + 1,
          task: shard === vitestShardCount + 1 ? "browser-extension" : "control-ui",
          vitest_shard_count: vitestShardCount,
          vitest_max_workers: workers,
        };
      }),
    }));
    for (const runnerBackend of ["blacksmith", "github", "hybrid"] as const) {
      for (const eventName of ["push", "pull_request"] as const) {
        for (const runAttempt of ["1", "2", ""]) {
          const manifest = runCiManifestFixture({
            bundledPlanner: true,
            selectedTestTargets: Object.values(CI_MANIFEST_FIXTURE_TARGETS).flat(),
            changedPaths: [],
            eventName,
            historicalCompatibility: false,
            runnerBackend,
            uiE2eProjectsCapability: true,
            scopeEnv: { GITHUB_RUN_ATTEMPT: runAttempt, OPENCLAW_CI_RUN_UI_TESTS: "true" },
          });
          const assertionName = `${runnerBackend} ${eventName} attempt ${runAttempt || "missing"}`;
          expect(manifest.status, manifest.output).toBe(0);
          expect(readJsonOutput(manifest.outputs, "ui_e2e_matrix"), assertionName).toEqual({
            include: expectDefined(expectedUiE2eMatrices[1], "current UI matrix").include.filter(
              (row) =>
                row.task !== "browser-extension" ||
                manifest.outputs.reuse_browser_extension_build !== "true",
            ),
          });
        }
      }
    }
    expect(workflow.jobs["ci-gate"].needs).toContain("checks-ui-e2e");
    expect(workflow.jobs["ci-gate"].needs).toContain("build-artifacts");
    expect(workflow.jobs["checks-ui-browser-extension"]).toBeUndefined();
    expect(workflow.jobs["ci-gate"].needs).toContain("checks-ui-e2e-real-gateway");
    const artifactSteps = workflow.jobs["build-artifacts"].steps as WorkflowStep[];
    const browserScenario = requiredWorkflowStep(
      artifactSteps,
      "Test browser extension bootstrap end-to-end",
    );
    expect(browserScenario.run).toContain(
      "extensions/browser/chrome-extension/bootstrap.chromium.test.ts",
    );
    expect(browserScenario.run).toContain(
      "--config test/vitest/vitest.extension-browser.config.ts",
    );
    expect(browserScenario.run).not.toContain("qaRuntime");
    expect(browserScenario.env).toEqual({
      OPENCLAW_UI_E2E_SKIP_REAL_GATEWAY: "1",
      OPENCLAW_BROWSER_EXTENSION_E2E: "1",
      OPENCLAW_E2E_WORKERS: "1",
      OPENCLAW_VITEST_WORKER_CACHE: "1",
    });
    const productionScenario = requiredWorkflowStep(
      artifactSteps,
      "Test production Control UI deployment fixtures",
    );
    expect(productionScenario.env).toMatchObject({
      OPENCLAW_UI_E2E_SKIP_REAL_GATEWAY: "1",
      OPENCLAW_VITEST_WORKER_CACHE: "1",
      OPENCLAW_UI_E2E_PRODUCTION_ARTIFACT_ROOT: "${{ github.workspace }}/dist/control-ui",
    });
    expect(productionScenario.run).toContain("ui-e2e-production-artifact-contract-v1");
    expect(productionScenario.run).toContain("--config test/vitest/vitest.ui-e2e.config.ts");
    expect(productionScenario.run).toContain("--maxWorkers 2");
    const productionCondition = expectDefined(
      productionScenario.if,
      "production fixture condition",
    );
    for (const reuse of [false, true]) {
      for (const runUi of [false, true]) {
        for (const compatibility of [false, true]) {
          const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
            eventName: "pull_request",
            repository: "openclaw/openclaw",
            runAttempt: 1,
            preflightOutputs: {
              reuse_browser_extension_build: String(reuse),
              run_ui_e2e: String(runUi),
              compatibility_target: String(compatibility),
            },
            steps: {
              dist_build: { outputs: {}, outcome: "success" },
              dist_build_cache: { outputs: { "cache-hit": "false" } },
              browser_chromium: { outputs: {}, outcome: "success" },
            },
          };
          const delegated = reuse && runUi && !compatibility;
          expect(
            evaluateWorkflowExpression(uiE2e.env.OPENCLAW_UI_E2E_SKIP_PRODUCTION_ARTIFACT, context),
          ).toBe(delegated ? "1" : "0");
          expect(evaluateWorkflowCondition(productionCondition, context)).toBe(delegated);
        }
      }
    }
    const buildIndex = artifactSteps.findIndex((step) => step.id === "dist_build");
    const checksIndex = artifactSteps.findIndex((step) => step.id === "built_artifact_checks");
    for (const scenario of [browserScenario, productionScenario]) {
      expect(artifactSteps.indexOf(scenario)).toBeGreaterThan(buildIndex);
      expect(artifactSteps.indexOf(scenario)).toBeLessThan(checksIndex);
    }

    expect(uiE2eRealGateway.permissions).toEqual(uiE2e.permissions);
    expect(uiE2eRealGateway.needs).toEqual(uiE2e.needs);
    expect(uiE2eRealGateway.if).toBe(
      "needs.preflight.outputs.run_ui_real_gateway == 'true' && needs.preflight.outputs.compatibility_target != 'true'",
    );
    expect(uiE2eRealGateway.env).toBeUndefined();
    expect(uiE2eRealGateway.strategy).toEqual({
      "fail-fast": false,
      "max-parallel": 2,
      matrix: "${{ fromJson(needs.preflight.outputs.ui_real_gateway_matrix) }}",
    });

    const uiE2eSetup = requiredWorkflowStep(uiE2e.steps, "Setup Node environment");
    expect(uiE2eSetup.uses).toBe("./.ci-harness/.github/actions/setup-node-env");
    const expectedSharedUiE2eSetup = {
      "cache-mode": "${{ needs.preflight.outputs.cache_mode }}",
      "node-version": "24.22.1",
      "install-bun": "false",
      "dependency-cache": expect.any(String),
    } as const;
    const expectedUiE2eSetup = {
      ...expectedSharedUiE2eSetup,
      "restore-test-caches":
        "${{ (needs.preflight.outputs.runner_profile == 'github' || needs.preflight.outputs.runner_profile == 'hybrid') && 'true' || 'false' }}",
    } as const;
    expect(uiE2eSetup.with).toEqual(expectedUiE2eSetup);
    const realGatewaySetup = requiredWorkflowStep(uiE2eRealGateway.steps, "Setup Node environment");
    expect(realGatewaySetup).toMatchObject({
      uses: uiE2eSetup.uses,
      with: expectedSharedUiE2eSetup,
    });
    expect(realGatewaySetup.with).toEqual({
      ...expectedSharedUiE2eSetup,
      "build-all-cache-scope": "full",
    });

    // Failed-job retries can retain an earlier eight-shard plan while live routing
    // selects hosted runners. Both widths retain the cache and contributor boundaries.
    const routedRealGatewayJobs = [
      { shard: 1, shard_count: 2, run_desktop: true },
      { shard: 2, shard_count: 2, run_desktop: false },
      { shard: 1, shard_count: 1, run_desktop: true },
    ].map((matrix) => ({
      job: uiE2eRealGateway,
      name:
        matrix.shard_count === 1
          ? "checks-ui-e2e-real-gateway"
          : `checks-ui-e2e-real-gateway (${matrix.shard}/${matrix.shard_count})`,
      setup: realGatewaySetup,
      matrix,
      blacksmithRunner: "blacksmith-4vcpu-ubuntu-2404",
    }));
    const routedUiE2eJobs = [
      ...expectedUiE2eMatrices
        .flatMap(({ include }) => include)
        .map((matrix) => ({
          job: uiE2e,
          name: `checks-ui-e2e (${matrix.shard}/${matrix.shard_count})`,
          setup: uiE2eSetup,
          matrix,
          blacksmithRunner:
            matrix.task === "control-ui"
              ? "blacksmith-4vcpu-ubuntu-2404"
              : "blacksmith-2vcpu-ubuntu-2404",
        })),
      ...routedRealGatewayJobs,
    ] as const;
    expect(new Set(routedUiE2eJobs.map((job) => job.name)).size).toBe(routedUiE2eJobs.length);
    const sameRepo = { headRepository: "openclaw/openclaw" };
    const fork = { headRepository: "contributor/openclaw" };
    // Capacity is author-independent; exact restores still require a same-repository PR.
    const routingScenarios = [
      [sameRepo, true, "true"],
      [{ ...sameRepo, runnerBackend: "github" }, false, "false"],
      [{ ...sameRepo, runnerBackend: "hybrid" }, true, "true"],
      [{ ...sameRepo, runAttempt: 2 }, false, "false"],
      [{ ...sameRepo, runnerBackend: "hybrid", runAttempt: 2 }, false, "false"],
      [{ eventName: "push", runnerBackend: "hybrid", runAttempt: 2 }, false, "false"],
      [{ ...fork, authorAssociation: "CONTRIBUTOR" }, true, "false"],
      [{ ...fork, authorAssociation: "NONE" }, true, "false"],
      [{ eventName: "workflow_dispatch" }, false, "false"],
      [{ eventName: "push", runAttempt: 2 }, true, "true"],
    ] as const;
    for (const { blacksmithRunner, job, matrix, name: jobName, setup } of routedUiE2eJobs) {
      for (const [context, blacksmith, dependencyCache] of routingScenarios) {
        const assertionName = `${jobName}: ${JSON.stringify(context)}`;
        expect(
          String(job.name).replace(/\$\{\{[\s\S]*?\}\}/gu, (expression) =>
            String(evaluateWorkflow(expression, { ...context, matrix })),
          ),
          assertionName,
        ).toBe(jobName);
        expect(evaluateWorkflow(job["runs-on"], { ...context, matrix }), assertionName).toBe(
          blacksmith ? blacksmithRunner : "ubuntu-24.04",
        );
        expect(
          evaluateWorkflow(setup.with?.["dependency-cache"], {
            ...context,
            matrix,
            runnerEnvironment: blacksmith ? "self-hosted" : "github-hosted",
          }),
          assertionName,
        ).toBe(dependencyCache);
        expect(setup.with?.["cache-mode"], assertionName).toBe(
          "${{ needs.preflight.outputs.cache_mode }}",
        );
      }
    }

    const chromiumInstall = requiredWorkflowStep(uiE2e.steps, "Install Playwright Chromium");
    expect(chromiumInstall.uses).toBe("./.ci-harness/.github/actions/setup-playwright-chromium");
    const realGatewayChromiumInstall = requiredWorkflowStep(
      uiE2eRealGateway.steps,
      "Install Playwright Chromium",
    );
    expect(realGatewayChromiumInstall).toEqual(chromiumInstall);
    const scenario = requiredWorkflowStep(uiE2e.steps, "Test Control UI end-to-end");
    const selection = requiredWorkflowStep(uiE2e.steps, "Decode Control UI E2E selection");
    expect(selection.if).toBe("matrix.task == 'control-ui'");
    expect(selection.env).toEqual({
      OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64:
        "${{ needs.preflight.outputs.ui_e2e_test_groups_gzip_base64 }}",
    });
    const discovery = requiredWorkflowStep(uiE2e.steps, "Discover Control UI E2E requirements");
    expect(discovery["timeout-minutes"]).toBe(20);
    expect(scenario.if).toBe("matrix.task == 'control-ui'");
    expect(scenario["timeout-minutes"]).toBe(20);
    expect(uiE2e["timeout-minutes"]).toBeGreaterThan(scenario["timeout-minutes"]);
    expect(scenario.env).toEqual({
      OPENCLAW_UI_E2E_DIAGNOSTIC_DIR:
        ".artifacts/control-ui-e2e-timeouts/shard-${{ matrix.shard }}-attempt-${{ github.run_attempt }}",
      VITEST_SHARD_INDEX: "${{ matrix.shard }}",
      VITEST_SHARD_COUNT: "${{ matrix.vitest_shard_count }}",
      OPENCLAW_VITEST_MAX_WORKERS: "${{ matrix.vitest_max_workers || 2 }}",
    });
    expect(scenario.run).not.toContain("--project");
    const timeoutDiagnostics = requiredWorkflowStep(
      uiE2e.steps,
      "Upload Control UI E2E timeout diagnostics",
    );
    expect(timeoutDiagnostics).toEqual({
      name: "Upload Control UI E2E timeout diagnostics",
      if: "failure() && matrix.task == 'control-ui'",
      uses: UPLOAD_ARTIFACT_V7,
      with: {
        name: "control-ui-e2e-timeout-${{ matrix.shard }}-${{ github.run_attempt }}",
        path: ".artifacts/control-ui-e2e-timeouts/shard-${{ matrix.shard }}-attempt-${{ github.run_attempt }}/failure-*/failure.public.json",
        "if-no-files-found": "ignore",
        "retention-days": 7,
      },
    });
    const browserExtension = requiredWorkflowStep(
      uiE2e.steps,
      "Test browser extension bootstrap end-to-end",
    );
    expect(browserExtension.if).toBe("matrix.task == 'browser-extension'");
    expect(browserExtension.run).toBe("pnpm test:e2e:browser-extension");
    for (const { job } of routedUiE2eJobs) {
      const jobContract = JSON.stringify(job);
      expect(jobContract).not.toContain("OPENCLAW_UI_E2E_ALLOW_MISSING_CHROMIUM");
      expect(jobContract).not.toContain("OPENCLAW_VITEST_NO_OUTPUT_RETRY");
    }

    const realGatewaySteps = uiE2eRealGateway.steps.filter((step: WorkflowStep) =>
      step.name?.includes("with a real Gateway"),
    );
    expect(realGatewaySteps).toHaveLength(1);
    const realGatewayStep = expectDefined(
      realGatewaySteps[0],
      "combined real-Gateway Control UI E2E suite",
    );
    expect(realGatewayStep.run).not.toContain("--retry");
    expect(realGatewayStep.run).not.toContain("--hookTimeout");
    expect(realGatewayStep.run).not.toContain("--testTimeout");

    const proofUploadIndex = uiE2eRealGateway.steps.findIndex(
      (step: WorkflowStep) => step.name === "Upload sanitized Control UI real-Gateway proof",
    );
    const proofUpload = uiE2eRealGateway.steps[proofUploadIndex];
    const realGatewayIndex = uiE2eRealGateway.steps.indexOf(realGatewayStep);
    const realGatewayFailureDiagnostics = requiredWorkflowStep(
      uiE2eRealGateway.steps,
      "Upload Control UI real-Gateway failure diagnostics",
    );
    expect(realGatewayFailureDiagnostics).toEqual({
      name: "Upload Control UI real-Gateway failure diagnostics",
      if: "failure()",
      uses: UPLOAD_ARTIFACT_V7,
      with: {
        name: "control-ui-real-gateway-timeout-${{ github.run_attempt }}-${{ matrix.shard }}",
        path: [
          ".artifacts/control-ui-e2e-timeouts/real-gateway-attempt-${{ github.run_attempt }}/failure-*/failure.public.json",
          "",
        ].join("\n"),
        "if-no-files-found": "ignore",
        "retention-days": 7,
      },
    });
    expect(uiE2eRealGateway.steps.indexOf(realGatewayFailureDiagnostics)).toBeGreaterThan(
      realGatewayIndex,
    );
    const quotaDiagnostics = requiredWorkflowStep(
      uiE2eRealGateway.steps,
      "Upload quota auth and transport diagnostics",
    );
    expect(quotaDiagnostics).toEqual({
      name: "Upload quota auth and transport diagnostics",
      if: "always()",
      uses: UPLOAD_ARTIFACT_V7,
      with: {
        name: "control-ui-quota-diagnostics-${{ github.run_attempt }}-${{ matrix.shard }}",
        path: ".artifacts/control-ui-e2e/real-gateway/quota-refresh-*/quota.public.json",
        "if-no-files-found": "ignore",
        "retention-days": 7,
      },
    });
    expect(uiE2eRealGateway.steps.indexOf(quotaDiagnostics)).toBeGreaterThan(realGatewayIndex);
    // Same-origin admission compares exact build IDs, including the build timestamp.
    // Include private QA so media bootstrap cannot rebuild runtime behind the UI.
    const realGatewayBuild = requiredWorkflowStep(
      uiE2eRealGateway.steps,
      "Build runtime and Control UI artifacts for real-Gateway tests",
    );
    expect(realGatewayBuild.run).toBe("pnpm build");
    expect(realGatewayBuild.if).toBe(
      "${{ !cancelled() && steps.node_setup.outcome == 'success' }}",
    );
    expect(realGatewayBuild["continue-on-error"]).toBeUndefined();
    expect(realGatewayBuild.env).toEqual({
      OPENCLAW_BUILD_PRIVATE_QA: "1",
      OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: "1",
    });
    const realGatewayBuildIndex = uiE2eRealGateway.steps.indexOf(realGatewayBuild);
    expect(realGatewayBuildIndex).toBeGreaterThan(uiE2eRealGateway.steps.indexOf(realGatewaySetup));
    expect(realGatewayBuildIndex).toBeLessThan(realGatewayIndex);
    const desktopProof = requiredWorkflowStep(
      uiE2eRealGateway.steps,
      "Prove desktop resize over node and SSH",
    );
    expect(desktopProof).toEqual({
      name: "Prove desktop resize over node and SSH",
      if: "${{ !cancelled() && steps.real_gateway_build.outcome == 'success' && matrix.run_desktop && (needs.preflight.outputs.frozen_target == 'true' || !matrix.run_tests || steps.ui_chromium.outcome != 'success') }}",
      env: {
        FROZEN_TARGET: "${{ needs.preflight.outputs.frozen_target }}",
        DESKTOP_PROOF_CHECKOUT_SHA: "${{ needs.preflight.outputs.checkout_revision }}",
        DESKTOP_PROOF_PR_HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
        DESKTOP_PROOF_PR_BASE_SHA: "${{ github.event.pull_request.base.sha }}",
        DESKTOP_PROOF_WORKFLOW_SHA: "${{ github.workflow_sha }}",
      },
      run: expect.stringContaining('node --import tsx "$bootstrap"'),
    });
    expect(uiE2eRealGateway.steps.indexOf(desktopProof)).toBeGreaterThan(realGatewayBuildIndex);
    expect(uiE2eRealGateway.steps.indexOf(desktopProof)).toBeLessThan(realGatewayIndex);
    for (const frozen of [false, true]) {
      for (const chromiumReady of [false, true]) {
        for (const runTests of [false, true]) {
          expect(
            evaluateWorkflowCondition(desktopProof.if, {
              eventName: "push",
              repository: "openclaw/openclaw",
              runAttempt: 1,
              preflightOutputs: { frozen_target: String(frozen) },
              matrix: { run_desktop: true, run_tests: runTests },
              steps: {
                real_gateway_build: { outputs: {}, outcome: "success" },
                ui_chromium: { outputs: {}, outcome: chromiumReady ? "success" : "failure" },
              },
            }),
          ).toBe(frozen || !runTests || !chromiumReady);
        }
      }
    }
    const desktopUpload = requiredWorkflowStep(
      uiE2eRealGateway.steps,
      "Upload sanitized desktop resize proof",
    );
    expect(desktopUpload).toEqual({
      name: "Upload sanitized desktop resize proof",
      if: "always() && matrix.run_desktop",
      uses: UPLOAD_ARTIFACT_V7,
      with: {
        name: "desktop-resize-proof-${{ github.run_id }}-${{ github.run_attempt }}",
        path: ".artifacts/control-ui-e2e/real-gateway/desktop-resize",
        "if-no-files-found": "warn",
        "retention-days": 14,
      },
    });
    expect(uiE2eRealGateway.steps.indexOf(desktopUpload)).toBeGreaterThan(realGatewayIndex);
    expect(realGatewayStep.env).toEqual({
      FROZEN_TARGET: "${{ needs.preflight.outputs.frozen_target }}",
      OPENCLAW_CAPTURE_UI_PROOF:
        "${{ github.event_name == 'workflow_dispatch' && inputs.capture_ui_proof && '1' || '0' }}",
      OPENCLAW_UI_E2E_ARTIFACT_DIR: proofUpload.with.path,
      OPENCLAW_UI_E2E_DIAGNOSTIC_DIR:
        ".artifacts/control-ui-e2e-timeouts/real-gateway-attempt-${{ github.run_attempt }}",
      OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: "${{ matrix.test_groups_gzip_base64 }}",
      OPENCLAW_UI_E2E_RUN_DESKTOP: "${{ matrix.run_desktop }}",
      DESKTOP_PROOF_CHECKOUT_SHA: "${{ needs.preflight.outputs.checkout_revision }}",
      DESKTOP_PROOF_PR_HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
      DESKTOP_PROOF_PR_BASE_SHA: "${{ github.event.pull_request.base.sha }}",
      DESKTOP_PROOF_WORKFLOW_SHA: "${{ github.workflow_sha }}",
    });
    expect(proofUploadIndex).toBeGreaterThan(realGatewayIndex);
    expect(proofUpload.with.name).toBe(
      "control-ui-real-gateway-proof-${{ github.run_id }}-${{ github.run_attempt }}-${{ matrix.shard }}",
    );
    const realGatewayRows = routedRealGatewayJobs.filter((row) => row.matrix.shard_count === 2);
    for (const step of [desktopProof, desktopUpload]) {
      expect(
        realGatewayRows.filter(({ matrix }) =>
          evaluateWorkflowCondition(step.if, {
            eventName: "push",
            repository: "openclaw/openclaw",
            runAttempt: 1,
            matrix,
            steps: { real_gateway_build: { outputs: {}, outcome: "success" } },
          }),
        ),
      ).toHaveLength(1);
    }
    for (const step of uiE2eRealGateway.steps.filter(
      (candidate: WorkflowStep) =>
        candidate.uses === UPLOAD_ARTIFACT_V7 && candidate !== desktopUpload,
    )) {
      const names = realGatewayRows.map(({ matrix }) =>
        String(step.with.name).replace(/\$\{\{[\s\S]*?\}\}/gu, (expression) =>
          String(
            evaluateWorkflow(expression, {
              eventName: "push",
              runId: 2,
              matrix,
            }),
          ),
        ),
      );
      expect(new Set(names).size, step.name).toBe(2);
    }
  });

  it("keeps automatic source-only Control UI locale drift advisory and manual CI strict", () => {
    const workflow = readCiWorkflow();
    const workflowSource = readFileSync(".github/workflows/ci.yml", "utf8");
    const buildArtifactSteps = workflow.jobs["build-artifacts"].steps;
    const localeJob = workflow.jobs["control-ui-i18n"];
    const sourceStep = requiredWorkflowStep(localeJob.steps, "Verify Control UI i18n source");
    const localeStep = requiredWorkflowStep(localeJob.steps, "Check Control UI locale parity");

    const builtSource = buildArtifactSteps.find(
      (step: WorkflowStep) => step.id === "control_ui_i18n_source",
    );
    const builtParity = buildArtifactSteps.find(
      (step: WorkflowStep) => step.id === "control_ui_i18n_parity",
    );
    expect(builtSource.run).toBe(sourceStep.run);
    expect(builtParity.run).toBe(localeStep.run);
    expect(builtSource["continue-on-error"]).toBe(true);
    expect(builtParity["continue-on-error"]).toBe(true);
    expect(buildArtifactSteps.indexOf(builtSource)).toBeLessThan(
      buildArtifactSteps.findIndex((step: WorkflowStep) => step.name === "Build dist"),
    );
    expect(
      buildArtifactSteps.findIndex((step: WorkflowStep) => step.id === "control_ui_i18n_result"),
    ).toBeGreaterThan(
      buildArtifactSteps.findIndex((step: WorkflowStep) => step.id === "built_artifact_checks"),
    );
    expect(JSON.parse(readFileSync("package.json", "utf8")).scripts["test:ui"]).not.toContain(
      "ui:i18n:check",
    );
    expect(workflowSource.match(/pnpm ui:i18n:verify/gu)).toHaveLength(1);
    expect(workflowSource.match(/pnpm ui:i18n:check/gu)).toHaveLength(1);
    expect(readFileSync("ui/src/i18n/test/translate.test.ts", "utf8")).not.toContain(
      "keeps shipped locales structurally aligned with English",
    );
    expect(localeJob.needs).toEqual(["preflight"]);
    expect(localeJob.if).toBe(
      "needs.preflight.outputs.run_control_ui_i18n == 'true' && needs.preflight.outputs.reuse_control_ui_i18n_setup != 'true'",
    );
    expect(localeJob["continue-on-error"]).toBeUndefined();
    expect(localeJob.env.COMPATIBILITY_TARGET).toBe(
      "${{ needs.preflight.outputs.compatibility_target }}",
    );
    expect(workflow.jobs.preflight.outputs.strict_control_ui_i18n).toBe(
      "${{ github.event_name == 'workflow_dispatch' && !inputs.release_gate && 'true' || steps.changed_scope.outputs.strict_control_ui_i18n }}",
    );
    expect(
      evaluateWorkflow(
        "${{ github.event_name == 'workflow_dispatch' && !inputs.release_gate && 'true' || 'false' }}",
        {
          eventName: "workflow_dispatch",
          releaseGate: false,
        },
      ),
    ).toBe("true");
    expect(
      evaluateWorkflow(
        "${{ github.event_name == 'workflow_dispatch' && !inputs.release_gate && 'true' || 'false' }}",
        {
          eventName: "workflow_dispatch",
          releaseGate: true,
        },
      ),
    ).toBe("false");
    expect(sourceStep["continue-on-error"]).toBeUndefined();
    const compatibilityWithoutVerify = runControlUiI18nSourceFixture({
      compatibilityTarget: true,
      hasVerifyScript: false,
    });
    expect(compatibilityWithoutVerify.status, compatibilityWithoutVerify.output).toBe(0);
    expect(compatibilityWithoutVerify.calls).toEqual([]);
    expect(compatibilityWithoutVerify.summary).toContain(
      "Skipping ui:i18n:verify: unavailable on the selected compatibility target.",
    );

    const currentWithoutVerify = runControlUiI18nSourceFixture({
      compatibilityTarget: false,
      hasVerifyScript: false,
    });
    expect(currentWithoutVerify.status).toBe(1);
    expect(currentWithoutVerify.calls).toEqual([]);
    expect(currentWithoutVerify.output).toContain(
      "ui:i18n:verify is required for non-compatibility targets.",
    );

    const currentWithVerify = runControlUiI18nSourceFixture({
      compatibilityTarget: false,
      hasVerifyScript: true,
    });
    expect(currentWithVerify.status, currentWithVerify.output).toBe(0);
    expect(currentWithVerify.calls).toEqual(["ui:i18n:verify"]);
    expect(localeStep["continue-on-error"]).toBe(
      "${{ needs.preflight.outputs.strict_control_ui_i18n != 'true' }}",
    );
    expect(localeStep.run).toBe("pnpm ui:i18n:check");
    expect(readFileSync(".github/workflows/full-release-validation.yml", "utf8")).toContain(
      'dispatch_child ci.yml "$dispatch_run_name"',
    );
  });

  it.each([
    { source: "success", parity: "success", strict: "true", result: "success" },
    { source: "success", parity: "failure", strict: "false", result: "success" },
    { source: "success", parity: "failure", strict: "true", result: "failure" },
    { source: "failure", parity: "success", strict: "false", result: "failure" },
    { source: "skipped", parity: "skipped", strict: "false", result: "failure" },
    { source: "success", parity: "skipped", strict: "false", result: "failure" },
    { source: "", parity: "success", strict: "false", result: "failure" },
    { source: "success", parity: "", strict: "false", result: "failure" },
  ])("settles shared i18n proof ($source/$parity, strict=$strict)", (entry) => {
    const step = readCiWorkflow().jobs["build-artifacts"].steps.find(
      (candidate: WorkflowStep) => candidate.id === "control_ui_i18n_result",
    );
    const root = tempDirs.make("openclaw-ci-shared-i18n-result-");
    const output = path.join(root, "output");
    const summary = path.join(root, "summary");
    const run = runWorkflowShellScript(step.run, {
      env: {
        ...process.env,
        SOURCE_RESULT: entry.source,
        PARITY_RESULT: entry.parity,
        STRICT_PARITY: entry.strict,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    expect(run.status, `${run.stdout}${run.stderr}`).toBe(entry.result === "success" ? 0 : 1);
    const outputs = readWorkflowOutputs(output);
    expect(outputs).toEqual({ result: entry.result });
    expect(readFileSync(summary, "utf8")).toContain(
      `source=${entry.source}, parity=${entry.parity}, strict=${entry.strict}`,
    );
    const gateRow = renderCiGateEnvironment(
      {
        preflightOutputs: {
          run_control_ui_i18n: "true",
          reuse_control_ui_i18n_setup: "true",
        },
        additionalNeeds: {
          "build-artifacts": {
            result: "success",
            outputs: { control_ui_i18n_result: expectDefined(outputs.result, "i18n result") },
          },
        },
      },
      { "control-ui-i18n": "skipped" },
    )
      .split("\n")
      .find((row) => row.startsWith("control-ui-i18n="));
    const gate = runCiGateFixture(
      `preflight=success|true\n${expectDefined(gateRow, "i18n gate row")}`,
    );
    expect(gate.status, `${gate.stdout}${gate.stderr}`).toBe(entry.result === "success" ? 0 : 1);
  });

  it.each([
    { reuse: "false", selected: "true", dedicated: "success", built: "failure", exitCode: 0 },
    { reuse: "false", selected: "true", dedicated: "failure", built: "success", exitCode: 1 },
    { reuse: "false", selected: "true", dedicated: "skipped", built: "success", exitCode: 1 },
    { reuse: "true", selected: "true", dedicated: "success", built: "", exitCode: 1 },
    { reuse: "true", selected: "true", dedicated: "success", built: "skipped", exitCode: 1 },
    { reuse: "false", selected: "false", dedicated: "skipped", built: "", exitCode: 0 },
  ])(
    "gates i18n selected=$selected reuse=$reuse dedicated=$dedicated built=$built",
    ({ reuse, selected, dedicated, built, exitCode }) => {
      const gateRow = renderCiGateEnvironment(
        {
          preflightOutputs: {
            run_control_ui_i18n: selected,
            reuse_control_ui_i18n_setup: reuse,
          },
          additionalNeeds: {
            "build-artifacts": {
              result: "success",
              outputs: { control_ui_i18n_result: built },
            },
          },
        },
        { "control-ui-i18n": dedicated },
      )
        .split("\n")
        .find((row) => row.startsWith("control-ui-i18n="));
      const gate = runCiGateFixture(
        `preflight=success|true\n${expectDefined(gateRow, "i18n gate row")}`,
      );
      expect(gate.status, `${gate.stdout}${gate.stderr}`).toBe(exitCode);
    },
  );

  it.each([
    { selected: false, exitCode: 0 },
    { selected: true, exitCode: 0 },
    { selected: true, exitCode: 1 },
    { selected: true, exitCode: 143 },
  ])(
    "runs the built SQLite verifier (selected=$selected, exit=$exitCode)",
    ({ selected, exitCode }) => {
      const workflow = readCiWorkflow();
      const additionalJob = workflow.jobs["check-additional-shard"];
      const additionalRunStep = requiredWorkflowStep(
        additionalJob.steps,
        "Run additional check shard",
      );
      const verifier = requiredWorkflowStep(
        workflow.jobs["build-artifacts"].steps,
        "Run built artifact checks",
      );
      const selection = expectDefined(
        verifier.run.match(
          /if \[ "\$RUN_SQLITE_SESSION_LIFECYCLE" = "true" \]; then\n[\s\S]*?\nfi/u,
        )?.[0],
        "scoped SQLite verifier invocation",
      );

      expect(readFrozenAdditionalCheckRows()).not.toContainEqual(
        expect.objectContaining({ group: "sqlite-session-flip-proof" }),
      );
      expect(additionalRunStep.run).toBe("bash .ci-harness/scripts/ci-additional-checks.sh");
      expect(readTrackedText("scripts/ci-additional-checks.sh")).not.toContain(
        "sqlite-session-flip-proof)",
      );
      expect(workflow.jobs["sqlite-session-lifecycle"]).toBeUndefined();
      expect(verifier.env.RUN_SQLITE_SESSION_LIFECYCLE).toBe(
        "${{ needs.preflight.outputs.run_sqlite_session_lifecycle }}",
      );
      expect(workflow.jobs["ci-gate"].needs).toContain("build-artifacts");
      expect(workflow.jobs["ci-gate"].needs).not.toContain("sqlite-session-lifecycle");
      const memoryBarrier = verifier.run.indexOf(
        "\nwait_checks\n",
        verifier.run.indexOf('run_verifier "startup-memory"'),
      );
      expect(verifier.run.indexOf(selection)).toBeGreaterThan(memoryBarrier);
      expect(verifier.run.indexOf(selection)).toBeLessThan(
        verifier.run.indexOf('start_check "channels"'),
      );
      const root = tempDirs.make("openclaw-sqlite-verifier-");
      mkdirSync(path.join(root, "scripts"));
      writeFileSync(
        path.join(root, "scripts/run-vitest.mjs"),
        `
      import { writeFileSync } from "node:fs";
      writeFileSync("invocation.json", JSON.stringify({
        args: process.argv.slice(2),
        prebuilt: process.env.OPENCLAW_E2E_USE_PREBUILT_DIST,
        watchdog: process.env.OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS,
      }));
      process.exit(${exitCode});
    `,
      );
      // Exercise the selected command at the existing verifier boundary. The full
      // wave's associative-array scheduler needs native CI's Bash for execution.
      const result = runWorkflowShellScript(
        `
      run_verifier() {
        printf '%s\\n' "$1" > verifier-name
        shift
        "$@"
      }
      ${selection}
    `,
        { cwd: root, env: { ...process.env, RUN_SQLITE_SESSION_LIFECYCLE: String(selected) } },
      );
      expect(result.status, result.stderr).toBe(selected ? exitCode : 0);
      expect(existsSync(path.join(root, "invocation.json"))).toBe(selected);
      if (selected) {
        expect(readFileSync(path.join(root, "verifier-name"), "utf8").trim()).toBe(
          "sqlite-session-lifecycle",
        );
        expect(JSON.parse(readFileSync(path.join(root, "invocation.json"), "utf8"))).toEqual({
          args: [
            "run",
            "--config",
            "test/vitest/vitest.e2e.config.ts",
            "test/scripts/sqlite-sessions-transcripts-flip-proof.built-cli.e2e.test.ts",
          ],
          prebuilt: "1",
          watchdog: "660000",
        });
      }
    },
  );

  it("projects narrow worker archives without changing the selected tests", () => {
    const tooling = {
      configs: ["test/vitest/vitest.tooling.config.ts"],
      includePatterns: ["test/scripts/test-projects.test.ts"],
    };
    const runtime = {
      configs: ["test/vitest/vitest.runtime-config.config.ts"],
      includePatterns: ["src/config/io.load-async.test.ts"],
    };
    const selections = [
      tooling,
      runtime,
      { groups: [tooling, runtime] },
      { ...tooling, pretestBuildMode: "runtime" },
      { groups: [{ ...tooling, requiresDist: true }] },
      { ...tooling, env: { OPENCLAW_NODE_TEST_VITEST_ARGS_JSON: '["--testNamePattern=proof"]' } },
      { ...tooling, includePatterns: ["unknown.test.ts"] },
      { targets: runtime.includePatterns },
      { configs: tooling.configs },
      { ...tooling, env: { OPENCLAW_NODE_TEST_VITEST_ARGS_JSON: null } },
    ];
    const result = runCiManifestFixture({
      bundledPlanner: true,
      eventName: "push",
      nodeTestShards: selections.map((selection, index) => ({
        checkName: `worker-${index}`,
        shardName: `worker-${index}`,
        runner: "ubuntu-24.04",
        requiresDist: false,
        ...selection,
      })),
    });
    expect(result.status, result.output).toBe(0);
    const rows = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include;
    expect(rows.map((row: { worker_cache_preset?: string }) => row.worker_cache_preset)).toEqual([
      "tooling",
      "runtime",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "runtime",
      undefined,
      undefined,
    ]);
    for (const [index, row] of rows.entries()) {
      const selection = selections[index]!;
      const plans = resolveShardPlans({
        OPENCLAW_NODE_TEST_TARGETS_JSON: JSON.stringify(row.targets),
        OPENCLAW_NODE_TEST_CONFIGS_JSON: JSON.stringify(row.configs),
        OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: row.groups_gzip_base64,
        OPENCLAW_NODE_TEST_INCLUDE_PATTERNS_JSON: JSON.stringify(row.includePatterns),
      });
      expect(
        plans.flatMap((plan) =>
          plan.kind === "target" ? [plan.target] : (plan.plan.includePatterns ?? []),
        ),
      ).toEqual(
        "groups" in selection
          ? selection.groups!.flatMap((group) => group.includePatterns)
          : "targets" in selection
            ? selection.targets
            : "includePatterns" in selection
              ? selection.includePatterns
              : [],
      );
    }
  });

  it("keeps docs i18n CI on the workflow-owned Go toolchain", () => {
    const workflow = readCiWorkflow();
    const nodeTestJob = workflow.jobs["checks-node-core-test-nondist-shard"];
    const setupGoStep = requiredWorkflowStep(nodeTestJob.steps, "Setup Go for docs i18n");
    const verifyGoStep = requiredWorkflowStep(nodeTestJob.steps, "Verify docs i18n Go toolchain");
    const resolveGoCacheStep = requiredWorkflowStep(
      nodeTestJob.steps,
      "Resolve docs i18n Go cache",
    );
    const restoreGoCacheStep = requiredWorkflowStep(
      nodeTestJob.steps,
      "Restore docs i18n Go cache",
    );
    const saveGoCacheStep = requiredWorkflowStep(nodeTestJob.steps, "Save docs i18n Go cache");
    expect(setupGoStep).toMatchObject({
      if: "matrix.requires_go == true",
      uses: SETUP_GO_V6,
      with: {
        cache: false,
        "go-version": "1.27.3",
      },
    });
    expect(setupGoStep.with).not.toHaveProperty("go-version-file");
    expect(resolveGoCacheStep).toMatchObject({
      if: "matrix.requires_go == true && needs.preflight.outputs.cache_mode != 'off'",
      env: {
        DEPENDENCY_HASH: "${{ hashFiles('scripts/docs-i18n/go.sum') }}",
      },
    });
    expect(resolveGoCacheStep.run).toContain(
      "key=setup-go-${RUNNER_OS}-${arch}-${image_prefix}go-${version#go}-${DEPENDENCY_HASH}",
    );
    expect(restoreGoCacheStep).toMatchObject({
      if: "matrix.requires_go == true && needs.preflight.outputs.cache_mode != 'off'",
      uses: CACHE_V5,
    });
    expect(saveGoCacheStep).toMatchObject({
      if: expect.stringContaining("needs.preflight.outputs.cache_write_allowed == 'true'"),
      uses: CACHE_SAVE_V5,
    });
    expect(verifyGoStep).toMatchObject({
      if: "matrix.requires_go == true",
      run: 'test "$(go env GOVERSION)" = "go1.27.3"',
    });

    const goMod = readTrackedText("scripts/docs-i18n/go.mod");
    expect(goMod).toMatch(/^go 1\.26\.0$/mu);
    expect(goMod).toMatch(/^toolchain go1\.27\.3$/mu);

    const tooling = {
      configs: ["test/vitest/vitest.tooling.config.ts"],
      shard_name: "core-tooling-1",
    };
    const goTest = "test/scripts/docs-i18n.test.ts";
    const otherTest = "test/scripts/ci-git-owner.test.ts";
    const selections = [
      { includePatterns: [goTest] },
      { includePatterns: [otherTest] },
      { includePatterns: ["test/scripts/docs-*.test.ts"] },
      { targets: [goTest] },
      { targets: [otherTest] },
      {},
      { groups: [{ ...tooling, includePatterns: [otherTest] }] },
      {
        groups: [
          { ...tooling, includePatterns: [otherTest] },
          { ...tooling, includePatterns: [goTest] },
        ],
      },
      { groups: [{ ...tooling, configs: ["test/vitest/legacy-tooling.config.ts"] }] },
      { groups: [{ ...tooling, configs: ["test/vitest/vitest.tooling-isolated.config.ts"] }] },
      { groups: [{ ...tooling, configs: ["test/vitest/vitest.tooling-docker.config.ts"] }] },
      {
        groups: [
          {
            ...tooling,
            configs: [
              "test/vitest/vitest.tooling-docker.config.ts",
              "test/vitest/vitest.tooling-isolated.config.ts",
            ],
          },
        ],
      },
      {
        groups: [
          {
            ...tooling,
            configs: [...tooling.configs, "test/vitest/vitest.tooling-isolated.config.ts"],
          },
        ],
      },
      {
        groups: [
          {
            ...tooling,
            configs: [
              "test/vitest/vitest.tooling-isolated.config.ts",
              "test/vitest/legacy-tooling.config.ts",
            ],
          },
        ],
      },
      { groups: [{ ...tooling, configs: undefined }] },
      {
        groups: [
          {
            ...tooling,
            configs: ["test/vitest/vitest.tooling-isolated.config.ts"],
            includePatterns: [goTest],
          },
        ],
      },
    ];
    const result = runCiManifestFixture({
      bundledPlanner: true,
      nodeTestShards: selections.map((selection, index) =>
        Object.assign(
          {
            checkName: `tooling-${index}`,
            configs: tooling.configs,
            requiresDist: false,
            runner: "ubuntu-24.04",
            shardName: "groups" in selection ? "compact-small-1" : "core-tooling-1",
          },
          selection,
        ),
      ),
    });
    expect(result.status, result.output).toBe(0);
    const matrix = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix") as {
      include: { requires_go: boolean }[];
    };
    expect(matrix.include.map((row) => row.requires_go)).toEqual([
      true,
      false,
      true,
      true,
      false,
      true,
      false,
      true,
      true,
      false,
      false,
      false,
      true,
      true,
      true,
      true,
    ]);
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
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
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
      expect(manifest.status, manifest.output).toBe(0);
      const [row] = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
      expect(row).toMatchObject({
        check_name: "checks-node-compact-small-1",
        groups_gzip_base64: expect.any(String),
      });
      // Only the grouped fixture selects the full infra suite, including its Bun child.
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
        eventName,
        matrix: row,
        repository: "openclaw/openclaw",
        runAttempt: 1,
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
      // Raw fallback uses null for absent overrides; packed groups omit them.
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
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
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
      expect(manifest.status, manifest.output).toBe(0);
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
      for (const field of ["shard_name", "git_commits", "requires_dist"]) {
        expect(row).not.toHaveProperty(field);
      }
      for (const field of [
        "requires_bun",
        "requires_go",
        "requires_ripgrep",
        "requires_sandbox_image",
      ]) {
        expect(row[field]).not.toBe(false);
      }
      for (const field of ["groups", "configs", "includePatterns"]) {
        expect(row).not.toHaveProperty(field);
      }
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
      eventName: "workflow_dispatch" as const,
      matrix: { groups_pool: "pool-1", groups_index: index },
      preflightOutputs: { node_test_group_pools_json: JSON.stringify({ "pool-1": pool }) },
      repository: "openclaw/openclaw",
      runAttempt: 1,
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
    { eventName: "schedule", runId: "invalid", selected: ["first-cli"] },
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
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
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
      expect(manifest.status, manifest.output).toBe(0);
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
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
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
      expect(manifest.status, manifest.output).toBe(0);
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
              eventName: "schedule",
              runAttempt: 1,
              repository: "openclaw/openclaw",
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
    const manifest = runCiManifestFixture({
      bundledPlanner: true,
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
    expect(manifest.status, manifest.output).toBe(0);
    const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
    expect(rows).toHaveLength(6);
    expect(rows.flatMap((row: { targets: string[] }) => row.targets)).toEqual(targets);
    for (const row of rows) {
      expect(row.target_volumes_gzip_base64.length).toBeLessThanOrEqual(60_000);
      expect(decodeNodeTestGroups(row.target_volumes_gzip_base64)).toHaveLength(row.targets.length);
    }
    // Count the complete emitted manifest (all matrices, pools and scalar outputs), not
    // each descriptor separately; preserve half the 524,288 UTF-16 budget for other steps.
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
          eventName: "pull_request",
          runAttempt: 1,
          repository: "openclaw/openclaw",
          steps,
        });
        return `${name}=${value ?? ""}\n`;
      })
      .join("");
    // Project every declared job output, including aliases and non-manifest producers.
    expect(combined.length).toBeLessThan(524_288);
  });

  it.each([
    { policy: "node", fullPlan: true },
    { policy: "dual-all", fullPlan: true },
    { policy: "bun-all", fullPlan: true },
    { policy: "node", fullPlan: false },
  ])(
    "carries direct-target volume without changing $policy execution (full plan=$fullPlan)",
    async ({ policy, fullPlan }) => {
      const byText = (a: unknown, b: unknown) => String(a).localeCompare(String(b));
      const expectUnknown = (rows: { full: unknown; selected: unknown }[]) =>
        expect(rows.every((row) => row.full === null && row.selected === null)).toBe(true);
      const runtimes =
        policy === "dual-all" ? ["node", "bun"] : [policy === "node" ? "node" : "bun"];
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
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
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
      expect(manifest.status, manifest.output).toBe(0);
      // This is the entire manifest output file, including every matrix and pool, in UTF-16
      // characters. Leave half the aggregate 524,288 budget for other preflight producers.
      expect(manifest.outputChars).toBeLessThan(262_144);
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
        expect(packed.length).toBeLessThanOrEqual(60_000);
        const env = {
          ...process.env,
          ...normalEnv,
          // Exercise the whole policy, not the runtime split of the enclosing CI job.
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
              ...decodeNodeTestGroups(packed),
            ]),
            encodeNodeTestGroups([
              ...decodeNodeTestGroups(packed),
              ...rowTargets.map((target) => ({ target })),
            ]),
            encodeNodeTestGroups(rowTargets.map((target) => ({ target: `unmatched:${target}` }))),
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
          if (policy === "node" && fullPlan) {
            for (const [field, value] of [
              ["config", "unmatched.config.ts"],
              ["runtime", "unmatched"],
              ["engine", "unmatched"],
              ["argsDigest", "f".repeat(64)],
              ["environment", "f".repeat(64)],
            ] as const) {
              const mismatched = encodeNodeTestGroups(
                plans.flatMap((plan) =>
                  plan.kind === "target" && plan.volume
                    ? [
                        {
                          target: plan.target,
                          configs: plan.configs,
                          volume: {
                            ...plan.volume,
                            entries: plan.volume.entries.map((entry) => ({
                              ...entry,
                              [field]: value,
                            })),
                          },
                        },
                      ]
                    : [],
                ),
              );
              const rejected = await run(
                resolveShardPlans({
                  ...env,
                  OPENCLAW_NODE_TEST_TARGET_VOLUMES_GZIP_BASE64: mismatched,
                }),
                false,
                mismatched,
              );
              expect(runChild.mock.calls).toEqual(calls);
              expect(rejected).toHaveLength(measured.length);
              expectUnknown(rejected);
            }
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
    const planner = pathToFileURL(path.resolve("scripts/lib/ci-changed-node-test-plan.mts")).href;
    const sourceRoot = process.cwd();
    const normalEnv = {
      CI: "true",
      GITHUB_ACTIONS: "true",
      OPENCLAW_CI_TEST_RUNTIME: "node",
      OPENCLAW_CI_TEST_RUNTIME_POLICY: "node",
      // The enclosing test runner owns these filters; ordinary CI shards do not inherit them.
      OPENCLAW_VITEST_INCLUDE_FILE: "",
      OPENCLAW_VITEST_POST_SHARD_INCLUDE_FILE: "",
      OPENCLAW_NODE_TEST_VITEST_ARGS_JSON: "[]",
    };
    const manifest = runCiManifestFixture({
      bundledPlanner: true,
      nodeTestShards: volumeFullPlan(targets, "blacksmith"),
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
    expect(manifest.status, manifest.output).toBe(0);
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
          expect(entry.runtime).toBe("node");
          expect(entry.full).not.toBeNull();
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
    const ungrouped = runCiManifestFixture({
      bundledPlanner: true,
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
    expect(ungrouped.status, ungrouped.output).toBe(0);
    expect(ungrouped.outputs.frozen_target).toBe("true");
    expect(ungrouped.outputs.compatibility_target).toBe("false");
    const rows = readJsonOutput(ungrouped.outputs, "checks_node_core_nondist_matrix").include;
    expect(rows).toEqual([expect.objectContaining({ check_name: "bundled-node-plan" })]);
    expect(rows[0]).not.toHaveProperty("groups_gzip_base64");
    expect(rows[0].includePatterns).toEqual(["src/legacy.test.ts"]);
    expect(rows[0].env).toEqual({ OPENCLAW_VITEST_MAX_WORKERS: "2" });

    const grouped = runCiManifestFixture({
      bundledPlanner: true,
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
    expect(grouped.status, grouped.output).toBe(0);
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
      eventName: "workflow_dispatch" as const,
      matrix: row,
      repository: "openclaw/openclaw",
      runAttempt: 1,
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
    const result = runCiManifestFixture({
      bundledPlanner: true,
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
    expect(result.status, result.output).toBe(0);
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

  it("provisions pinned Bun for Node-hosted code generation, retained imports, and native filesystem copies", () => {
    const nativeFilesystem = "src/agents/worktrees/filesystem-native.test.ts";
    const agentsSupport = "test/vitest/vitest.agents-support.config.ts";
    const retainedImports = "src/infra/update-retained-runtime-imports.process.test.ts";
    const infra = "test/vitest/vitest.infra.config.ts";
    const codegen = "test/scripts/bun-standalone-codegen.test.ts";
    const unrelated = "test/scripts/ci-git-owner.test.ts";
    const tooling = "test/vitest/vitest.tooling.config.ts";
    const selections = [
      { targets: [codegen] },
      { includePatterns: [codegen] },
      { includePatterns: ["test/scripts/bun-*.test.ts"] },
      { groups: [{ configs: [tooling], includePatterns: [codegen] }] },
      { configs: [tooling] },
      { configs: [infra], targets: [retainedImports] },
      { configs: [infra], includePatterns: [retainedImports] },
      { configs: [infra], includePatterns: ["src/infra/update-retained-*.test.ts"] },
      {
        groups: [
          {
            configs: [infra],
            includePatterns: [retainedImports],
            shard_name: "core-runtime-infra-system-runtime-hosted-2",
          },
        ],
      },
      { configs: [infra] },
      { configs: [agentsSupport], targets: [nativeFilesystem] },
      { configs: [agentsSupport], includePatterns: [nativeFilesystem] },
      { configs: [agentsSupport], includePatterns: ["src/agents/worktrees/*.test.ts"] },
      { groups: [{ configs: [agentsSupport], includePatterns: [nativeFilesystem] }] },
      { configs: [agentsSupport] },
      { groups: [{ configs: [agentsSupport], shard_name: "agentic-agents-support" }] },
      { configs: [agentsSupport], targets: ["src/agents/worktrees/filesystem-refs.test.ts"] },
      {
        groups: [
          {
            configs: [agentsSupport],
            includePatterns: ["src/agents/worktrees/filesystem-refs.test.ts"],
          },
        ],
      },
      { configs: [infra], includePatterns: ["src/infra/update-retained-runtime.test.ts"] },
      {
        groups: [
          { configs: [infra], includePatterns: ["src/infra/update-retained-runtime.test.ts"] },
        ],
      },
      { includePatterns: [unrelated] },
      { groups: [{ configs: [tooling], includePatterns: [unrelated] }] },
      { configs: ["test/vitest/vitest.tooling-isolated.config.ts"] },
    ];
    const result = runCiManifestFixture({
      bundledPlanner: true,
      bunTestRuntime: false,
      nodeTestShards: selections.map((selection, index) =>
        Object.assign(
          {
            checkName: `codegen-${index}`,
            configs: [tooling],
            requiresDist: false,
            runner: "ubuntu-24.04",
            shardName: "core-tooling-1",
          },
          selection,
        ),
      ),
    });
    expect(result.status, result.output).toBe(0);
    const rows = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include;
    expect(rows).toHaveLength(selections.length);
    for (let index = 0; index < selections.length; index += 1) {
      expect(Boolean(rows[index].requires_bun), JSON.stringify(selections[index])).toBe(index < 16);
      expect(rows[index].test_runtime_policy).toBe("node");
    }
  });

  it("provisions ripgrep for filesystem, SQLite ratchet, and native PR wrapper selections", () => {
    const contract = "src/agents/filesystem-tools-output-contract.test.ts";
    const nativeTools = "src/agents/sessions/tools/index.test.ts";
    const bytePaths = "src/agents/sessions/tools/grep.byte-path.test.ts";
    const sqliteRatchet = "test/scripts/check-database-worker-ratchet.test.ts";
    const prSuccessor = "test/scripts/pr-baseline-successor.test.ts";
    const prSigning = "test/scripts/pr-baseline-signing.test.ts";
    const prContinuation = "test/scripts/pr-correction-continuation.test.ts";
    const prPublication = "test/scripts/pr-baseline-publication.test.ts";
    const unrelated = "src/agents/run-wait.test.ts";
    const selections = [
      { targets: [contract] },
      { includePatterns: [contract] },
      { includePatterns: ["src/agents/filesystem-*.test.ts"] },
      { targets: [nativeTools] },
      { targets: [bytePaths] },
      { includePatterns: [bytePaths] },
      { groups: [{ shard_name: "agentic-agents-support", targets: [bytePaths] }] },
      { groups: [{ shard_name: "agentic-agents-support", includePatterns: [bytePaths] }] },
      { targets: [sqliteRatchet] },
      { includePatterns: [sqliteRatchet] },
      { includePatterns: ["test/scripts/check-*-ratchet.test.ts"] },
      { groups: [{ shard_name: "core-tooling-1", includePatterns: [sqliteRatchet] }] },
      { targets: [prSuccessor] },
      { includePatterns: [prSuccessor] },
      { groups: [{ shard_name: "core-tooling-12", includePatterns: [prSuccessor] }] },
      { targets: [prSigning] },
      { includePatterns: [prSigning] },
      { groups: [{ shard_name: "core-tooling-9", includePatterns: [prSigning] }] },
      { targets: [prContinuation] },
      { includePatterns: [prContinuation] },
      { groups: [{ shard_name: "core-tooling-11", includePatterns: [prContinuation] }] },
      { targets: [prPublication] },
      { includePatterns: [prPublication] },
      { groups: [{ shard_name: "core-tooling-11", includePatterns: [prPublication] }] },
      { includePatterns: [unrelated] },
      { shardName: "agentic-agents-core-runtime" },
      { shardName: "agentic-agents-support" },
      { shardName: "agentic-agents-core-runtime", includePatterns: [unrelated] },
      { groups: [{ shard_name: "agentic-agents-core-runtime", includePatterns: [contract] }] },
      { groups: [{ shard_name: "agentic-agents-support", includePatterns: [nativeTools] }] },
      { groups: [{ shard_name: "agentic-agents-core-runtime", includePatterns: [unrelated] }] },
      { groups: [{ shard_name: "agentic-agents-core-runtime" }] },
    ];
    const result = runCiManifestFixture({
      bundledPlanner: true,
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
    expect(result.status, result.output).toBe(0);
    const matrix = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix") as {
      include: { requires_ripgrep?: boolean }[];
    };
    expect(matrix.include.map((row) => Boolean(row.requires_ripgrep))).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
      true,
      true,
      false,
      true,
      true,
      false,
      true,
    ]);
  });

  it("prepares the Docker sandbox image only for selected container E2E cases", () => {
    const sandboxExec = "test/e2e/qa-lab/runtime/agent-sandboxed-exec-behavior.e2e.test.ts";
    const workspaceIsolation =
      "test/e2e/qa-lab/runtime/openclaw-sandbox-workspace-isolation.e2e.test.ts";
    const unrelated = "src/agents/run-wait.test.ts";
    const selections = [
      { targets: [sandboxExec] },
      { includePatterns: [workspaceIsolation] },
      { includePatterns: ["test/e2e/qa-lab/runtime/*sandbox*.e2e.test.ts"] },
      { groups: [{ shard_name: "sandbox", targets: [sandboxExec] }] },
      { targets: [unrelated] },
      { includePatterns: [unrelated] },
      { configs: ["test/vitest/vitest.e2e.config.ts"] },
    ];
    const result = runCiManifestFixture({
      bundledPlanner: true,
      nodeTestShards: selections.map((selection, index) =>
        Object.assign(
          {
            checkName: `sandbox-${index}`,
            configs: ["test/vitest/vitest.agents-core.config.ts"],
            requiresDist: false,
            runner: "ubuntu-24.04",
            shardName: "compact-small-1",
          },
          selection,
        ),
      ),
    });
    expect(result.status, result.output).toBe(0);
    const matrix = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix") as {
      include: { requires_sandbox_image?: boolean }[];
    };
    expect(matrix.include.map((row) => Boolean(row.requires_sandbox_image))).toEqual([
      true,
      true,
      true,
      true,
      false,
      false,
      true,
    ]);

    const nodeTestJob = readCiWorkflow().jobs["checks-node-core-test-nondist-shard"];
    const imageStep = requiredWorkflowStep(nodeTestJob.steps, "Prepare Docker sandbox image");
    expect(imageStep.if).toBe("matrix.requires_sandbox_image == true && runner.os == 'Linux'");
    expect(imageStep.run).toContain("scripts/sandbox-setup.sh");
    expect(nodeTestJob.steps.indexOf(imageStep)).toBeLessThan(
      nodeTestJob.steps.findIndex((step: WorkflowStep) => step.name === "Run Node test shard"),
    );
  });

  it("provisions native OAuth binaries for selected Gateway proof rows", () => {
    const target = "test/e2e/qa-lab/runtime/codex-native-command-auth.e2e.test.ts";
    const result = runCiManifestFixture({
      bundledPlanner: true,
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
    expect(result.status, result.output).toBe(0);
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

  it("emits one final CI gate after every selected lane", () => {
    const workflow = readCiWorkflow();
    const gate = workflow.jobs["ci-gate"];
    const requiredJobs = ["preflight", "security-fast"];
    const selectedJobs = [
      "check-plan",
      "build-artifacts",
      "control-ui-performance",
      "native-i18n",
      "checks-ui",
      "checks-ui-e2e",
      "checks-ui-e2e-real-gateway",
      "control-ui-i18n",
      "checks-baseline-ratchets",
      "checks-fast-core",
      "qa-smoke-ci-profile",
      "checks-fast-plugin-contracts-shard",
      "checks-fast-channel-contracts-shard",
      "checks-node-compat",
      "checks-node-core-test-nondist-shard",
      "check-shard",
      "check-lint-hosted-core-shard",
      "check-lint-hosted-extension-shard",
      "check-test-types-hosted-core-shard",
      "check-additional-shard",
      "check-extension-package-boundary",
      "check-docs",
      "skills-python",
      "checks-windows",
      "macos-node",
      "macos-swift",
      "macos-swift-packages",
      "ios-build",
      "ios-screenshot-capture",
      "ios-screenshot-evidence",
      "android",
      "android-screenshots",
      "android-access-native",
      "docker-seed-e2e",
      "published-driver-update",
      "postgres-conformance",
      "pr-failure-report",
    ];

    expect(workflow.on.pull_request).not.toHaveProperty("paths-ignore");
    expect(gate.name).toBe("openclaw/ci-gate");
    expect(gate.needs).toEqual([...requiredJobs, ...selectedJobs]);
    // Every workload is gated; the release-only receipt sealer runs after this gate.
    expect(gate.needs.toSorted()).toEqual(
      Object.keys(workflow.jobs)
        .filter((job) => job !== "ci-gate" && job !== "seal_release_child_evidence")
        .toSorted(),
    );
    expect(gate.permissions).toEqual({ contents: "read" });

    const verifyStep = requiredWorkflowStep(gate.steps, "Verify selected CI lanes");
    const resultRows: string[] = verifyStep.env.JOB_RESULTS.trim().split("\n");
    expect(resultRows.slice(0, requiredJobs.length)).toEqual(
      requiredJobs.map((job) => `${job}=\${{ needs.${job}.result }}|true`),
    );
    for (const job of selectedJobs) {
      if (job === "control-ui-i18n") {
        expect(verifyStep.env.JOB_RESULTS).toContain(
          "control-ui-i18n=${{ needs.preflight.outputs.reuse_control_ui_i18n_setup == 'true' && (needs.build-artifacts.outputs.control_ui_i18n_result || 'missing') || needs.control-ui-i18n.result }}|",
        );
        continue;
      }
      expect(verifyStep.env.JOB_RESULTS).toContain(
        job === "pr-failure-report"
          ? "pr-failure-report=${{ (github.run_attempt != 1 || needs.preflight.outputs.run_checks_node_core_nondist != 'true') && 'skipped' || needs.pr-failure-report.result }}|"
          : `${job}=\${{ needs.${job}.result }}|`,
      );
    }
    expect(resultRows).toHaveLength(gate.needs.length);
  });

  it("ci-gate selection projections match their owning job predicates", () => {
    const workflow = readCiWorkflow();
    const step = requiredWorkflowStep(workflow.jobs["ci-gate"].steps, "Verify selected CI lanes");
    const rows: string[] = step.env.JOB_RESULTS.trim().split("\n").slice(2);
    for (const row of rows) {
      const match = expectDefined(
        row.match(/^([\w-]+)=\$\{\{ .*?needs\.([\w-]+)\.result.*? \}\}\|\$\{\{ (.+) \}\}$/u),
        row,
      );
      const job = expectDefined(match[1], row);
      const selection = expectDefined(match[3], row);
      expect(match[2], row).toBe(job);
      if (job === "control-ui-i18n") {
        expect(selection).toBe("needs.preflight.outputs.run_control_ui_i18n");
        expect(workflow.jobs[job].if).toBe(
          "needs.preflight.outputs.run_control_ui_i18n == 'true' && needs.preflight.outputs.reuse_control_ui_i18n_setup != 'true'",
        );
        continue;
      }
      if (job === "pr-failure-report") {
        // Report unsuccessful PR checks; gate eligibility preserves the original allowance.
        expect(selection).toBe(
          "github.event_name == 'pull_request' && github.run_attempt == 1 && github.repository == 'openclaw/openclaw' && needs.preflight.outputs.run_checks_node_core_nondist == 'true' && (contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled'))",
        );
        continue;
      }
      // Gate inputs duplicate eligibility, never dependency status or cancellation.
      // Bind that projection to its owner so a routing change cannot leave stale selection.
      const eligible = workflow.jobs[job].if
        .replace(/^\$\{\{\s*|\s*\}\}$/gu, "")
        .replace(/!cancelled\(\)\s*&&\s*(?:(?:always\(\)|!failure\(\))\s*&&\s*)?/gu, "")
        .replace(
          /^\(needs\.preflight\.outputs\.shared_sdk_declarations != 'true' \|\| needs\.check-extension-package-boundary\.outputs\.artifact_id != ''\)\s*&&\s*/u,
          "",
        )
        .replace(
          /^\(needs\.preflight\.outputs\.run_check_plan != 'true' \|\| needs\.check-plan\.outputs\.check_matrix != ''\)\s*&&\s*/u,
          "",
        )
        .replace(/^\((.*)\)$/u, "$1")
        .replace(/!cancelled\(\) && needs\.preflight\.result == 'success' && /u, "")
        .replace(
          /always\(\)\s*&&\s*|!github.event.pull_request.draft\s*&&\s*|needs.preflight.result == 'success'\s*&&\s*/gu,
          "",
        )
        .replace(/needs\.build-artifacts\.outputs\.published_driver_artifact_id != ''\s*&&\s*/u, "")
        .replace(
          /\s*&&\s*\(needs\.build-artifacts\.result == 'success' \|\| needs\.build-artifacts\.result == 'skipped'\)$/u,
          "",
        )
        .replace(/!cancelled\(\)\s*&&\s*/gu, "")
        .replace(/\s*&&\s*!github.event.pull_request.draft$/u, "")
        .replace(/\s+/gu, " ")
        .trim();
      const projected = /^needs\.preflight\.outputs\.\w+$/u.test(selection)
        ? `${selection} == 'true'`
        : selection;
      expect(projected, job).toBe(eligible);
    }
  });

  it.each([
    { eventName: "pull_request", sameRevision: true, result: "success", exitCode: 0 },
    { eventName: "schedule", sameRevision: true, result: "failure", exitCode: 1 },
    { eventName: "pull_request", sameRevision: true, result: "skipped", exitCode: 1 },
    { eventName: "workflow_dispatch", sameRevision: false, result: "skipped", exitCode: 0 },
  ] as const)(
    "gates published-driver $eventName sameRevision=$sameRevision result=$result",
    ({ eventName, sameRevision, result, exitCode }) => {
      const revision = "a".repeat(40);
      const gate = runCiGateFixture(
        renderCiGateEnvironment(
          {
            eventName,
            sha: revision,
            preflightOutputs: {
              run_published_driver_update: "true",
              checkout_revision: sameRevision ? revision : "b".repeat(40),
            },
          },
          { "published-driver-update": result },
        ),
      );
      expect(gate.status, `${gate.stdout}${gate.stderr}`).toBe(exitCode);
    },
  );

  it("captures all iOS families in one native job and retains phase and resource diagnostics", () => {
    const capture = readCiWorkflow().jobs["ios-screenshot-capture"];
    expect(capture.strategy).toBeUndefined();
    const step = capture.steps.find(
      (candidate: WorkflowStep) => candidate.id === "device_screenshots",
    );
    expect(step.run.trim()).toBe(
      'node scripts/ios-resource-timeline.mjs --output "$RUNNER_TEMP/ios-resource-timeline.jsonl" -- \\\n  pnpm ios:screenshots',
    );
    expect(step.env).toEqual({ OPENCLAW_SNAPSHOT_DIAGNOSTICS: "1" });
    const diagnostics = requiredWorkflowStep(
      capture.steps,
      "Upload iOS screenshot timing diagnostics",
    );
    expect(diagnostics.if).toBe("always()");
    expect(diagnostics.with.path.trim().split("\n")).toEqual([
      "apps/ios/build/SnapshotLogs/*.log",
      "apps/ios/build/screenshot-diagnostics.json",
      "${{ runner.temp }}/ios-resource-timeline.jsonl",
    ]);
  });

  it("reduces iOS screenshots only after the combined capture succeeded", () => {
    const reducer = readCiWorkflow().jobs["ios-screenshot-evidence"];
    // The reducer accepts capture evidence retained from earlier attempts. The implicit
    // success() gate keeps such an artifact from standing in for a failed capture rerun.
    expect(reducer.needs).toContain("ios-screenshot-capture");
    expect(reducer.if).not.toMatch(/\b(?:always|cancelled|failure|success)\(\)/u);
  });

  it.skipIf(process.platform === "win32").each<{
    label: string;
    context: Partial<Parameters<typeof evaluateWorkflowExpression>[1]>;
    expected: Record<string, boolean>;
  }>([
    {
      label: "same-repo Blacksmith PR with screenshot inputs",
      context: { eventName: "pull_request" },
      expected: {
        "checks-node-compat": false,
        "ios-build": true,
        "ios-screenshot-capture": true,
      },
    },
    {
      label: "canonical Blacksmith push with screenshot inputs",
      context: { eventName: "push" },
      expected: {
        "checks-node-compat": false,
        "ios-build": true,
        "ios-screenshot-capture": true,
      },
    },
    {
      label: "GitHub push",
      context: { eventName: "push", runnerProfile: "github" },
      expected: {
        "check-lint-hosted-core-shard": true,
        "check-lint-hosted-extension-shard": false,
        "check-test-types-hosted-core-shard": true,
      },
    },
    {
      label: "hybrid PR",
      context: { eventName: "pull_request", runnerProfile: "hybrid" },
      expected: {
        "check-lint-hosted-core-shard": true,
        "check-lint-hosted-extension-shard": true,
      },
    },
    {
      label: "hybrid release gate keeps its existing lint owner",
      context: { releaseGate: true, runnerProfile: "hybrid" },
      expected: { "check-lint-hosted-extension-shard": false },
    },
    {
      label: "hybrid qualification keeps automatic lint stripes",
      context: {
        releaseGate: true,
        runnerProfile: "hybrid",
        preflightOutputs: { ci_qualification: "true" },
      },
      expected: { "check-lint-hosted-extension-shard": true },
    },
    {
      label: "targeted core test PR",
      context: {
        eventName: "pull_request",
        runnerProfile: "hybrid",
        preflightOutputs: { changed_core_test_paths_json: '["src/commands/doctor.test.ts"]' },
      },
      expected: {
        "check-shard": true,
        "check-additional-shard": true,
        "check-lint-hosted-core-shard": true,
        "check-lint-hosted-extension-shard": true,
        "check-test-types-hosted-core-shard": true,
      },
    },
    {
      label: "Blacksmith has no hosted stripes",
      context: { frozenTarget: true },
      expected: {
        "check-lint-hosted-core-shard": false,
        "check-lint-hosted-extension-shard": false,
        "check-test-types-hosted-core-shard": false,
      },
    },
    {
      label: "frozen target without hosted capability",
      context: { frozenTarget: true, hostedRunnerProfileContract: false, runnerProfile: "github" },
      expected: {
        "check-lint-hosted-core-shard": false,
        "check-lint-hosted-extension-shard": false,
        "check-test-types-hosted-core-shard": false,
      },
    },
    {
      label: "frozen target with hosted capability",
      context: { frozenTarget: true, runnerProfile: "hybrid" },
      expected: {
        "check-lint-hosted-core-shard": true,
        "check-lint-hosted-extension-shard": false,
        "check-test-types-hosted-core-shard": true,
      },
    },
    {
      label: "current target needs no capability fallback",
      context: { hostedRunnerProfileContract: false, runnerProfile: "github" },
      expected: { "check-lint-hosted-core-shard": true },
    },
    {
      label: "hosted checks out of scope",
      context: { runnerProfile: "hybrid", preflightOutputs: { run_check: "false" } },
      expected: {
        "check-shard": false,
        "check-lint-hosted-core-shard": false,
        "check-lint-hosted-extension-shard": false,
        "check-test-types-hosted-core-shard": false,
      },
    },
    {
      label: "compatibility target",
      context: { preflightOutputs: { compatibility_target: "true" } },
      expected: {
        "checks-ui": true,
        "checks-ui-e2e": false,
        "checks-ui-e2e-real-gateway": false,
        "ios-screenshot-capture": false,
      },
    },
    {
      label: "current target",
      context: {},
      expected: {
        "checks-ui-e2e": true,
        "checks-ui-e2e-real-gateway": true,
        "ios-screenshot-capture": false,
        "checks-node-compat": true,
      },
    },
    {
      label: "RunsOn qualification retains PR compatibility scope",
      context: {
        releaseGate: true,
        runnerProfile: "hybrid",
        preflightOutputs: { node_runner_backend: "runson" },
      },
      expected: {
        "checks-node-compat": false,
        "check-lint-hosted-extension-shard": true,
      },
    },
    {
      label: "manual Node 22 without artifacts",
      context: { preflightOutputs: { run_build_artifacts: "false" } },
      expected: { "checks-node-compat": false },
    },
    {
      label: "UI performance without runtime artifact changes",
      context: {
        preflightOutputs: { run_control_ui_performance: "true", run_build_artifacts: "false" },
      },
      expected: { "control-ui-performance": true },
    },
    {
      label: "unrelated runtime build skips UI performance",
      context: {
        preflightOutputs: { run_control_ui_performance: "false", run_build_artifacts: "true" },
      },
      expected: { "control-ui-performance": false },
    },
    {
      label: "UI performance outside build and UI scope",
      context: {
        preflightOutputs: {
          run_control_ui_performance: "false",
          run_build_artifacts: "false",
          run_ui_tests: "false",
        },
      },
      expected: { "control-ui-performance": false },
    },
    {
      label: "Android capture on relevant PR",
      context: { eventName: "pull_request", preflightOutputs: { run_android_screenshots: "true" } },
      expected: { "android-screenshots": true },
    },
    {
      label: "Android capture outside PR scope",
      context: {
        eventName: "pull_request",
        preflightOutputs: { run_android_screenshots: "false" },
      },
      expected: { "android-screenshots": false },
    },
    {
      label: "Android capture on ordinary manual CI",
      context: { preflightOutputs: { run_android_screenshots: "false" } },
      expected: { "android-screenshots": false },
    },
    {
      label: "Android capture excludes hourly main",
      context: {
        eventName: "schedule",
        preflightOutputs: { validation_tier: "main", run_android_screenshots: "true" },
      },
      expected: { "android-screenshots": false },
    },
    {
      label: "Android capture excludes compatibility targets",
      context: {
        preflightOutputs: { compatibility_target: "true", run_android_screenshots: "true" },
      },
      expected: { "android-screenshots": false },
    },
    {
      label: "Android capture excludes npm release scope",
      context: {
        preflightOutputs: { release_scope: "npm-stable", run_android_screenshots: "true" },
      },
      expected: { "android-screenshots": false },
    },
    {
      label: "Android release gate without capture inputs",
      context: { releaseGate: true, preflightOutputs: { run_android_screenshots: "false" } },
      expected: { "android-screenshots": false },
    },
    {
      label: "hourly main excludes screenshots even with screenshot scope",
      context: { eventName: "schedule", preflightOutputs: { validation_tier: "main" } },
      expected: { "ios-build": true, "ios-screenshot-capture": false },
    },
    {
      label: "Gateway qualification excludes mobile screenshots",
      context: {},
      expected: { "ios-screenshot-capture": false, "android-screenshots": false },
    },
    {
      label: "ordinary manual cannot override screenshot scope",
      context: { preflightOutputs: { run_ios_screenshots: "false" } },
      expected: { "ios-screenshot-capture": false },
    },
    {
      label: "release gate without screenshot scope",
      context: { releaseGate: true, preflightOutputs: { run_ios_screenshots: "false" } },
      expected: { "ios-screenshot-capture": false },
    },
    {
      label: "release gate retains changed-input screenshots",
      context: { releaseGate: true },
      expected: { "ios-build": true, "ios-screenshot-capture": true },
    },
    {
      label: "npm-beta excludes manual screenshots",
      context: { preflightOutputs: { release_scope: "npm-beta" } },
      expected: { "ios-screenshot-capture": false },
    },
    {
      label: "npm-beta excludes PR screenshots",
      context: { eventName: "pull_request", preflightOutputs: { release_scope: "npm-beta" } },
      expected: { "ios-screenshot-capture": false },
    },
    {
      label: "npm-stable excludes manual screenshots",
      context: { preflightOutputs: { release_scope: "npm-stable" } },
      expected: { "ios-screenshot-capture": false },
    },
    {
      label: "npm-stable excludes PR screenshots",
      context: { eventName: "pull_request", preflightOutputs: { release_scope: "npm-stable" } },
      expected: { "ios-screenshot-capture": false },
    },
    {
      label: "PR screenshot scope off",
      context: { eventName: "pull_request", preflightOutputs: { run_ios_screenshots: "false" } },
      expected: { "ios-screenshot-capture": false },
    },
  ])("ci-gate preserves eligibility: $label", ({ context, expected }) => {
    const jobResults = renderCiGateEnvironment(context);
    const selections = Object.fromEntries(
      jobResults
        .trim()
        .split("\n")
        .map((row) => {
          const [job, , selected] = row.split(/[=|]/u);
          return [expectDefined(job, row), expectDefined(selected, row)];
        }),
    );
    for (const [job, selected] of Object.entries(expected)) {
      expect(selections[job], job).toBe(String(selected));
    }
    expect(selections["ios-screenshot-evidence"]).toBe(selections["ios-screenshot-capture"]);
    const results = Object.fromEntries(
      Object.entries(selections).map(([job, selected]) => [
        job,
        selected === "true" ? "success" : "skipped",
      ]),
    );
    const outcome = runCiGateFixture(renderCiGateEnvironment(context, results));
    expect(outcome.status, `${outcome.stdout}\n${outcome.stderr}`).toBe(0);
    if (expected["android-screenshots"]) {
      for (const terminal of ["failure", "cancelled", "skipped"]) {
        const failedCapture = runCiGateFixture(
          renderCiGateEnvironment(context, { ...results, "android-screenshots": terminal }),
        );
        expect(failedCapture.status, failedCapture.stdout).toBe(1);
      }
    }
    if (expected["ios-build"]) {
      for (const terminal of ["failure", "cancelled", "skipped"]) {
        const missingSmoke = runCiGateFixture(
          renderCiGateEnvironment(context, { ...results, "ios-build": terminal }),
        );
        expect(missingSmoke.status, missingSmoke.stdout).toBe(1);
      }
    }
    if (context.preflightOutputs?.changed_core_test_paths_json) {
      for (const owner of ["check-shard", "check-test-types-hosted-core-shard"]) {
        for (const terminal of ["failure", "skipped"]) {
          const missingOwner = runCiGateFixture(
            renderCiGateEnvironment(context, { ...results, [owner]: terminal }),
          );
          expect(missingOwner.status, `${owner}: ${terminal}`).not.toBe(0);
        }
      }
    }
  });

  it.skipIf(process.platform === "win32").each(["full", "npm-stable", "npm-beta"])(
    "excludes candidate-source mobile builds from %s Gateway release dispatch",
    (scope) => {
      const workflow = readWorkflow(".github/workflows/full-release-validation.yml");
      const step = requiredWorkflowStep(workflow.jobs.normal_ci.steps, "Dispatch CI");
      const branch = step.run.split('case "$CHILD_WORKFLOW_KIND" in')[1].split(";;")[0];
      const result = runWorkflowCommand(
        "/bin/bash",
        ["-eu", "-c", 'dispatch_child() { printf "%s\\n" "$@"; }; case ci in' + branch + ";; esac"],
        {
          env: {
            TARGET_REF: "release/2026.9.1",
            TARGET_SHA: "a".repeat(40),
            CI_RELEASE_SCOPE: scope,
            GITHUB_RUN_ID: "1",
            GITHUB_RUN_ATTEMPT: "1",
            GITHUB_STEP_SUMMARY: "/dev/null",
          },
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).not.toContain("include_mobile=");
      expect(result.stdout).toContain("dispatch_id=full-release-validation-1-1-ci");
      expect(result.stdout).not.toContain("include_android=");
      expect(result.stdout).toContain("release_scope=" + scope);
    },
  );

  it("keeps minimum-Node qualification in full manual CI", () => {
    const workflow = readCiWorkflow();
    const compatibilityJob = workflow.jobs["checks-node-compat"];
    const fullReleaseWorkflow = readWorkflow(".github/workflows/full-release-validation.yml");
    const fullReleaseDispatch = requiredWorkflowStep(
      fullReleaseWorkflow.jobs.normal_ci.steps,
      "Dispatch CI",
    );

    expect(compatibilityJob.name).toBe("checks-node-compat-node24");
    for (const eventName of ["push", "pull_request"] as const) {
      expect(
        evaluateWorkflowCondition(compatibilityJob.if, {
          eventName,
          repository: "openclaw/openclaw",
          runAttempt: 1,
          preflightOutputs: { run_build_artifacts: "true" },
        }),
      ).toBe(false);
    }
    expect(fullReleaseDispatch.env.CHILD_WORKFLOW_KIND).toBe("ci");
    expect(fullReleaseDispatch.run).toContain('dispatch_child ci.yml "$dispatch_run_name"');
    expect(fullReleaseDispatch.run).toContain('-f target_ref="$TARGET_SHA"');
    expect(compatibilityJob.steps.at(-1)?.run).toContain(
      "src/config/sessions/session-accessor.test.ts",
    );
    expect(compatibilityJob.steps.at(-1)?.run).toContain(
      "src/config/sessions/store-writer.test.ts",
    );
    expect(compatibilityJob.steps.at(-1)?.run).toContain("src/config/sessions/sessions.test.ts");
  });

  it.skipIf(process.platform === "win32").each(["false", "true", "", "unexpected"])(
    "runs the minimum-Node compatibility commands once with frozen target %j",
    (frozenTarget) => {
      const job = readCiWorkflow().jobs["checks-node-compat"];
      const setup = requiredWorkflowStep(job.steps, "Setup Node environment");
      expect(setup.with["node-version"]).toBe("24.22.1");
      const step = job.steps.at(-1);
      expect(step.env.CI_COMPAT_FROZEN_TARGET).toBe("${{ needs.preflight.outputs.frozen_target }}");
      const root = tempDirs.make("openclaw-node-compat-commands-");
      const bin = path.join(root, "bin");
      const calls = path.join(root, "calls.log");
      mkdirSync(bin);
      for (const command of ["pnpm", "node"]) {
        writeExecutable(path.join(bin, command), [
          "#!/bin/sh",
          `printf '%s:%s\\n' '${command}' "$*" >> "$COMMAND_LOG"`,
          'if [ "$1" = build ] && [ "${FAIL_BUILD:-}" = 1 ]; then exit 42; fi',
        ]);
      }
      const run = (failBuild = false) =>
        runWorkflowCommand("/bin/bash", ["-e", "-o", "pipefail", "-c", step.run], {
          cwd: root,
          env: {
            PATH: `${bin}:/usr/bin:/bin`,
            COMMAND_LOG: calls,
            CI_COMPAT_FROZEN_TARGET: frozenTarget,
            FAIL_BUILD: failBuild ? "1" : "0",
          },
        });
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
        "pnpm:build",
        ...(frozenTarget === "false" ? [] : ["pnpm:ui:build"]),
        "node:openclaw.mjs --help",
        "node:openclaw.mjs status --json --timeout 1",
        "pnpm:test:build:singleton",
        "pnpm:test src/config/sessions/session-accessor.test.ts src/config/sessions/store-writer.test.ts src/config/sessions/sessions.test.ts",
      ]);
      rmSync(calls);
      const failed = run(true);
      expect(failed.status, failed.stderr).toBe(42);
      expect(readFileSync(calls, "utf8")).toBe("pnpm:build\n");
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["schedule", "ios-build", "cancelled", "true", 0],
    ["schedule", "ios-build", "failure", "true", 1],
    ["schedule", "ios-build", "skipped", "true", 1],
    ["schedule", "ios-build", "cancelled", "false", 1],
    ["schedule", "android", "cancelled", "true", 1],
    ["pull_request", "ios-build", "cancelled", "true", 1],
    ["push", "ios-build", "cancelled", "true", 1],
    ["workflow_dispatch", "ios-build", "cancelled", "true", 1],
  ] as const)(
    "ci-gate handles coalesced hourly iOS: %s %s %s selected=%s",
    (eventName, job, result, selected, exit) => {
      const gate = readCiWorkflow().jobs["ci-gate"];
      const step = requiredWorkflowStep(gate.steps, "Verify selected CI lanes");
      const context = {
        eventName,
        repository: "openclaw/openclaw",
        ref: "refs/heads/main",
        runAttempt: 1,
      };
      const outcome = runCiGateFixture(`preflight=success|true\n${job}=${result}|${selected}`, {
        ALLOW_COALESCED_IOS: String(
          evaluateWorkflowExpression(step.env.ALLOW_COALESCED_IOS ?? "${{ false }}", context),
        ),
      });
      expect(outcome.status, outcome.stdout).toBe(exit);
      if (eventName === "schedule") {
        expect(evaluateWorkflowExpression(gate.if, { ...context, cancelled: true })).toBe(true);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "ci-gate ignores the retired FRV Windows advisory environment and blocks the failed aggregate",
    () => {
      const outcome = runCiGateFixture("preflight=success|true\nchecks-windows=failure|true", {
        FRV_WINDOWS_NODE_ADVISORY: "true",
      });
      expect(outcome.status, `${outcome.stdout}\n${outcome.stderr}`).toBe(1);
      expect(outcome.stdout).toContain("::error title=CI job did not succeed");
      expect(outcome.stdout).not.toContain("::notice");
    },
  );

  it.each([
    ["", true],
    ["manual-full-ci", true],
    ["full-release-validation-123", false],
  ] as const)("full-CI receipt excludes FRV child dispatch %s", (dispatchId, expected) => {
    const receipt = requiredWorkflowStep(
      readCiWorkflow().jobs["ci-gate"].steps,
      "Confirm validated workflow revision",
    );
    const sha = "a".repeat(40);
    expect(
      evaluateWorkflowCondition(receipt.if, {
        eventName: "workflow_dispatch",
        dispatchId,
        repository: "openclaw/openclaw",
        runAttempt: 1,
        sha,
        includeAndroid: true,
        preflightOutputs: { validation_tier: "full", checkout_revision: sha },
      }),
    ).toBe(expected);
  });

  it.skipIf(process.platform === "win32").each([
    [true, "success", 0],
    [true, "skipped", 1],
    [true, "failure", 1],
    [false, "success", 0],
    [false, "skipped", 0],
    [false, "cancelled", 1],
  ] as const)(
    "ci-gate checks all downstream lanes (selected=%s, result=%s)",
    (selected, result, exit) => {
      const workflow = readCiWorkflow();
      const jobs: string[] = workflow.jobs["ci-gate"].needs.slice(2);
      const qualificationSha = "a".repeat(40);
      const jobResults = renderCiGateEnvironment(
        {
          eventName: selected ? "workflow_dispatch" : "push",
          runnerProfile: "hybrid",
          sha: qualificationSha,
          additionalNeeds: {
            "check-plan": {
              outputs: {
                run_lint_core: String(selected),
                run_lint_extensions: String(selected),
                run_changed_core_type_stripes: String(selected),
              },
            },
          },
          preflightOutputs: {
            ...Object.fromEntries(
              Object.keys(workflow.jobs.preflight.outputs)
                .filter((key) => key.startsWith("run_"))
                .map((key) => [key, String(selected)]),
            ),
            shared_sdk_declarations: String(selected),
            reuse_browser_extension_build: String(selected),
            validation_tier: "full",
            checkout_revision: qualificationSha,
          },
        },
        Object.fromEntries(jobs.map((job) => [job, result])),
      );
      const outcome = runCiGateFixture(jobResults);
      expect(outcome.status, `${outcome.stdout}\n${outcome.stderr}`).toBe(exit);
      for (const job of jobs) {
        const jobSelected = [
          "pr-failure-report",
          "ios-screenshot-capture",
          "ios-screenshot-evidence",
          "android-screenshots",
        ].includes(job)
          ? false
          : selected;
        const jobResult = job === "pr-failure-report" && !selected ? "skipped" : result;
        expect(jobResults).toContain(`${job}=${jobResult}|${jobSelected}\n`);
        expect(outcome.stdout).toContain(`${job}: ${jobResult} (selected=${jobSelected})`);
        if (exit !== 0 && (jobSelected || jobResult !== "skipped")) {
          expect(outcome.stdout).toContain(
            `${job} finished with ${jobResult} (selected=${jobSelected})`,
          );
        }
      }
    },
  );

  it.skipIf(process.platform === "win32").each(["failure", "skipped", "", "success="])(
    "ci-gate rejects required result %s independently of downstream success",
    (result) => {
      const outcome = runCiGateFixture(
        renderCiGateEnvironment({}, { preflight: result, "security-fast": result }),
      );
      expect(outcome.status, outcome.stdout).toBe(1);
      for (const job of ["preflight", "security-fast"]) {
        expect(outcome.stdout).toContain(`${job} finished with ${result} (selected=true)`);
      }
    },
  );

  it.skipIf(process.platform === "win32").each(["", "unknown", "true|", "false="])(
    "ci-gate rejects missing or malformed selection %s even after success",
    (selection) => {
      const outcome = runCiGateFixture(
        renderCiGateEnvironment({ preflightOutputs: { run_ui_tests: selection } }),
      );
      expect(outcome.status, outcome.stdout).toBe(1);
      expect(outcome.stdout).toContain(
        `checks-ui finished with success (selected=${selection || "missing"})`,
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "ci-gate reports failed upstream and selected dependent skips",
    () => {
      const jobResults = renderCiGateEnvironment(
        { eventName: "push" },
        {
          "ios-screenshot-capture": "failure",
          "ios-screenshot-evidence": "skipped",
        },
      );
      const outcome = runCiGateFixture(jobResults);
      expect(outcome.status, outcome.stdout).toBe(1);
      expect(outcome.stdout).toContain(
        "ios-screenshot-capture finished with failure (selected=true)",
      );
      expect(outcome.stdout).toContain(
        "ios-screenshot-evidence finished with skipped (selected=true)",
      );
    },
  );

  it("keeps workflow guards in fast CI-routing checks", () => {
    const workflow = readCiWorkflow();
    const manifestSource = readFileSync("scripts/ci-build-manifest.mjs", "utf8");
    const taxonomy = parse(readFileSync("taxonomy.yaml", "utf8")) as {
      surfaces: Array<{ id: string; categories: Array<{ id: string }> }>;
    };
    const taxonomyCategoryIds = taxonomy.surfaces.flatMap((surface) =>
      surface.categories.map((category) => `${surface.id}.${category.id}`),
    );
    const fastCoreJob = workflow.jobs["checks-fast-core"];
    const runStep = requiredWorkflowStep(
      fastCoreJob.steps,
      "Run ${{ matrix.task }} (${{ matrix.runtime }})",
    );
    const smokeProfileJob = workflow.jobs["qa-smoke-ci-profile"];
    const smokeBuildStep = requiredWorkflowStep(smokeProfileJob.steps, "Build QA smoke runtime");
    const smokeDockerCacheStep = smokeProfileJob.steps.find(
      (step: WorkflowStep) => step.name === "Set up Blacksmith Docker layer cache",
    );
    const smokeRunStep = requiredWorkflowStep(smokeProfileJob.steps, "Run smoke profile part");
    const smokeUploadStep = requiredWorkflowStep(
      smokeProfileJob.steps,
      "Upload QA smoke profile evidence",
    );

    const ciWorkflowText = readFileSync(".github/workflows/ci.yml", "utf8");

    expect(manifestSource).not.toContain("qa-smoke-profile");
    expect(manifestSource).not.toContain("qa_category");
    expect(taxonomyCategoryIds.length).toBeGreaterThan(0);
    for (const categoryId of taxonomyCategoryIds) {
      expect(ciWorkflowText).not.toContain(`"${categoryId}"`);
      expect(manifestSource).not.toContain(`"${categoryId}"`);
    }
    expect(runStep.run).toContain("bundled-protocol)");
    expect(runStep.run).not.toContain("qa-smoke-ci)");
    expect(runStep.run).toContain("contracts-plugins-ci-routing)");
    expect(runStep.run).toContain("ci-routing)");
    expect(fastCoreJob["runs-on"]).toContain("matrix.runner");
    expect(smokeProfileJob.name).toBe("QA Smoke CI (${{ matrix.name }})");
    // Leak invariant: dist must never be packed after the private overlay
    // build. Today that holds vacuously — the smoke set has no docker-lane
    // scenario, so the step performs exactly one private build and no pack;
    // the run step fails closed if a docker-lane scenario returns.
    expect(smokeBuildStep.run).toContain("OPENCLAW_BUILD_PRIVATE_QA=1 pnpm build qaRuntime");
    expect(smokeBuildStep.run.match(/pnpm build qaRuntime/g)).toHaveLength(1);
    expect(smokeBuildStep.run).not.toContain("package-openclaw-for-docker");
    expect(smokeBuildStep.run).not.toContain("npm pack");
    expect(smokeBuildStep.env).not.toHaveProperty("OPENCLAW_BUILD_PRIVATE_QA");
    const smokePlanRunStep = requiredWorkflowStep(smokeProfileJob.steps, "Run smoke profile part");
    expect(smokePlanRunStep.run).toContain("restore the public pack step in ci.yml");
    expect(smokePlanRunStep.run).not.toContain("OPENCLAW_CURRENT_PACKAGE_TGZ");
    expect(workflow.jobs["qa-smoke-ci-artifacts"]).toBeUndefined();
    expect(workflow.jobs["qa-smoke-ci"]).toBeUndefined();
    expect(smokeProfileJob.needs).toEqual(["preflight"]);
    expect(smokeProfileJob.strategy["max-parallel"]).toBe(
      "${{ (needs.preflight.outputs.runner_profile == 'github' || needs.preflight.outputs.runner_profile == 'hybrid') && 6 || 4 }}",
    );
    expect(smokeProfileJob.strategy.matrix).toBe(
      "${{ fromJson(needs.preflight.outputs.qa_smoke_ci_matrix) }}",
    );
    for (const [label, options, partCount] of [
      ["Blacksmith push", { runnerBackend: "blacksmith" }, 4],
      ["GitHub push", { runnerBackend: "github" }, 6],
      ["hybrid push", { runnerBackend: "hybrid" }, 4],
      ["hybrid PR", { runnerBackend: "hybrid", eventName: "pull_request" }, 4],
      ["hybrid retry", { runnerBackend: "hybrid", scopeEnv: { GITHUB_RUN_ATTEMPT: "2" } }, 6],
      ["missing attempt", { runnerBackend: "hybrid", scopeEnv: { GITHUB_RUN_ATTEMPT: "" } }, 6],
      ["other repository", { runnerBackend: "hybrid", repository: "example/openclaw" }, 6],
      [
        "current hybrid dispatch",
        {
          runnerBackend: "hybrid",
          eventName: "workflow_dispatch",
          scopeEnv: { OPENCLAW_CI_CHECKOUT_REVISION: "b".repeat(40) },
        },
        6,
      ],
      [
        "frozen hybrid dispatch",
        { runnerBackend: "hybrid", eventName: "workflow_dispatch", historicalCompatibility: true },
        6,
      ],
      [
        "frozen Blacksmith dispatch",
        {
          runnerBackend: "blacksmith",
          eventName: "workflow_dispatch",
          historicalCompatibility: true,
        },
        4,
      ],
    ] as const) {
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        changedPaths: [".github/workflows/ci.yml"],
        eventName: "push",
        historicalCompatibility: false,
        ...options,
      });
      expect(manifest.status, `${label}: ${manifest.output}`).toBe(0);
      const matrix = readJsonOutput(manifest.outputs, "qa_smoke_ci_matrix");
      expect(matrix.include, label).toEqual(
        Array.from({ length: partCount }, (_, index) => ({
          name: `profile ${index + 1}/${partCount}`,
          lane: `profile-${index + 1}`,
          slug: `profile-${index + 1}-of-${partCount}`,
          part_count: partCount,
        })),
      );
    }
    for (const [runnerBackend, expected] of [
      ["blacksmith", 4],
      ["github", 6],
      ["hybrid", 6],
    ] as const) {
      expect(
        evaluateWorkflow(smokeProfileJob.strategy["max-parallel"], {
          eventName: "push",
          runnerBackend,
        }),
      ).toBe(expected);
    }
    const smokeRunnerContext = {
      eventName: "schedule" as const,
      repository: "openclaw/openclaw",
      ref: "refs/heads/main",
      runnerBackend: "hybrid" as const,
      runAttempt: 1,
      matrix: { part_count: 4 },
      preflightOutputs: { compatibility_target: "false" },
    };
    const smokeRoutes: [Partial<Parameters<typeof evaluateWorkflowExpression>[1]>, number][] = [
      [{ eventName: "push" }, 2],
      [{ eventName: "schedule" }, 2],
      [{ ref: "refs/heads/extended-stable/2026.9.33" }, 4],
      [{ eventName: "pull_request" }, 4],
      [{ matrix: { part_count: 6 } }, 4],
      [{ matrix: {} }, 4],
      [{ runnerBackend: "blacksmith" }, 4],
      [{ runnerBackend: "runson" }, 4],
      [{ runnerBackend: "" }, 4],
      [{ runnerProfile: "blacksmith" }, 4],
      [{ frozenTarget: true }, 4],
      [{ preflightOutputs: { compatibility_target: "true" } }, 4],
      [{ preflightOutputs: { compatibility_target: "" } }, 4],
      [{ preflightOutputs: {} }, 4],
      [{ preflightOutputs: { compatibility_target: "false", frozen_target: "" } }, 4],
      [{ runnerBackend: "github" }, 0],
      [{ runAttempt: 2 }, 0],
      [{ eventName: "workflow_dispatch" }, 0],
      [{ repository: "contributor/openclaw" }, 0],
    ];
    for (const [override, cpus] of smokeRoutes) {
      expect(
        evaluateWorkflowExpression(smokeProfileJob["runs-on"], {
          ...smokeRunnerContext,
          ...override,
        }),
        JSON.stringify(override),
      ).toBe(cpus ? `blacksmith-${cpus}vcpu-ubuntu-2404` : "ubuntu-24.04");
    }
    expect(
      evaluateWorkflowExpression(smokeProfileJob["runs-on"], {
        ...smokeRunnerContext,
        eventName: "workflow_dispatch",
        dispatchId: "full-release-validation-test",
        releaseRunnerGroup: "test-group",
        preflightOutputs: {
          ci_qualification: "true",
          qualification_runner_backend: "hybrid",
          compatibility_target: "false",
        },
      }),
    ).toEqual({ group: "test-group", labels: "blacksmith-4vcpu-ubuntu-2404" });
    expect(smokeDockerCacheStep).toBeUndefined();
    expect(smokeRunStep.run).toContain("createQaSmokeCiPart");
    expect(smokeRunStep.run).toContain("createQaSmokeCiPart(partId, partCount)");
    expect(smokeRunStep.env.PROFILE_PART_COUNT).toBe("${{ matrix.part_count }}");
    expect(smokeRunStep.run).toContain("createQaSmokeCiMatrix");
    expect(smokeRunStep.run).toContain("readQaScenarioPack");
    expect(smokeRunStep.run).toContain("isolate each scenario");
    expect(smokeRunStep.run).toContain("scenario_ids: [scenarioId]");
    expect(smokeRunStep.run).not.toContain("scenarioIdsByKind");
    const compatibilityScenarioBlock = smokeRunStep.run.match(
      /const compatibilityScenarioIds = new Set\(\[([\s\S]*?)\]\);/u,
    )?.[1];
    expect(compatibilityScenarioBlock?.match(/^\s+"[^"]+",$/gmu)).toHaveLength(10);
    expect(compatibilityScenarioBlock).not.toContain('"dreaming-shadow-trial-report"');
    expect(compatibilityScenarioBlock).not.toContain('"control-ui-chat-flow-playwright"');
    expect(compatibilityScenarioBlock).toContain('"gateway-smoke"');
    expect(compatibilityScenarioBlock).toContain('"matrix-restart-resume"');
    expect(smokeRunStep.run).toContain(
      "console.error(`[skip] ${partId} is not declared by this checkout's smoke plan`)",
    );
    expect(smokeRunStep.run).not.toContain(
      "console.log(`[skip] ${partId} is not declared by this checkout's smoke plan`)",
    );
    expect(smokeRunStep.run).toContain("No QA smoke runs assigned");
    expect(smokeRunStep.run).toContain("node openclaw.mjs qa run");
    expect(smokeRunStep.run).not.toContain("pnpm openclaw qa run");
    expect(smokeRunStep.run).toContain(
      "timeout --signal=TERM --kill-after=15s 10m node openclaw.mjs qa run",
    );
    expect(smokeRunStep.run).toContain("--qa-profile smoke-ci");
    expect(smokeRunStep.run).toContain("--concurrency 10");
    expect(smokeRunStep.env.OPENCLAW_QA_SUITE_WORKER_START_STAGGER_MS).toBe(
      "${{ needs.preflight.outputs.runner_profile == 'blacksmith' && '0' || '1500' }}",
    );
    expect(smokeRunStep.env.OPENCLAW_QA_SUITE_WORKER_START_STAGGER_MS).toContain("'0'");
    expect(smokeRunStep.env.OPENCLAW_QA_SUITE_WORKER_START_STAGGER_MS).toContain("'1500'");
    expect(smokeRunStep.run).toContain('scenario_args+=(--scenario "$scenario_id")');
    expect(smokeRunStep.run).toContain('done <<< "$PROFILE_RUNS_TSV"');
    expect(smokeRunStep.run).not.toContain('pids+=("$!")');
    expect(smokeRunStep.run).not.toContain('wait "${pids[$index]}"');
    expect(smokeRunStep.run).not.toContain("--category");
    expect(smokeRunStep.run).not.toContain("--allow-failures");
    expect(smokeRunStep.run).toContain("qa_exit_code=0");
    expect(smokeRunStep.run).toContain('exit "$qa_exit_code"');
    expect(smokeRunStep.run).toContain("--max-old-space-size=16384");
    expect(smokeRunStep.run).not.toContain("scripts/build-all.mts qaRuntime");
    expect(smokeRunStep.run).not.toContain("OPENAI_API_KEY");
    expect(smokeUploadStep.if).toBe("always()");
    expect(smokeUploadStep.with).toMatchObject({
      path: ".artifacts/qa-e2e/smoke-ci-profile-${{ matrix.slug }}/",
      "if-no-files-found": "warn",
    });
    expect(runStep.run.match(/src\/scripts\/ci-changed-scope\*\.test\.ts/g)).toHaveLength(2);
    for (const owner of ["guards", "planning", "evidence"]) {
      expect(runStep.run.split(`test/scripts/ci-workflow-${owner}.test.ts`)).toHaveLength(3);
    }
    for (const file of [
      "test/scripts/ci-changed-node-test-plan.test.ts",
      "test/scripts/ci-changed-node-test-plan.config-fallback.test.ts",
      "test/scripts/ci-changed-node-test-plan.dependency-hubs.test.ts",
      "test/scripts/ci-changed-node-test-plan.dependency-inputs.test.ts",
      "test/scripts/ci-changed-node-test-plan.policy.test.ts",
      "test/scripts/ci-changed-node-test-plan.process-owners.test.ts",
      "test/scripts/ci-changed-node-test-plan.source-owners.test.ts",
    ]) {
      expect(runStep.run.split(file)).toHaveLength(3);
    }
  });
});

describe("shared test-source check execution", () => {
  const runManifest = (changedPaths: string[], ciTypeGraphNames?: string[]) => {
    const owner = pathToFileURL(path.resolve("scripts/lib/ci-extension-lint-plan.mts")).href;
    const lint = pathToFileURL(path.resolve("scripts/run-oxlint-shards.mts")).href;
    return runCiManifestFixture({
      bundledPlanner: true,
      checkFamilyScope: true,
      eventName: "pull_request",
      runnerProfile: "hybrid",
      changedPaths,
      ciTypeGraphNames,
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
    ["test/scripts/ci-check-plan.test.ts", "config/test-lines-allocations/example.txt"],
    ["test/example.test.ts", "config/test-lines-allocations/example.txt"],
    [
      "extensions/codex/src/session-catalog-index.test.ts",
      "extensions/codex/src/session-catalog-rollouts.test.ts",
      "extensions/codex/src/session-catalog-index.test-support.ts",
    ],
    ["src/shared.test-support.ts", "src/shared.test.ts"],
    ["src/test-helpers/shared.ts", "src/shared.test.ts"],
    ["src/shared.test-support.ts", "src/runtime.ts"],
    [
      "src/shared.test-support.ts",
      "src/runtime.ts",
      "docs/selection.md",
      "config/test-lines-allocations/selection-proof.txt",
    ],
    ["packages/example/src/shared.test-support.ts"],
    ["ui/src/shared.test-support.ts"],
    ["src/selection.test.ts", "config/test-lines-allocations/selection-proof.txt"],
    [
      "src/selection.ts",
      "src/selection.test.ts",
      "config/test-lines-allocations/selection-proof.txt",
    ],
    [
      "ui/src/selection.ts",
      "ui/src/selection.test.ts",
      "config/test-lines-allocations/selection-proof.txt",
    ],
    [
      "src/selection.ts",
      "src/selection.test.ts",
      "docs/selection.md",
      "config/test-lines-allocations/selection-proof.txt",
    ],
  ])("keeps full guards and selects compiler consumers for %j", (...changedPaths) => {
    const graphs = ["core", "extensions-test"];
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
    expect(manifest.outputs.run_baseline_ratchets).toBe("true");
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
    ["test/scripts/ci-check-plan.test.ts", "scripts/generate-kysely-types.mts"],
    ["src/shared.test-support.d.ts"],
    ["src/shared.test-support.ts", "tsconfig.json"],
    ["src/shared.test-support.ts", "src/config/settings.json"],
    ["unknown/shared.test-support.ts"],
    ["config/test-lines-allocations/ci-example.txt"],
    ["src/shared.test.ts", "config/unknown.txt"],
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
      // Re-export the real installed owners while the existing harness supplies
      // its bounded compiler inventory. No new shared fixture capability is needed.
      const owner = pathToFileURL(path.resolve("scripts/lib/ci-extension-lint-plan.mts")).href;
      const lint = pathToFileURL(path.resolve("scripts/run-oxlint-shards.mts")).href;
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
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
      expect(manifest.status, manifest.output).toBe(0);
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
        eventName,
        runAttempt: 1,
        repository: "openclaw/openclaw",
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

it.each([
  { paths: ["skills/model-usage/scripts/model_usage.py"], expected: ["skills/model-usage"] },
  { paths: ["skills/skill-creator/scripts/quick_validate.py"], expected: ["skills/skill-creator"] },
  {
    paths: [
      "skills/model-usage/scripts/model_usage.py",
      "skills/skill-creator/scripts/quick_validate.py",
    ],
    expected: ["skills/model-usage", "skills/skill-creator"],
  },
  { paths: ["skills/pyproject.toml"], expected: ["skills"] },
  { paths: ["skills/unknown/scripts/module.py"], expected: ["skills"] },
  { paths: ["skills/model-usage/scripts/missing.py"], expected: ["skills"], missing: true },
  {
    paths: ["skills/model-usage/scripts/model_usage.py", "scripts/example.mjs"],
    expected: ["skills"],
  },
  { paths: ["skills/model-usage/scripts/model_usage.py"], expected: ["skills"], full: true },
  { paths: null, expected: ["skills"], full: true },
])("routes Python checks to $expected", ({ paths, expected, full = false, missing = false }) => {
  const result = runCiManifestFixture({
    bundledPlanner: true,
    eventName: full ? "schedule" : "pull_request",
    changedPaths: paths,
    targetFiles: missing ? [] : (paths ?? []),
    scopeEnv: { OPENCLAW_CI_RUN_SKILLS_PYTHON: "true" },
  });
  expect(result.status, result.output).toBe(0);
  expect(readJsonOutput(result.outputs, "skills_python_targets_json")).toEqual(expected);
});

it("preserves planner profiles while requesting physical capacity and the Gateway memory floor", () => {
  const profiles = [4, 8, 16, 32, 16];
  const manifest = runCiManifestFixture({
    bundledPlanner: true,
    runnerBackend: "blacksmith",
    eventName: "push",
    nodeTestShards: profiles.map((size, index) => ({
      checkName: `physical-allocation-${index}`,
      shardName: `physical-allocation-${index}`,
      runner: `blacksmith-${size}vcpu-ubuntu-2404`,
      requiresDist: false,
      groups: [
        {
          shard_name: `physical-allocation-${index}`,
          configs: ["test/vitest/bundled.config.ts"],
          requiresDist: false,
          runner: `blacksmith-${size}vcpu-ubuntu-2404`,
          ...(index === 4 ? { minTotalMemoryBytes: 28 * 1024 ** 3 } : {}),
        },
      ],
    })),
  });
  expect(manifest.status, manifest.output).toBe(0);
  const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
  const job = readCiWorkflow().jobs["checks-node-core-test-nondist-shard"];
  const physicalSizes = [2, 2, 4, 8, 8];
  for (const [index, size] of profiles.entries()) {
    const row = rows.find(
      (entry: { check_name: string }) => entry.check_name === `physical-allocation-${index}`,
    );
    expect(row.runner).toBe(`blacksmith-${size}vcpu-ubuntu-2404`);
    expect(
      evaluateWorkflowExpression(job["runs-on"], {
        eventName: "push",
        repository: "openclaw/openclaw",
        runnerBackend: "blacksmith",
        runAttempt: 1,
        matrix: row,
        preflightOutputs: manifest.outputs,
      }),
    ).toBe(`blacksmith-${physicalSizes[index]}vcpu-ubuntu-2404`);
  }
});
