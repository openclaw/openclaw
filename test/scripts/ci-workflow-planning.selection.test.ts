import { copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { createChangedCiLintPlan } from "../../scripts/check-changed.mts";
import { detectChangedScope, isCiDocumentationPath } from "../../scripts/ci-changed-scope.mjs";
import { resolveShardPlans } from "../../scripts/ci-run-node-test-shard.mts";
import { decodeNodeTestGroups } from "../../scripts/lib/ci-node-test-groups-codec.mts";
import { SCHEMA_READER_FLOOR_PATHS } from "../../scripts/lib/schema-reader-floor-files.mjs";
import { CI_MANIFEST_FIXTURE_TARGETS } from "./ci-workflow-manifest.test-support.js";
import { createCiWorkflowPlanningFixtures } from "./ci-workflow-planning.test-support.js";
import {
  evaluateWorkflow,
  evaluateWorkflowCondition,
  evaluateWorkflowExpression,
  readCiWorkflow,
  readWorkflow,
  readWorkflowOutputs,
  requiredWorkflowStep,
  runWorkflowCommand,
  runWorkflowShellScript,
  testNodeExecPath,
  type WorkflowStep,
  writeExecutable,
} from "./ci-workflow.test-support.js";
import { commitFixture } from "./frozen-target-fixture.test-support.js";

const {
  tempDirs,
  runCiManifestFixture,
  runBundledManifest,
  planningContext,
  readJsonOutput,
  installCollectChecks,
  successfulNativeSetup,
  resolveSelectedUiIncludes,
  runCiGateFixture,
  renderCiGateEnvironment,
  runCiChangedScopeFixture,
  readFullCheckOutputs,
  runRunnerProfileFixture,
  runCheckShardFixture,
} = createCiWorkflowPlanningFixtures(afterEach, afterAll);

it("skips UI inventories while planning a Node-only PR", () => {
  const probe = path.join(tempDirs.make("ci-ui-inventory-probe-"), "probe.mjs");
  writeFileSync(
    probe,
    `import cp from 'node:child_process';
     import { syncBuiltinESMExports } from 'node:module';
     const spawn = cp.spawnSync;
     let queries = 0;
     cp.spawnSync = (...args) => {
       if (args[0] === 'git' && args[1].some((arg) => arg.endsWith('ui/src'))) queries++;
       return spawn(...args);
     };
     syncBuiltinESMExports();
     process.on('exit', () => console.log('ui-inventory-queries:' + queries));`,
  );
  const uiPlan = pathToFileURL(path.resolve("scripts/lib/ci-ui-test-plan.mts")).href;
  const manifest = runBundledManifest({
    historicalCompatibility: false,
    eventName: "pull_request",
    changedPaths: ["src/utils.test.ts"],
    selectedTestTargets: ["src/utils.test.ts"],
    uiTestGroupsSource: `export {
      createUiTestShardGroups,
      createUiRealGatewayTestShards,
    } from ${JSON.stringify(uiPlan)};`,
    uiRealGatewayShards: false,
    changedPlannerSource: `
      export const hasUiE2eAffectingChange = () => false;
      export const createChangedNodeTestShards = () => [];
    `,
    scopeEnv: {
      NODE_OPTIONS: `--import=${pathToFileURL(probe).href}`,
      OPENCLAW_CI_RUN_UI_TESTS: "false",
      OPENCLAW_CI_RUN_WINDOWS: "false",
    },
  });
  const queries = [...manifest.output.matchAll(/ui-inventory-queries:(\d+)/gu)].map((match) =>
    Number(match[1]),
  );
  expect(new Set(queries)).toEqual(new Set([0]));
  expect(manifest.outputs.run_ui_tests).toBe("false");
  expect(manifest.outputs.run_ui_e2e).toBe("false");
});

it("preserves large PR path lists across preflight, check planning and lint", () => {
  const changedPaths = Array.from({ length: 400 }, (_, i) => "src/" + "x".repeat(170) + i + ".ts");
  const { outputs, checkPlanOutputs } = runBundledManifest({
    historicalCompatibility: false,
    eventName: "pull_request",
    changedPaths,
    checkFamilyScope: true,
    extensionLintCapability: true,
    scopeEnv: { OPENCLAW_CI_RUN_UI_TESTS: "false", OPENCLAW_CI_RUN_WINDOWS: "false" },
  });
  expect(outputs.run_check_plan).toBe("true");
  expect(checkPlanOutputs.check_matrix).toBeTruthy();
  const plan = readJsonOutput(outputs, "check_plan_input_json");
  const lint = readJsonOutput(outputs, "narrow_check_paths_json");
  expect(Buffer.byteLength(JSON.stringify(plan))).toBeLessThan(60_000);
  expect(lint).toBe(plan.changedPaths);
  expect(decodeNodeTestGroups(lint)).toEqual(changedPaths);
});

it("keeps oversized PR test lists in the log without losing selected CI rows", () => {
  const targets = Array.from(
    { length: 6_000 },
    (_, i) => "src/" + "&".repeat(38) + "/case-" + i + ".test.ts",
  );
  const result = runBundledManifest({
    historicalCompatibility: false,
    eventName: "pull_request",
    changedPaths: ["src/utils.ts"],
    selectedTestTargets: targets,
    nodeTestShards: [
      {
        checkName: "checks-node-many",
        shardName: "many",
        configs: ["test/vitest/vitest.gateway-server.config.ts"],
        includePatterns: targets,
        runner: "ubuntu-24.04",
        requiresDist: false,
      },
    ],
    scopeEnv: { OPENCLAW_CI_RUN_UI_TESTS: "false", OPENCLAW_CI_RUN_WINDOWS: "false" },
  });
  expect(result.status).toBe(0);
  const rows = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include;
  const row = expectDefined(
    rows.find((item: { check_name: string }) => item.check_name === "checks-node-many"),
    "large shard",
  );
  expect(resolveSelectedUiIncludes(row.groups_gzip_base64).flat()).toEqual(targets);
  expect(Buffer.byteLength(result.summary)).toBeLessThan(1024 * 1024);
  expect(result.summary).toContain("Selected 6000 files");
  expect(result.summary).toContain("CI release qualification");
  expect(result.manifestStdout).toContain(`CI selection detail: "${targets.at(-1)}\\t"`);
});

it.each([
  { eventName: "pull_request", hasTests: false },
  { eventName: "schedule", hasTests: false },
  { eventName: "workflow_dispatch", hasTests: false },
  { eventName: "workflow_dispatch", hasTests: true },
  { eventName: "pull_request", hasTests: true },
] as const)(
  "plans the target's Python skill suite for $eventName (tests=$hasTests)",
  ({ eventName, hasTests }) => {
    const root = tempDirs.make("ci-skill-suite-");
    const skills = path.join(root, "skills", "remaining");
    mkdirSync(skills, { recursive: true });
    writeFileSync(path.join(skills, "helper.py"), "");
    if (hasTests) {
      writeFileSync(path.join(skills, "test_helper.py"), "");
    }
    const { git, sha } = commitFixture(root);
    git("sparse-checkout", "set", "--cone", "visible");
    mkdirSync(skills, { recursive: true });
    writeFileSync(path.join(skills, "test_untracked.py"), "");

    const preflight = readCiWorkflow().jobs.preflight.steps;
    const output = path.join(root, "checkout.out");
    const checkout = runWorkflowShellScript(
      requiredWorkflowStep(preflight, "Resolve checkout SHA").run,
      {
        cwd: root,
        env: { ...process.env, GITHUB_OUTPUT: output },
      },
    );
    expect(checkout.status, checkout.stderr).toBe(0);
    const fact = readWorkflowOutputs(output);
    expect(fact).toEqual({ sha, has_skills_python_tests: String(hasTests) });
    const capability = requiredWorkflowStep(preflight, "Build CI manifest").env
      .OPENCLAW_CI_HAS_SKILLS_PYTHON_TESTS;
    const result = runBundledManifest({
      changedPaths: ["skills/ported/SKILL.md"],
      eventName,
      scopeEnv: {
        OPENCLAW_CI_HAS_SKILLS_PYTHON_TESTS: String(
          evaluateWorkflow(capability, {
            steps: { checkout_ref: { outputs: fact } },
          }),
        ),
      },
    });
    expect(result.outputs.run_skills_python_job).toBe(String(hasTests));
    expect(readJsonOutput(result.outputs, "skills_python_targets_json")).toEqual(
      hasTests ? ["skills"] : [],
    );
  },
);

describe("PostgreSQL conformance selection", () => {
  it.each([
    "src/gateway/server.plugin-reload-product-fixture.test-support.ts",
    "src/gateway/server.plugin-reload-send-continuation.product.test-support.ts",
  ])("keeps private reload fixture changes out of PostgreSQL: %s", (helper) => {
    const reloadTargets = ["src/gateway/server.plugin-reload-send-continuation.product.test.ts"];
    if (helper.endsWith("server.plugin-reload-product-fixture.test-support.ts")) {
      reloadTargets.push("src/gateway/server.plugin-reload-send-revocation.product.test.ts");
    }
    const result = runBundledManifest({
      historicalCompatibility: false,
      eventName: "pull_request",
      changedPaths: [helper],
      selectedTestTargets: reloadTargets,
      nodeTestShards: [
        {
          checkName: "checks-node-reload-fixture",
          shardName: "reload-fixture",
          configs: ["test/vitest/vitest.gateway-server.config.ts"],
          includePatterns: reloadTargets,
          runner: "ubuntu-24.04",
          requiresDist: false,
        },
      ],
      targetFiles: ["scripts/test-database-conformance.mjs"],
      changedPlannerDependencies: [
        "scripts/lib/postgres-conformance-shards.mts",
        "scripts/lib/changed-path-facts.mjs",
      ],
    });
    const rows = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include;
    const row = expectDefined(
      rows.find(
        (candidate: { check_name: string }) =>
          candidate.check_name === "checks-node-reload-fixture",
      ),
      "reload fixture row",
    );
    expect(resolveSelectedUiIncludes(row.groups_gzip_base64).flat()).toEqual(reloadTargets);
    expect(result.outputs.run_postgres_conformance).toBe("false");
  });

  it.each<{ label: string; options: Partial<Parameters<typeof runCiManifestFixture>[0]> }>([
    { label: "empty selection", options: { selectedTestTargets: [] } },
    { label: "missing selection", options: { runNode: false } },
    { label: "missing classifier", options: { changedPlannerDependencies: [] } },
    { label: "unresolved target", options: { selectedTestTargets: ["src/unresolved.ts"] } },
    {
      label: "PostgreSQL owner",
      options: { selectedTestTargets: ["src/gateway/reload.postgres.test.ts"] },
    },
    {
      label: "mixed runtime change",
      options: {
        changedPaths: [
          "src/gateway/server.plugin-reload-product-fixture.test-support.ts",
          "src/infra/database-engine/open.ts",
        ],
      },
    },
    { label: "schedule", options: { eventName: "schedule" } },
    { label: "release", options: { eventName: "workflow_dispatch", releaseGate: true } },
    { label: "full UI", options: { scopeEnv: { OPENCLAW_CI_FULL: "1" } } },
  ])("retains private reload PostgreSQL admission for $label", ({ options }) => {
    const result = runBundledManifest({
      eventName: "pull_request",
      changedPaths: ["src/gateway/server.plugin-reload-product-fixture.test-support.ts"],
      selectedTestTargets: ["src/gateway/server.plugin-reload-send-continuation.product.test.ts"],
      targetFiles: ["scripts/test-database-conformance.mjs"],
      changedPlannerDependencies: [
        "scripts/lib/postgres-conformance-shards.mts",
        "scripts/lib/changed-path-facts.mjs",
      ],
      ...options,
    });
    expect(result.outputs.run_postgres_conformance).toBe("true");
  });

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

  it("qualifies pg17 daily and pg16/pg18/pg19 weekly in four shards each on main", () => {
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
    expect(versions.options).toEqual(["all", "pg16", "pg17", "pg18", "pg19"]);
    const job = workflow.jobs["postgres-conformance"];
    expect(job.strategy["max-parallel"]).toBe(4);
    expect(job.strategy["fail-fast"]).toBe(false);
    for (const [eventName, schedule, input, expected] of [
      ["schedule", "17 7 * * *", undefined, ["pg17"]],
      ["schedule", "43 6 * * 1", undefined, ["pg16", "pg18", "pg19"]],
      ["workflow_dispatch", undefined, versions.default, ["pg16", "pg17", "pg18", "pg19"]],
      ...["pg16", "pg17", "pg18", "pg19"].map(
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
      [
        "pg19",
        "pgvector/pgvector:pg19@sha256:89879f41d564f67b0c1462a491d16fcbc6de39ac10db17e7a4bba2138a5e0ba5",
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
    [["src/infra/database-engine/deleted.test.ts"], true],
    [["src/infra/database-engine/unrelated.spec.ts"], false],
    [["src/transcripts/meeting-chronology.postgres.test.ts"], true],
    [["src/transcripts/meeting-chronology.postgres.test-support.ts"], true],
    [["src/transcripts/store-sqlite-read.ts"], true],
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
    [
      ["src/gateway/server-model-catalog.ts", "src/gateway/server-methods/models-list-result.ts"],
      false,
    ],
    [
      ["src/gateway/server-model-catalog.ts"],
      true,
      { eventName: "workflow_dispatch", releaseGate: true },
    ],
    [["src/gateway/server-startup-bootstrap.ts"], true],
    [["src/gateway/server-database-engine-cron.test-support.ts"], true],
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
    [null, false, { scopeEnv: { OPENCLAW_CI_DOCS_ONLY: "true" } }],
    [["extensions/workboard/README.md"], false, { scopeEnv: { OPENCLAW_CI_DOCS_ONLY: "true" } }],
    [[], true, { runNode: false, eventName: "schedule" }],
    [[], true, { runNode: false, eventName: "workflow_dispatch" }],
    [null, true, { runNode: false }],
    [[], false, { runNode: false, eventName: "schedule", targetFiles: [] }],
    [[], false, { runNode: false, eventName: "workflow_dispatch", targetFiles: [] }],
    [["extensions/workboard/src/store.ts"], false, { runNode: false, eventName: "push" }],
  ])("selects conformance for %j: %s (%j)", (changedPaths, selected, options) => {
    const result = runBundledManifest({
      eventName: "pull_request",
      changedPaths,
      targetFiles: ["scripts/test-database-conformance.mjs"],
      changedPlannerDependencies: [
        "scripts/lib/postgres-conformance-shards.mts",
        "scripts/lib/changed-path-facts.mjs",
      ],
      ...options,
    });
    expect(result.outputs.run_postgres_conformance).toBe(String(selected));
  });

  it.each<[string[] | null, boolean, Partial<Parameters<typeof runCiManifestFixture>[0]>?]>([
    [["src/state/openclaw-agent-schema.sql"], true],
    [["src/state/openclaw-state-db-additive-columns.ts"], true],
    [["src/infra/sqlite-schema-contract.ts"], true],
    [["src/state/openclaw-agent-member-access-schema.ts"], true],
    [["src/infra/unrelated.ts"], false],
    [["src/state/openclaw-agent-schema.sql"], false, { eventName: "push" }],
    [["src/state/openclaw-agent-schema.sql"], false, { targetFiles: [] }],
  ])("selects the reader-floor check for %j: %s (%j)", (changedPaths, selected, options) => {
    const result = runBundledManifest({
      eventName: "pull_request",
      changedPaths,
      targetFiles: ["scripts/check-schema-reader-floor.mts"],
      ...options,
    });
    expect(result.outputs.run_schema_reader_floor).toBe(String(selected));
  });

  it("selects the reader-floor check for every file the check reads", () => {
    const missed = SCHEMA_READER_FLOOR_PATHS.filter((file) => {
      const result = runBundledManifest({
        eventName: "pull_request",
        changedPaths: [file],
        targetFiles: ["scripts/check-schema-reader-floor.mts"],
      });
      return result.outputs.run_schema_reader_floor !== "true";
    });
    expect(missed).toEqual([]);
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

describe("native runtime artifact CI selection", () => {
  it.each([false, true])(
    "selects the runtime producer for native policy tests (owner=%s)",
    (owner) => {
      const manifest = runBundledManifest({
        eventName: "schedule",
        runNode: false,
        publishedDriverUpdateCapability: false,
        targetFiles: owner ? ["apps/macos/Sources/OpenClaw/NativeExecPolicyOwner.swift"] : [],
      });
      expect(manifest.outputs.run_macos_swift).toBe("true");
      expect(manifest.outputs.run_build_artifacts).toBe(String(owner));
    },
  );
});

describe("channel detail presentation CI selection", () => {
  it.each([["extensions/telegram/control-ui.channel-detail.json", true]] as const)(
    "selects UI proof for %s: %s",
    (file, selected) => {
      expect(detectChangedScope([file]).runUiTests).toBe(selected);
    },
  );
});

describe("curated plugin settings CI selection", () => {
  it.each(["extensions/acpx/control-ui.session-source.json"])(
    "selects the actual consumer proof for %s",
    (file) => {
      expect(detectChangedScope([file]).runUiTests).toBe(true);
    },
  );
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
    const manifest = runBundledManifest({
      eventName: "pull_request",
      scopeEnv,
    });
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
  function runAdmittedFastLane(options: Partial<Parameters<typeof runCiManifestFixture>[0]>) {
    const result = runCiManifestFixture({ ...fixture, ...options });
    expect(result.status, result.output).toBe(0);
    expect(result.outputs.release_fast_lane).toBe("true");
    return result;
  }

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
      const result = runAdmittedFastLane({ nodeFastOnly });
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
    const result = runAdmittedFastLane({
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
    const result = runAdmittedFastLane({
      changedPaths: ["scripts/ci-changed-scope.mjs"],
      toolingOwnerSelection: true,
      nodeFastOnly: true,
      nodeFastCiRouting: true,
    });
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
    const result = runAdmittedFastLane({
      changedPaths: ["scripts/lib/ci-node-test-plan.mts"],
    });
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
    const result = runAdmittedFastLane({
      changedPaths: [".github/workflows/ci.yml"],
    });
    expect(result.outputs.run_docker_seed_e2e).toBe("true");
    expect(result.outputs.docker_seed_lanes).toBe(
      "mcp-channels cron-mcp-cleanup mcp-code-mode-gateway",
    );
    expect(result.outputs.run_qa_smoke_ci).toBe("true");
    expect(result.outputs.run_check).toBe("true");
    expect(result.outputs.run_checks_node_core_nondist).toBe("true");
  });
});

function runHostedRatchets(
  outputs: Record<string, string>,
  options: { wrongBase?: boolean; failCommand?: boolean } = {},
) {
  const job = readCiWorkflow().jobs["checks-baseline-ratchets"];
  const headSha = "b".repeat(40);
  const context = { ...planningContext("pull_request", outputs), headSha };
  if (!evaluateWorkflowCondition(job.if, context)) {
    return [];
  }
  const step = requiredWorkflowStep(job.steps, "Run baseline ratchets");
  const root = tempDirs.make("ci-hosted-ratchets-");
  installCollectChecks(root);
  copyFileSync("package.json", path.join(root, "package.json"));
  symlinkSync(path.resolve("scripts"), path.join(root, "scripts"), "junction");
  const base = "a".repeat(40);
  const result = runWorkflowShellScript(
    `git() {
      case "$*" in
        "cat-file -e refs/remotes/origin/ci-ratchet-base^{commit}") return 0 ;;
        "cat-file -p HEAD") printf 'parent %s\\nparent %s\\n' "$MERGE_BASE" "$MERGE_HEAD" ;;
        "rev-parse refs/remotes/origin/ci-ratchet-base") echo "$PREPARED_BASE" ;;
        *) return 1 ;;
      esac
    }
    pnpm() { printf 'CHECK %s\\n' "$*"; return "$CHECK_EXIT"; }
    ${step.run}`,
    {
      cwd: root,
      linuxWorkflow: true,
      env: {
        ...process.env,
        ...Object.fromEntries(
          Object.entries(step.env).map(([key, expr]) => [
            key,
            String(evaluateWorkflowExpression(expr, context) ?? ""),
          ]),
        ),
        RATCHET_BASE_REF: "",
        MERGE_HEAD: headSha,
        MERGE_BASE: base,
        PREPARED_BASE: options.wrongBase ? "d".repeat(40) : base,
        CHECK_EXIT: options.failCommand ? "1" : "0",
      },
    },
  );
  expect(result.status, result.stderr).toBe(options.wrongBase || options.failCommand ? 1 : 0);
  if (options.wrongBase) {
    expect(result.stderr).toContain("merge base does not match the prepared preflight base");
  }
  return [...result.stdout.matchAll(/^CHECK (.*)$/gmu)].map((match) => match[1]);
}

const preparedRatchetArgs = "--base refs/remotes/origin/ci-ratchet-base --no-merge-base";

describe("ci workflow guards", () => {
  describe("conditional check families", () => {
    it.each([
      { file: "apps/ios/Sources/SessionKey.swift", ratchets: true },
      { file: "apps/android/app/src/main/java/ai/openclaw/app/SessionKey.kt", ratchets: true },
      {
        file: "apps/android/app/src/main/java/ai/openclaw/app/AndroidScreenshotMode.kt",
        ratchets: true,
      },
      { file: "apps/android/scripts/diagnose-session-snooze.sh", ratchets: false, node: true },
      { file: "apps/android/scripts/capture-session-snooze.mjs", ratchets: true, node: true },
      { file: "apps/ios/Tests/ActiveChatSessionPresentationTests.swift", ratchets: false },
      { file: "apps/android/app/src/test/java/ai/openclaw/app/SessionKeyTest.kt", ratchets: false },
      { file: "apps/macos/README.md", ratchets: false },
      {
        file: "apps/android/app/src/main/java/ai/openclaw/app/i18n/NativeStringResources.kt",
        ratchets: false,
        bot: true,
      },
    ])(
      "routes hosted native baseline ratchets without changing Node selection: $file",
      ({ file, ratchets, bot, node = false }) => {
        const scope = runCiChangedScopeFixture([file], "pull_request");
        const changedPlanner = new URL(
          "../../scripts/lib/ci-changed-node-test-plan.mts",
          import.meta.url,
        );
        const scriptOwnerTests = [
          "test/scripts/ci-check-family-scope.test.ts",
          "test/scripts/ci-workflow-planning.selection.test.ts",
          "test/scripts/generate-operation-timeout-catalog.test.ts",
        ];
        const { outputs } = runBundledManifest({
          eventName: "pull_request",
          changedPaths: [file],
          checkFamilyScope: true,
          toolingOwnerSelection: true,
          targetSelector: false,
          changedPlannerSource: `export * from ${JSON.stringify(changedPlanner.href)};`,
          changedPlannerDependencies: [
            "scripts/lib/ci-native-generated-scope.mjs",
            "src/config/io.load-async.test.ts",
            "src/plugins/loader.runtime-registry.test.ts",
            ...scriptOwnerTests,
          ],
          scopeEnv: {
            ...Object.fromEntries(
              Object.entries(scope).map(([key, value]) => [
                `OPENCLAW_CI_${key.toUpperCase()}`,
                value,
              ]),
            ),
            OPENCLAW_CI_PR_AUTHOR_TYPE: bot ? "Bot" : "User",
            OPENCLAW_CI_DOCS_ONLY: String(isCiDocumentationPath(file)),
          },
        });
        const nodeRows: { targets?: string[]; groups_gzip_base64?: string }[] = readJsonOutput(
          outputs,
          "checks_node_core_nondist_matrix",
        ).include;
        const selectedTests = nodeRows.flatMap((row) =>
          resolveShardPlans({
            OPENCLAW_NODE_TEST_TARGETS_JSON: JSON.stringify(row.targets),
            OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: row.groups_gzip_base64,
          }).flatMap((entry) =>
            entry.kind === "target" ? [entry.target] : (entry.plan.includePatterns ?? []),
          ),
        );
        expect(selectedTests).toEqual(node ? expect.arrayContaining(scriptOwnerTests) : []);
        expect(outputs).toMatchObject({
          run_baseline_ratchets: String(ratchets),
          run_node: String(node),
          run_checks_fast_core: "false",
          run_check: String(node),
          run_checks_node_core_dist: "false",
          run_checks_node_core_nondist: String(node),
        });
        const check = node ? "check:baseline-ratchets" : "check:configurable-timeouts";
        expect(runHostedRatchets(outputs)).toEqual(
          ratchets ? [`${check} ${preparedRatchetArgs}`] : [],
        );
        if (file === "apps/ios/Sources/SessionKey.swift") {
          expect(runHostedRatchets(outputs, { wrongBase: true })).toEqual([]);
          expect(runHostedRatchets(outputs, { failCommand: true })).toEqual([
            `check:configurable-timeouts ${preparedRatchetArgs}`,
          ]);
          expect(runHostedRatchets({ ...outputs, run_node: "" })).toEqual([
            `check:baseline-ratchets ${preparedRatchetArgs}`,
          ]);
        }
      },
    );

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
        baselineRatchets: true,
        performance: false,
        coreStripes: [1],
        lintCoreStripes: [1, 2],
        lintExtensionStripes: [],
        lintCentralScripts: true,
      },
      {
        path: "extensions/telegram/src/send.ts",
        boundaryOwner: "additional-checks",
        tasks: ["guards", "prod-types", "lint", "test-types", "guards-architecture"],
        baselineRatchets: true,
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
        baselineRatchets: false,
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
        baselineRatchets,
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
        const manifest = runBundledManifest({
          checkFamilyScope: true,
          eventName: "pull_request",
          runnerProfile: "hybrid",
          changedPaths: paths,
          ciTypeGraphNames: graphs,
          scopeEnv: { OPENCLAW_CI_NODE_TEST_DATA_ONLY: String(nodeDataOnly) },
          ciLintPlan: lintPlan,
          changedPlannerSource: changedPlannerSource(),
        });
        const workflow = readCiWorkflow();
        const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
          ...planningContext("pull_request", manifest.outputs),
          runnerProfile: "hybrid",
          runnerBackend: "blacksmith",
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
        ).toEqual([]);
        expect(manifest.outputs.run_baseline_ratchets).toBe(String(baselineRatchets));
        if (baselineRatchets) {
          expect(manifest.outputs.run_node).toBe("true");
          expect(runHostedRatchets(manifest.outputs)).toEqual([
            `check:baseline-ratchets ${preparedRatchetArgs}`,
          ]);
        }
        expect(manifest.outputs.run_plugin_contracts_shards).toBe("false");
        expect(manifest.outputs.run_channel_contracts_shards).toBe("false");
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
          ...planningContext("pull_request", manifest.outputs),
          runnerProfile: "hybrid",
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
        const manifest = runBundledManifest({
          checkFamilyScope: true,
          eventName: "pull_request",
          runnerProfile: "hybrid",
          changedPaths: paths,
          ciTypeGraphNames: paths[0]?.startsWith("extensions/")
            ? ["extensions", "extensions-test", "test-root-tooling"]
            : undefined,
          changedPlannerSource: changedPlannerSource(),
        });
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
          ...planningContext("pull_request", manifest.outputs),
          runnerProfile: "hybrid",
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
        const manifest = runBundledManifest({
          checkFamilyScope: true,
          eventName,
          runnerProfile: "hybrid",
          changedPaths: ["ui/src/styles/chat.css"],
          changedPlannerSource: changedPlannerSource(),
        });
        const workflow = readCiWorkflow();
        const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
          ...planningContext(eventName, manifest.outputs),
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
      const manifest = runBundledManifest({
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
      expect(manifest.outputs.run_check_plan).toBe("true");
      const workflow = readCiWorkflow();
      for (const result of ["success", "failure", "cancelled", "skipped"] as const) {
        const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
          ...planningContext("pull_request", manifest.outputs),
          runnerProfile: "hybrid",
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
            ...planningContext("push", preflightOutputs),
            failed: true,
            cancelled,
            additionalNeeds: { "check-plan": { outputs: {}, result: "skipped" } },
          };
          expect(evaluateWorkflowExpression(workflow.jobs[job].if, context), job).toBe(!cancelled);
        }
      },
    );

    it.each([
      { label: "hybrid PR", eventName: "pull_request", runnerProfile: "hybrid" },
      { label: "full manual", eventName: "workflow_dispatch", runnerProfile: "github" },
    ] as const)("preserves full check layout for $label", ({ eventName, runnerProfile }) => {
      const manual = eventName === "workflow_dispatch";
      const manifest = runBundledManifest({
        checkFamilyScope: true,
        eventName,
        historicalCompatibility: false,
        runnerProfile,
        changedPaths: ["tsconfig.json"],
        changedPlannerSource: changedPlannerSource(),
      });
      expect(manifest.outputs.run_check_plan).toBe("false");
      const workflow = readCiWorkflow();
      const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
        ...planningContext(eventName, manifest.outputs),
        additionalNeeds: {
          "check-plan": { outputs: manifest.checkPlanOutputs, result: "success" },
        },
      };
      const checkRows = evaluateWorkflowExpression(
        workflow.jobs["check-shard"].strategy.matrix,
        context,
      ).include;
      expect(checkRows).toContainEqual(expect.objectContaining({ task: "npm-lock" }));
      expect(checkRows.some((row: { task: string }) => row.task === "dependencies")).toBe(manual);
      const core = manual ? [1, 2, 3, 4, 5] : [1, 2];
      const extensions = manual
        ? [1, 2, 3, 4, 5, 6].map((stripe) => ({ stripe }))
        : [1, 2, 3].map((stripe) => ({ stripe, stripe_count: 3 }));
      for (const [job, rows] of [
        ["check-lint-hosted-core-shard", core.map((stripe) => ({ stripe }))],
        ["check-lint-hosted-extension-shard", extensions],
      ] as const) {
        expect(
          evaluateWorkflowExpression(workflow.jobs[job].strategy.matrix, context).include,
        ).toEqual(rows);
      }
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
          "test/vitest/helper.mjs",
        ];
        const paths = [
          "scripts/ios-release-e2e.ts",
          "scripts/ios-simulator-prepare.sh",
          "scripts/lib/ios-release-e2e-diagnostics.ts",
          "scripts/lib/ios-release-e2e-native.ts",
          ...roots,
          "docs/ci/runners.md",
        ];
        const manifest = runBundledManifest({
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
        expect(readJsonOutput(manifest.outputs, "changed_root_test_paths_json")).toEqual(roots);
        const workflow = readCiWorkflow();
        const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
          ...planningContext(eventName, manifest.outputs),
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
      const manifest = runBundledManifest({
        checkFamilyScope: true,
        historicalCompatibility: true,
        eventName: "workflow_dispatch",
        releaseGate: false,
        changedPaths: ["test/scripts/simslim.test.ts"],
        changedPlannerSource: changedPlannerSource(),
      });
      expect(manifest.outputs.changed_root_test_paths_json).toBe("[]");
      const fallback = requiredWorkflowStep(
        readCiWorkflow().jobs["check-shard"].steps,
        "Run fallback root-test lint",
      );
      for (const central of ["", '{"central":true}']) {
        const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
          ...planningContext("pull_request"),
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
        const manifest = runBundledManifest({
          checkFamilyScope: true,
          eventName: "pull_request",
          changedPaths: ["src/shared/runtime.ts"],
          changedPlannerSource: changedPlannerSource(requiresDist),
        });
        expect(manifest.output).toContain("build-owner:false");
        expect(manifest.outputs.run_build_artifacts).toBe(String(requiresDist));
        expect(manifest.outputs.run_checks_node_core_dist).toBe(String(requiresDist));
        expect(
          readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include,
        ).toHaveLength(requiresDist ? 0 : 1);
      },
    );

    it.each([{ profile: "blacksmith" as const }, { profile: "hybrid" as const }])(
      "executes every selected compiler graph on the $profile workflow",
      ({ profile }) => {
        const centralCorePaths = profile === "blacksmith";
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
        const manifest = runBundledManifest({
          checkFamilyScope: true,
          changedCoreTestSupport: true,
          ciTypeGraphNames: graphs,
          eventName: "pull_request",
          runnerProfile: profile,
          changedPaths: paths,
          changedPlannerSource: changedPlannerSource(),
        });
        expect(manifest.outputs.changed_core_test_paths_json).toBe(JSON.stringify(paths));
        expect(manifest.outputs.type_graph_boundary_owner).toBe("check-plan");
        const workflow = readCiWorkflow();
        const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
          ...planningContext("pull_request", manifest.outputs),
          runnerProfile: profile,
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
        expect(JSON.parse(production.type_graph_names_json)).toEqual(["core", "ui", "extensions"]);
        expect(JSON.parse(central.type_graph_names_json)).toEqual([
          "extensions-test",
          "scripts",
          "test-root-tooling",
        ]);
        const hosted = profile === "hybrid";
        const coreNames = ["core-test-agents-root", "core-test-gateway-root"];
        expect(JSON.parse(central.core_type_graph_names_json)).toEqual(hosted ? [] : coreNames);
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

  it("omits deployment workers only from the Control UI performance step", () => {
    const workflow = readCiWorkflow();
    const step = workflow.jobs["control-ui-performance"].steps.find(
      (candidate: WorkflowStep) => candidate.name === "Check Control UI performance",
    );
    expect(step?.env?.OPENCLAW_BUILD_WORKER_DEPLOY_BUNDLE).toBe("0");
    expect(
      workflow.jobs["control-ui-performance"].env?.OPENCLAW_BUILD_WORKER_DEPLOY_BUNDLE,
    ).toBeUndefined();
  });

  it("keeps activity unit proof without unrelated dedicated UI E2E on a PR", () => {
    const manifest = runBundledManifest({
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
    const workflow = readCiWorkflow();
    const context = planningContext("pull_request", manifest.outputs);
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
    { eventName: "push" as const },
    { eventName: "workflow_dispatch" as const, historicalCompatibility: false },
    { eventName: "workflow_dispatch" as const, historicalCompatibility: true },
    { eventName: "pull_request" as const, repository: "example/openclaw" },
    { eventName: "pull_request" as const, missingSelector: true },
  ])("retains UI E2E outside current known unit-only PR selection %j", (options) => {
    const manifest = runBundledManifest({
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
                ...planningContext(eventName),
                workflowSha: sha,
                sha,
                targetRef: sha,
                validationTier: "main",
                requestedRunnerBackend: "boat",
                ciShape: "main",
                includeAndroid: true,
                steps: {
                  checkout_ref: { outputs: { sha, has_skills_python_tests: "false" } },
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
      expect(qualified.outputs.run_skills_python_job).toBe("false");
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
      const manifest = runBundledManifest({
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
      expect(manifest.outputs.validation_tier).toBe(tier);
      const controlRows = readJsonOutput(manifest.outputs, "ui_e2e_matrix").include.filter(
        (row: { task: string }) => row.task === "control-ui",
      ) as Array<{
        vitest_max_workers: number;
      }>;
      expect(controlRows).toHaveLength(release ? 12 : 10);
      expect(controlRows.reduce((total, row) => total + row.vitest_max_workers, 0)).toBe(
        release ? 24 : 40,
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
        ...planningContext(eventName, manifest.outputs),
        steps: { shared_package: { outputs: {} } },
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
            IOS_MAIN_TIER: "true",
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
        const main = readFileSync(commandFile, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string[]);
        expect(main[0]).toContain("never");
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
        ...planningContext(eventName),
        releaseGate,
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
      const manifest = runBundledManifest({
        eventName,
        releaseGate,
        runNode: false,
        historicalCompatibility: historical,
      });
      expect(manifest.outputs.release_scope).toBe("full");
      expect(manifest.outputs.run_macos_swift).toBe(String(eventName !== "pull_request"));
      const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
        ...planningContext(eventName),
        releaseGate,
        releaseScope: "",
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
        ).toBe(!historical && phase === "tests" ? (full ? 75 : 40) : 30);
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
      ...planningContext("pull_request"),
      action: "ready_for_review",
      draft: false,
      pullRequestNumber: 7,
      headSha: "a".repeat(40),
      sha: "b".repeat(40),
      ref: "refs/pull/7/merge",
      workflow: "CI",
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

  it("emits one final CI gate after every selected lane", () => {
    const workflow = readCiWorkflow();
    const gate = workflow.jobs["ci-gate"];
    const requiredJobs = ["preflight", "security-fast"];
    const transitiveJobs = new Set(["qa-smoke-runtime", "node-worker-seed"]);
    const selectedJobs = [
      "check-plan",
      "build-artifacts",
      "verify-built-artifacts",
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
      "checks-node-core-test-shared-shard",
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
      "docker-seed-e2e-shared",
      "published-driver-update",
      "postgres-conformance",
      "schema-reader-floor",
      "pr-failure-report",
    ];

    expect(workflow.on.pull_request).not.toHaveProperty("paths-ignore");
    expect(gate.name).toBe("openclaw/ci-gate");
    expect(gate.needs).toEqual([...requiredJobs, ...selectedJobs]);
    expect(gate.needs.toSorted()).toEqual(
      Object.keys(workflow.jobs)
        .filter(
          (job) =>
            job !== "ci-gate" && job !== "seal_release_child_evidence" && !transitiveJobs.has(job),
        )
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
    expect(resultRows).toHaveLength(requiredJobs.length + selectedJobs.length);
  });

  it("requires the dist verifier only for full FRV with the native lane", () => {
    const workflow = readCiWorkflow();
    const select = workflow.jobs.preflight.outputs.split_built_verification;
    const context = {
      eventName: "workflow_dispatch" as const,
      dispatchId: "full-release-validation-example",
      steps: {
        manifest: {
          outputs: {
            validation_tier: "full",
            release_scope: "full",
            run_macos_swift: "true",
            run_build_artifacts: "true",
          },
        },
      },
    };
    expect(evaluateWorkflow(select, context)).toBe(true);
    expect(evaluateWorkflow(select, { ...context, dispatchId: "ordinary-ci" })).toBe(false);
    expect(evaluateWorkflow(select, { ...context, releaseGate: true })).toBe(false);

    const verify = workflow.jobs["verify-built-artifacts"];
    const selected = { preflightOutputs: { split_built_verification: "true" } };
    const producer = (id: string) => ({
      "build-artifacts": { outputs: { verification_dist_id: id } },
    });
    expect(evaluateWorkflow(verify.if, { ...selected, additionalNeeds: producer("123") })).toBe(
      true,
    );
    expect(evaluateWorkflow(verify.if, { ...selected, additionalNeeds: producer("") })).toBe(false);
    const results = renderCiGateEnvironment(selected, { "verify-built-artifacts": "skipped" });
    expect(runCiGateFixture(results).status).toBe(1);
    expect(verify.needs).toEqual(["preflight", "build-artifacts"]);
    expect(workflow.jobs["macos-swift"].needs).not.toContain("verify-built-artifacts");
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
        expect(selection).toBe(
          "github.event_name == 'pull_request' && github.run_attempt == 1 && github.repository == 'openclaw/openclaw' && needs.preflight.outputs.run_checks_node_core_nondist == 'true' && (contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled'))",
        );
        continue;
      }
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
        .replace(/needs\.preflight\.result == 'success'\s*&&\s*/gu, "")
        .replace(
          /always\(\)\s*&&\s*|!github.event.pull_request.draft\s*&&\s*|needs.preflight.result == 'success'\s*&&\s*/gu,
          "",
        )
        .replace(/needs\.build-artifacts\.outputs\.published_driver_artifact_id != ''\s*&&\s*/u, "")
        .replace(/\s*&&\s*needs\.build-artifacts\.outputs\.verification_dist_id != ''$/u, "")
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
          ...planningContext(eventName),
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
      expect(setup.with["node-version"]).toBe("24.24.0");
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
        ...planningContext(eventName),
        ref: "refs/heads/main",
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
        ...planningContext("workflow_dispatch"),
        dispatchId,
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
            split_built_verification: String(selected),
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
          "docker-seed-e2e-shared",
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

    expect(runStep.run).toContain("bundled-protocol)");
    expect(runStep.run).not.toContain("qa-smoke-ci)");
    expect(runStep.run).toContain("contracts-plugins-ci-routing|ci-routing)");
    expect(runStep.run).toContain('if [[ "$TASK" == "contracts-plugins-ci-routing" ]]');
    expect(fastCoreJob["runs-on"]).toContain("matrix.runner");
    expect(smokeProfileJob.name).toBe("QA Smoke CI (${{ matrix.name }})");
    expect(smokeBuildStep.run).toContain("OPENCLAW_BUILD_PRIVATE_QA=1 pnpm build qaRuntime");
    expect(smokeBuildStep.run.match(/pnpm build qaRuntime/g)).toHaveLength(1);
    expect(smokeBuildStep.run).not.toContain("package-openclaw-for-docker");
    expect(smokeBuildStep.run).not.toContain("npm pack");
    expect(smokeBuildStep.env).not.toHaveProperty("OPENCLAW_BUILD_PRIVATE_QA");
    expect(smokeRunStep.run).toContain("restore the public pack step in ci.yml");
    expect(smokeRunStep.run).not.toContain("OPENCLAW_CURRENT_PACKAGE_TGZ");
    expect(workflow.jobs["qa-smoke-ci-artifacts"]).toBeUndefined();
    expect(workflow.jobs["qa-smoke-ci"]).toBeUndefined();
    expect(smokeProfileJob.needs).toEqual(["preflight", "qa-smoke-runtime"]);
    expect(smokeProfileJob.strategy.matrix).toBe(
      "${{ fromJson(needs.preflight.outputs.qa_smoke_ci_matrix) }}",
    );
    const smokeRunnerContext = {
      ...planningContext("schedule"),
      ref: "refs/heads/main",
      runnerBackend: "hybrid" as const,
      matrix: { part_count: 4 },
      preflightOutputs: { compatibility_target: "false" },
    };
    const smokeRoutes: [Partial<Parameters<typeof evaluateWorkflowExpression>[1]>, number][] = [
      [{ eventName: "push" }, 2],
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
    expect(smokeRunStep.run).toContain('scenario_args+=(--scenario "$scenario_id")');
    expect(smokeRunStep.run).toContain('done <<< "$PROFILE_RUNS_TSV"');
    expect(smokeRunStep.run).not.toContain('pids+=("$!")');
    expect(smokeRunStep.run).not.toContain('wait "${pids[$index]}"');
    expect(smokeRunStep.run).not.toContain("--category");
    expect(smokeRunStep.run).not.toContain("--allow-failures");
    expect(smokeRunStep.run).toContain("qa_exit_code=0");
    expect(smokeRunStep.run).toContain('exit "$qa_exit_code"');
    expect(smokeRunStep.run).not.toContain("scripts/build-all.mts qaRuntime");
    expect(smokeRunStep.run).not.toContain("OPENAI_API_KEY");
    expect(smokeUploadStep.if).toBe("always()");
    expect(smokeUploadStep.with).toMatchObject({
      path: ".artifacts/qa-e2e/smoke-ci-profile-${{ matrix.slug }}/",
      "if-no-files-found": "warn",
    });
    expect(runStep.run.match(/src\/scripts\/ci-changed-scope\*\.test\.ts/g)).toHaveLength(1);
    for (const owner of [
      "guards",
      "planning.capacity",
      "planning.checks",
      "planning.platforms",
      "planning.selection",
      "evidence",
    ]) {
      expect(runStep.run.split(`test/scripts/ci-workflow-${owner}.test.ts`)).toHaveLength(2);
    }
  });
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
  const result = runBundledManifest({
    eventName: full ? "schedule" : "pull_request",
    changedPaths: paths,
    targetFiles: missing ? [] : (paths ?? []),
    scopeEnv: { OPENCLAW_CI_RUN_SKILLS_PYTHON: "true" },
  });
  expect(readJsonOutput(result.outputs, "skills_python_targets_json")).toEqual(expected);
});

it.skipIf(process.platform === "win32").each([
  { shared: false, result: "success", exit: 0 },
  { shared: false, result: "failure", exit: 1 },
  { shared: false, result: "skipped", exit: 1 },
  { shared: true, result: "success", exit: 0 },
  { shared: true, result: "failure", exit: 1 },
  { shared: true, result: "skipped", exit: 1 },
])("requires the selected Docker lane: %j", ({ shared, result, exit }) => {
  const results = renderCiGateEnvironment(
    { preflightOutputs: { share_docker_package: String(shared) } },
    {
      "docker-seed-e2e": shared ? "skipped" : result,
      "docker-seed-e2e-shared": shared ? result : "skipped",
    },
  );
  const outcome = runCiGateFixture(results);
  expect(outcome.status, `${outcome.stdout}\n${outcome.stderr}`).toBe(exit);
});
