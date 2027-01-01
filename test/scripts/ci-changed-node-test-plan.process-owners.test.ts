import { expect, it } from "vitest";
import {
  resolveCanonicalNodeTestConfig,
  resolveCompleteCanonicalNodeTestConfig,
} from "../../scripts/lib/ci-node-test-plan.mts";
import { buildVitestRunPlans } from "../../scripts/test-projects.test-support.mts";
import { spawnNodeEvalSync } from "../../src/test-utils/node-process.js";
import {
  createChangedNodeTestShards,
  selectedFiles,
} from "./ci-changed-node-test-plan.test-support.js";

it("retains the database rollback consumer of factory-created native entrypoints", () => {
  const shards = createChangedNodeTestShards(
    ["src/infra/update-physical-database-generations.ts"],
    {
      selectionMode: "aggressive",
      includePrExemptRuntimeTests: false,
      includeReleaseOnlyRuntimeTests: false,
    },
  );
  expect(shards).not.toBeNull();
  expect(selectedFiles(shards)).toContain(
    "src/cli/update-cli/update-command-database-rollback.test.ts",
  );
});

it("builds the reconciliation worker when its source changes", () => {
  const target = "src/config/sessions/session-transcript-reconcile.lifecycle-phases.test.ts";
  const shards = createChangedNodeTestShards(
    ["src/config/sessions/session-transcript-reconcile.worker.ts"],
    { selectionMode: "aggressive", runnerBackend: "github", dedicatedBuildArtifacts: true },
  );
  const rows = shards?.filter((row) => selectedFiles([row]).includes(target));
  expect(rows?.map((row) => row.pretestBuildMode)).toEqual(["runtime"]);
});

it("keeps the TUI support unit owner without a fallback", () => {
  const target = "src/tui/tui-pty-local-test-support.test.ts";
  const reasons: string[] = [];
  const shards = createChangedNodeTestShards([target], {
    dedicatedBuildArtifacts: false,
    onFallback: (reason) => reasons.push(reason),
  });
  expect(reasons).toEqual([]);
  expect(shards).not.toBeNull();
  expect(selectedFiles(shards).filter((file) => file === target)).toEqual([target]);
  const config = "test/vitest/vitest.tui.config.ts";
  expect(buildVitestRunPlans([target])[0]?.config).toBe(config);
  expect(resolveCanonicalNodeTestConfig(target, config)).toBe(config);
  expect(shards?.some((shard) => shard.requiresDist)).toBe(false);
});

it("resolves and qualifies known configs without inventorying unrelated sibling profiles", () => {
  const result = spawnNodeEvalSync(
    `
    import assert from "node:assert/strict";
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    let resolving = false;
    let uiQueries = 0;
    const spawn = childProcess.spawnSync;
    childProcess.spawnSync = function(command, args, options) {
      if (resolving && command === "git" && args[0] === "ls-files" && args.some(arg => arg === "ui/src" || arg === ":(literal)ui/src")) uiQueries++;
      return spawn.call(this, command, args, options);
    };
    syncBuiltinESMExports();
    const { buildVitestRunPlans } = await import("./scripts/test-projects.test-support.mts");
    const { nodeTestConfigRequiresCanonicalMetadata, resolveCanonicalNodeTestConfig, resolveCanonicalTargetInventory, resolveCompleteCanonicalNodeTestConfig } = await import("./scripts/lib/ci-node-test-plan.mts");
    const tui = ["src/tui/tui-pty-local-test-support.test.ts", "test/vitest/vitest.tui.config.ts"];
    const runtime = ["src/config/io.load-async.test.ts", "test/vitest/vitest.runtime-config.config.ts"];
    const inspect = ([target, config]) => {
      const plans = buildVitestRunPlans([target]);
      assert.equal(plans[0]?.config, config);
      resolving = true;
      try {
        assert.equal(resolveCanonicalNodeTestConfig(target, config), config);
        assert.equal(resolveCompleteCanonicalNodeTestConfig(target, plans), config);
        return resolveCanonicalTargetInventory(config);
      } finally {
        resolving = false;
      }
    };
    const first = inspect(tui);
    const second = inspect(runtime);
    assert.strictEqual(inspect(tui), first);
    assert.notStrictEqual(second, first);
    const qualify = (config, expected) => {
      resolving = true;
      try {
        assert.equal(nodeTestConfigRequiresCanonicalMetadata(config), expected, config);
      } finally {
        resolving = false;
      }
    };
    const tuiPty = "test/vitest/vitest.tui-pty.config.ts";
    assert.equal(buildVitestRunPlans(["src/tui/tui-pty-local.e2e.test.ts"])[0]?.config, tuiPty);
    qualify(tuiPty, true);
    const embedded = "test/vitest/vitest.agents-embedded-agent.config.ts";
    qualify(embedded, true);
    qualify("test/vitest/vitest.gateway-client.config.ts", true);
    qualify(tui[1], false);
    qualify(tuiPty, true);
    qualify(embedded, true);
    assert.equal(uiQueries, 0, "interleaved metadata lookup inventoried UI profiles");
    const complete = resolveCanonicalTargetInventory();
    const files = (inventory, config) => [...inventory.configsByFile]
      .filter(([, configs]) => configs.has(config)).map(([file]) => file).sort();
    for (const [config, partial] of [[tui[1], first], [runtime[1], second]]) {
      assert.deepEqual(files(partial, config), files(complete, config));
      assert.equal(partial.completeConfigs.has(config), complete.completeConfigs.has(config));
    }
    assert.ok(complete.configs.has("test/vitest/vitest.ui.config.ts"));
    assert.strictEqual(resolveCanonicalTargetInventory(tui[1]), complete);
    assert.equal(resolveCanonicalNodeTestConfig(tui[0], "test/vitest/vitest.missing.config.ts"), tui[1]);
    `,
    { imports: ["tsx"] },
  );
  expect(result.status, result.stderr).toBe(0);
});

it("resolves exact companion plans through complete canonical shard inventories", () => {
  const target = "src/link-understanding/runner.transport.test.ts";
  const plans = buildVitestRunPlans([target]);
  expect(resolveCompleteCanonicalNodeTestConfig(target, plans)).toBe(
    "test/vitest/vitest.unit-src.config.ts",
  );
  const plan = plans[0]!;
  const config = "test/vitest/vitest.unit-src.config.ts";
  for (const exact of [
    { ...plan, includePatterns: [target], forwardedArgs: [] },
    { ...plan, includePatterns: null, forwardedArgs: [target] },
    { ...plan, includePatterns: [target], forwardedArgs: [target] },
  ]) {
    expect(resolveCompleteCanonicalNodeTestConfig(target, [exact])).toBe(config);
  }
  for (const broad of [
    [],
    [plan, plan],
    [{ ...plan, watchMode: true }],
    [{ ...plan, includePatterns: [], forwardedArgs: [] }],
    [{ ...plan, includePatterns: [target, "src/other.test.ts"] }],
    [{ ...plan, forwardedArgs: [target, "--testNamePattern=partial"] }],
    [{ ...plan, forwardedArgs: ["src/other.test.ts"] }],
  ]) {
    expect(resolveCompleteCanonicalNodeTestConfig(target, broad)).toBeUndefined();
  }
});

it("routes pure Markdown tests exactly once through their independent owner", () => {
  const target = "packages/markdown-core/src/ir.test.ts";
  const config = "test/vitest/vitest.markdown.config.ts";
  const plans = buildVitestRunPlans([target]);
  expect(resolveCompleteCanonicalNodeTestConfig(target, plans)).toBe(config);
  const shards = createChangedNodeTestShards([target], { dedicatedBuildArtifacts: false });
  expect(selectedFiles(shards).filter((file) => file === target)).toEqual([target]);
  expect(buildVitestRunPlans(["packages/markdown-core/src/tables.test.ts"])[0]?.config).toBe(
    "test/vitest/vitest.unit.config.ts",
  );
});
