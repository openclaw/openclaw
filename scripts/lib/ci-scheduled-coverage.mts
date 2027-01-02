import { readFileSync } from "node:fs";
import { matchesGlob, resolve } from "node:path";
import { BUNDLED_PLUGIN_E2E_TEST_GLOB } from "../../test/vitest/vitest.bundled-plugin-paths.ts";
import { coreChannelTestInclude } from "../../test/vitest/vitest.channel-paths.mjs";
import { cliProcessTestFiles } from "../../test/vitest/vitest.cli-process-paths.mjs";
import { commandsLightTestFiles } from "../../test/vitest/vitest.commands-light-paths.mjs";
import { databaseWorkerCoreTestFiles } from "../../test/vitest/vitest.database-worker-core-paths.mjs";
import {
  isSharedVitestExcludedPath,
  sharedVitestExcludePatterns,
  vitestE2eTestGlob,
  vitestLiveTestGlob,
} from "../../test/vitest/vitest.pattern-file.ts";
import { pluginSdkLightTestFiles } from "../../test/vitest/vitest.plugin-sdk-paths.mjs";
import { tuiPtyTestFiles } from "../../test/vitest/vitest.test-shards.mjs";
import { getUiIsolatedTestFiles } from "../../test/vitest/vitest.ui-isolated-paths.mjs";
import {
  controlUiE2eTestGlobs,
  isUiTestTarget,
  getUiE2eRealGatewayTestFiles,
  getUiTimingTestFiles,
} from "../../test/vitest/vitest.ui-paths.mjs";
import { getUnitFastTimerTestFiles } from "../../test/vitest/vitest.unit-fast-paths.mjs";
import { bundledPluginDependentUnitTestFiles } from "../../test/vitest/vitest.unit-paths.mjs";
import { RELEASE_LIVE_TEST_SHARDS, selectLiveShardFiles } from "../test-live-shard.mts";
import { createChannelContractTestShards } from "./channel-contract-test-plan.mts";
import {
  listNodeTestVolumeConfigFiles,
  listScopedOwnerTestFiles,
  SCHEDULED_COVERAGE_EXCEPTIONS,
  scheduledTrackedTestFiles,
} from "./ci-node-test-inventory.mts";
import {
  createNodeTestShards,
  resolveCanonicalTargetInventory,
  type NodeTestShard,
  type NodeTestShardGroup,
} from "./ci-node-test-plan.mts";
import { NODE_WORKER_E2E_TEST_FILES } from "./ci-node-worker-e2e-inventory.mts";
import { createUiTestShardGroups } from "./ci-ui-test-plan.mts";
import { createWindowsTestShards } from "./ci-windows-test-plan.mts";
import {
  createExtensionTestShards,
  listExtensionTestFilesForRoots,
} from "./extension-test-plan.mts";
import { createPluginContractTestShards } from "./plugin-contract-test-plan.mts";

const SCHEDULED_COVERAGE_CONFIG_OWNERS = new Map<
  string,
  Parameters<typeof listScopedOwnerTestFiles>[0] | (() => string[])
>([
  ...["media", "media-understanding", "wizard", "secrets", "logging", "process"].map(
    (area): [string, Parameters<typeof listScopedOwnerTestFiles>[0]] => [
      `test/vitest/vitest.${area}.config.ts`,
      {
        root: `src/${area}`,
        include: [`src/${area}/**/*.test.ts`],
        exclude: databaseWorkerCoreTestFiles,
      },
    ],
  ),
  [
    "test/vitest/vitest.commands-light.config.ts",
    { root: "src/commands", include: commandsLightTestFiles, exclude: databaseWorkerCoreTestFiles },
  ],
  [
    "test/vitest/vitest.daemon.config.ts",
    { root: "src/daemon", include: ["src/daemon/**/*.test.ts"], exclude: cliProcessTestFiles },
  ],
  [
    "test/vitest/vitest.plugin-sdk-light.config.ts",
    { root: "src/plugin-sdk", include: pluginSdkLightTestFiles, exclude: [] },
  ],
  [
    "test/vitest/vitest.plugin-sdk.config.ts",
    {
      root: "src/plugin-sdk",
      include: ["src/plugin-sdk/**/*.test.ts"],
      exclude: [
        ...pluginSdkLightTestFiles,
        ...bundledPluginDependentUnitTestFiles,
        ...databaseWorkerCoreTestFiles,
      ],
    },
  ],
  [
    "test/vitest/vitest.channels.config.ts",
    {
      root: "src/channels",
      include: coreChannelTestInclude,
      exclude: [
        "src/gateway/**",
        "src/channels/plugins/contracts/**",
        ...databaseWorkerCoreTestFiles,
      ],
    },
  ],
  [
    "test/vitest/vitest.unit-fast-fake-timers.config.ts",
    () => getUnitFastTimerTestFiles().filter((file) => !isSharedVitestExcludedPath(file)),
  ],
  ["test/vitest/vitest.ui-isolated.config.ts", () => getUiIsolatedTestFiles()],
  ["test/vitest/vitest.ui-timing.config.ts", () => getUiTimingTestFiles()],
  ["ui/vitest.config.ts", () => scheduledTrackedTestFiles().filter(isUiTestTarget)],
  [
    "test/vitest/vitest.ui-e2e.config.ts",
    () => {
      const patterns = [...controlUiE2eTestGlobs, ...getUiE2eRealGatewayTestFiles()];
      return scheduledTrackedTestFiles().filter(
        (file) =>
          patterns.some((pattern) => matchesGlob(file, pattern)) &&
          !scheduledE2eExcludes().some((pattern) => matchesGlob(file, pattern)),
      );
    },
  ],
  [
    "test/vitest/vitest.e2e.config.ts",
    () => {
      const realGatewayFiles = getUiE2eRealGatewayTestFiles();
      return scheduledTrackedTestFiles().filter(
        (file) =>
          [
            "test/**/*.e2e.test.ts",
            "src/**/*.e2e.test.ts",
            "packages/**/*.e2e.test.ts",
            "src/gateway/gateway.test.ts",
            BUNDLED_PLUGIN_E2E_TEST_GLOB,
          ].some((pattern) => matchesGlob(file, pattern)) &&
          ![
            ...scheduledE2eExcludes(),
            ...tuiPtyTestFiles,
            ...controlUiE2eTestGlobs,
            ...realGatewayFiles,
          ].some((pattern) => matchesGlob(file, pattern)),
      );
    },
  ],
]);
const scheduledCoverageConfigCache = new Map<string, string[]>();

function listScheduledCoverageConfigFiles(config: string): string[] | undefined {
  let files = scheduledCoverageConfigCache.get(config);
  if (files) {
    return files;
  }
  const declared = listNodeTestVolumeConfigFiles(config);
  if (declared) {
    scheduledCoverageConfigCache.set(config, declared);
    return declared;
  }
  const owner = SCHEDULED_COVERAGE_CONFIG_OWNERS.get(config);
  if (!owner) {
    return undefined;
  }
  files = typeof owner === "function" ? owner() : listScopedOwnerTestFiles(owner);
  scheduledCoverageConfigCache.set(config, files);
  return files;
}
function scheduledE2eExcludes(): string[] {
  return sharedVitestExcludePatterns.filter((pattern) => pattern !== vitestE2eTestGlob);
}

let scheduledTestFiles: string[] | undefined;

const BUILD_ARTIFACT_SHARDS = new Set(["core-support-boundary"]);

export function listScheduledTestFiles(): string[] {
  if (scheduledTestFiles) {
    return scheduledTestFiles;
  }
  const tracked = scheduledTrackedTestFiles();
  const inventory = resolveCanonicalTargetInventory();
  const missingConfigs = [...inventory.configs].filter(
    (config) => !inventory.completeConfigs.has(config) && !listScheduledCoverageConfigFiles(config),
  );
  if (missingConfigs.length) {
    throw new Error(
      `Scheduled coverage needs SCHEDULED_COVERAGE_CONFIG_OWNERS entries for: ${missingConfigs.join(", ")}`,
    );
  }
  const filesByConfig = new Map<string, string[]>();
  for (const [file, configs] of inventory.configsByFile) {
    for (const config of configs) {
      const files = filesByConfig.get(config) ?? [];
      files.push(file);
      filesByConfig.set(config, files);
    }
  }
  const configFiles = (config: string): string[] => {
    const declared = listScheduledCoverageConfigFiles(config);
    if (declared) {
      return declared;
    }
    if (!inventory.completeConfigs.has(config)) {
      throw new Error(
        `Scheduled coverage has no static file inventory for ${config}; add a SCHEDULED_COVERAGE_CONFIG_OWNERS entry`,
      );
    }
    return filesByConfig.get(config) ?? [];
  };
  const selected = new Set<string>();
  const addGroups = (groups: readonly { configs: string[]; includePatterns?: string[] }[]) => {
    for (const group of groups) {
      const owned = group.configs.flatMap(configFiles);
      for (const file of group.includePatterns ?? owned) {
        selected.add(file);
      }
    }
  };
  const nodeGroups = (shards: readonly NodeTestShard[]) =>
    shards
      .filter((shard) => !shard.requiresDist || BUILD_ARTIFACT_SHARDS.has(shard.shardName))
      .flatMap<Pick<NodeTestShardGroup, "configs" | "includePatterns">>(
        (shard) => shard.groups ?? [shard],
      );
  addGroups(
    nodeGroups(
      createNodeTestShards({
        includeProofTests: true,
        includeReleaseOnlyPluginShards: false,
        includeReleaseOnlyToolingShards: true,
        includeReleaseOnlyRuntimeTests: false,
        includePrExemptRuntimeTests: true,
      }),
    ),
  );
  for (const file of NODE_WORKER_E2E_TEST_FILES) {
    selected.add(file);
  }
  const ui = createUiTestShardGroups({
    includeReleaseOnlyTests: false,
    includeReleaseOnlyE2eTests: true,
    includePrExemptRuntimeTests: true,
    changedPaths: [],
  });
  addGroups([...ui.ui, ...ui.e2e]);
  addGroups([{ configs: ["test/vitest/vitest.channels.config.ts"] }]);
  addGroups(
    nodeGroups(
      createNodeTestShards({
        includeProofTests: true,
        includeReleaseOnlyPluginShards: false,
        includeReleaseOnlyToolingShards: true,
        includeReleaseOnlyRuntimeTests: true,
        includePrExemptRuntimeTests: true,
      }),
    ),
  );
  addGroups(
    nodeGroups(
      createNodeTestShards({ includeReleaseOnlyPluginShards: true }).filter(
        (shard) => shard.shardName === "agentic-plugins",
      ),
    ),
  );
  const releaseUi = createUiTestShardGroups();
  addGroups([...releaseUi.ui, ...releaseUi.e2e]);
  addGroups(
    [...createChannelContractTestShards(), ...createPluginContractTestShards()].map((shard) => ({
      configs: [],
      includePatterns: shard.includePatterns,
    })),
  );
  const packageJson: unknown = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
  const isScripts = (value: unknown): value is Record<string, string> =>
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((script) => typeof script === "string");
  if (
    !packageJson ||
    typeof packageJson !== "object" ||
    !("scripts" in packageJson) ||
    !isScripts(packageJson.scripts)
  ) {
    throw new Error("Scheduled Windows coverage requires package.json scripts");
  }
  for (const shard of createWindowsTestShards(packageJson.scripts, {
    includePrExemptRuntimeTests: true,
  })) {
    for (const file of shard.targets) {
      selected.add(file);
    }
  }
  const extensionRoots = new Set(
    createExtensionTestShards({ shardCount: 8 }).flatMap((shard) =>
      shard.planGroups.flatMap((group) => group.roots),
    ),
  );
  extensionRoots.add("extensions");
  for (const file of listExtensionTestFilesForRoots([...extensionRoots])) {
    if (!/\.(?:e2e|live)\.test\./u.test(file)) {
      selected.add(file);
    }
  }
  addGroups([
    { configs: ["test/vitest/vitest.e2e.config.ts", "test/vitest/vitest.ui-e2e.config.ts"] },
  ]);
  const liveCandidates = tracked.filter(
    (file) =>
      /^(?:src|test|extensions)\//u.test(file) &&
      file.endsWith(".live.test.ts") &&
      file !== "src/gateway/gateway-thinking-probe.live.test.ts" &&
      !sharedVitestExcludePatterns.some(
        (pattern) => pattern !== vitestLiveTestGlob && matchesGlob(file, pattern),
      ),
  );
  for (const shard of RELEASE_LIVE_TEST_SHARDS) {
    for (const file of selectLiveShardFiles(shard, liveCandidates)) {
      selected.add(file);
    }
  }
  const delegated: Array<[string, (file: string) => boolean]> = [
    [
      "test/scripts/telegram-e2e-userbot-skill.test.ts",
      (file) =>
        file.startsWith(".agents/skills/telegram-e2e-userbot/scripts/") &&
        /\.test\.(?:mjs|py)$/u.test(file),
    ],
    [
      "test/scripts/pr-cache-lifetime-collection.test.ts",
      (file) => file === "test/scripts/pr-cache-lifetime-process.test.py",
    ],
    [
      "test/scripts/parallels-exec.test.ts",
      (file) =>
        file === "test/scripts/parallels-exec.test.cpp" ||
        file === "test/scripts/parallels-exec-process.test.mjs",
    ],
  ];
  for (const [wrapper, owns] of delegated) {
    if (selected.has(wrapper)) {
      for (const file of tracked.filter(owns)) {
        selected.add(file);
      }
    }
  }
  scheduledTestFiles = tracked.filter((file) => selected.has(file));
  return scheduledTestFiles;
}

export function listUnscheduledTestFiles(): string[] {
  const scheduled = new Set(listScheduledTestFiles());
  return scheduledTrackedTestFiles().filter(
    (file) =>
      !scheduled.has(file) &&
      !SCHEDULED_COVERAGE_EXCEPTIONS.some(({ pattern }) => matchesGlob(file, pattern)),
  );
}
