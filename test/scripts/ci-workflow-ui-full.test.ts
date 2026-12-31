import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { resolveShardPlans } from "../../scripts/ci-run-node-test-shard.mts";
import { isReleaseOnlyUiTestFile } from "../../scripts/lib/ci-test-tier-policy.mts";
import {
  createUiTestShardGroups,
  UI_REAL_GATEWAY_TEST_CONFIG,
} from "../../scripts/lib/ci-ui-test-plan.mts";
import { getUiE2eRealGatewayTestFiles } from "../vitest/vitest.ui-paths.mjs";
import {
  CI_MANIFEST_FIXTURE_TARGETS as targets,
  runCiManifestFixture,
} from "./ci-workflow-manifest.test-support.js";
import { evaluateWorkflow, readCiWorkflow } from "./ci-workflow.test-support.js";

function plannedFiles(encoded: string) {
  return encoded
    ? resolveShardPlans({ OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: encoded }).flatMap((entry) => {
        if (entry.kind !== "group" || !entry.plan.includePatterns) {
          throw new Error("UI fixture groups require an explicit file inventory");
        }
        return entry.plan.includePatterns;
      })
    : [];
}

it.each([false, true])(
  "applies the release-only UI tier to selected targets (direct=%s)",
  (direct) => {
    const releaseOnly = "ui/src/components/app-sidebar.stress.browser.test.ts";
    const ordinary = "ui/src/components/app-sidebar.catalog.test.ts";
    const groups = createUiTestShardGroups({
      selectedTestTargets: [releaseOnly, ordinary],
      changedPaths: direct ? [releaseOnly] : ["tsdown.config.ts"],
      includeReleaseOnlyTests: false,
      includePrExemptRuntimeTests: true,
    });
    expect(groups.ui.flatMap((group) => group.includePatterns ?? [])).toEqual(
      direct ? [releaseOnly, ordinary] : [ordinary],
    );
  },
);

function runUi(eventName: "schedule" | "pull_request", runNode = true) {
  const result = runCiManifestFixture({
    bundledPlanner: true,
    eventName,
    runNode,
    changedPaths: eventName === "schedule" ? null : ["src/owner.ts"],
    selectedTestTargets: ["src/owner.test.ts"],
    uiE2eSelectorSource: `export const resolveUiE2ePrTestSelection = (_paths, { forceFull }) => ({
      mode: forceFull ? "full" : "owners",
      files: forceFull ? ${JSON.stringify(targets.mocked)} : [], reasons: {},
    });`,
    scopeEnv: {
      OPENCLAW_CI_FULL: String(eventName === "pull_request"),
      OPENCLAW_CI_RUN_UI_TESTS: String(eventName === "schedule"),
      OPENCLAW_CI_VALIDATION_TIER: eventName === "schedule" ? "main" : "full",
    },
  });
  expect(result.status, result.output).toBe(0);
  const outputs = result.outputs;
  const output = (name: string) => expectDefined(outputs[name], name);
  const real = JSON.parse(output("ui_real_gateway_matrix")).include;
  return {
    unit: plannedFiles(output("ui_test_groups_gzip_base64")),
    e2e: plannedFiles(output("ui_e2e_test_groups_gzip_base64")),
    real: real.flatMap((row: { test_groups_gzip_base64: string }) =>
      plannedFiles(row.test_groups_gzip_base64),
    ),
    enabled: [outputs.run_ui_tests, outputs.run_ui_e2e, outputs.run_ui_real_gateway],
  };
}

it.each([true, false])("ci:full selects all UI tests with runNode=%s", (runNode) => {
  expect(runUi("pull_request", runNode)).toEqual({
    unit: targets.ui,
    e2e: [...targets.mocked, ...targets.real],
    real: targets.real,
    enabled: ["true", "true", "true"],
  });
});

it("ci:full matches scheduled main UI coverage", () => {
  expect(runUi("pull_request")).toEqual(runUi("schedule"));
});

it.each([
  { qualification: true, full: false, realGateway: false },
  { qualification: true, full: true, realGateway: true },
  { qualification: false, full: false, realGateway: true },
])(
  "selects real-Gateway coverage for dispatch (qualification=$qualification, full=$full)",
  ({ qualification, full, realGateway }) => {
    const result = runCiManifestFixture({
      bundledPlanner: true,
      eventName: "workflow_dispatch",
      releaseGate: true,
      runnerBackend: "hybrid",
      nodeTestGroupsCodec: true,
      uiReleaseTier: true,
      changedPaths: ["src/gateway/control-ui.ts"],
      selectedTestTargets: [...targets.mocked, ...targets.real],
      changedPlannerSource: `
        export const hasUiE2eAffectingChange = (_paths, { family }) => family !== "browser-extension";
        export const createChangedNodeTestShards = () => [];
        export const createChangedExtensionFallbackShards = () => [];
      `,
      scopeEnv: {
        OPENCLAW_CI_QUALIFICATION: String(qualification),
        OPENCLAW_CI_FULL: String(full),
        OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40),
      },
    });
    expect(result.status, result.output).toBe(0);
    expect(result.outputs.run_ui_real_gateway).toBe(String(realGateway));
    expect(result.outputs.run_ui_e2e).toBe("true");
    const matrix = JSON.parse(
      expectDefined(result.outputs.ui_real_gateway_matrix, "real-Gateway matrix"),
    ) as { include: { test_groups_gzip_base64: string }[] };
    expect(
      matrix.include.flatMap((row) => plannedFiles(row.test_groups_gzip_base64)).toSorted(),
    ).toEqual(realGateway ? [...targets.real].toSorted() : []);
    expect(
      plannedFiles(
        expectDefined(result.outputs.ui_e2e_test_groups_gzip_base64, "UI E2E inventory"),
      ),
    ).toEqual([...targets.mocked, ...(realGateway ? targets.real : [])]);
  },
);

it.each([
  { eventName: "workflow_dispatch", releaseContext: true, shardCount: 3, mainTier: false },
  { eventName: "workflow_dispatch", releaseContext: false, shardCount: 3, mainTier: false },
  { eventName: "pull_request", releaseContext: false, shardCount: 2, mainTier: false },
  { eventName: "schedule", releaseContext: false, shardCount: 3, mainTier: true },
  { eventName: "workflow_dispatch", releaseContext: false, shardCount: 3, mainTier: true },
] as const)(
  "partitions the real-Gateway suites across $shardCount shards for $eventName (release=$releaseContext, main=$mainTier)",
  ({ eventName, releaseContext, shardCount, mainTier }) => {
    const exactBuild = eventName === "workflow_dispatch" && !releaseContext && !mainTier;
    const planner = new URL("../../scripts/lib/ci-ui-test-plan.mts", import.meta.url).href;
    const result = runCiManifestFixture({
      bundledPlanner: true,
      eventName,
      historicalCompatibility: false,
      targetContextCompatibility: releaseContext,
      targetFiles: [...getUiE2eRealGatewayTestFiles(), UI_REAL_GATEWAY_TEST_CONFIG],
      runNode: false,
      uiRealGatewayShards: false,
      uiTestGroupsSource: `export { createUiTestShardGroups, createUiRealGatewayTestShards } from ${JSON.stringify(planner)};`,
      scopeEnv: {
        OPENCLAW_CI_FULL: String(eventName === "pull_request"),
        OPENCLAW_CI_RUN_UI_TESTS: "true",
        OPENCLAW_CI_WORKFLOW_REVISION: (exactBuild ? "b" : "a").repeat(40),
        OPENCLAW_CI_VALIDATION_TIER: mainTier ? "main" : "full",
      },
    });
    expect(result.status, result.output).toBe(0);
    expect(result.outputs.run_ui_real_gateway).toBe("true");
    const { include: rows } = JSON.parse(
      expectDefined(result.outputs.ui_real_gateway_matrix, "real-Gateway matrix"),
    ) as {
      include: {
        shard: number;
        shard_count: number;
        run_desktop: boolean;
        test_groups_gzip_base64: string;
      }[];
    };
    expect(rows.map((row) => [row.shard, row.shard_count, row.run_desktop])).toEqual(
      Array.from({ length: shardCount }, (_, index) => [
        index + 1,
        shardCount,
        !mainTier && index === 0,
      ]),
    );
    const assignments = rows.map((row) => plannedFiles(row.test_groups_gzip_base64));
    expect(assignments.every((assigned) => assigned.length > 0)).toBe(true);
    expect(assignments.flat().toSorted()).toEqual(
      getUiE2eRealGatewayTestFiles()
        .filter((file) => !mainTier || !isReleaseOnlyUiTestFile(file))
        .filter((file) => !file.endsWith("/desktop-resize.real-gateway.e2e.test.ts"))
        .toSorted(),
    );
    expect(
      evaluateWorkflow(
        readCiWorkflow().jobs["checks-ui-e2e-real-gateway"].strategy["max-parallel"],
        {
          preflightOutputs: { validation_tier: mainTier ? "main" : "full" },
        },
      ),
    ).toBe(mainTier ? shardCount : 2);
  },
);
