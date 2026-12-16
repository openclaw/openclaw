import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { resolveShardPlans } from "../../scripts/ci-run-node-test-shard.mts";
import {
  createUiRealGatewayTestShards,
  createUiTestShardGroups,
} from "../../scripts/lib/ci-ui-test-plan.mts";
import { uiE2eRealGatewayTestFiles } from "../vitest/vitest.ui-paths.mjs";
import {
  CI_MANIFEST_FIXTURE_TARGETS as targets,
  runCiManifestFixture,
} from "./ci-workflow-manifest.test-support.js";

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

it("partitions the real Gateway release suite across three nonempty shards", () => {
  const shards = createUiRealGatewayTestShards(createUiTestShardGroups().e2e, {}, 3);
  expect(
    shards.map(({ shard, shard_count, run_desktop }) => [shard, shard_count, run_desktop]),
  ).toEqual([
    [1, 3, true],
    [2, 3, false],
    [3, 3, false],
  ]);
  const assignments = shards.map(({ groups }) => groups.flatMap((group) => group.includePatterns));
  expect(assignments.every((files) => files.length > 0)).toBe(true);
  expect(assignments.flat().toSorted()).toEqual(
    uiE2eRealGatewayTestFiles
      .filter((file) => !file.endsWith("/desktop-resize.real-gateway.e2e.test.ts"))
      .toSorted(),
  );
});

it.each([
  { eventName: "workflow_dispatch", releaseContext: true, shardCount: 3 },
  { eventName: "pull_request", releaseContext: false, shardCount: 2 },
] as const)(
  "partitions the real-Gateway suites across $shardCount shards for $eventName",
  ({ eventName, releaseContext, shardCount }) => {
    const planner = new URL("../../scripts/lib/ci-ui-test-plan.mts", import.meta.url).href;
    const result = runCiManifestFixture({
      bundledPlanner: true,
      eventName,
      historicalCompatibility: false,
      targetContextCompatibility: releaseContext,
      runNode: false,
      uiRealGatewayShards: false,
      uiTestGroupsSource: `export { createUiTestShardGroups, createUiRealGatewayTestShards } from ${JSON.stringify(planner)};`,
      scopeEnv: {
        OPENCLAW_CI_FULL: String(eventName === "pull_request"),
        OPENCLAW_CI_RUN_UI_TESTS: "true",
        OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40),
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
      Array.from({ length: shardCount }, (_, index) => [index + 1, shardCount, index === 0]),
    );
    const assignments = rows.map((row) => plannedFiles(row.test_groups_gzip_base64));
    expect(assignments.every((assigned) => assigned.length > 0)).toBe(true);
    expect(assignments.flat().toSorted()).toEqual(
      uiE2eRealGatewayTestFiles
        .filter((file) => !file.endsWith("/desktop-resize.real-gateway.e2e.test.ts"))
        .toSorted(),
    );
  },
);
