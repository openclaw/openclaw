import { spawnSync } from "node:child_process";
import { existsSync, globSync, writeFileSync } from "node:fs";
import path, { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXTENSION_TEST_SHARD_COUNT,
  createExtensionTestShards,
  listExtensionTestFilesForRoots,
  splitExtensionTestJobTargets,
} from "../../scripts/lib/extension-test-plan.mts";
import { resolveVitestPretestBuildMode } from "../../scripts/lib/vitest-build-prerequisites.mts";
import { createVitestRunSpecs } from "../../scripts/test-projects.test-support.mts";
import { codexExtensionTestRoots } from "../vitest/vitest.extension-codex-paths.mjs";
import { createExtensionVitestConfig } from "../vitest/vitest.extension-config.ts";
import { createExtensionDatabaseWorkersVitestConfig } from "../vitest/vitest.extension-database-workers.config.ts";
import { createExtensionTelegramVitestConfig } from "../vitest/vitest.extension-telegram.config.ts";
import { createExtensionsVitestConfig } from "../vitest/vitest.extensions.config.ts";
import {
  evaluateWorkflow,
  readWorkflow,
  requiredWorkflowStep,
} from "./ci-workflow.test-support.js";
import {
  createPrereleaseFixtures,
  parseExtensionMatrix,
} from "./plugin-prerelease.test-support.js";

const fixtures = createPrereleaseFixtures();
const telegramConfig = "test/vitest/vitest.extension-telegram.config.ts";
const databaseConfig = "test/vitest/vitest.extension-database-workers.config.ts";

const frozenRoot = fileURLToPath(
  new URL("../fixtures/plugin-prerelease-frozen-target/", import.meta.url),
);

function listRunnableExtensionTestFiles(worker = false, extensionId = "telegram") {
  const testConfig =
    (worker
      ? createExtensionDatabaseWorkersVitestConfig({})
      : extensionId === "codex"
        ? createExtensionVitestConfig("codex", codexExtensionTestRoots, {})
        : extensionId === "knowledge"
          ? createExtensionsVitestConfig({})
          : createExtensionTelegramVitestConfig({})
    ).test ?? {};
  const dir = testConfig.dir ?? process.cwd();
  const exclude = (testConfig.exclude ?? []).map((pattern) =>
    path.isAbsolute(pattern) ? path.relative(dir, pattern).replaceAll("\\", "/") : pattern,
  );
  return globSync(testConfig.include ?? [], { cwd: dir, exclude })
    .map((file) => path.relative(process.cwd(), path.resolve(dir, file)).replaceAll("\\", "/"))
    .filter((file) => file.startsWith(`extensions/${extensionId}/`))
    .toSorted((left, right) => left.localeCompare(right));
}

function runPluginPrereleaseManifest(cwd = process.cwd(), fullReleaseValidation = false) {
  const { result, output } = fixtures.manifest(
    "workflow_dispatch",
    "",
    cwd,
    fullReleaseValidation,
    "all",
  );
  expect(result.status, result.stderr).toBe(0);
  return {
    include: parseExtensionMatrix(output.plugin_prerelease_extension_matrix),
  };
}

describe("plugin prerelease Telegram extension shards", () => {
  it("preserves target-native batches when a frozen planner has no job splitter", () => {
    const matrix = runPluginPrereleaseManifest(frozenRoot, true);
    const batchRows = matrix.include.filter((row) => row.task === "extensions-batch");

    expect(existsSync(join(frozenRoot, "test/vitest/vitest.extension-telegram.config.mjs"))).toBe(
      true,
    );
    expect(matrix.include.every((row) => row.task !== "extension-file-shard")).toBe(true);
    expect(batchRows).toMatchObject(
      ["alpha,telegram", "zeta"].map((extensions_csv, index) => ({
        extensions_csv,
        check_name: `checks-node-extensions-shard-${index + 1}`,
        test_runtime_policy: "node",
        requires_bun: false,
      })),
    );
  });

  it.each(["static", "hook-only"])(
    "supplements manifest-only and root tests for an older package-only planner (%s config)",
    (configKind) => {
      const sourceTest = "extensions/source-only/index.test.ts";
      const rootTest = "extensions/root.test.ts";
      const excludedTest = "extensions/source-only/ignored.test.ts";
      const packagedTest = "extensions/packaged/index.test.ts";
      const config = "test/vitest/vitest.extensions.config.ts";
      const root = fixtures.target(
        "openclaw-prerelease-source-owner-",
        {
          "scripts/lib/extension-test-plan.mjs": `
import {globSync} from 'node:fs';
export const DEFAULT_EXTENSION_TEST_SHARD_COUNT=1;
export function createExtensionTestShards({extensionIds=['packaged']}={}) {
  return extensionIds.filter(id=>id==='packaged').map(id=>({
    checkName:'packaged',extensionIds:[id],index:0,
    planGroups:[{config:${JSON.stringify(config)},roots:['extensions/'+id]}],
  }));
}
export const listExtensionTestFilesForRoots=roots=>roots.flatMap(root=>globSync(root+'/**/*.test.ts'));
export const resolveExtensionTestConfig=()=> ${JSON.stringify(config)};
export const splitExtensionTestJobTargets=(_config,files)=>[files];
`,
          "scripts/lib/bundled-plugin-source-utils.mjs": `
export const collectBundledPluginSources=()=>[{dirName:'source-only',manifestPath:'extensions/source-only/openclaw.plugin.json'}];
`,
          [config]:
            configKind === "static"
              ? "export default {test:{include:['extensions/**/*.test.ts']}};\n"
              : `
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
export default {
  root: resolve("extensions/source-only"),
  plugins: [{
    name: "fixture-discovery",
    config() {
      const includeFile = process.env.OPENCLAW_VITEST_INCLUDE_FILE;
      return { test: {
        dir: resolve("extensions"),
        include: includeFile
          ? JSON.parse(readFileSync(includeFile, "utf8")).map(file => file.slice("extensions/".length))
          : ["**/*.test.ts"],
        exclude: [resolve(${JSON.stringify(excludedTest)})],
      } };
    },
  }],
};
`,
          [sourceTest]: "",
          [rootTest]: "",
          [packagedTest]: "",
          ...(configKind === "hook-only" ? { [excludedTest]: "" } : {}),
        },
        "junction",
      );
      const matrix = runPluginPrereleaseManifest(root, true);
      expect(
        matrix.include
          .filter((row) => row.task === "extensions-batch")
          .map((row) => row.extensions_csv),
      ).toEqual(["packaged"]);
      const fileRows = matrix.include.filter((row) => row.task === "extension-file-shard");
      const expected = [rootTest, sourceTest].toSorted();
      expect(fileRows.flatMap((row) => row.includePatterns).toSorted()).toEqual(expected);

      if (configKind === "hook-only") {
        const selections = fileRows.flatMap((row) => row.exclusion_configs);
        const consumer = new URL("../../scripts/frv-test-exclusions.mjs", import.meta.url).href;
        const result = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            `
import assert from "node:assert/strict";
import { validateTestExclusions } from ${JSON.stringify(consumer)};
const configs = ${JSON.stringify(selections)};
await validateTestExclusions({ paths: ${JSON.stringify(expected)}, configs });
for (const file of ${JSON.stringify([packagedTest, excludedTest])}) {
  await assert.rejects(
    () => validateTestExclusions({ paths: [file], configs }),
    /are not selected test files/,
  );
}
`,
          ],
          { cwd: root, encoding: "utf8" },
        );
        expect(result.status, result.stderr).toBe(0);
      }
    },
  );

  it("keeps Telegram out of balanced batches and covers every extension exactly once", () => {
    const allShards = createExtensionTestShards({
      cwd: process.cwd(),
      shardCount: DEFAULT_EXTENSION_TEST_SHARD_COUNT,
    });
    const allExtensionIds = allShards.flatMap((shard) => shard.extensionIds);
    const genericExtensionIds = allExtensionIds.filter((extensionId) => extensionId !== "telegram");
    const genericShards = createExtensionTestShards({
      cwd: process.cwd(),
      extensionIds: genericExtensionIds,
      shardCount: DEFAULT_EXTENSION_TEST_SHARD_COUNT,
    });
    const genericIds = genericShards.flatMap((shard) => shard.extensionIds);
    expect(genericShards).toHaveLength(DEFAULT_EXTENSION_TEST_SHARD_COUNT);
    expect(genericIds.toSorted()).toEqual(genericExtensionIds.toSorted());
    expect(allExtensionIds.filter((extensionId) => extensionId === "telegram")).toEqual([
      "telegram",
    ]);
    expect(
      allShards
        .flatMap((shard) => shard.planGroups)
        .find((group) => group.config === telegramConfig),
    ).toMatchObject({
      config: telegramConfig,
      extensionIds: ["telegram"],
      roots: ["extensions/telegram"],
    });
    expect(new Set(genericIds).size).toBe(genericExtensionIds.length);
  });

  it("bounds full-release Knowledge coverage on both runtimes", () => {
    const matrix = runPluginPrereleaseManifest(process.cwd(), true);
    const knowledgeRows = matrix.include.filter((row) =>
      row.extensions_csv.split(",").includes("knowledge"),
    );
    const files = listRunnableExtensionTestFiles(false, "knowledge");
    expect(files.length).toBeGreaterThan(24);
    expect(knowledgeRows.every((row) => row.task === "extension-file-shard")).toBe(true);
    for (const runtime of ["node", "bun"] as const) {
      const rows = knowledgeRows.filter((row) => row.test_runtime === runtime);
      expect(rows.flatMap((row) => row.includePatterns).toSorted()).toEqual(files);
      for (const row of rows) {
        expect(row.includePatterns.length).toBeLessThanOrEqual(24);
        expect(row).toMatchObject({
          requires_bun: runtime === "bun",
          test_runtime_policy: "dual-all",
          vitest_config: "test/vitest/vitest.extensions.config.ts",
        });
      }
    }
  });

  it("keeps dedicated Telegram and Codex file shards inside the existing aggregate job contract", () => {
    const workflow = readWorkflow(".github/workflows/plugin-prerelease.yml");
    const extensionJob = workflow.jobs["plugin-prerelease-extension-shard"];
    const runStep = requiredWorkflowStep(extensionJob.steps, "Run extension shard");
    const suite = workflow.jobs["plugin-prerelease-suite"];
    const matrix = runPluginPrereleaseManifest();
    const genericRows = matrix.include.filter((row) => row.task === "extensions-batch");
    // Codex alone took 36-60 min as one hosted batch job; it now gets file-bounded jobs.
    const fileRows = (id: string) =>
      matrix.include.filter(
        (row) => row.task === "extension-file-shard" && row.extensions_csv === id,
      );
    const codexRows = fileRows("codex");
    const codexFiles = [
      ...listRunnableExtensionTestFiles(false, "codex"),
      ...listRunnableExtensionTestFiles(true, "codex"),
    ].toSorted();

    expect(genericRows.some((row) => row.extensions_csv.split(",").includes("codex"))).toBe(false);
    expect(codexFiles.length).toBeGreaterThan(100);
    expect(codexRows.flatMap((row) => row.includePatterns).toSorted()).toEqual(codexFiles);
    for (const row of codexRows) {
      expect(row.check_name).toMatch(/^checks-node-extensions-codex-shard-\d+$/u);
      expect(row.includePatterns.length).toBeGreaterThan(0);
      expect(row.includePatterns.length).toBeLessThanOrEqual(24);
      expect(row).toMatchObject({ requires_bun: false, test_runtime_policy: "node" });
    }
    const telegramRows = fileRows("telegram");
    for (const row of [...codexRows, ...telegramRows]) {
      expect(row.pretest_build_mode).toBe(
        resolveVitestPretestBuildMode([
          { configs: [row.vitest_config], includePatterns: row.includePatterns },
        ]),
      );
    }
    expect(
      telegramRows.find((row) =>
        row.includePatterns.includes(
          "extensions/telegram/src/bot.create-telegram-bot.native-pipeline.test.ts",
        ),
      )?.pretest_build_mode,
    ).toBe("runtime");
    const allFiles = listExtensionTestFilesForRoots(["extensions/telegram"]);
    const telegramFiles = [
      ...listRunnableExtensionTestFiles(),
      ...listRunnableExtensionTestFiles(true),
    ].toSorted();

    expect(genericRows).toHaveLength(DEFAULT_EXTENSION_TEST_SHARD_COUNT);
    const discordRow = genericRows.find((row) => row.extensions_csv.split(",").includes("discord"));
    const knowledgeRow = genericRows.find((row) =>
      row.extensions_csv.split(",").includes("knowledge"),
    );
    expect(discordRow).toBeDefined();
    expect(knowledgeRow).toBeDefined();
    expect(discordRow).not.toBe(knowledgeRow);
    expect(genericRows.some((row) => row.extensions_csv.split(",").includes("telegram"))).toBe(
      false,
    );
    const expectedPartitions = [
      [databaseConfig, listRunnableExtensionTestFiles(true)],
      [telegramConfig, listRunnableExtensionTestFiles()],
    ] as const;
    const expectedRows = expectedPartitions.flatMap(([vitest_config, files]) =>
      splitExtensionTestJobTargets(vitest_config, files).map((includePatterns) => ({
        vitest_config,
        includePatterns,
      })),
    );
    expect(telegramRows).toEqual(
      expectedRows.map((row, index) =>
        expect.objectContaining({
          ...row,
          check_name: `checks-node-extensions-telegram-shard-${index + 1}`,
          extensions_csv: "telegram",
          runner: "blacksmith-8vcpu-ubuntu-2404",
        }),
      ),
    );
    const partitions = telegramRows.map((row) => {
      expect(row.includePatterns).toBeInstanceOf(Array);
      return row.includePatterns;
    });
    expect(partitions.every((partition) => partition.length > 0)).toBe(true);
    expect(partitions.flat().toSorted()).toEqual(telegramFiles);
    expect(new Set(partitions.flat()).size).toBe(telegramFiles.length);
    expect(Math.max(...partitions.map((partition) => partition.length))).toBe(10);
    expect(allFiles.filter((file) => !telegramFiles.includes(file)).length).toBeGreaterThan(0);

    const tempDir = fixtures.make("openclaw-plugin-prerelease-telegram-specs-");
    for (const [index, partition] of partitions.entries()) {
      const includeFile = join(tempDir, `telegram-shard-${index + 1}.json`);
      writeFileSync(includeFile, JSON.stringify(partition));
      const specs = createVitestRunSpecs([telegramRows[index]!.vitest_config], {
        baseEnv: {
          OPENCLAW_TEST_PROJECTS_PARALLEL: "2",
          OPENCLAW_VITEST_INCLUDE_FILE: includeFile,
        },
      });

      const includeFiles = specs.map((spec) => spec.env.OPENCLAW_VITEST_INCLUDE_FILE);
      if (telegramRows[index]!.vitest_config === telegramConfig || partition.length === 1) {
        expect(specs.map((spec) => spec.includePatterns)).toEqual([null]);
        expect(includeFiles).toEqual([includeFile]);
        continue;
      }
      expect(specs).toHaveLength(partition.length);
      expect(specs.map((spec) => spec.includePatterns)).toEqual(partition.map((file) => [file]));
      expect(new Set(includeFiles).size).toBe(partition.length);
      expect(includeFiles.every((file) => file !== includeFile)).toBe(true);
    }
    expect(extensionJob.strategy).toMatchObject({
      "fail-fast": false,
      matrix: "${{ fromJson(needs.preflight.outputs.plugin_prerelease_extension_matrix) }}",
    });
    expect(
      evaluateWorkflow(extensionJob.strategy?.["max-parallel"], {
        eventName: "workflow_dispatch",
        inputs: { full_release_validation: true },
      }),
    ).toBe(36);
    expect(
      evaluateWorkflow(extensionJob.strategy?.["max-parallel"], {
        eventName: "workflow_dispatch",
        inputs: { full_release_validation: false },
      }),
    ).toBe(12);
    expect(runStep?.env).toMatchObject({
      OPENCLAW_EXTENSION_INCLUDE_PATTERNS_JSON: "${{ toJson(matrix.includePatterns) }}",
      OPENCLAW_EXTENSION_TASK: "${{ matrix.task }}",
      OPENCLAW_EXTENSION_VITEST_CONFIG: "${{ matrix.vitest_config }}",
    });
    const buildStep = requiredWorkflowStep(extensionJob.steps, "Build extension test runtime");
    expect(buildStep).toMatchObject({
      if: "matrix.pretest_build_mode != null",
      run: "pnpm build qaRuntime",
    });
    expect(extensionJob.steps.indexOf(buildStep)).toBeLessThan(extensionJob.steps.indexOf(runStep));
    expect(runStep?.run).toContain("extension-file-shard)");
    expect(runStep?.run).toContain("OPENCLAW_TEST_PROJECTS_PARALLEL=2");
    expect(runStep?.run).toContain('OPENCLAW_VITEST_INCLUDE_FILE="$include_file"');
    expect(runStep?.run).toContain('OPENCLAW_VITEST_RUNTIME="${OPENCLAW_CI_TEST_RUNTIME:-node}"');
    expect(runStep?.run).toContain('pnpm test -- "$OPENCLAW_EXTENSION_VITEST_CONFIG"');
    const shellCheck = spawnSync("bash", ["-n"], {
      encoding: "utf8",
      input: runStep?.run,
    });
    expect(shellCheck.status, shellCheck.stderr).toBe(0);
    expect(runStep?.run?.match(/extension-file-shard\)([\s\S]*?)\n\s*;;/u)?.[1]).not.toContain(
      "--retry",
    );
    expect(suite.needs).toContain("plugin-prerelease-extension-shard");
    expect(requiredWorkflowStep(suite.steps, "Verify plugin prerelease suite").run).toContain(
      'check_required "plugin-prerelease-extensions" "$RUN_EXTENSIONS" "$EXTENSIONS_RESULT"',
    );
  });
});
