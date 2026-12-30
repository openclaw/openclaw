import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute, matchesGlob, relative } from "node:path";
import {
  agentVitestProjectOwners,
  embeddedAgentVitestProjectOwners,
} from "../../test/vitest/vitest.agents-paths.mjs";
import { cliProcessTestFiles } from "../../test/vitest/vitest.cli-process-paths.mjs";
import { databaseWorkerCoreTestFiles } from "../../test/vitest/vitest.database-worker-core-paths.mjs";
import {
  gatewayDatabaseWorkerTestFiles,
  gatewayPluginTestFiles,
  gatewayServerExcludedTestFiles,
  gatewayServerIsolatedTestFiles,
  gatewayServerSerialTestFiles,
  isGatewayServerBackedHttpTestFile,
  isGatewayServerTestFile,
} from "../../test/vitest/vitest.gateway-server-paths.mjs";
import { isPlainRepoRelativePath } from "../../test/vitest/vitest.include-patterns.ts";
import { startupCorpusTestFiles } from "../../test/vitest/vitest.startup-corpus-paths.mjs";
import {
  autoReplyReplySubtreeTestInclude,
  fullSuiteVitestShards,
} from "../../test/vitest/vitest.test-shards.mjs";
import { toolingIsolatedTestFiles } from "../../test/vitest/vitest.tooling-isolated-paths.mjs";
import { getUiIsolatedTestFiles } from "../../test/vitest/vitest.ui-isolated-paths.mjs";
import {
  controlUiE2eTestGlobs,
  isPluginControlUiPath,
  isUiBrowserTestFile,
  resolveUiTypeScriptPath,
  uiTypeScriptPathGlob,
  getUiTimingTestFiles,
  isUiE2eRealGatewayTestFile,
} from "../../test/vitest/vitest.ui-paths.mjs";
import {
  getUnitFastIsolatedTestFiles,
  getUnitFastTestFiles,
  getUnitFastTestFilesForIncludePatterns,
  getUnitFastTimerTestFiles,
} from "../../test/vitest/vitest.unit-fast-paths.mjs";
import {
  boundaryTestFiles,
  filterUnitConfigTestFiles,
} from "../../test/vitest/vitest.unit-paths.mjs";
import {
  buildVitestRunPlans,
  hasImportGraphImpactOnTargets,
  isTestFileTarget,
  isToolingTestOwnerPath,
  resolveAffectedTestsFromImportGraph,
} from "../test-projects.test-support.mts";
import {
  COMMANDS_PARALLEL_TIMING_SUFFIX,
  COMMANDS_RUNTIME_GROUP,
  estimateSerialCommandSeconds,
  estimateLegacyCommandStripeSeconds,
  commandFileSecondsFloor,
  createAgenticCommandSplitShards,
  isParallelCommandsGroup,
  estimateCommandWorkerSeconds,
} from "./ci-command-test-plan.mts";
import { rebalanceMeasuredSerialJobs } from "./ci-measured-compact-packing.mts";
import {
  BUNDLED_NODE_TEST_RUNNER,
  DEFAULT_NODE_TEST_RUNNER,
  EXTRA_LARGE_NODE_TEST_RUNNER,
  TOOLING_CONFIG,
  TOOLING_LARGE_CAPACITY_TEST_FILES,
  routeBoatNodeTestJobs,
  resolveCompactNodeTestRunner,
  resolveSelectedNodeTestRunner,
} from "./ci-node-test-capacity.mts";
import { nodeTestVolumeEnvironment } from "./ci-node-test-groups-codec.mts";
import {
  COMPACT_EMBEDDED_BASE_GROUP_NAME,
  canSplitWholeConfigGroup,
  listScopedOwnerTestFiles,
  listNodeTestConfigFiles,
  listNodeTestVolumeConfigFiles,
  listWholeConfigFiles,
  listWholeConfigSplitFiles,
  summarizeNodeTestFiles,
  type NodeTestVolume,
} from "./ci-node-test-inventory.mts";
import { resolvePolicyTestTargets } from "./ci-policy-test-watch.mts";
import {
  isRuntimeTestFileIncluded,
  type RuntimeTestSelection,
} from "./ci-runtime-test-eligibility.mts";
import { rebalanceRuntimeTestJobs } from "./ci-runtime-test-placement.mts";
import { resolveCiTestRuntimeInventory, type CiTestRuntimePolicy } from "./ci-test-runtime.mts";
import {
  isCiProofTestFile,
  isPrExemptRuntimeTestFile,
  isReleaseOnlyRuntimeTestFile,
} from "./ci-test-tier-policy.mts";
import {
  NATIVE_SOLO_TIMING_PROFILE,
  createNativeSoloTimingKey,
  isRuntimePlacementIncludePatterns,
} from "./ci-test-timings-schema.mts";
import {
  readCompactGroupTimings,
  readCompleteSplitGenerationSeconds,
  readRuntimePlacementTimings,
  readToolingFileTimings,
  resolveRuntimePlacementSeconds,
} from "./ci-test-timings.mts";
import { UI_E2E_OWNER_WATCHES, UI_E2E_SMOKE_TEST_FILES } from "./ci-ui-e2e-owner-inventory.mts";
import { groupBy } from "./group-by.mts";
import { isStripeEligibleTestFile, listTrackedTestFiles } from "./list-test-files.mts";
import { isExclusiveCiTestConfig } from "./local-check-runtime.mts";
import { readPositiveEnvInt } from "./numeric-options.mjs";
import { WORKFLOW_PLANNING_TEST_FILES } from "./tooling-test-inventory.mts";
import {
  listVitestRuntimeConsumerFiles,
  mergeVitestPretestBuildModes,
  resolveVitestPretestBuildMode,
  type VitestPretestBuildMode as NodeTestPretestBuildMode,
} from "./vitest-build-prerequisites.mts";
import {
  COMPACT_GITHUB_GROUP_SECONDS_SCALE,
  COMPACT_HYBRID_GROUP_SECONDS_SCALE,
  VITEST_PRETEST_BUILD_SECONDS,
  createCompactSplitTimingGeneration,
  estimateVitestTestFileSeconds as stripeFileWeight,
  estimateVitestToolingFileSeconds as toolingFileWeight,
  parseCompactSplitTimingKey,
} from "./vitest-shard-metadata.mts";

export { isToolingTestOwnerPath } from "../test-projects.test-support.mts";

export type NodeTestShardGroup = {
  shard_name: string;
  timing_key?: string;
  configs: string[];
  includePatterns?: string[];
  pretestBuildMode?: NodeTestPretestBuildMode;
  requiresDist: boolean;
  runner: string;
  env?: Record<string, string>;
  fallbackMaxWorkers?: number;
  minTotalMemoryBytes?: number;
  volume?: NodeTestVolume;
};

function compactGroupTimingKey(group: NodeTestShardGroup): string {
  return group.timing_key ?? group.shard_name;
}

export type NodeTestShard = Omit<
  NodeTestShardGroup,
  "shard_name" | "fallbackMaxWorkers" | "minTotalMemoryBytes"
> & {
  checkName: string;
  shardName: string;
  groups?: NodeTestShardGroup[];
  timeoutMinutes?: number;
  planConcurrency?: number;
  cpuBudget?: number;
  predictedSeconds?: number;
  predictedTestSeconds?: number;
};

type NodeTestPlanOptions = RuntimeTestSelection & {
  includeReleaseOnlyPluginShards?: boolean;
  includeProofTests?: boolean;
  includeReleaseOnlyToolingShards?: boolean;
  compact?: boolean;
  compactMode?: CompactNodeTestPlanMode;
  compactNodeJobCap?: number;
  mainValidation?: boolean;
  runnerBackend?: string;
  requestedConfig?: string;
};

export type NodeTestVolumeContext = {
  readonly revision: string;
  readonly runtimePolicy: CiTestRuntimePolicy;
  readonly eligibility: Readonly<RuntimeTestSelection>;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly fullPlan?: (config: string) => readonly (NodeTestShard | CompactNodeTestShard)[];
};

const volumeDigest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function prepareNodeTestVolumes(context: NodeTestVolumeContext) {
  const valid =
    /^[a-f0-9]{40}$/u.test(context.revision) &&
    Array.isArray(context.eligibility.changedPaths) &&
    typeof context.eligibility.includeReleaseOnlyRuntimeTests === "boolean" &&
    typeof context.eligibility.includePrExemptRuntimeTests === "boolean";
  const inventories = new Map<string, readonly string[] | undefined>();
  const inventoryFor = (config: string) => {
    if (!inventories.has(config)) {
      inventories.set(config, valid ? listNodeTestVolumeConfigFiles(config) : undefined);
    }
    return inventories.get(config);
  };
  const project = (config: string, group: NodeTestShardGroup, targets?: readonly string[]) => {
    const owned = inventoryFor(config);
    if (!owned || group.includePatterns?.some((file) => !isPlainRepoRelativePath(file))) {
      return undefined;
    }
    const files = group.includePatterns
      ? owned.filter((file) => group.includePatterns!.includes(file))
      : owned;
    if (
      files.some(
        (file) => isCiProofTestFile(file) || !isRuntimeTestFileIncluded(file, context.eligibility),
      )
    ) {
      return undefined;
    }
    return resolveCiTestRuntimeInventory(
      config,
      files,
      { ...context.environment, ...group.env },
      context.runtimePolicy,
      targets ? { targets } : group,
      owned,
    );
  };
  const environmentFor = (group: NodeTestShardGroup) =>
    nodeTestVolumeEnvironment(
      { ...context.environment, ...group.env },
      Object.keys(group.env ?? {}),
    ).semantic;
  const profileFor = (config: string, group: NodeTestShardGroup) =>
    volumeDigest([config, environmentFor(group), context.runtimePolicy]);
  type RuntimeBaseline = {
    files: Set<string>;
    summary?: ReturnType<typeof summarizeNodeTestFiles>;
  };
  const baselines = new Map<string, Map<string, RuntimeBaseline>>();
  const unknownProfiles = new Set<string>();
  const preparedProfiles = new Set<string>();
  const prepareBaseline = (config: string, profile: string) => {
    if (!valid || preparedProfiles.has(profile)) {
      return;
    }
    preparedProfiles.add(profile);
    const matchingGroups: NodeTestShardGroup[] = [];
    try {
      for (const job of context.fullPlan?.(config) ?? []) {
        for (const group of job.groups ??
          ("configs" in job ? [{ ...job, shard_name: job.shardName }] : [])) {
          const merged = {
            ...group,
            env: {
              OPENCLAW_E2E_USE_PREBUILT_DIST: job.pretestBuildMode === "private-qa" ? "1" : "",
              ...job.env,
              ...group.env,
            },
          };
          if (merged.configs.includes(config) && profileFor(config, merged) === profile) {
            matchingGroups.push(merged);
          }
        }
      }
    } catch {
      unknownProfiles.add(profile);
      return;
    }
    for (const group of matchingGroups) {
      try {
        const entries = project(config, group);
        if (!entries || entries.some((entry) => !entry)) {
          unknownProfiles.add(profile);
          continue;
        }
        const runtimes = baselines.get(profile) ?? new Map<string, RuntimeBaseline>();
        baselines.set(profile, runtimes);
        for (const entry of entries) {
          if (!entry) {
            continue;
          }
          const key = `${entry.runtime}/${entry.engine}`;
          const baseline = runtimes.get(key) ?? { files: new Set<string>() };
          entry.files.forEach((file) => baseline.files.add(file));
          runtimes.set(key, baseline);
        }
      } catch {
        unknownProfiles.add(profile);
      }
    }
  };
  return (group: NodeTestShardGroup, targets?: readonly string[]): NodeTestVolume => ({
    version: 1,
    revision: context.revision,
    policy: context.runtimePolicy,
    entries: group.configs.flatMap((config) => {
      const selections = project(config, group, targets);
      if (!selections?.some((selection) => selection && selection.files.length > 0)) {
        return [];
      }
      const profile = profileFor(config, group);
      prepareBaseline(config, profile);
      return selections.flatMap((selection) => {
        if (!selection || selection.files.length === 0) {
          return [];
        }
        const baseline = unknownProfiles.has(profile)
          ? undefined
          : baselines.get(profile)?.get(`${selection.runtime}/${selection.engine}`);
        const full =
          baseline && selection.files.every((file) => baseline.files.has(file))
            ? (baseline.summary ??= summarizeNodeTestFiles([...baseline.files]))
            : null;
        return [
          {
            config,
            runtime: selection.runtime,
            engine: selection.engine,
            profile,
            environment: environmentFor(group),
            argsDigest: volumeDigest([config, ...selection.args]),
            full: full
              ? {
                  ...full,
                  id: volumeDigest([
                    context.revision,
                    config,
                    selection.runtime,
                    selection.engine,
                    profile,
                    full.digest,
                  ]),
                }
              : null,
            selected: summarizeNodeTestFiles(selection.files),
          },
        ];
      });
    }),
  });
}

export function resolveStartupCorpusTestFiles(options: RuntimeTestSelection = {}): string[] {
  return startupCorpusTestFiles.filter((file) => isRuntimeTestFileIncluded(file, options));
}

export function hasCompleteStartupCorpusCoverage(
  shards: readonly {
    requiresDist: boolean;
    targets?: readonly string[];
    groups?: readonly NodeTestShardGroup[];
  }[],
  expectedFiles: readonly string[] = startupCorpusTestFiles,
): boolean {
  const groups = shards.flatMap((shard) =>
    !shard.requiresDist && !shard.targets?.length ? (shard.groups ?? []) : [],
  );
  return (
    expectedFiles.length > 0 &&
    expectedFiles.every((file) =>
      groups.some(
        (group) =>
          group.configs.length === 1 &&
          group.configs[0] === "test/vitest/vitest.runtime-config.config.ts" &&
          Object.keys(group.env ?? {}).every((key) => key === "OPENCLAW_VITEST_MAX_WORKERS") &&
          group.includePatterns?.includes(file),
      ),
    )
  );
}

type CompactNodeTestPlanMode = "pull-request" | "push";

function includesReleaseOnlyTooling(options: NodeTestPlanOptions): boolean {
  return (
    options.includeReleaseOnlyToolingShards !== false ||
    (options.changedPaths ?? []).some(isToolingTestOwnerPath)
  );
}

export type CompactNodeTestShard = Omit<NodeTestShard, "configs" | "groups"> & {
  groups: NodeTestShardGroup[];
};

type NodeTestSplitShard = Omit<NodeTestShard, "checkName" | "runner" | "pretestBuildMode"> & {
  includeExternalConfigs?: boolean;
  runner?: string;
};

const EXCLUDED_FULL_SUITE_SHARDS = new Set([
  "test/vitest/vitest.full-core-contracts.config.ts",
  "test/vitest/vitest.full-core-bundled.config.ts",
  "test/vitest/vitest.full-extensions.config.ts",
]);

export const SOURCE_CHANNEL_TEST_POLICY = {
  config: "test/vitest/vitest.channels.config.ts",
  env: {
    NODE_OPTIONS: "--max-old-space-size=8192",
    OPENCLAW_VITEST_MAX_WORKERS: "1",
  },
} as const;

const EXCLUDED_PROJECT_CONFIGS = new Set([
  SOURCE_CHANNEL_TEST_POLICY.config,
  "test/vitest/vitest.ui-browser.config.ts",
]);
const GATEWAY_STARTUP_CORE_RUNNER = DEFAULT_NODE_TEST_RUNNER;
const GATEWAY_STARTUP_HEALTH_RUNTIME_ENV = {
  OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS: "60000",
};
const AGENTS_EMBEDDED_AGENT_ENV = {
  OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS: "660000",
};
// Continuation (karmaterminal): the fork's embedded-runner tests get their own owner in each
// config that collects them, so upstream's measured stripes keep upstream's files.
const CONTINUATION_EMBEDDED_RUNNER_TEST_FILES = new Set([
  "src/agents/embedded-agent-runner/cli-backend-dispatch-transcript.persistence.test.ts",
  "src/agents/embedded-agent-runner/compact.hooks.continuation.test.ts",
  "src/agents/embedded-agent-runner/compact.traceparent.test.ts",
  "src/agents/embedded-agent-runner/continuation-route-runner-entry.test.ts",
  "src/agents/embedded-agent-runner/run.continuation-integration.test.ts",
  "src/agents/embedded-agent-runner/run.continuation-opts-forward.test.ts",
  "src/agents/embedded-agent-runner/run/attempt.continuation-tools.test.ts",
  "src/agents/embedded-agent-runner/run/payloads.continuation.test.ts",
  "src/agents/embedded-agent-runner/run/shared-run-context.continuation.test.ts",
]);
const CONTINUATION_EMBEDDED_GROUP_NAME = "agentic-agents-embedded-continuation";
const CONTINUATION_INFRA_GROUP_NAME = "core-runtime-infra-storage-state-continuation";
const CONTINUATION_UNIT_FAST_GROUP_NAME = "core-unit-fast-continuation";
const COMPACT_EMBEDDED_GROUP_NAMES = [
  COMPACT_EMBEDDED_BASE_GROUP_NAME,
  "agentic-agents-embedded-incomplete-turn",
  "agentic-agents-embedded-overflow-compaction",
  "agentic-agents-embedded-run",
];
const MAX_BUNDLED_NODE_TEST_PATTERNS = 64;
const COMPACT_LARGE_NODE_TEST_JOB_SECONDS = 200;
const COMPACT_SMALL_NODE_TEST_JOB_SECONDS = 276;
const COMPACT_PARALLEL_NODE_TEST_JOB_SECONDS = 360;
const COMPACT_SERIAL_NODE_TEST_JOB_SECONDS = 300;
const COMPACT_FINAL_PARALLEL_NODE_TEST_JOB_SECONDS = 500;
const COMPACT_EXPANDED_NODE_TEST_JOB_SECONDS = 210;
const COMPACT_MAIN_VALIDATION_TOOLING_JOB_SECONDS = 420;
const COMPACT_HYBRID_RUNTIME_JOB_SECONDS =
  COMPACT_SERIAL_NODE_TEST_JOB_SECONDS + VITEST_PRETEST_BUILD_SECONDS.runtime;
const COMPACT_GITHUB_MAX_PREDICTED_SECONDS = 150;
const COMPACT_GITHUB_CAPACITY_TIME_SCALE_LIMIT = 8;
const COMPACT_HOSTED_STORAGE_STATE_MAX_FILES = 64;
const COMPACT_HOSTED_MAIN_MAX_FILES = new Map([
  ["agentic-control-plane-agent-chat", 30],
  ["agentic-gateway-methods", 96],
  ["agentic-agents-support", 64],
  ["core-runtime-config", 64],
  ["agentic-commands-status-tools", 64],
  ["agentic-commands-doctor", 64],
]);
const COMPACT_HOSTED_RELEASE_GATEWAY_MAX_FILES = new Map([
  ["agentic-control-plane-runtime-server", 64],
  ["agentic-control-plane-runtime-state", 32],
  ["agentic-control-plane-http-plugin-ws", 32],
]);
const HOSTED_MAIN_UPDATE_TEST = "src/cli/update-cli.test.ts";
const COMPACT_NODE_TEST_JOB_CAP = 90;
const COMPACT_GITHUB_NODE_TEST_JOB_CAP = 96;
const COMPACT_GITHUB_FULL_NODE_TEST_JOB_CAP = 112;
const COMPACT_NODE_TEST_JOB_GROUPS = 10;
const COMPACT_TOOLING_NODE_TEST_GROUPS = 16;
const COMPACT_WHOLE_NODE_TEST_TIMEOUT_MINUTES = 120;
const COMPACT_NODE_TEST_OWNER_RUNNERS = new Map([
  [
    "blacksmith",
    new Map([
      ["agentic-agents-core-isolated", DEFAULT_NODE_TEST_RUNNER],
      ["agentic-agents-support", EXTRA_LARGE_NODE_TEST_RUNNER],
      ["agentic-cli", DEFAULT_NODE_TEST_RUNNER],
      ["agentic-commands-doctor", DEFAULT_NODE_TEST_RUNNER],
      ["agentic-commands-doctor-sessions-cron", DEFAULT_NODE_TEST_RUNNER],
      ["agentic-commands-doctor-sessions-cron-memory", DEFAULT_NODE_TEST_RUNNER],
      ["agentic-commands-doctor-sessions-cron-sqlite", DEFAULT_NODE_TEST_RUNNER],
      ["agentic-commands-doctor-sessions-cron-sqlite-recovery", DEFAULT_NODE_TEST_RUNNER],
      ["agentic-commands-doctor-platform", DEFAULT_NODE_TEST_RUNNER],
      ["agentic-commands-status-tools", DEFAULT_NODE_TEST_RUNNER],
      ["agentic-control-plane-auth-node", DEFAULT_NODE_TEST_RUNNER],
      ["agentic-control-plane-http-plugin-ws", DEFAULT_NODE_TEST_RUNNER],
      ["agentic-control-plane-runtime-ui-tools", DEFAULT_NODE_TEST_RUNNER],
      ["auto-reply-reply-agent-runner", DEFAULT_NODE_TEST_RUNNER],
      ["core-runtime-infra-storage-state", DEFAULT_NODE_TEST_RUNNER],
      [CONTINUATION_INFRA_GROUP_NAME, DEFAULT_NODE_TEST_RUNNER],
      ["core-runtime-infra-system-runtime", DEFAULT_NODE_TEST_RUNNER],
    ]),
  ],
  [
    "hybrid",
    new Map([
      ["agentic-commands-doctor-config-state", DEFAULT_NODE_TEST_RUNNER],
      [COMMANDS_RUNTIME_GROUP, DEFAULT_NODE_TEST_RUNNER],
      ["agentic-commands-doctor-platform", DEFAULT_NODE_TEST_RUNNER],
      ["agentic-control-plane-runtime-shared-token", DEFAULT_NODE_TEST_RUNNER],
      ["core-runtime-cron-parallel-service", DEFAULT_NODE_TEST_RUNNER],
    ]),
  ],
  [
    "github",
    new Map([
      ["agentic-agents-tools", DEFAULT_NODE_TEST_RUNNER],
      ["core-runtime-cron-parallel-service", DEFAULT_NODE_TEST_RUNNER],
      ["core-runtime-infra-storage-state", DEFAULT_NODE_TEST_RUNNER],
      [CONTINUATION_INFRA_GROUP_NAME, DEFAULT_NODE_TEST_RUNNER],
    ]),
  ],
]);
const AUTO_REPLY_COMMANDS_STRIPES = 3;
const AGENTS_CORE_RUNNER_CLI_STRIPES = 3;
const AGENTIC_GATEWAY_CORE_STRIPES = 3;
const CORE_RUNTIME_MEDIA_UI_STRIPES = 3;
const CORE_UNIT_SRC_SECURITY_STRIPES = 3;
const UNIT_FAST_NODE_TEST_STRIPES = 2;
const EMBEDDED_BASE_NODE_TEST_STRIPES = 3;

const COMPACT_SECONDS_HINTS: readonly [
  shard: string,
  blacksmith: number,
  largeStripe: number | undefined,
  github: number | undefined,
][] = [
  ["agentic-agents-core-auth", 30, 33, 50],
  ["agentic-agents-core-isolated", 18, undefined, 23],
  ["agentic-agents-core-models", 41, 41, 198],
  ["agentic-agents-core-runner-cli-1", 6, 7, 16],
  ["agentic-agents-core-runner-cli-2", 13, 14, 25],
  ["agentic-agents-core-runner-cli-3", 7, 7, 23],
  ["agentic-agents-core-runner-commands", 28, 28, 55],
  ["agentic-agents-core-runner-embedded", 17, 20, 30],
  ["agentic-agents-core-runner-sessions", 14, 16, 23],
  ["agentic-agents-core-runtime", 106, 119, 185],
  ["agentic-agents-core-subagents", 20, 21, 29],
  ["agentic-agents-core-tools", 39, 47, 83],
  ["agentic-agents-embedded-base-1", 86, 86, 138],
  ["agentic-agents-embedded-base-2", 86, 86, 138],
  ["agentic-agents-embedded-base-3", 86, 86, 138],
  ["agentic-agents-embedded-incomplete-turn", 19, 20, 3],
  ["agentic-agents-embedded-overflow-compaction", 20, 21, 31],
  ["agentic-agents-embedded-run", 46, 47, 62],
  ["agentic-agents-support", 479, 479, 253],
  ["agentic-agents-tools", 69, undefined, 124],
  ["agentic-cli", 88, undefined, 139],
  ["agentic-cli-process", 43, undefined, 67],
  ["agentic-command-support", 49, undefined, 67],
  ["agentic-commands-agent-channel", 76, undefined, 121],
  ["agentic-commands-doctor", 23, undefined, 33],
  ["agentic-commands-doctor-auth", 19, undefined, 32],
  ["agentic-commands-doctor-config-state", 67, undefined, 124],
  ["agentic-commands-doctor-device", 2, undefined, 5],
  ["agentic-commands-doctor-gateway", 3, undefined, 8],
  ["agentic-commands-doctor-platform", 5, undefined, 7],
  ["agentic-commands-doctor-plugins-tools", 13, undefined, 21],
  ["agentic-commands-doctor-sessions-cron", 31, undefined, 87],
  ["agentic-commands-doctor-sessions-cron-memory", 167, undefined, 268],
  ["agentic-commands-doctor-sessions-cron-sqlite", 171, undefined, 274],
  ["agentic-commands-doctor-sessions-cron-sqlite-recovery", 15, undefined, undefined],
  ["agentic-commands-doctor-shared", 37, undefined, 61],
  ["agentic-commands-doctor-whatsapp", 1, undefined, 2],
  ["agentic-commands-doctor-workspace", 1, undefined, 3],
  ["agentic-commands-models", 32, undefined, 64],
  ["agentic-commands-onboard-config", 49, undefined, 76],
  ["agentic-commands-status-tools", 35, undefined, 57],
  ["agentic-control-plane-agent-chat", 167, undefined, 232],
  ["agentic-control-plane-auth-node", 166, undefined, 254],
  ["agentic-control-plane-http-models", 41, undefined, 59],
  ["agentic-control-plane-http-plugin-ws", 52, undefined, 86],
  ["agentic-control-plane-runtime", 19, undefined, 31],
  ["agentic-control-plane-runtime-config", 20, undefined, 31],
  ["agentic-control-plane-runtime-cron", 22, undefined, 52],
  ["agentic-control-plane-runtime-server", 23, undefined, 54],
  ["agentic-control-plane-runtime-shared-token", 9, undefined, 28],
  ["agentic-control-plane-runtime-state", 33, undefined, 55],
  ["agentic-control-plane-runtime-ui-tools", 9, undefined, 31],
  ["agentic-control-plane-startup-config", 5, undefined, 15],
  ["agentic-control-plane-startup-core", 31, 33, 51],
  ["agentic-control-plane-startup-health-runtime", 11, undefined, 31],
  ["agentic-control-plane-startup-restart-close", 10, undefined, 28],
  ["agentic-gateway-core-runtime", 21, undefined, undefined],
  ["agentic-gateway-core-inventory", 40, undefined, 40],
  ["agentic-gateway-core-1", 99, 99, 176],
  ["agentic-gateway-core-2", 99, 99, 149],
  ["agentic-gateway-core-3", 99, 99, 141],
  ["agentic-gateway-server-isolated", 1043, undefined, 2914],
  ["agentic-gateway-methods", 157, 153, 169],
  ["agentic-plugin-sdk", 45, undefined, 70],
  ["auto-reply-core-top-level", 27, undefined, 43],
  ["auto-reply-reply-agent-runner", 60, undefined, 169],
  ["auto-reply-reply-commands-1", 28, 34, 53],
  ["auto-reply-reply-commands-2", 9, 11, 26],
  ["auto-reply-reply-commands-3", 24, 28, 48],
  ["auto-reply-reply-dispatch", 15, 18, 55],
  ["auto-reply-reply-dispatch-core", 35, 42, 75],
  ["auto-reply-reply-dispatch-delivery", 32, 38, 70],
  ["auto-reply-reply-dispatch-lifecycle", 8, 10, 20],
  ["auto-reply-reply-session", 34, undefined, 79],
  ["auto-reply-reply-state-routing", 63, undefined, 34],
  ["core-runtime-config", 113, undefined, 157],
  ["core-runtime-cron-parallel-core", 13, undefined, 22],
  ["core-runtime-cron-parallel-isolated-agent", 53, undefined, 77],
  ["core-runtime-cron-parallel-service", 29, undefined, 66],
  ["core-runtime-hooks", 19, undefined, 31],
  ["core-runtime-infra-approval-exec", 28, undefined, 45],
  ["core-runtime-infra-channel-plugin", 19, undefined, 30],
  ["core-runtime-infra-cli-ui", 2, undefined, 3],
  ["core-runtime-infra-core-utils", 3, undefined, 7],
  ["core-runtime-infra-device", 8, undefined, 13],
  ["core-runtime-infra-diagnostics-state", 24, undefined, 34],
  ["core-runtime-infra-env-auth", 6, undefined, 10],
  ["core-runtime-infra-events-runtime", 8, undefined, 11],
  ["core-runtime-infra-file-safety", 2, undefined, 4],
  ["core-runtime-infra-files-commands", 5, undefined, 7],
  ["core-runtime-infra-gateway-lock-argv", 3, undefined, 3],
  ["core-runtime-infra-gateway-processes", 1, undefined, 1],
  ["core-runtime-infra-gateway-watch", 1, undefined, 1],
  ["core-runtime-infra-heartbeat-core", 7, undefined, 10],
  ["core-runtime-infra-misc", 14, undefined, 33],
  ["core-runtime-infra-misc-dedupe-disk", 1, undefined, 1],
  ["core-runtime-infra-misc-os", 1, undefined, 1],
  ["core-runtime-infra-misc-values", 2, undefined, 2],
  ["core-runtime-infra-net-install", 11, undefined, 17],
  ["core-runtime-infra-network-node", 3, undefined, 5],
  ["core-runtime-infra-network-platform", 5, undefined, 8],
  ["core-runtime-infra-outbound-actions", 37, undefined, 53],
  ["core-runtime-infra-outbound-core", 59, undefined, 112],
  ["core-runtime-infra-process", 13, undefined, 17],
  ["core-runtime-infra-provider-push", 13, undefined, 29],
  ["core-runtime-infra-repo-tooling", 4, undefined, 6],
  ["core-runtime-infra-storage-state", 104, undefined, 235],
  ["core-runtime-infra-system-runtime", 36, undefined, 69],
  ["core-runtime-media-ui-1", 93, 93, 97],
  ["core-runtime-media-ui-2", 93, 93, 78],
  ["core-runtime-media-ui-3", 93, 93, 71],
  ["core-runtime-media-ui-support", 100, 100, 101],
  ["core-runtime-secrets", 61, undefined, 73],
  ["core-runtime-shared", 67, undefined, 92],
  ["core-runtime-tui-pty", 116, undefined, undefined],
  ["core-tooling-isolated", 131, undefined, 41],
  ["core-unit-fast-1", 66, 68, 85],
  ["core-unit-fast-2", 64, 67, 84],
  ["core-unit-fast-fake-timers", 20, 21, 32],
  ["core-unit-fast-isolated", 96, 96, 158],
  ["core-unit-src-security-1", 101, 101, 132],
  ["core-unit-src-security-2", 101, 101, 131],
  ["core-unit-src-security-3", 101, 101, 132],
  ["core-unit-src-security-support", 12, 12, 20],
  ["core-unit-support", 20, undefined, 32],
];

function compactSecondsHints(column: 1 | 2 | 3): Map<string, number> {
  return new Map(
    COMPACT_SECONDS_HINTS.flatMap<[string, number]>((row) => {
      const seconds = row[column];
      return seconds === undefined ? [] : [[row[0], seconds]];
    }),
  );
}

const COMPACT_GROUP_SECONDS_HINTS = compactSecondsHints(1);
const COMPACT_LARGE_GROUP_STRIPE_SECONDS_HINTS = compactSecondsHints(2);
const COMPACT_GITHUB_GROUP_SECONDS_HINTS = compactSecondsHints(3);

const COMPACT_HYBRID_GROUP_SECONDS_HINTS = new Map<string, number>([
  ["agentic-agents-support", 479],
  ["agentic-agents-core-models", 81],
  ["agentic-cli-process", 110],
  ["agentic-commands-doctor", 83],
  ["agentic-gateway-core-3", 140],
  ["core-runtime-cron-parallel-service", 54],
  ["core-runtime-infra-process", 35],
]);

const STORAGE_MODULE_WORK_SECONDS = new Map<string, number>([
  ["src/infra/sqlite-readonly-location.copy.test.ts", 0.852],
  ["src/infra/sqlite-worker-client.test.ts", 0.379],
  ["src/infra/sqlite-worker-store.generation.test.ts", 2.427],
  ["src/infra/state-migrations.caller-mode.refusal.test.ts", 20.635],
  ["src/infra/state-migrations.media-persistence.canonical-archives.test.ts", 9.166],
  ["src/infra/state-migrations.retained-deleted-agent.test.ts", 36.507],
  ["src/tui/tui-last-session.test.ts", 5.299],
  ["src/agents/bash-tools.exec-background-followup.test.ts", 2.969],
  ["src/agents/subagents/registry/subagent-registry.persistence.test.ts", 23.639],
  ["src/auto-reply/reply/session.acp-reset-routing.test.ts", 8.938],
  ["src/flows/doctor-health.fleet-preflight.test.ts", 8.648],
  ["src/agents/embedded-agent-runner/compact.delegate.test.ts", 16.151],
  ["src/cli/plugins-cli.update.test.ts", 9.511],
  ["src/state/openclaw-agent-participants-migration.test.ts", 9.279],
  ["src/agents/tools/transcripts-tool.selection.test.ts", 14.535],
  ["test/runtime-agent.codex-initialization.integration.test.ts", 45.303],
  ["src/agents/agent-harness-native-custody.test.ts", 27.986],
  ["src/system-agent/setup-inference-activate.test.ts", 69.039],
  ["src/plugins/install-record-commit.retention.test.ts", 7.563],
  ["src/infra/device-pairing-node.lifecycle.test.ts", 4.165],
  ["src/agents/tools-effective-inventory.cold-provider.test.ts", 9.37],
  ["src/meeting-bot/participation.capacity-race.test.ts", 0.909],
  ["test/imessage-reply-alias.integration.test.ts", 6.901],
  ["src/config/sessions/session-accessor.sqlite-history-query-plan.test.ts", 5.374],
]);
const STORAGE_WRAPPER_SECONDS = 20;

const DEFAULT_WHOLE_GROUP_SECONDS = 25;
const DEFAULT_SECONDS_PER_TEST_FILE = 0.5;
const COMPACT_PUSH_EXCLUDED_SHARDS = new Set([
  "core-runtime-tui-pty",
  ...Array.from(
    { length: COMPACT_TOOLING_NODE_TEST_GROUPS },
    (_, index) => `core-tooling-${index + 1}`,
  ),
  "core-tooling-isolated",
]);
const COMPACT_BLACKSMITH_SPLIT_OWNERS = new Set([
  "agentic-cli",
  "agentic-agents-support",
  "agentic-control-plane-agent-chat",
  "agentic-gateway-core-1",
  "agentic-gateway-core-2",
  "agentic-gateway-core-3",
  "core-runtime-infra-storage-state",
]);
const EXCLUSIVE_COMPACT_GROUP_RE =
  /^core-tooling(?:-\d+(?:-hosted-\d+)?|-isolated)$|^core-runtime-tui-pty$|^agentic-gateway-core-(?:runtime|inventory)$|^agentic-cli(?:-hosted-\d+|-process(?:-hosted-\d+)?)?$/u;
const COMPACT_EXCLUSIVE_JOB_SECONDS = 150;
const COMPACT_HYBRID_SERIAL_CLI_JOB_SECONDS = 250;
const COMPACT_SERIAL_CLI_GROUP_NAME_RE = /^agentic-cli(?:(?:-process)?-hosted-\d+)?$/u;

export function isExclusiveCompactShardName(shardName: string): boolean {
  return EXCLUSIVE_COMPACT_GROUP_RE.test(shardName);
}

function isExclusiveCompactGroup(group: NodeTestShardGroup): boolean {
  return (
    isExclusiveCompactShardName(group.shard_name) ||
    (group.runner === EXTRA_LARGE_NODE_TEST_RUNNER &&
      /^agentic-agents-support-hosted-\d+$/u.test(group.shard_name))
  );
}

function isParallelCompactGroup(group: NodeTestShardGroup): boolean {
  return !isExclusiveCompactGroup(group) && !group.requiresDist && !group.pretestBuildMode;
}

const PINNED_WORKER_COMPACT_GROUP_RE =
  /^core-tooling(?:-\d+(?:-hosted-\d+)?|-isolated)$|^core-runtime-tui-pty$|^core-runtime-infra-process$|^core-runtime-config$|^core-runtime-media-ui-(?:\d+|support)$|^agentic-cli(?:-process)?$|^agentic-gateway-(?:core-\d+|methods)$/u;
const PINNED_COMPACT_GROUP_ENV = { OPENCLAW_VITEST_MAX_WORKERS: "2" };
const MEASURED_GATEWAY_ISOLATED_GROUP_RE = /^agentic-gateway-server-isolated(?:-hosted-\d+)?$/u;
const MEASURED_GATEWAY_METHODS_GROUP_RE = /^agentic-gateway-methods(?:-hosted-\d+)?$/u;
const MEASURED_CLI_GROUP_RE = /^agentic-cli(?:-hosted-\d+)?$/u;
const FILE_PARALLEL_AGENT_GROUP_RE = /^agentic-agents-(?:embedded-base-\d+|embedded-run|tools)$/u;
const FILE_PARALLEL_AGENT_MIN_WORKERS = 2;

function fileParallelAgentFallbackSeconds(
  group: NodeTestShardGroup,
  seconds: number | undefined,
): number | undefined {
  return seconds !== undefined && FILE_PARALLEL_AGENT_GROUP_RE.test(group.shard_name)
    ? Math.max(
        seconds / FILE_PARALLEL_AGENT_MIN_WORKERS,
        ...(group.includePatterns ?? []).map(stripeFileWeight),
      )
    : seconds;
}

function isAutoReplyReplyGroup(group: NodeTestShardGroup): boolean {
  return (
    group.configs.length === 1 &&
    group.configs[0] === "test/vitest/vitest.auto-reply-reply.config.ts"
  );
}

function compactEffectiveFileWorkers(group: NodeTestShardGroup, fileCount: number): number {
  return isAutoReplyReplyGroup(group) ? Math.max(1, Math.min(2, fileCount)) : 1;
}

function readSerialAutoReplySplitSeconds(
  group: NodeTestShardGroup,
  profile: "blacksmith" | "github",
): number | undefined {
  if (!isAutoReplyReplyGroup(group) || !group.includePatterns?.length) {
    return undefined;
  }
  const { OPENCLAW_VITEST_MAX_WORKERS: _workers, ...env } = group.env ?? {};
  const legacy = createCompactSplitTimingGeneration({
    configs: group.configs,
    env,
    parentShardName: group.shard_name,
    stripes: [group.includePatterns],
  });
  return readCompleteSplitGenerationSeconds(readCompactGroupTimings(profile), legacy.selectorKey);
}

function parallelCompactFallbackSeconds(
  group: NodeTestShardGroup,
  seconds: number,
  profile: "blacksmith" | "github" = "blacksmith",
): number {
  return (
    Math.max(seconds, readSerialAutoReplySplitSeconds(group, profile) ?? 0) /
    compactEffectiveFileWorkers(group, group.includePatterns?.length ?? 1)
  );
}

function isParallelAgentsCoreGroup(group: NodeTestShardGroup): boolean {
  return group.configs.length === 1 && group.configs[0] === agentVitestProjectOwners.core.config;
}

function agentsCoreWorkFiles(group: NodeTestShardGroup): string[] {
  const files = group.includePatterns ?? [];
  const unitFastFiles = new Set(getUnitFastTestFilesForIncludePatterns(files));
  return files.filter((file) => isStripeEligibleTestFile(file, unitFastFiles));
}

function effectiveAgentsCoreWorkers(group: NodeTestShardGroup): number {
  if (!isParallelAgentsCoreGroup(group) || !group.includePatterns?.length) {
    return 1;
  }
  const weights = agentsCoreWorkFiles(group).map(stripeFileWeight);
  if (weights.length === 0) {
    return 1;
  }
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return Math.min(2, weights.length, total / Math.max(...weights));
}

function readSerialAgentsCoreSeconds(
  group: NodeTestShardGroup,
  profile: "blacksmith" | "github",
): number | undefined {
  if (!isParallelAgentsCoreGroup(group)) {
    return undefined;
  }
  const { OPENCLAW_VITEST_MAX_WORKERS: _workers, ...env } = group.env ?? {};
  const complete = group.includePatterns?.length
    ? readCompleteSplitGenerationSeconds(
        readCompactGroupTimings(profile),
        createCompactSplitTimingGeneration({
          configs: group.configs,
          env,
          parentShardName: group.shard_name,
          stripes: [group.includePatterns],
        }).selectorKey,
      )
    : undefined;
  const parent = readCompactGroupTimings(profile)[group.shard_name];
  return parent === undefined && complete === undefined
    ? undefined
    : Math.max(parent ?? 0, complete ?? 0);
}

function usesMeasuredCompactWorkers(group: NodeTestShardGroup, runnerBackend: string | undefined) {
  return (
    (runnerBackend === undefined || runnerBackend === "blacksmith" || runnerBackend === "hybrid") &&
    (MEASURED_CLI_GROUP_RE.test(group.shard_name) ||
      isParallelCommandsGroup(group) ||
      /^agentic-gateway-core-2(?:-hosted-\d+)?$/u.test(group.shard_name) ||
      MEASURED_GATEWAY_ISOLATED_GROUP_RE.test(group.shard_name) ||
      MEASURED_GATEWAY_METHODS_GROUP_RE.test(group.shard_name) ||
      FILE_PARALLEL_AGENT_GROUP_RE.test(group.shard_name.replace(/-hosted-\d+$/u, "")))
  );
}

function isParallelGatewayServerGroup(group: NodeTestShardGroup): boolean {
  return (
    group.configs.length === 1 && group.configs[0] === "test/vitest/vitest.gateway-server.config.ts"
  );
}

function gatewayServerEffectiveWorkers(group: NodeTestShardGroup): number {
  return Math.max(
    1,
    Math.min(
      2,
      group.includePatterns?.filter((file) => !gatewayServerSerialTestFiles.includes(file))
        .length ?? 2,
    ),
  );
}

function gatewayServerSerialSeconds(
  files: readonly string[] | undefined,
  runnerBackend: string | undefined,
): number {
  const scale =
    runnerBackend === "github"
      ? COMPACT_GITHUB_GROUP_SECONDS_SCALE
      : runnerBackend === "hybrid"
        ? COMPACT_HYBRID_GROUP_SECONDS_SCALE
        : 1;
  return (files ?? []).reduce(
    (seconds, file) =>
      seconds + (gatewayServerSerialTestFiles.includes(file) ? stripeFileWeight(file) * scale : 0),
    0,
  );
}

function estimateLegacyGatewayServerSeconds(
  group: NodeTestShardGroup,
  profile: "blacksmith" | "github",
  hint: number | undefined,
): number | undefined {
  const { OPENCLAW_VITEST_MAX_WORKERS: _workers, ...env } = group.env ?? {};
  const generation = createCompactSplitTimingGeneration({
    configs: group.configs,
    env,
    parentShardName: group.shard_name,
    stripes: [group.includePatterns ?? []],
  });
  const measured = readCompactGroupTimings(profile)[group.shard_name];
  const complete = readCompleteSplitGenerationSeconds(
    readCompactGroupTimings(profile),
    generation.selectorKey,
  );
  const seconds = measured ?? hint;
  const serialSeconds = gatewayServerSerialSeconds(group.includePatterns, profile);
  return seconds === undefined && complete === undefined
    ? undefined
    : serialSeconds +
        Math.max(0, Math.max(seconds ?? 0, complete ?? 0) - serialSeconds) /
          gatewayServerEffectiveWorkers(group);
}

function applyCompactGroupWorkerPins(
  group: NodeTestShardGroup,
  runnerBackend: string | undefined,
): NodeTestShardGroup {
  if (isAutoReplyReplyGroup(group)) {
    return {
      ...group,
      env: { ...group.env, ...PINNED_COMPACT_GROUP_ENV },
      timing_key: `${compactGroupTimingKey(group)}-parallel-2`,
    };
  }
  if (isParallelGatewayServerGroup(group)) {
    return {
      ...group,
      timing_key: `${compactGroupTimingKey(group)}-parallel${gatewayServerSerialSeconds(group.includePatterns, runnerBackend) > 0 ? "-native-serial" : ""}`,
      env: { ...group.env, ...PINNED_COMPACT_GROUP_ENV },
    };
  }
  if (isParallelAgentsCoreGroup(group)) {
    return {
      ...group,
      env: { ...group.env, ...PINNED_COMPACT_GROUP_ENV },
      timing_key: `${compactGroupTimingKey(group)}-parallel`,
    };
  }
  if (isParallelCommandsGroup(group)) {
    return {
      ...group,
      fallbackMaxWorkers: 2,
      timing_key: `${compactGroupTimingKey(group)}${COMMANDS_PARALLEL_TIMING_SUFFIX}`,
    };
  }
  const timedGroup =
    FILE_PARALLEL_AGENT_GROUP_RE.test(group.shard_name) && group.timing_key === undefined
      ? { ...group, timing_key: `${group.shard_name}#file-parallel` }
      : group;
  if (
    MEASURED_GATEWAY_METHODS_GROUP_RE.test(timedGroup.shard_name) &&
    usesMeasuredCompactWorkers(timedGroup, runnerBackend)
  ) {
    return {
      ...timedGroup,
      timing_key: `${compactGroupTimingKey(timedGroup)}#workers-4`,
      env: { ...timedGroup.env, OPENCLAW_VITEST_MAX_WORKERS: "4" },
      minTotalMemoryBytes: 28 * 1024 ** 3,
      fallbackMaxWorkers: 2,
    };
  }
  if (usesMeasuredCompactWorkers(timedGroup, runnerBackend)) {
    return {
      ...timedGroup,
      ...(MEASURED_GATEWAY_ISOLATED_GROUP_RE.test(timedGroup.shard_name)
        ? {
            env: { ...timedGroup.env, OPENCLAW_VITEST_MAX_WORKERS: "2" },
            minTotalMemoryBytes: 28 * 1024 ** 3,
          }
        : {}),
      fallbackMaxWorkers: 2,
    };
  }
  if (!PINNED_WORKER_COMPACT_GROUP_RE.test(timedGroup.shard_name)) {
    return timedGroup;
  }
  return { ...timedGroup, env: { ...timedGroup.env, ...PINNED_COMPACT_GROUP_ENV } };
}

function readCompactGroupSeconds(
  group: NodeTestShardGroup,
  profile: "blacksmith" | "github",
): number | undefined {
  const timings = readCompactGroupTimings(profile);
  const key = compactGroupTimingKey(group);
  const fullOwnerKey = key.startsWith("changed-") ? key.slice("changed-".length) : undefined;
  const hasReducedParallelSample =
    fullOwnerKey !== undefined &&
    isParallelGatewayServerGroup(group) &&
    timings[key.endsWith("-stripes") ? key.slice(0, -"-stripes".length) : `${key}-stripes`] !==
      undefined;
  const measured =
    timings[key] ??
    (fullOwnerKey !== undefined && !hasReducedParallelSample ? timings[fullOwnerKey] : undefined);
  if (measured !== undefined) {
    return measured;
  }
  if (key.endsWith("#workers-4") && MEASURED_GATEWAY_METHODS_GROUP_RE.test(group.shard_name)) {
    return (
      timings[key.slice(0, -"#workers-4".length)] ??
      (fullOwnerKey === undefined
        ? undefined
        : timings[fullOwnerKey.slice(0, -"#workers-4".length)])
    );
  }
  if (FILE_PARALLEL_AGENT_GROUP_RE.test(group.shard_name)) {
    return fileParallelAgentFallbackSeconds(group, timings[group.shard_name]);
  }
  const cronOwner = /^core-runtime-cron-parallel-(core|isolated-agent|service)$/u.exec(
    compactGroupTimingKey(group),
  )?.[1];
  const serialSeconds =
    cronOwner === undefined ? undefined : timings[`core-runtime-cron-${cronOwner}`];
  return serialSeconds === undefined ? undefined : serialSeconds / 2;
}

function isParallelToolingGroup(group: NodeTestShardGroup): boolean {
  return /^core-tooling-\d+(?:-hosted-\d+)?$/u.test(group.shard_name);
}

function compactToolingTestSecondsLimit(
  groups: readonly NodeTestShardGroup[],
  runnerBackend: string | undefined,
  mainValidation = false,
): number {
  const hasPlannerProof = groups.some((group) =>
    group.includePatterns?.some((file) =>
      /^test\/scripts\/ci-changed-node-test-plan(?:\.[^/]+)?\.test\.ts$/u.test(file),
    ),
  );
  return runnerBackend !== "github" && hasPlannerProof
    ? COMPACT_EXCLUSIVE_JOB_SECONDS
    : mainValidation && runnerBackend === "hybrid"
      ? COMPACT_MAIN_VALIDATION_TOOLING_JOB_SECONDS
      : COMPACT_SERIAL_NODE_TEST_JOB_SECONDS;
}

export function estimateParallelToolingSeconds(
  group: Pick<NodeTestShardGroup, "env">,
  files: readonly string[],
  runnerBackend: string | undefined,
  fileTimings = readToolingFileTimings(runnerBackend === "github" ? "github" : "blacksmith"),
): number {
  const workers = Math.min(
    files.length,
    Number(
      group.env?.OPENCLAW_VITEST_MAX_WORKERS ??
        PINNED_COMPACT_GROUP_ENV.OPENCLAW_VITEST_MAX_WORKERS,
    ),
  );
  const fallbackTimings =
    runnerBackend === "github" ? readToolingFileTimings("blacksmith") : fileTimings;
  const weights = files.map(
    (file) =>
      (fileTimings[file] ?? toolingFileWeight(file, fallbackTimings)) *
      (runnerBackend === "github" && fileTimings[file] === undefined
        ? COMPACT_GITHUB_GROUP_SECONDS_SCALE
        : 1),
  );
  return Math.max(
    0,
    ...weights,
    weights.reduce((sum, seconds) => sum + seconds, 0) / Math.max(1, workers),
  );
}

function estimateDefaultCompactGroupSeconds(group: NodeTestShardGroup): number {
  if (isParallelToolingGroup(group) && group.includePatterns) {
    return estimateParallelToolingSeconds(group, group.includePatterns, "blacksmith");
  }
  const measured = readCompactGroupSeconds(group, "blacksmith");
  if (measured !== undefined) {
    return measured;
  }
  const hint = isParallelGatewayServerGroup(group)
    ? estimateLegacyGatewayServerSeconds(
        group,
        "blacksmith",
        COMPACT_GROUP_SECONDS_HINTS.get(group.shard_name),
      )
    : ((isAutoReplyReplyGroup(group)
        ? readCompactGroupTimings("blacksmith")[group.shard_name]
        : undefined) ??
      readSerialAgentsCoreSeconds(group, "blacksmith") ??
      (isParallelAgentsCoreGroup(group)
        ? COMPACT_LARGE_GROUP_STRIPE_SECONDS_HINTS.get(group.shard_name)
        : undefined) ??
      fileParallelAgentFallbackSeconds(group, COMPACT_GROUP_SECONDS_HINTS.get(group.shard_name)));
  if (hint !== undefined) {
    return parallelCompactFallbackSeconds(group, hint) / effectiveAgentsCoreWorkers(group);
  }
  if (Array.isArray(group.includePatterns)) {
    return (
      parallelCompactFallbackSeconds(
        group,
        Math.max(3, Math.round(group.includePatterns.length * DEFAULT_SECONDS_PER_TEST_FILE)),
      ) / effectiveAgentsCoreWorkers(group)
    );
  }
  return DEFAULT_WHOLE_GROUP_SECONDS;
}

function usesExpandedRunnerProfile(runnerBackend: string | undefined): boolean {
  return runnerBackend === "github" || runnerBackend === "hybrid";
}

function readUnmeasuredCompactHint(
  group: NodeTestShardGroup,
  hints: ReadonlyMap<string, number>,
): number | undefined {
  const timings = readCompactGroupTimings("blacksmith");
  if (
    readCompactGroupSeconds(group, "blacksmith") !== undefined ||
    readSerialAgentsCoreSeconds(group, "blacksmith") !== undefined ||
    (isAutoReplyReplyGroup(group) && timings[group.shard_name] !== undefined) ||
    readSerialAutoReplySplitSeconds(group, "blacksmith") !== undefined
  ) {
    return undefined;
  }
  const hint = fileParallelAgentFallbackSeconds(group, hints.get(group.shard_name));
  return hint === undefined ? undefined : parallelCompactFallbackSeconds(group, hint);
}

function estimateHybridCompactGroupSeconds(group: NodeTestShardGroup, seconds: number): number {
  if (readCompactGroupSeconds(group, "blacksmith") !== undefined) {
    return seconds;
  }
  const hint = readUnmeasuredCompactHint(group, COMPACT_HYBRID_GROUP_SECONDS_HINTS);
  return hint === undefined
    ? Math.round(seconds * COMPACT_HYBRID_GROUP_SECONDS_SCALE)
    : hint / effectiveAgentsCoreWorkers(group);
}

function estimateCompactGroupSeconds(
  group: NodeTestShardGroup,
  runnerBackend: string | undefined,
): number {
  if (isParallelToolingGroup(group) && group.includePatterns) {
    return estimateParallelToolingSeconds(group, group.includePatterns, runnerBackend);
  }
  if (
    isParallelCommandsGroup(group) &&
    group.timing_key?.endsWith(COMMANDS_PARALLEL_TIMING_SUFFIX)
  ) {
    const profile = runnerBackend === "github" ? "github" : "blacksmith";
    const measured = readCompactGroupTimings(profile)[group.timing_key];
    if (measured !== undefined) {
      return runnerBackend === "hybrid"
        ? estimateHybridCompactGroupSeconds(group, measured)
        : measured;
    }
    return estimateSerialCommandSeconds(group, runnerBackend, (source) =>
      estimateCompactGroupSeconds({ ...group, ...source, timing_key: undefined }, runnerBackend),
    );
  }
  const defaultSeconds = estimateDefaultCompactGroupSeconds(group);
  if (runnerBackend === "hybrid") {
    return Math.max(
      isParallelGatewayServerGroup(group)
        ? gatewayServerSerialSeconds(group.includePatterns, runnerBackend)
        : 0,
      estimateHybridCompactGroupSeconds(group, defaultSeconds),
    );
  }
  if (runnerBackend !== "github") {
    return Math.max(
      defaultSeconds,
      isParallelGatewayServerGroup(group)
        ? gatewayServerSerialSeconds(group.includePatterns, runnerBackend)
        : 0,
    );
  }
  const serialFloor = isParallelGatewayServerGroup(group)
    ? gatewayServerSerialSeconds(group.includePatterns, runnerBackend)
    : 0;
  const measured = readCompactGroupSeconds(group, "github");
  if (measured !== undefined) {
    return Math.max(serialFloor, measured);
  }
  const hint = isParallelGatewayServerGroup(group)
    ? estimateLegacyGatewayServerSeconds(
        group,
        "github",
        COMPACT_GITHUB_GROUP_SECONDS_HINTS.get(group.shard_name),
      )
    : ((isAutoReplyReplyGroup(group)
        ? readCompactGroupTimings("github")[group.shard_name]
        : undefined) ??
      readSerialAgentsCoreSeconds(group, "github") ??
      fileParallelAgentFallbackSeconds(
        group,
        COMPACT_GITHUB_GROUP_SECONDS_HINTS.get(group.shard_name),
      ));
  return Math.max(
    serialFloor,
    hint === undefined
      ? Math.round(defaultSeconds * COMPACT_GITHUB_GROUP_SECONDS_SCALE)
      : parallelCompactFallbackSeconds(group, hint, "github") / effectiveAgentsCoreWorkers(group),
    parallelCompactFallbackSeconds(group, 0, "github"),
  );
}

type CompactStripeTimingCache = Map<Readonly<Record<string, number>>, Map<string, number>>;

function estimateCompactStripeSeconds(
  group: NodeTestShardGroup,
  runnerBackend: string | undefined,
  stripeTimingCache: CompactStripeTimingCache,
): number {
  if (isParallelToolingGroup(group) && group.includePatterns) {
    return estimateParallelToolingSeconds(group, group.includePatterns, runnerBackend);
  }
  if (
    (isParallelAgentsCoreGroup(group) && group.timing_key === `${group.shard_name}-parallel`) ||
    group.timing_key?.endsWith(COMMANDS_PARALLEL_TIMING_SUFFIX)
  ) {
    return estimateCompactGroupSeconds(group, runnerBackend);
  }
  const split = group.timing_key && parseCompactSplitTimingKey(group.timing_key);
  if (split && group.timing_key) {
    const timings = readCompactGroupTimings(runnerBackend === "github" ? "github" : "blacksmith");
    const exact = timings[group.timing_key];
    if (exact !== undefined) {
      return exact;
    }
    const cacheKey = group.timing_key;
    const cached = stripeTimingCache.get(timings);
    const previous = cached?.get(cacheKey);
    if (previous !== undefined) {
      return previous;
    }
    const membership = group.timing_key.slice(group.timing_key.lastIndexOf("#include-"));
    let seconds = 0;
    for (const key of Object.keys(timings)) {
      if (
        key.endsWith(membership) &&
        parseCompactSplitTimingKey(key)?.selectorKey === split.selectorKey
      ) {
        seconds = Math.max(seconds, timings[key]!);
      }
    }
    const observations = cached ?? new Map<string, number>();
    observations.set(cacheKey, seconds);
    stripeTimingCache.set(timings, observations);
    return seconds;
  }
  if (
    runnerBackend === "github" ||
    isParallelGatewayServerGroup(group) ||
    isAutoReplyReplyGroup(group)
  ) {
    return estimateCompactGroupSeconds(group, runnerBackend);
  }
  const blacksmithSeconds =
    readUnmeasuredCompactHint(group, COMPACT_LARGE_GROUP_STRIPE_SECONDS_HINTS) ??
    estimateDefaultCompactGroupSeconds(group);
  return runnerBackend === "hybrid"
    ? estimateHybridCompactGroupSeconds(group, blacksmithSeconds)
    : blacksmithSeconds;
}

function compactStripeFamily(group: NodeTestShardGroup): string | undefined {
  if (
    /^agentic-commands-doctor-sessions-cron(?:-(?:memory|sqlite(?:-recovery)?))?(?:-hosted-\d+)*$/u.test(
      group.shard_name,
    )
  ) {
    return "agentic-commands-doctor-sessions-cron";
  }
  return (
    /^(agentic-agents-embedded-base|agentic-gateway-core|core-runtime-media-ui|core-unit-src-security)-\d+(?:-hosted-\d+)*$/u.exec(
      group.shard_name,
    )?.[1] ??
    (group.timing_key ? parseCompactSplitTimingKey(group.timing_key)?.selectorKey : undefined)
  );
}

function expandCompactGroup(
  group: NodeTestShardGroup,
  runnerBackend: string | undefined,
): NodeTestShardGroup[] {
  if (group.shard_name !== "agentic-agents-embedded") {
    return [group];
  }
  if (group.configs.length !== COMPACT_EMBEDDED_GROUP_NAMES.length) {
    throw new Error("embedded compact group names must cover every config");
  }

  const expandedGroups: NodeTestShardGroup[] = [];
  const selectedFiles = group.includePatterns ? new Set(group.includePatterns) : undefined;
  for (const [index, config] of group.configs.entries()) {
    const shardName = COMPACT_EMBEDDED_GROUP_NAMES[index];
    if (!shardName) {
      throw new Error("embedded compact group name is missing");
    }
    const configFiles = listNodeTestConfigFiles(config);
    if (!configFiles) {
      throw new Error(`embedded compact config lacks its file owner: ${config}`);
    }
    const selectedConfigFiles = selectedFiles
      ? configFiles.filter((file) => selectedFiles.has(file))
      : undefined;
    if (selectedConfigFiles?.length === 0) {
      continue;
    }
    if (shardName !== COMPACT_EMBEDDED_BASE_GROUP_NAME) {
      expandedGroups.push({
        ...group,
        configs: [config],
        ...(selectedConfigFiles
          ? { includePatterns: selectedConfigFiles, timing_key: `changed-${shardName}` }
          : {}),
        shard_name: shardName,
      });
      continue;
    }
    const continuationFiles = configFiles.filter((file) =>
      CONTINUATION_EMBEDDED_RUNNER_TEST_FILES.has(file),
    );
    const continuationIncludes = selectedFiles
      ? continuationFiles.filter((file) => selectedFiles.has(file))
      : continuationFiles;
    if (continuationIncludes.length > 0) {
      expandedGroups.push({
        ...group,
        configs: [config],
        includePatterns: continuationIncludes,
        ...(selectedFiles ? { timing_key: `changed-${CONTINUATION_EMBEDDED_GROUP_NAME}` } : {}),
        shard_name: CONTINUATION_EMBEDDED_GROUP_NAME,
      });
    }
    const stripes = createStripedBatches(
      configFiles.filter((file) => !CONTINUATION_EMBEDDED_RUNNER_TEST_FILES.has(file)),
      EMBEDDED_BASE_NODE_TEST_STRIPES,
      stripeFileWeight,
    );
    for (const [stripeIndex, stripe] of stripes.entries()) {
      const includePatterns = selectedFiles
        ? stripe.filter((file) => selectedFiles.has(file))
        : stripe;
      if (includePatterns.length === 0) {
        if (selectedFiles) {
          continue;
        }
        throw new Error("embedded base stripe cannot be empty");
      }
      expandedGroups.push({
        ...group,
        configs: [config],
        includePatterns,
        ...(selectedFiles ? { timing_key: `changed-${shardName}-${stripeIndex + 1}` } : {}),
        shard_name: `${shardName}-${stripeIndex + 1}`,
      });
    }
  }
  return expandedGroups.map((expandedGroup) =>
    applyCompactGroupWorkerPins(expandedGroup, runnerBackend),
  );
}
const TOOLING_DOCKER_TEST_FILE = "test/scripts/docker-build-helper.test.ts";
const TOOLING_UNIFIED_DECLARATIONS_TEST_FILE = "test/scripts/write-unified-entry-dts.test.ts";
const TOOLING_ISOLATED_CONFIG = "test/vitest/vitest.tooling-isolated.config.ts";
const FULL_NODE_TEST_ADMISSION_PRIORITY = new Map([
  ["core-unit-fast-1", 0],
  ["core-unit-fast-2", 0],
  [CONTINUATION_UNIT_FAST_GROUP_NAME, 0],
  ...Array.from(
    { length: COMPACT_TOOLING_NODE_TEST_GROUPS },
    (_, index) => [`core-tooling-${index + 1}`, 1] as const,
  ),
]);
const BUNDLEABLE_NODE_TEST_CONFIGS = new Set(["test/vitest/vitest.infra.config.ts"]);
const KEEP_LARGE_NODE_TEST_RUNNER = new Set([
  "agentic-agents-core-auth",
  "agentic-agents-core-models",
  "agentic-agents-core-runtime",
  "agentic-agents-core-subagents",
  "agentic-agents-embedded",
  "agentic-agents-support",
  "agentic-agents-core-runner-cli-1",
  "agentic-agents-core-runner-cli-2",
  "agentic-agents-core-runner-cli-3",
  "agentic-agents-core-runner-commands",
  "agentic-agents-core-runner-embedded",
  "agentic-agents-core-runner-sessions",
  "agentic-agents-core-tools",
  "agentic-control-plane-startup-core",
  "agentic-gateway-core-1",
  "agentic-gateway-core-2",
  "agentic-gateway-core-3",
  "agentic-gateway-methods",
  "agentic-gateway-server-isolated",
  "auto-reply-reply-dispatch",
  "auto-reply-reply-dispatch-core",
  "auto-reply-reply-dispatch-delivery",
  "auto-reply-reply-dispatch-lifecycle",
  "auto-reply-reply-commands-1",
  "auto-reply-reply-commands-2",
  "auto-reply-reply-commands-3",
  "core-runtime-media-ui-1",
  "core-runtime-media-ui-2",
  "core-runtime-media-ui-3",
  "core-runtime-media-ui-support",
  "core-unit-fast-1",
  "core-unit-fast-2",
  CONTINUATION_UNIT_FAST_GROUP_NAME,
  "core-unit-fast-isolated",
  "core-unit-src-security-1",
  "core-unit-src-security-2",
  "core-unit-src-security-3",
  "core-unit-src-security-support",
]);
const RELEASE_ONLY_PLUGIN_SHARDS = new Set(["agentic-plugins"]);
const RELEASE_ONLY_TOOLING_SHARDS = new Set(["core-tooling"]);
const sharedUiE2eInputs = [
  "ui/{package.json,tsconfig.json,index.html,vite.config.ts}",
  "ui/config/control-ui-{boot-preloads,chunking,locales,hover-guard}.ts",
  "ui/config/control-ui-boot-modules.json",
  "ui/src/main.ts",
  "ui/src/app/{app-host,app-root,bootstrap,router-outlet,router-outlet-controller}.ts",
  "ui/src/app/app-shell-{view,chrome,navigation,gateway}.ts",
  "ui/src/test-helpers/control-ui-e2e.ts",
  "ui/src/test-helpers/control-ui-e2e-{build-publication,contract,controls,defaults,port,readiness,shared-preview}.ts",
  "ui/src/e2e/control-ui-e2e-suite.test-support.ts",
  "test/vitest/vitest.ui-e2e{.config,.global-setup,.bundled.global-setup,.setup,.sequencer,-preflight,-prebuilt.config,-prebuilt.global-setup}.ts",
] as const;

export function hasSharedUiE2eInput(changedPaths: readonly string[]): boolean {
  return changedPaths.some(
    (file) =>
      !/\.test\.tsx?$/u.test(file) &&
      sharedUiE2eInputs.some((glob) => matchesGlob(file, uiTypeScriptPathGlob(glob))),
  );
}

export function resolveUiE2ePrTestSelection(
  changedPaths: readonly string[] | null,
  options: { cwd?: string; forceFull?: boolean } = {},
): { mode: "owners" | "full"; files: string[]; reasons: Record<string, string[]> } {
  const cwd = options.cwd ?? process.cwd();
  const inventory = listTrackedTestFiles(cwd)
    .map((file) => (isAbsolute(file) ? relative(cwd, file) : file))
    .filter(
      (file) =>
        controlUiE2eTestGlobs.some((glob) => matchesGlob(file, glob)) &&
        !isUiE2eRealGatewayTestFile(file, cwd),
    );
  const full = (reason: string) => ({
    mode: "full" as const,
    files: inventory,
    reasons: Object.fromEntries(inventory.map((file) => [file, [reason]])),
  });
  if (options.forceFull) {
    return full("full validation or PR kill switch");
  }
  if (!changedPaths?.length) {
    return full("changed paths unavailable");
  }
  if (hasSharedUiE2eInput(changedPaths)) {
    return full("core E2E harness, UI bundle configuration, or global app shell");
  }
  const paths = [...changedPaths];
  const graphOptions = { tooling: true, resolveAliases: true, runtimeOnly: true };
  const availableTests = new Set(inventory);
  const ownerWatches = UI_E2E_OWNER_WATCHES.flatMap((watch) => {
    const testFile = resolveUiTypeScriptPath(watch.testFile, cwd);
    return availableTests.has(testFile)
      ? [
          {
            testFile,
            ownerRoots: watch.ownerRoots.map((root) => resolveUiTypeScriptPath(root, cwd)),
            watchGlobs: watch.watchGlobs,
          },
        ]
      : [];
  });
  const roots = [...new Set(ownerWatches.flatMap(({ ownerRoots }) => ownerRoots))];
  const policyTargets = new Set(
    resolvePolicyTestTargets(paths, { cwd }).map((file) => resolveUiTypeScriptPath(file, cwd)),
  );
  const importedTargets = new Set(
    resolveAffectedTestsFromImportGraph(paths, cwd, { ...graphOptions, forceFull: true }),
  );
  const impactedRoots = new Set(
    roots.filter((root) =>
      hasImportGraphImpactOnTargets(paths, [root], cwd, { ...graphOptions, direct: true }),
    ),
  );
  const watches = new Map(ownerWatches.map((watch) => [watch.testFile, watch]));
  const smoke = new Set(UI_E2E_SMOKE_TEST_FILES.map((file) => resolveUiTypeScriptPath(file, cwd)));
  const reasons: Record<string, string[]> = {};
  const files = inventory.filter((file) => {
    const selected: string[] = [];
    if (paths.includes(file)) {
      selected.push("edited test");
    }
    if (smoke.has(file)) {
      selected.push("fixed cross-cutting smoke");
    }
    const watch = watches.get(file);
    if (policyTargets.has(file)) {
      selected.push("explicit source-owner watch");
    }
    if (importedTargets.has(file)) {
      selected.push("test or fixture import dependency");
    }
    const matchedRoots = watch?.ownerRoots.filter((root) => impactedRoots.has(root));
    if (matchedRoots?.length) {
      selected.push(`direct route/component dependency: ${matchedRoots.join(", ")}`);
    }
    if (selected.length) {
      reasons[file] = selected;
      return true;
    }
    return false;
  });
  return { mode: "owners", files, reasons };
}

const RELEASE_ONLY_TOOLING_CONFIGS = new Set(
  fullSuiteVitestShards
    .filter((shard) => RELEASE_ONLY_TOOLING_SHARDS.has(shard.name))
    .flatMap((shard) => shard.projects),
);

function isReleaseOnlyToolingTestFile(file: string): boolean {
  return (
    !file.endsWith(".e2e.test.ts") &&
    !file.endsWith(".live.test.ts") &&
    (file.startsWith("test/scripts/") || file.startsWith("src/scripts/"))
  );
}

function listToolingGroupFiles(configs: readonly string[]): string[] | undefined {
  const files = [
    ...(configs.includes(TOOLING_CONFIG) ? listCompactToolingTestFiles() : []),
    ...(configs.includes(TOOLING_ISOLATED_CONFIG) ? toolingIsolatedTestFiles : []),
    ...(configs.includes("test/vitest/vitest.tooling-docker.config.ts")
      ? [TOOLING_DOCKER_TEST_FILE]
      : []),
    ...(configs.includes("test/vitest/vitest.unit-fast-isolated.config.ts")
      ? getUnitFastIsolatedTestFiles()
      : []),
    ...(configs.includes("test/vitest/vitest.unit-fast-fake-timers.config.ts")
      ? getUnitFastTimerTestFiles()
      : []),
  ];
  return files.length > 0 ? files : undefined;
}

function resolveTestFilesBuildMode(files: readonly string[]): NodeTestPretestBuildMode | undefined {
  const selectedFiles = new Set(files);
  return resolveVitestPretestBuildMode([{ matchesFile: (file) => selectedFiles.has(file) }]);
}

const AUTO_REPLY_REPLY_SHARD_RULES = [
  ["agent-runner", /^(?:agent-runner|acp-|block-)/u],
  ["commands", /^commands/u],
  ["dispatch", /^(?:directive-|dispatch|followup-|get-reply)/u],
  ["session", /^session/u],
] as const;

function createAutoReplyReplySplitShards(): NodeTestSplitShard[] {
  const files = listScopedOwnerTestFiles({
    root: "src/auto-reply/reply",
    include: autoReplyReplySubtreeTestInclude,
    exclude: databaseWorkerCoreTestFiles,
  });
  const groups = {
    "auto-reply-reply-agent-runner": [] as string[],
    "auto-reply-reply-commands": [] as string[],
    "auto-reply-reply-dispatch": [] as string[],
    "auto-reply-reply-dispatch-core": [] as string[],
    "auto-reply-reply-dispatch-delivery": [] as string[],
    "auto-reply-reply-dispatch-lifecycle": [] as string[],
    "auto-reply-reply-session": [] as string[],
    "auto-reply-reply-state-routing": [] as string[],
    // Continuation (karmaterminal): the reply config also collects the continuation
    // subtree. Claim exactly the files it collects there (unit-fast and database-worker
    // owners keep theirs), so each runs once and the reply split covers its config.
    // Only files inside that subtree, whatever the inventory returns.
    "auto-reply-reply-continuation": listScopedOwnerTestFiles({
      root: "src/auto-reply/continuation",
      include: autoReplyReplySubtreeTestInclude,
      exclude: databaseWorkerCoreTestFiles,
    }).filter((file) => file.startsWith("src/auto-reply/continuation/")),
  };
  const namedEntrypoints = new Map<string, keyof typeof groups>([
    ["dispatch-from-config.test.ts", "auto-reply-reply-dispatch-core"],
    ["dispatch-from-config.delivery.test.ts", "auto-reply-reply-dispatch-delivery"],
    ["dispatch-from-config.lifecycle.test.ts", "auto-reply-reply-dispatch-lifecycle"],
    ["abort.test.ts", "auto-reply-reply-agent-runner"],
    ["bash-command.stop.test.ts", "auto-reply-reply-agent-runner"],
  ]);

  for (const file of files) {
    const name = relative("src/auto-reply/reply", file).replaceAll("\\", "/");
    const namedEntrypointGroup = namedEntrypoints.get(name);
    if (namedEntrypointGroup) {
      groups[namedEntrypointGroup].push(file);
      continue;
    }
    const owner = AUTO_REPLY_REPLY_SHARD_RULES.find(([, pattern]) => pattern.test(name))?.[0];
    groups[`auto-reply-reply-${owner ?? "state-routing"}`].push(file);
  }

  return Object.entries(groups)
    .flatMap(([groupName, includePatterns]) => {
      const striped = groupName === "auto-reply-reply-commands";
      const batches = striped
        ? createStripedBatches(includePatterns, AUTO_REPLY_COMMANDS_STRIPES, stripeFileWeight)
        : [includePatterns];
      return batches.map((batch, index) => ({
        configs: ["test/vitest/vitest.auto-reply-reply.config.ts"],
        includePatterns: batch,
        requiresDist: false,
        shardName: striped ? `${groupName}-${index + 1}` : groupName,
      }));
    })
    .filter((shard) => shard.includePatterns.length > 0);
}

const AGENT_CORE_SHARD_RULES = [
  ["auth", /auth|credential|api-key|token/u],
  ["models", /^model|provider|openai|anthropic|gemini|moonshot|minimax|xai|zai|chutes|catalog/u],
  ["tools", /^(?:agent-tools|openclaw-tools|bash-tools|tool|apply-patch|exec|sandbox)/u],
  ["subagents", /^(?:subagent|spawn|embedded-agent-subscribe)/u],
  ["runner-embedded", /^embedded-agent-runner/u],
  ["runner-commands", /^(?:agent-command|command)|compaction/u],
  ["runner-cli", /^cli-runner/u],
  ["runner-sessions", /session/u],
] as const;

function resolveAgentCoreShardName(file: string): string {
  const name = relative("src/agents", file).replaceAll("\\", "/");
  const owner = AGENT_CORE_SHARD_RULES.find(([, pattern]) => pattern.test(name));
  return `agentic-agents-core-${owner?.[0] ?? "runtime"}`;
}

function createAgentCoreSplitShards(): NodeTestSplitShard[] {
  const groups = groupBy(
    listScopedOwnerTestFiles(agentVitestProjectOwners.core),
    resolveAgentCoreShardName,
  );

  return [
    "agentic-agents-core-auth",
    "agentic-agents-core-models",
    "agentic-agents-core-tools",
    "agentic-agents-core-subagents",
    "agentic-agents-core-runner-cli",
    "agentic-agents-core-runner-commands",
    "agentic-agents-core-runner-embedded",
    "agentic-agents-core-runner-sessions",
    "agentic-agents-core-runtime",
  ]
    .flatMap((shardName) => {
      const includePatterns = groups.get(shardName) ?? [];
      const striped = shardName === "agentic-agents-core-runner-cli";
      const batches = striped
        ? createStripedBatches(includePatterns, AGENTS_CORE_RUNNER_CLI_STRIPES, stripeFileWeight)
        : [includePatterns];
      return batches.map((batch, index) => ({
        configs: [agentVitestProjectOwners.core.config],
        includePatterns: batch,
        requiresDist: false,
        shardName: striped ? `${shardName}-${index + 1}` : shardName,
      }));
    })
    .filter((shard) => shard.includePatterns.length > 0);
}

function resolveGatewayStartupShardName(file: string): string {
  const name = relative("src/gateway", file).replaceAll("\\", "/");
  if (name.startsWith("server-startup-config") || name.startsWith("server-startup-early")) {
    return "agentic-control-plane-startup-config";
  }
  if (
    name.startsWith("server-runtime") ||
    name.startsWith("server.health") ||
    name.startsWith("server.lazy")
  ) {
    return "agentic-control-plane-startup-health-runtime";
  }
  if (name.startsWith("server-restart") || name === "server-close.test.ts") {
    return "agentic-control-plane-startup-restart-close";
  }
  return "agentic-control-plane-startup-core";
}

const GATEWAY_SERVER_SHARD_RULES = [
  ["agent-chat", /^server\.(?:agent|chat|sessions)/u],
  ["auth-node", /auth|device|node|roles|silent|preauth|control-plane-rate-limit/u],
  ["startup", /^server-(?:startup|restart|runtime)|^server\.(?:lazy|health)/u],
  ["runtime-cron", /cron/u],
  ["http-plugin-ws", /plugin|hooks|http|ws-connection/u],
  ["runtime-server", /^server-/u],
  ["runtime-config", /^server\.config-patch/u],
  ["runtime-shared-token", /^server\.shared-token/u],
  ["runtime-ui-tools", /^server\.(?:control-ui-root|ios-client-id|tools-catalog)/u],
  ["runtime-state", /^server\./u],
] as const;

function resolveGatewayServerShardName(file: string): string {
  const name = relative("src/gateway", file).replaceAll("\\", "/");
  if (isGatewayServerBackedHttpTestFile(file) || /^server\.(?:models|talk)/u.test(name)) {
    return "agentic-control-plane-http-models";
  }
  const owner = GATEWAY_SERVER_SHARD_RULES.find(([, pattern]) => pattern.test(name))?.[0];
  return owner === "startup" || name === "server-close.test.ts"
    ? resolveGatewayStartupShardName(file)
    : `agentic-control-plane-${owner ?? "runtime"}`;
}

function createGatewayServerSplitShards(): NodeTestSplitShard[] {
  const groups = groupBy(
    listTrackedTestFiles("src/gateway").filter(isGatewayServerTestFile),
    resolveGatewayServerShardName,
  );
  return [
    "agentic-control-plane-agent-chat",
    "agentic-control-plane-auth-node",
    "agentic-control-plane-http-models",
    "agentic-control-plane-http-plugin-ws",
    "agentic-control-plane-runtime",
    "agentic-control-plane-runtime-config",
    "agentic-control-plane-runtime-cron",
    "agentic-control-plane-runtime-server",
    "agentic-control-plane-runtime-shared-token",
    "agentic-control-plane-runtime-state",
    "agentic-control-plane-runtime-ui-tools",
    "agentic-control-plane-startup-config",
    "agentic-control-plane-startup-core",
    "agentic-control-plane-startup-health-runtime",
    "agentic-control-plane-startup-restart-close",
  ]
    .map((shardName) => ({
      configs: ["test/vitest/vitest.gateway-server.config.ts"],
      env:
        shardName === "agentic-control-plane-startup-health-runtime"
          ? GATEWAY_STARTUP_HEALTH_RUNTIME_ENV
          : undefined,
      includePatterns: groups.get(shardName) ?? [],
      requiresDist: false,
      runner:
        shardName === "agentic-control-plane-startup-core"
          ? GATEWAY_STARTUP_CORE_RUNNER
          : BUNDLED_NODE_TEST_RUNNER,
      shardName,
    }))
    .filter((shard) => shard.includePatterns.length > 0);
}

function resolveCronShardName(file: string): string {
  const name = relative("src/cron", file).replaceAll("\\", "/");
  if (name.startsWith("isolated-agent")) {
    return "core-runtime-cron-parallel-isolated-agent";
  }
  if (name.startsWith("service")) {
    return "core-runtime-cron-parallel-service";
  }
  return "core-runtime-cron-parallel-core";
}

function createCronSplitShards(): NodeTestSplitShard[] {
  const groups = groupBy(listTrackedTestFiles("src/cron"), resolveCronShardName);

  return [
    "core-runtime-cron-parallel-core",
    "core-runtime-cron-parallel-isolated-agent",
    "core-runtime-cron-parallel-service",
  ]
    .map((shardName) => ({
      configs: ["test/vitest/vitest.cron.config.ts"],
      includePatterns: groups.get(shardName) ?? [],
      requiresDist: false,
      shardName,
    }))
    .filter((shard) => shard.includePatterns.length > 0);
}

const INFRA_SHARD_PREFIXES = [
  ["approval-exec", ["approval", "exec"]],
  ["heartbeat-core", ["heartbeat"]],
  ["outbound-actions", ["outbound/message-action"]],
  ["outbound-core", ["outbound/"]],
  ["net-install", ["net/", "install", "npm", "brew", "binaries", "update-global.pnpm"]],
  ["device", ["device"]],
  ["gateway-lock-argv", ["gateway-lock", "gateway-process-argv"]],
  ["gateway-processes", ["gateway-processes"]],
  ["gateway-watch", ["gateway-watch"]],
  ["network-node", ["node", "bonjour", "network"]],
  ["diagnostics-state", ["archive", "backup", "continuation-tracer", "diagnostic"]],
  [
    "files-commands",
    [
      "command-analysis/",
      "command-explainer/",
      "file-",
      "fs-",
      "json",
      "path",
      "shell",
      "tmp-openclaw-dir",
    ],
  ],
  ["provider-push", ["provider-usage", "push-"]],
  ["storage-state", ["kysely", "session", "sqlite", "stale-lock", "state-migrations"]],
  ["channel-plugin", ["channel", "plugin", "pairing", "voicewake"]],
  [
    "system-runtime",
    ["package", "ports", "process", "restart", "runtime", "run-node", "system", "update"],
  ],
  [
    "env-auth",
    [
      "dotenv",
      "env",
      "gemini-auth",
      "google-api",
      "home-dir",
      "host-env",
      "openclaw-exec-env",
      "secret",
      "secure-random",
    ],
  ],
  [
    "repo-tooling",
    [
      "build-stamp",
      "changelog",
      "clawhub",
      "detect-package-manager",
      "git-",
      "openclaw-root",
      "tsdown",
      "vitest",
    ],
  ],
  [
    "network-platform",
    ["scp", "ssh", "tailnet", "tailscale", "tcp", "tls/", "transport", "widearea", "windows", "ws"],
  ],
  [
    "core-utils",
    [
      "abort",
      "backoff",
      "errors",
      "fatal-error",
      "fetch",
      "fixed-window",
      "format-time/",
      "http-body",
      "plain-object",
      "prototype-keys",
      "retry",
      "warning-filter",
    ],
  ],
  ["cli-ui", ["browser", "cli-", "clipboard", "control-ui", "embedded", "is-main"]],
  [
    "events-runtime",
    ["agent-events", "event-session", "infra-", "non-fatal", "supervisor", "unhandled"],
  ],
  [
    "file-safety",
    [
      "boundary",
      "hardlink",
      "replace-file",
      "resolve-system-bin",
      "safe-package-install",
      "stable-node-path",
      "watch-node",
    ],
  ],
  ["misc-dedupe-disk", ["dedupe", "disk-space"]],
  ["misc-values", ["inline-option-token", "map-size", "machine-name"]],
  ["misc-os", ["os-summary"]],
] as const;

function resolveInfraShardName(file: string): string {
  const name = relative("src/infra", file).replaceAll("\\", "/");
  const owner = INFRA_SHARD_PREFIXES.find(([, prefixes]) =>
    prefixes.some((prefix) => name.startsWith(prefix)),
  );
  return `core-runtime-infra-${owner?.[0] ?? "misc"}`;
}

function createInfraSplitShards(): NodeTestSplitShard[] {
  const groups = groupBy(
    listScopedOwnerTestFiles({
      root: "src/infra",
      include: ["src/infra/**/*.test.ts"],
      exclude: [...databaseWorkerCoreTestFiles, ...boundaryTestFiles, ...cliProcessTestFiles],
    }),
    resolveInfraShardName,
  );
  const storageStateFiles = [
    ...(groups.get("core-runtime-infra-storage-state") ?? []),
    ...databaseWorkerCoreTestFiles,
  ];
  groups.set(
    "core-runtime-infra-storage-state",
    storageStateFiles.filter((file) => !CONTINUATION_EMBEDDED_RUNNER_TEST_FILES.has(file)),
  );
  groups.set(
    CONTINUATION_INFRA_GROUP_NAME,
    storageStateFiles.filter((file) => CONTINUATION_EMBEDDED_RUNNER_TEST_FILES.has(file)),
  );

  return [
    "core-runtime-infra-approval-exec",
    "core-runtime-infra-channel-plugin",
    "core-runtime-infra-cli-ui",
    "core-runtime-infra-device",
    "core-runtime-infra-diagnostics-state",
    "core-runtime-infra-core-utils",
    "core-runtime-infra-env-auth",
    "core-runtime-infra-events-runtime",
    "core-runtime-infra-file-safety",
    "core-runtime-infra-files-commands",
    "core-runtime-infra-gateway-lock-argv",
    "core-runtime-infra-gateway-processes",
    "core-runtime-infra-gateway-watch",
    "core-runtime-infra-heartbeat-core",
    "core-runtime-infra-misc",
    "core-runtime-infra-misc-dedupe-disk",
    "core-runtime-infra-misc-os",
    "core-runtime-infra-misc-values",
    "core-runtime-infra-net-install",
    "core-runtime-infra-network-node",
    "core-runtime-infra-network-platform",
    "core-runtime-infra-outbound-actions",
    "core-runtime-infra-outbound-core",
    "core-runtime-infra-provider-push",
    "core-runtime-infra-repo-tooling",
    "core-runtime-infra-storage-state",
    CONTINUATION_INFRA_GROUP_NAME,
    "core-runtime-infra-system-runtime",
  ]
    .map((shardName) => ({
      configs: ["test/vitest/vitest.infra.config.ts"],
      includePatterns: groups.get(shardName) ?? [],
      requiresDist: false,
      runner: "blacksmith-4vcpu-ubuntu-2404",
      shardName,
    }))
    .filter((shard) => shard.includePatterns.length > 0);
}

function createUnitFastSplitShards(): NodeTestSplitShard[] {
  const timerTestFiles = new Set(getUnitFastTimerTestFiles());
  const isolatedTestFiles = new Set(getUnitFastIsolatedTestFiles());
  const stripeFiles = getUnitFastTestFiles().filter(
    (file) => !timerTestFiles.has(file) && !isolatedTestFiles.has(file),
  );
  return [
    ...createStripedBatches(
      stripeFiles.filter((file) => !CONTINUATION_EMBEDDED_RUNNER_TEST_FILES.has(file)),
      UNIT_FAST_NODE_TEST_STRIPES,
      stripeFileWeight,
    ).map((includePatterns, index) => ({
      shardName: `core-unit-fast-${index + 1}`,
      configs: ["test/vitest/vitest.unit-fast.config.ts"],
      includePatterns,
      requiresDist: false,
    })),
    {
      shardName: CONTINUATION_UNIT_FAST_GROUP_NAME,
      configs: ["test/vitest/vitest.unit-fast.config.ts"],
      includePatterns: stripeFiles.filter((file) =>
        CONTINUATION_EMBEDDED_RUNNER_TEST_FILES.has(file),
      ),
      requiresDist: false,
    },
  ].filter((shard) => shard.includePatterns.length > 0);
}

function createToolingSplitShards(): NodeTestSplitShard[] {
  const files = listCompactToolingTestFiles();
  const buildModes = new Map(files.map((file) => [file, resolveTestFilesBuildMode([file])]));
  const toolingBatchWeight = (batch: string[]) => {
    const mode = mergeVitestPretestBuildModes(batch.map((file) => buildModes.get(file)));
    return (
      estimateParallelToolingSeconds({ env: PINNED_COMPACT_GROUP_ENV }, batch, "blacksmith") +
      (mode ? VITEST_PRETEST_BUILD_SECONDS[mode] : 0)
    );
  };
  return createStripedBatches(
    files,
    COMPACT_TOOLING_NODE_TEST_GROUPS,
    (file) => toolingBatchWeight([file]),
    toolingBatchWeight,
  ).map((includePatterns, index) => ({
    shardName: `core-tooling-${index + 1}`,
    configs: [TOOLING_CONFIG],
    includePatterns,
    requiresDist: false,
  }));
}

function createStripedSplitShards(params: {
  configs: string[];
  files: string[];
  includeExternalConfigs?: boolean;
  shardName: string;
  stripeCount: number;
}): NodeTestSplitShard[] {
  return createStripedBatches(params.files, params.stripeCount, stripeFileWeight).map(
    (includePatterns, index) => ({
      configs: params.configs,
      includeExternalConfigs: params.includeExternalConfigs,
      includePatterns,
      requiresDist: false,
      shardName: `${params.shardName}-${index + 1}`,
    }),
  );
}

function createCoreUnitSrcSplitShards(): NodeTestSplitShard[] {
  const unitFastFiles = new Set(getUnitFastTestFiles());
  const files = filterUnitConfigTestFiles(
    listTrackedTestFiles("src").filter(
      (file) =>
        isStripeEligibleTestFile(file, unitFastFiles) &&
        !file.startsWith("src/acp/") &&
        !file.startsWith("src/security/"),
    ),
  );
  return createStripedSplitShards({
    configs: ["test/vitest/vitest.unit-src.config.ts"],
    files,
    shardName: "core-unit-src-security",
    stripeCount: CORE_UNIT_SRC_SECURITY_STRIPES,
  });
}

function createCoreRuntimeUiSplitShards(): NodeTestSplitShard[] {
  const unitFastFiles = new Set(getUnitFastTestFiles());
  const separateUiFiles = new Set([...getUiIsolatedTestFiles(), ...getUiTimingTestFiles()]);
  const files = [
    ...listTrackedTestFiles("ui/src"),
    ...listTrackedTestFiles("extensions").filter(isPluginControlUiPath),
  ].filter(
    (file) =>
      isStripeEligibleTestFile(file, unitFastFiles) &&
      !separateUiFiles.has(file) &&
      !isUiBrowserTestFile(file),
  );
  return createStripedSplitShards({
    configs: ["test/vitest/vitest.ui.config.ts"],
    files,
    shardName: "core-runtime-media-ui",
    stripeCount: CORE_RUNTIME_MEDIA_UI_STRIPES,
  });
}

function partitionRuntimeTestFiles(configs: string[], files: string[]) {
  const runtimeFiles = new Set(listVitestRuntimeConsumerFiles(configs));
  return {
    runtimeFiles: files.filter((file) => runtimeFiles.has(file)),
    otherFiles: files.filter((file) => !runtimeFiles.has(file)),
  };
}

const GATEWAY_CORE_NODE_TEST_CONFIGS = [
  "test/vitest/vitest.gateway-core.config.ts",
  "test/vitest/vitest.gateway-client.config.ts",
];

function createAgenticGatewayCoreSplitShards(): NodeTestSplitShard[] {
  const unitFastFiles = new Set(getUnitFastTestFiles());
  const excludedGatewayFiles = new Set([
    ...databaseWorkerCoreTestFiles,
    ...gatewayDatabaseWorkerTestFiles,
    ...gatewayServerExcludedTestFiles,
    ...gatewayServerIsolatedTestFiles,
  ]);
  const gatewayFiles = listTrackedTestFiles("src/gateway").filter(
    (file) =>
      isStripeEligibleTestFile(file, unitFastFiles) &&
      !file.startsWith("src/gateway/server-methods/") &&
      !isGatewayServerTestFile(file) &&
      !excludedGatewayFiles.has(file),
  );
  const packageFiles = ["packages/gateway-client/src", "packages/gateway-protocol/src"]
    .flatMap((rootDir) => listTrackedTestFiles(rootDir))
    .filter((file) => isStripeEligibleTestFile(file, unitFastFiles));
  const configs = GATEWAY_CORE_NODE_TEST_CONFIGS;
  const { runtimeFiles, otherFiles } = partitionRuntimeTestFiles(configs, [
    ...gatewayFiles,
    ...packageFiles,
  ]);
  const inventoryFile = "src/gateway/worker-environments/workspace-large-inventory.test.ts";
  return [
    ...createStripedSplitShards({
      configs,
      files: otherFiles.filter((file) => file !== inventoryFile),
      shardName: "agentic-gateway-core",
      stripeCount: AGENTIC_GATEWAY_CORE_STRIPES,
    }),
    {
      configs: ["test/vitest/vitest.gateway-core.config.ts"],
      includePatterns: [inventoryFile],
      requiresDist: false,
      shardName: "agentic-gateway-core-inventory",
    },
    ...(runtimeFiles.length > 0
      ? [
          {
            configs,
            includePatterns: runtimeFiles,
            requiresDist: false,
            shardName: "agentic-gateway-core-runtime",
          },
        ]
      : []),
  ];
}

export const TUI_PTY_NODE_TEST_SHARD: NodeTestSplitShard = {
  shardName: "core-runtime-tui-pty",
  configs: ["test/vitest/vitest.tui-pty.config.ts"],
  env: {
    OPENCLAW_TUI_PTY_INCLUDE_LOCAL: "1",
    OPENCLAW_TUI_PTY_USE_BUILT_CLI: "1",
  },
  requiresDist: true,
  runner: "blacksmith-4vcpu-ubuntu-2404",
};
const AGENTS_EMBEDDED_NODE_TEST_SHARD: NodeTestSplitShard = {
  shardName: "agentic-agents-embedded",
  configs: embeddedAgentVitestProjectOwners.map((owner) => owner.config),
  env: AGENTS_EMBEDDED_AGENT_ENV,
  requiresDist: false,
};

type NodeTestSplitSource =
  | NodeTestSplitShard
  | {
      configs: string[];
      shards: NodeTestSplitShard[] | (() => NodeTestSplitShard[]);
    };

const SPLIT_NODE_SHARDS = new Map<string, NodeTestSplitSource[]>([
  [
    "core-unit-fast",
    [
      { configs: ["test/vitest/vitest.unit-fast.config.ts"], shards: createUnitFastSplitShards },
      {
        shardName: "core-unit-fast-isolated",
        configs: ["test/vitest/vitest.unit-fast-isolated.config.ts"],
        requiresDist: false,
      },
      {
        shardName: "core-unit-fast-fake-timers",
        configs: ["test/vitest/vitest.unit-fast-fake-timers.config.ts"],
        requiresDist: false,
      },
    ],
  ],
  [
    "core-tooling",
    [
      { configs: [TOOLING_CONFIG], shards: createToolingSplitShards },
      {
        shardName: "core-tooling-isolated",
        configs: ["test/vitest/vitest.tooling-docker.config.ts", TOOLING_ISOLATED_CONFIG],
        requiresDist: false,
      },
    ],
  ],
  [
    "core-unit-src",
    [
      {
        configs: ["test/vitest/vitest.unit-src.config.ts"],
        shards: createCoreUnitSrcSplitShards,
      },
      {
        configs: ["test/vitest/vitest.unit-security.config.ts"],
        includeExternalConfigs: true,
        requiresDist: false,
        shardName: "core-unit-src-security-support",
      },
    ],
  ],
  ["core-unit-security", []],
  [
    "core-unit-support",
    [
      {
        shardName: "core-unit-support",
        configs: ["test/vitest/vitest.unit-support.config.ts"],
        requiresDist: false,
      },
    ],
  ],
  [
    "core-runtime",
    [
      {
        shardName: "core-runtime-hooks",
        configs: ["test/vitest/vitest.hooks.config.ts"],
        requiresDist: false,
        runner: "blacksmith-4vcpu-ubuntu-2404",
      },
      { configs: ["test/vitest/vitest.infra.config.ts"], shards: createInfraSplitShards },
      {
        shardName: "core-runtime-secrets",
        configs: ["test/vitest/vitest.secrets.config.ts"],
        requiresDist: false,
        runner: "blacksmith-4vcpu-ubuntu-2404",
      },
      {
        configs: ["test/vitest/vitest.logging.config.ts", "test/vitest/vitest.process.config.ts"],
        shards: () => [
          {
            shardName: "core-runtime-infra-process",
            configs: [
              "test/vitest/vitest.logging.config.ts",
              "test/vitest/vitest.process.config.ts",
            ],
            includePatterns: ["src/logging", "src/process"].flatMap((root) =>
              listScopedOwnerTestFiles({
                root,
                include: [`${root}/**/*.test.ts`],
                exclude: [...databaseWorkerCoreTestFiles],
              }),
            ),
            requiresDist: false,
            runner: "blacksmith-4vcpu-ubuntu-2404",
          },
        ],
      },
      {
        shardName: "core-runtime-config",
        configs: ["test/vitest/vitest.runtime-config.config.ts"],
        requiresDist: false,
        runner: "blacksmith-4vcpu-ubuntu-2404",
      },
      TUI_PTY_NODE_TEST_SHARD,
      { configs: ["test/vitest/vitest.ui.config.ts"], shards: createCoreRuntimeUiSplitShards },
      {
        configs: [
          "test/vitest/vitest.media.config.ts",
          "test/vitest/vitest.media-understanding.config.ts",
          "test/vitest/vitest.tui.config.ts",
          "test/vitest/vitest.ui-isolated.config.ts",
          "test/vitest/vitest.ui-timing.config.ts",
          "test/vitest/vitest.wizard.config.ts",
        ],
        requiresDist: false,
        shardName: "core-runtime-media-ui-support",
      },
      {
        shardName: "core-runtime-shared",
        configs: [
          "test/vitest/vitest.acp.config.ts",
          "test/vitest/vitest.shared-core.config.ts",
          "test/vitest/vitest.utils.config.ts",
        ],
        requiresDist: false,
      },
      { configs: ["test/vitest/vitest.cron.config.ts"], shards: createCronSplitShards },
    ],
  ],
  [
    "auto-reply",
    [
      {
        shardName: "auto-reply-core-top-level",
        configs: [
          "test/vitest/vitest.auto-reply-core.config.ts",
          "test/vitest/vitest.auto-reply-top-level.config.ts",
        ],
        requiresDist: false,
      },
      {
        configs: ["test/vitest/vitest.auto-reply-reply.config.ts"],
        shards: createAutoReplyReplySplitShards,
      },
    ],
  ],
  [
    "agentic",
    [
      {
        configs: ["test/vitest/vitest.gateway-server.config.ts"],
        shards: createGatewayServerSplitShards,
      },
      {
        shardName: "agentic-gateway-server-isolated",
        configs: [
          "test/vitest/vitest.gateway-server-isolated.config.ts",
          "test/vitest/vitest.gateway-database-workers.config.ts",
        ],
        requiresDist: false,
      },
      {
        shardName: "agentic-cli",
        configs: ["test/vitest/vitest.cli.config.ts"],
        requiresDist: false,
      },
      {
        shardName: "agentic-cli-process",
        configs: ["test/vitest/vitest.cli-process.config.ts"],
        requiresDist: false,
      },
      {
        shardName: "agentic-command-support",
        configs: [
          "test/vitest/vitest.commands-light.config.ts",
          "test/vitest/vitest.daemon.config.ts",
        ],
        requiresDist: false,
      },
      {
        configs: ["test/vitest/vitest.commands.config.ts"],
        shards: () => createAgenticCommandSplitShards(resolveTestFilesBuildMode),
      },
      { configs: [agentVitestProjectOwners.core.config], shards: createAgentCoreSplitShards },
      {
        configs: [agentVitestProjectOwners.spawnProductionBoundary.config],
        includePatterns: agentVitestProjectOwners.spawnProductionBoundary.include,
        requiresDist: false,
        shardName: "agentic-agents-core-spawn-production-boundary",
      },
      {
        configs: [agentVitestProjectOwners.coreIsolated.config],
        includePatterns: agentVitestProjectOwners.coreIsolated.include,
        requiresDist: false,
        shardName: "agentic-agents-core-isolated",
      },
      AGENTS_EMBEDDED_NODE_TEST_SHARD,
      {
        shardName: "agentic-agents-support",
        configs: [agentVitestProjectOwners.support.config],
        requiresDist: false,
      },
      {
        shardName: "agentic-agents-tools",
        configs: [agentVitestProjectOwners.tools.config],
        requiresDist: false,
      },
      { configs: GATEWAY_CORE_NODE_TEST_CONFIGS, shards: createAgenticGatewayCoreSplitShards },
      {
        shardName: "agentic-gateway-methods",
        configs: [
          "test/vitest/vitest.gateway-methods.config.ts",
          "test/vitest/vitest.gateway-methods-isolated.config.ts",
        ],
        requiresDist: false,
      },
      {
        shardName: "agentic-plugin-sdk",
        configs: [
          "test/vitest/vitest.plugin-sdk-light.config.ts",
          "test/vitest/vitest.plugin-sdk.config.ts",
        ],
        requiresDist: false,
      },
      {
        shardName: "agentic-plugins",
        configs: ["test/vitest/vitest.plugins.config.ts"],
        requiresDist: false,
      },
    ],
  ],
]);
const DIST_DEPENDENT_NODE_SHARD_NAMES = new Set(["core-support-boundary"]);
const canonicalNodeTestOwners = fullSuiteVitestShards.map((shard) => ({
  ...shard,
  projects: [...shard.projects],
}));
const canonicalMetadataRequirements = new Map<string, boolean>();
type CanonicalTargetInventory = {
  configsByFile: Map<string, Set<string>>;
  configs: Set<string>;
  completeConfigs: Set<string>;
};
const canonicalTargetInventories = new Map<string | undefined, CanonicalTargetInventory>();

export function resolveCanonicalTargetInventory(requestedConfig?: string) {
  const complete = canonicalTargetInventories.get(undefined);
  if (complete) {
    return complete;
  }
  const matchingOwners = requestedConfig
    ? canonicalNodeTestOwners.filter((owner) => owner.projects.includes(requestedConfig))
    : [];
  const owner = matchingOwners.length === 1 ? matchingOwners[0] : undefined;
  const cacheKey = owner ? requestedConfig : undefined;
  const cached = canonicalTargetInventories.get(cacheKey);
  if (cached) {
    return cached;
  }
  const configsByFile = new Map<string, Set<string>>();
  const configs = new Set<string>();
  const incompleteConfigs = new Set<string>();
  for (const shard of createNodeTestShardsForOwners(owner ? [owner] : canonicalNodeTestOwners, {
    ...(owner ? { requestedConfig } : {}),
    includeReleaseOnlyPluginShards: true,
    includeReleaseOnlyToolingShards: true,
    includeProofTests: false,
  })) {
    const envelope = shard.includePatterns ?? listWholeConfigFiles(shard.shardName);
    const included = envelope ? new Set(envelope) : undefined;
    for (const config of shard.configs) {
      if (owner && config !== requestedConfig) {
        continue;
      }
      configs.add(config);
      const files =
        listNodeTestConfigFiles(config) ?? (shard.configs.length === 1 ? envelope : undefined);
      if (!files) {
        incompleteConfigs.add(config);
        continue;
      }
      for (const file of files) {
        if (included && !included.has(file)) {
          continue;
        }
        const owners = configsByFile.get(file) ?? new Set<string>();
        owners.add(config);
        configsByFile.set(file, owners);
      }
    }
  }
  const inventory = {
    configsByFile,
    configs,
    completeConfigs: new Set([...configs].filter((config) => !incompleteConfigs.has(config))),
  };
  canonicalTargetInventories.set(cacheKey, inventory);
  return inventory;
}

export function isCanonicalNodeTestConfig(config: string): boolean {
  return resolveCanonicalTargetInventory(config).configs.has(config);
}

export function resolveCompleteCanonicalNodeTestConfig(
  target: string,
  plans: ReturnType<typeof buildVitestRunPlans>,
): string | undefined {
  const plan = plans[0];
  if (!plan || plans.length !== 1 || plan.watchMode) {
    return undefined;
  }
  const targets = plan.includePatterns ?? plan.forwardedArgs;
  if (
    targets.length !== 1 ||
    targets[0] !== target ||
    (plan.forwardedArgs.length > 0 &&
      (plan.forwardedArgs.length !== 1 || plan.forwardedArgs[0] !== target))
  ) {
    return undefined;
  }
  const config = resolveCanonicalNodeTestConfig(target, plan.config);
  if (!config) {
    return undefined;
  }
  const inventory = resolveCanonicalTargetInventory(config);
  return inventory.completeConfigs.has(config) &&
    inventory.configsByFile.get(target)?.has(config) === true
    ? config
    : undefined;
}

export function resolveCanonicalNodeTestConfig(
  target: string,
  config: string,
): string | null | undefined {
  let inventory = resolveCanonicalTargetInventory(config);
  let owners = inventory.configsByFile.get(target);
  if (
    owners?.has(config) ||
    (inventory.configs.has(config) && !inventory.completeConfigs.has(config))
  ) {
    return config;
  }
  inventory = resolveCanonicalTargetInventory();
  owners = inventory.configsByFile.get(target);
  if (
    owners?.has(config) ||
    (inventory.configs.has(config) && !inventory.completeConfigs.has(config))
  ) {
    return config;
  }
  if (owners?.size === 1) {
    return owners.values().next().value;
  }
  if (
    EXCLUDED_PROJECT_CONFIGS.has(config) ||
    canonicalNodeTestOwners.some(
      (owner) => EXCLUDED_FULL_SUITE_SHARDS.has(owner.config) && owner.projects.includes(config),
    )
  ) {
    return null;
  }
  if (!owners && inventory.configs.has(config)) {
    return inventory.completeConfigs.has(config) ? null : config;
  }
  return undefined;
}

function resolveSplitNodeShards(
  name: string,
  requestedConfig?: string,
): NodeTestSplitShard[] | undefined {
  return SPLIT_NODE_SHARDS.get(name)?.flatMap((source) => {
    if (requestedConfig && !source.configs.includes(requestedConfig)) {
      return [];
    }
    if (!("shards" in source)) {
      return [source];
    }
    if (typeof source.shards === "function") {
      source.shards = source.shards();
    }
    return source.shards;
  });
}

export function nodeTestConfigRequiresCanonicalMetadata(config: string): boolean {
  const owners = canonicalNodeTestOwners.filter((owner) => owner.projects.includes(config));
  if (owners.length === 0) {
    return false;
  }
  const toolingOwner = owners.some((owner) => owner.name === "core-tooling");
  if (config === TOOLING_CONFIG) {
    return toolingOwner;
  }
  if (
    !toolingOwner &&
    !isExclusiveCiTestConfig(config) &&
    !(
      GATEWAY_CORE_NODE_TEST_CONFIGS.includes(config) &&
      GATEWAY_CORE_NODE_TEST_CONFIGS.some(isExclusiveCiTestConfig)
    ) &&
    ![TUI_PTY_NODE_TEST_SHARD, AGENTS_EMBEDDED_NODE_TEST_SHARD].some((shard) =>
      shard.configs.includes(config),
    )
  ) {
    return false;
  }
  const cached = canonicalMetadataRequirements.get(config);
  if (cached !== undefined) {
    return cached;
  }
  const required = owners.some((owner) =>
    createNodeTestShardsForOwners([owner], {
      requestedConfig: config,
      includeReleaseOnlyPluginShards: false,
    }).some(
      (shard) =>
        shard.env ||
        shard.shardName.startsWith("core-tooling") ||
        shard.configs.some(isExclusiveCiTestConfig),
    ),
  );
  canonicalMetadataRequirements.set(config, required);
  return required;
}

function formatNodeTestShardCheckName(shardName: string): string {
  const normalizedShardName = shardName.startsWith("core-unit-")
    ? `core-${shardName.slice("core-unit-".length)}`
    : shardName;
  return `checks-node-${normalizedShardName}`;
}

export function createNodeTestShards(options: NodeTestPlanOptions = {}): NodeTestShard[] {
  return createNodeTestShardsForOwners(fullSuiteVitestShards, options);
}

function createNodeTestShardsForOwners(
  owners: readonly (typeof fullSuiteVitestShards)[number][],
  options: NodeTestPlanOptions,
  toolingOnly = false,
  preparedChangedTestPlans?: ReturnType<typeof buildVitestRunPlans>,
): NodeTestShard[] {
  const includeReleaseOnlyPluginShards = options.includeReleaseOnlyPluginShards ?? true;
  const includeProofTests =
    options.includeProofTests ??
    (options.compactMode ?? (options.compact ? "pull-request" : undefined)) !== "pull-request";
  const includeTooling = includesReleaseOnlyTooling(options);
  const keepPrExemptRuntimeFile = (file: string) =>
    options.includePrExemptRuntimeTests !== undefined &&
    isPrExemptRuntimeTestFile(file) &&
    isRuntimeTestFileIncluded(file, options);
  let changedTestPlans = preparedChangedTestPlans;

  return owners.flatMap((shard) => {
    if (
      EXCLUDED_FULL_SUITE_SHARDS.has(shard.config) ||
      (toolingOnly &&
        shard.name !== "core-tooling" &&
        shard.name !== "core-runtime" &&
        !DIST_DEPENDENT_NODE_SHARD_NAMES.has(shard.name))
    ) {
      return [];
    }

    const configs = shard.projects.filter((config) => !EXCLUDED_PROJECT_CONFIGS.has(config));
    if (configs.length === 0) {
      return [];
    }

    const splitShards =
      toolingOnly && shard.name === "core-runtime"
        ? [TUI_PTY_NODE_TEST_SHARD]
        : resolveSplitNodeShards(shard.name, options.requestedConfig);
    if (splitShards) {
      return splitShards.flatMap((splitShard) => {
        const splitConfigs = splitShard.includeExternalConfigs
          ? splitShard.configs
          : splitShard.configs.filter((config) => configs.includes(config));
        if (
          splitConfigs.length === 0 ||
          (options.requestedConfig && !splitConfigs.includes(options.requestedConfig))
        ) {
          return [];
        }

        let includePatterns =
          splitShard.includePatterns ??
          (!includeTooling ? listToolingGroupFiles(splitConfigs) : undefined);
        let timingKey: string | undefined;
        if (!includeProofTests) {
          const files = includePatterns ?? listWholeConfigSplitFiles(splitShard.shardName);
          if (files?.some(isCiProofTestFile)) {
            includePatterns = files.filter((file) => !isCiProofTestFile(file));
            if (includePatterns.length === 0) {
              return [];
            }
          }
        }
        if (
          options.includeReleaseOnlyRuntimeTests === false ||
          options.includePrExemptRuntimeTests === false
        ) {
          const files =
            includePatterns ??
            listWholeConfigFiles(splitShard.shardName) ??
            listToolingGroupFiles(splitConfigs);
          if (
            files?.some(
              (file) => isReleaseOnlyRuntimeTestFile(file) || isPrExemptRuntimeTestFile(file),
            )
          ) {
            const selectedFiles = files.filter((file) => isRuntimeTestFileIncluded(file, options));
            if (selectedFiles.length === 0) {
              return [];
            }
            if (selectedFiles.length < files.length) {
              includePatterns = selectedFiles;
              timingKey = `changed-${splitShard.shardName}`;
            }
          }
        }
        if (includePatterns && !includeTooling) {
          const selectedFiles = includePatterns.filter(
            (file) =>
              (!RELEASE_ONLY_TOOLING_SHARDS.has(shard.name) &&
                !isReleaseOnlyToolingTestFile(file)) ||
              keepPrExemptRuntimeFile(file),
          );
          if (selectedFiles.length < includePatterns.length) {
            timingKey = `changed-${splitShard.shardName}`;
          }
          includePatterns = selectedFiles;
          if (includePatterns.length === 0) {
            return [];
          }
        }
        if (
          RELEASE_ONLY_PLUGIN_SHARDS.has(splitShard.shardName) &&
          !includeReleaseOnlyPluginShards
        ) {
          changedTestPlans ??= (options.changedPaths ?? [])
            .filter(
              (file) =>
                isTestFileTarget(file) &&
                !file.endsWith(".live.test.ts") &&
                statSync(file, { throwIfNoEntry: false })?.isFile(),
            )
            .flatMap((file) => buildVitestRunPlans([file]));
          const files = includePatterns ?? listWholeConfigFiles(splitShard.shardName) ?? [];
          includePatterns = [
            ...new Set([
              ...files.filter(keepPrExemptRuntimeFile),
              ...changedTestPlans
                .filter((plan) => splitConfigs.includes(plan.config))
                .flatMap((plan) => plan.includePatterns ?? []),
            ]),
          ]
            .filter((file) => includeProofTests || !isCiProofTestFile(file))
            .toSorted();
          if (includePatterns.length === 0) {
            return [];
          }
          if (options.includePrExemptRuntimeTests !== undefined) {
            timingKey = `changed-${splitShard.shardName}`;
          }
        }

        const pretestBuildMode = includePatterns
          ? resolveTestFilesBuildMode(includePatterns)
          : resolveVitestPretestBuildMode([{ configs: splitConfigs }]);

        return [
          {
            checkName: formatNodeTestShardCheckName(splitShard.shardName),
            shardName: splitShard.shardName,
            ...(timingKey ? { timing_key: timingKey } : {}),
            configs: splitConfigs,
            ...(splitShard.env ? { env: splitShard.env } : {}),
            ...(includePatterns ? { includePatterns } : {}),
            ...(pretestBuildMode ? { pretestBuildMode } : {}),
            runner: splitShard.runner ?? DEFAULT_NODE_TEST_RUNNER,
            requiresDist: splitShard.requiresDist,
          },
        ];
      });
    }

    if (options.requestedConfig && !configs.includes(options.requestedConfig)) {
      return [];
    }
    const pretestBuildMode = resolveVitestPretestBuildMode([{ configs }]);
    return [
      {
        checkName: formatNodeTestShardCheckName(shard.name),
        shardName: shard.name,
        configs,
        ...(pretestBuildMode ? { pretestBuildMode } : {}),
        runner: DEFAULT_NODE_TEST_RUNNER,
        requiresDist: DIST_DEPENDENT_NODE_SHARD_NAMES.has(shard.name),
      },
    ];
  });
}

export function createVitestCacheWarmGroups(
  profile: "full" | "hybrid-hosted" = "full",
): Pick<NodeTestShardGroup, "configs" | "env" | "includePatterns" | "shard_name">[] {
  const uiGroup = {
    configs: ["ui/vitest.config.ts"],
    env: { OPENCLAW_VITEST_MAX_WORKERS: "1" },
    includePatterns: [
      "ui/src/components/app-sidebar.catalog.test.ts",
      "ui/src/components/app-sidebar.interactions.test.ts",
      "ui/src/components/app-sidebar.people.test.ts",
      "ui/src/components/app-sidebar.sessions.test.ts",
      "ui/src/pages/chat/chat-view.test.ts",
      "ui/src/pages/chat/chat-pane-lifecycle.test.ts",
      "ui/src/pages/usage/metrics.node.test.ts",
    ].map((file) => resolveUiTypeScriptPath(file)),
    shard_name: "cache-warm:ui-package",
  };
  if (profile === "hybrid-hosted") {
    return [
      {
        configs: ["test/vitest/vitest.tooling.config.ts"],
        includePatterns: [
          "test/scripts/ci-workflow-guards.test.ts",
          ...WORKFLOW_PLANNING_TEST_FILES,
          "test/scripts/ci-workflow-evidence.test.ts",
          "test/scripts/ci-run-node-test-shard.test.ts",
        ],
        shard_name: "cache-warm:hosted-tooling",
      },
      ...(
        [
          ["plugin", "src/plugins/contracts/registry.contract.test.ts"],
          ["channel-surface", "src/channels/plugins/contracts/channel-catalog.contract.test.ts"],
          [
            "channel-config",
            "src/channels/plugins/contracts/gateway-auth-artifact.contract.test.ts",
          ],
          [
            "channel-registry",
            "src/channels/plugins/contracts/plugins-core.loader.contract.test.ts",
          ],
          [
            "channel-session",
            "src/channels/plugins/contracts/session-key-artifact.contract.test.ts",
          ],
        ] as const
      ).map(([name, file]) => ({
        configs: [`test/vitest/vitest.contracts-${name}.config.ts`],
        includePatterns: [file],
        shard_name: `cache-warm:hosted-contracts-${name}`,
      })),
      uiGroup,
    ];
  }
  const additionalShardNames = new Set([
    "agentic-agents-embedded",
    "agentic-gateway-methods",
    "auto-reply-reply-commands-3",
  ]);
  const allShards = createNodeTestShards();
  const coreShards = allShards.filter((candidate) =>
    candidate.shardName.startsWith("core-unit-fast"),
  );
  if (coreShards.length === 0) {
    throw new Error("core-unit-fast cache seed shards are missing");
  }
  const additionalShards = allShards.filter((candidate) =>
    additionalShardNames.has(candidate.shardName),
  );
  const foundAdditionalShardNames = new Set(additionalShards.map((shard) => shard.shardName));
  const missingShardNames = [...additionalShardNames].filter(
    (name) => !foundAdditionalShardNames.has(name),
  );
  if (missingShardNames.length > 0) {
    throw new Error(`cache seed shards are missing: ${missingShardNames.join(", ")}`);
  }
  return [
    ...[...coreShards, ...additionalShards].flatMap((shard) =>
      shard.configs.flatMap((config) => {
        const group = {
          configs: [config],
          ...(shard.env ? { env: shard.env } : {}),
          ...(shard.includePatterns ? { includePatterns: shard.includePatterns } : {}),
          shard_name: `cache-warm:${shard.shardName}:${config}`,
        };
        if (config !== "test/vitest/vitest.gateway-methods.config.ts") {
          return [group];
        }
        const files = listNodeTestConfigFiles(config);
        if (!files?.length) {
          throw new Error("Gateway methods cache seed files are missing");
        }
        const batches = [];
        const maxFiles = 32;
        for (let offset = 0; offset < files.length; offset += maxFiles) {
          batches.push({
            ...group,
            includePatterns: files.slice(offset, offset + maxFiles),
            shard_name: `${group.shard_name}:part-${batches.length + 1}`,
          });
        }
        return batches;
      }),
    ),
    uiGroup,
  ];
}

function resolveCiNodeTestRunner(shard: NodeTestShard, compactProfile?: string): string {
  const ownerRunner = COMPACT_NODE_TEST_OWNER_RUNNERS.get(compactProfile ?? "")?.get(
    shard.shardName,
  );
  if (ownerRunner) {
    return ownerRunner;
  }
  if (
    (compactProfile === "blacksmith" &&
      shard.includePatterns?.includes("src/cli/update-dry-run-state.process.test.ts")) ||
    (compactProfile === "hybrid" &&
      (shard.includePatterns?.includes("src/cli/gateway-backed-exit.process.test.ts") ||
        shard.includePatterns?.includes("src/cli/gateway-backed-exit-health.process.test.ts")))
  ) {
    return DEFAULT_NODE_TEST_RUNNER;
  }
  if (shard.runner !== DEFAULT_NODE_TEST_RUNNER) {
    return shard.runner;
  }
  return KEEP_LARGE_NODE_TEST_RUNNER.has(shard.shardName) ||
    shard.includePatterns?.includes(TOOLING_UNIFIED_DECLARATIONS_TEST_FILE)
    ? DEFAULT_NODE_TEST_RUNNER
    : BUNDLED_NODE_TEST_RUNNER;
}

function resolveCiNodeTestRunnerClass(runner: string) {
  const name =
    runner === EXTRA_LARGE_NODE_TEST_RUNNER
      ? "large32"
      : runner.includes("-8vcpu-")
        ? "large"
        : "small";
  return {
    name,
    secondsCap:
      name === "small" ? COMPACT_SMALL_NODE_TEST_JOB_SECONDS : COMPACT_LARGE_NODE_TEST_JOB_SECONDS,
  };
}

function bundleNameForConfigs(configs: string[]): string {
  const config = configs[0] ?? "node";
  return config
    .replace(/^test\/vitest\/vitest\./u, "")
    .replace(/\.config\.ts$/u, "")
    .replace(/[^a-z0-9-]+/giu, "-");
}

function compareFullNodeTestAdmissionOrder(a: NodeTestShard, b: NodeTestShard): number {
  const fallbackPriority = FULL_NODE_TEST_ADMISSION_PRIORITY.size;
  return (
    (FULL_NODE_TEST_ADMISSION_PRIORITY.get(a.shardName) ?? fallbackPriority) -
      (FULL_NODE_TEST_ADMISSION_PRIORITY.get(b.shardName) ?? fallbackPriority) ||
    a.checkName.localeCompare(b.checkName)
  );
}

function createStripedBatches<T>(
  values: T[],
  batchCount: number,
  weightForValue: (value: T) => number,
  weightForBatch?: (values: T[]) => number,
  maxBatchEntries = Number.POSITIVE_INFINITY,
): T[][] {
  if (batchCount < 1) {
    throw new Error("striped batch count must be positive");
  }
  const entries = values.map((value, index) => ({
    index,
    value,
    weight: weightForValue(value),
  }));
  entries.sort((a, b) => b.weight - a.weight || a.index - b.index);
  const batches: Array<{
    totalWeight: number;
    entries: typeof entries;
  }> = Array.from({ length: batchCount }, () => ({ totalWeight: 0, entries: [] }));
  for (const entry of entries) {
    let target: (typeof batches)[number] | undefined;
    let targetWeight = 0;
    for (const batch of batches) {
      if (batch.entries.length >= maxBatchEntries) {
        continue;
      }
      const weight = weightForBatch
        ? weightForBatch([...batch.entries.map(({ value }) => value), entry.value])
        : batch.totalWeight + entry.weight;
      if (!target || weight < targetWeight) {
        target = batch;
        targetWeight = weight;
      }
    }
    if (!target) {
      throw new Error("striped batch capacity exhausted");
    }
    target.totalWeight = targetWeight;
    target.entries.push(entry);
  }
  return batches.map((batch) =>
    batch.entries.toSorted((a, b) => a.index - b.index).map((entry) => entry.value),
  );
}

function listCompactToolingTestFiles(): string[] {
  const unitFastFiles = getUnitFastTestFilesForIncludePatterns([
    "test/**/*.test.ts",
    "src/scripts/**/*.test.ts",
  ]);
  const excludedFiles = new Set([
    ...boundaryTestFiles,
    ...gatewayPluginTestFiles,
    ...gatewayDatabaseWorkerTestFiles,
    ...unitFastFiles,
    TOOLING_DOCKER_TEST_FILE,
    ...toolingIsolatedTestFiles,
    ...databaseWorkerCoreTestFiles,
  ]);
  return [...listTrackedTestFiles("test"), ...listTrackedTestFiles("src/scripts")].filter(
    (file) =>
      !file.startsWith("test/fixtures/") &&
      !file.endsWith(".e2e.test.ts") &&
      !file.endsWith(".live.test.ts") &&
      !excludedFiles.has(file),
  );
}

function applyNativeSoloTimings(
  jobs: CompactNodeTestShard[],
  runnerBackend: string | undefined,
): CompactNodeTestShard[] {
  if (runnerBackend !== undefined && !["blacksmith", "hybrid", "runson"].includes(runnerBackend)) {
    return jobs;
  }
  const timings = readCompactGroupTimings("blacksmith");
  return jobs.map((job) => {
    if (
      job.runner !== NATIVE_SOLO_TIMING_PROFILE.runner ||
      job.planConcurrency !== 1 ||
      job.groups.length !== 1 ||
      job.requiresDist ||
      job.pretestBuildMode !== undefined ||
      Object.entries(job.env ?? {}).some(
        ([key, value]) =>
          key !== "OPENCLAW_VITEST_MAX_WORKERS" ||
          value !== String(NATIVE_SOLO_TIMING_PROFILE.maxWorkers),
      )
    ) {
      return job;
    }
    const key = createNativeSoloTimingKey(job.groups[0]!);
    const seconds = key === undefined ? undefined : timings[key];
    return seconds === undefined
      ? job
      : { ...job, predictedSeconds: seconds, predictedTestSeconds: seconds };
  });
}

export function createNodeTestShardBundles(
  options: NodeTestPlanOptions & { compactMode: CompactNodeTestPlanMode },
): CompactNodeTestShard[];
/** @deprecated Use compactMode so push and pull-request coverage stay explicit. */
export function createNodeTestShardBundles(
  options: NodeTestPlanOptions & { compact: true },
): CompactNodeTestShard[];
export function createNodeTestShardBundles(options?: NodeTestPlanOptions): NodeTestShard[];
export function createNodeTestShardBundles(
  options: NodeTestPlanOptions = {},
): Array<NodeTestShard | CompactNodeTestShard> {
  return createNodeTestShardBundlesImpl(options);
}

function createNodeTestShardBundlesImpl(
  options: NodeTestPlanOptions,
  projectSelectedOwners = false,
  preparedSource?: NodeTestShard[],
): Array<NodeTestShard | CompactNodeTestShard> {
  if (options.runnerBackend === "boat") {
    const jobs = createNodeTestShardBundlesImpl(
      { ...options, runnerBackend: "hybrid" },
      projectSelectedOwners,
    );
    const compact = options.compactMode !== undefined || options.compact === true;
    return routeBoatNodeTestJobs<NodeTestShard | CompactNodeTestShard>(
      jobs,
      compact && !projectSelectedOwners
        ? Math.min(
            COMPACT_NODE_TEST_JOB_CAP,
            (options.compactNodeJobCap ?? COMPACT_NODE_TEST_JOB_CAP) +
              jobs.filter((job) => job.requiresDist).length,
          )
        : undefined,
    );
  }
  const compactMode =
    options.compactMode ?? (options.compact === true ? "pull-request" : undefined);
  if (compactMode !== undefined) {
    return applyNativeSoloTimings(
      createCompactNodeTestShardBundles(
        preparedSource ??
          createNodeTestShards({ ...options, includeReleaseOnlyToolingShards: true }),
        { ...options, compactMode, projectSelectedOwners },
        compactMode,
      ),
      options.runnerBackend,
    );
  }

  const shards = preparedSource ?? createNodeTestShards(options);
  const unbundled: NodeTestShard[] = [];
  const groups = new Map<
    string,
    Pick<NodeTestShard, "configs" | "pretestBuildMode" | "requiresDist" | "runner"> & {
      shards: NodeTestShard[];
    }
  >();

  for (const shard of shards) {
    const runner = resolveCiNodeTestRunner(shard);
    if (shard.shardName === "agentic-gateway-server-isolated") {
      const files = shard.includePatterns ?? [
        ...gatewayServerIsolatedTestFiles,
        ...gatewayDatabaseWorkerTestFiles,
      ];
      const stripes = createStripedBatches(
        files,
        Math.ceil(files.length / MAX_BUNDLED_NODE_TEST_PATTERNS),
        stripeFileWeight,
      ).flatMap((stripe) =>
        Array.from(
          { length: Math.ceil(stripe.length / MAX_BUNDLED_NODE_TEST_PATTERNS) },
          (_, index) =>
            stripe.slice(
              index * MAX_BUNDLED_NODE_TEST_PATTERNS,
              (index + 1) * MAX_BUNDLED_NODE_TEST_PATTERNS,
            ),
        ),
      );
      const timingKeys = shard.timing_key
        ? createCompactSplitTimingGeneration({
            configs: shard.configs,
            env: shard.env,
            parentShardName: shard.timing_key,
            stripes,
          }).timingKeys
        : undefined;
      for (const [index, includePatterns] of stripes.entries()) {
        const shardName = `${shard.shardName}-${index + 1}`;
        unbundled.push({
          ...shard,
          checkName: formatNodeTestShardCheckName(shardName),
          shardName,
          ...(timingKeys ? { timing_key: timingKeys[index]! } : {}),
          includePatterns,
          runner,
        });
      }
      continue;
    }
    const [config] = shard.configs;
    if (
      shard.requiresDist ||
      shard.configs.length !== 1 ||
      config === undefined ||
      !BUNDLEABLE_NODE_TEST_CONFIGS.has(config) ||
      !Array.isArray(shard.includePatterns) ||
      shard.includePatterns.length === 0
    ) {
      unbundled.push({ ...shard, runner });
      continue;
    }

    const key = JSON.stringify([shard.configs, shard.pretestBuildMode, shard.requiresDist, runner]);
    const group = groups.get(key) ?? {
      configs: shard.configs,
      ...(shard.pretestBuildMode ? { pretestBuildMode: shard.pretestBuildMode } : {}),
      requiresDist: shard.requiresDist,
      runner,
      shards: [],
    };
    group.shards.push(shard);
    groups.set(key, group);
  }

  const bundled: NodeTestShard[] = [];
  for (const group of groups.values()) {
    const bins: Array<{ includePatterns: string[] }> = [];
    const sortedShards = group.shards.toSorted(
      (a, b) =>
        (b.includePatterns?.length ?? 0) - (a.includePatterns?.length ?? 0) ||
        a.shardName.localeCompare(b.shardName),
    );
    for (const shard of sortedShards) {
      const patterns = shard.includePatterns ?? [];
      for (let offset = 0; offset < patterns.length; offset += MAX_BUNDLED_NODE_TEST_PATTERNS) {
        const chunk = patterns.slice(offset, offset + MAX_BUNDLED_NODE_TEST_PATTERNS);
        const bin = bins.find(
          (candidate) =>
            candidate.includePatterns.length + chunk.length <= MAX_BUNDLED_NODE_TEST_PATTERNS,
        );
        if (bin) {
          bin.includePatterns.push(...chunk);
        } else {
          bins.push({ includePatterns: [...chunk] });
        }
      }
    }

    const { name: runnerClass } = resolveCiNodeTestRunnerClass(group.runner);
    const buildModeSuffix = group.pretestBuildMode ? `-${group.pretestBuildMode}` : "";
    const bundleName = `${bundleNameForConfigs(group.configs)}-${runnerClass}${buildModeSuffix}`;
    for (const [index, bin] of bins.entries()) {
      const shardName = `bundle-${bundleName}-${index + 1}`;
      bundled.push({
        checkName: formatNodeTestShardCheckName(shardName),
        shardName,
        ...(group.shards.some((shard) => shard.timing_key)
          ? {
              timing_key: createCompactSplitTimingGeneration({
                configs: group.configs,
                parentShardName: `changed-${shardName}`,
                stripes: [bin.includePatterns],
              }).timingKeys[0]!,
            }
          : {}),
        configs: group.configs,
        includePatterns: bin.includePatterns.toSorted((a, b) => a.localeCompare(b)),
        ...(group.pretestBuildMode ? { pretestBuildMode: group.pretestBuildMode } : {}),
        runner: group.runner,
        requiresDist: group.requiresDist,
      });
    }
  }

  const full = [...unbundled, ...bundled];
  return (
    options.runnerBackend === "github"
      ? packHostedReleaseShards(full.flatMap(splitHostedReleaseShard))
      : full
  ).toSorted(compareFullNodeTestAdmissionOrder);
}

export function createNodeTestVolumeBaseline(options: NodeTestPlanOptions) {
  type Jobs = ReturnType<typeof createNodeTestShardBundlesImpl>;
  const projections = new Map<string, Jobs>();
  let complete: { jobs: Jobs } | { error: unknown } | undefined;
  return (requestedConfig: string): Jobs => {
    const cached = projections.get(requestedConfig);
    if (cached) {
      return cached;
    }
    const scopedOptions = { ...options, requestedConfig };
    const compactMode = options.compactMode ?? (options.compact ? "pull-request" : undefined);
    if (
      compactMode &&
      (options.runnerBackend === undefined ||
        options.runnerBackend === "blacksmith" ||
        options.runnerBackend === "hybrid")
    ) {
      const source = createNodeTestShards({
        ...scopedOptions,
        includeReleaseOnlyToolingShards: true,
      });
      if (source.every((shard) => !shard.pretestBuildMode)) {
        const scoped = createNodeTestShardBundlesImpl(scopedOptions, true, source);
        if (
          scoped.every(
            (job) => !job.pretestBuildMode && job.groups?.every((group) => !group.pretestBuildMode),
          ) &&
          (options.runnerBackend !== "hybrid" ||
            scoped.every((job) =>
              job.groups?.every(
                (group) =>
                  !group.requiresDist &&
                  !isExclusiveCompactGroup(group) &&
                  [
                    DEFAULT_NODE_TEST_RUNNER,
                    BUNDLED_NODE_TEST_RUNNER,
                    EXTRA_LARGE_NODE_TEST_RUNNER,
                  ].includes(group.runner),
              ),
            ))
        ) {
          projections.set(requestedConfig, scoped);
          return scoped;
        }
      }
    }
    if (!complete) {
      try {
        complete = {
          jobs: createNodeTestShardBundlesImpl({ ...options, requestedConfig: undefined }, true),
        };
      } catch (error) {
        complete = { error };
      }
    }
    if ("error" in complete) {
      throw complete.error;
    }
    const projected = complete.jobs.flatMap((job): Jobs => {
      if (!job.groups) {
        return "configs" in job && job.configs.includes(requestedConfig) ? [job] : [];
      }
      const groups = job.groups.filter((group) => group.configs.includes(requestedConfig));
      return groups.length ? [{ ...job, groups }] : [];
    });
    projections.set(requestedConfig, projected);
    return projected;
  };
}

const HOSTED_RELEASE_JOB_SECONDS = 720;

function balanceColdHostedReleaseShards(shards: NodeTestShard[]): NodeTestShard[] {
  const cold = shards.filter(
    (shard) =>
      shard.shardName.startsWith("bundle-") &&
      shard.predictedSeconds === undefined &&
      !shard.requiresDist &&
      !shard.groups &&
      isRuntimePlacementIncludePatterns(shard.includePatterns),
  );
  const compatible = groupBy(cold, (shard) => {
    const {
      checkName: _checkName,
      shardName: _shardName,
      timing_key: _timingKey,
      includePatterns: _includePatterns,
      ...execution
    } = shard;
    return JSON.stringify(execution);
  });
  const replacements = new Map<NodeTestShard, NodeTestShard[]>();
  for (const group of compatible.values()) {
    if (group.length < 2) {
      continue;
    }
    const slots = group.toSorted(compareFullNodeTestAdmissionOrder);
    const files = slots.flatMap((shard) => shard.includePatterns!);
    if (new Set(files).size !== files.length) {
      continue;
    }
    const stripes = createStripedBatches(
      files,
      slots.length,
      stripeFileWeight,
      undefined,
      MAX_BUNDLED_NODE_TEST_PATTERNS,
    );
    const weight = (entries: readonly string[]) =>
      entries.reduce((sum, file) => sum + stripeFileWeight(file), 0);
    if (
      Math.max(...stripes.map(weight)) >=
      Math.max(...slots.map((shard) => weight(shard.includePatterns!)))
    ) {
      continue;
    }
    for (const [index, includePatterns] of stripes.entries()) {
      const slot = slots[index]!;
      const sorted = includePatterns.toSorted((a, b) => a.localeCompare(b));
      if (JSON.stringify(sorted) === JSON.stringify(slot.includePatterns)) {
        continue;
      }
      replacements.set(slot, splitHostedReleaseShard({ ...slot, includePatterns: sorted }));
    }
  }
  return shards.flatMap((shard) => replacements.get(shard) ?? [shard]);
}

function packHostedReleaseShards(candidates: NodeTestShard[]): NodeTestShard[] {
  const shards = balanceColdHostedReleaseShards(candidates);
  const unmeasured = shards.filter(
    (shard) => shard.requiresDist || !shard.predictedSeconds || shard.groups,
  );
  const measured = shards
    .filter((shard) => !unmeasured.includes(shard))
    .toSorted(
      (a, b) => b.predictedSeconds! - a.predictedSeconds! || a.shardName.localeCompare(b.shardName),
    );
  const seconds = (bin: readonly NodeTestShard[]) =>
    bin.reduce((sum, shard) => sum + shard.predictedSeconds!, 0);
  const bins = packNodeTestGroups(measured, (bin, shard) => {
    const first = bin[0];
    return (
      first.runner === shard.runner &&
      first.pretestBuildMode === shard.pretestBuildMode &&
      first.timeoutMinutes === shard.timeoutMinutes &&
      JSON.stringify(first.env) === JSON.stringify(shard.env) &&
      bin.length < COMPACT_NODE_TEST_JOB_GROUPS &&
      seconds([...bin, shard]) <= HOSTED_RELEASE_JOB_SECONDS
    );
  });
  return [
    ...unmeasured,
    ...bins.map((bin, index): NodeTestShard => {
      if (bin.length === 1) {
        return bin[0];
      }
      const first = bin[0];
      const shardName = `release-packed-${index + 1}`;
      return {
        checkName: formatNodeTestShardCheckName(shardName),
        shardName,
        configs: [...new Set(bin.flatMap((shard) => shard.configs))],
        groups: bin.map((shard) => ({
          shard_name: shard.shardName,
          timing_key: shard.timing_key,
          configs: shard.configs,
          includePatterns: shard.includePatterns,
          env: {
            ...shard.env,
            OPENCLAW_VITEST_MAX_WORKERS: String(
              Math.min(2, Number(shard.env?.OPENCLAW_VITEST_MAX_WORKERS ?? 2)),
            ),
          },
          pretestBuildMode: shard.pretestBuildMode,
          runner: shard.runner,
          requiresDist: shard.requiresDist,
        })),
        env: first.env,
        pretestBuildMode: first.pretestBuildMode,
        runner: first.runner,
        requiresDist: first.requiresDist,
        timeoutMinutes: first.timeoutMinutes,
        planConcurrency: 1,
        predictedSeconds: seconds(bin),
      };
    }),
  ];
}

const RELEASE_TIMING_CONTINUITY_SHARDS = new Set([
  "agentic-agents-support",
  "agentic-cli-process",
  "agentic-control-plane-agent-chat",
  "agentic-gateway-methods",
  "core-runtime-config",
]);

const LONG_UNFITTED_RELEASE_SHARDS = new Set([
  "agentic-agents-support",
  "agentic-cli-process",
  "agentic-control-plane-agent-chat",
  "core-runtime-config",
]);

function splitHostedReleaseShard(shard: NodeTestShard): NodeTestShard[] {
  const budget = HOSTED_RELEASE_JOB_SECONDS;
  const parentShardName = `release-full-${shard.shardName}`;
  const timings = readCompactGroupTimings("github");
  const files = canSplitWholeConfigGroup(shard.shardName)
    ? (shard.includePatterns ?? listWholeConfigSplitFiles(shard.shardName))
    : undefined;
  if (!isRuntimePlacementIncludePatterns(files)) {
    const seconds = timings[parentShardName];
    if (seconds !== undefined && seconds > budget) {
      throw new Error(
        `Release shard ${shard.shardName} cannot fit the hosted budget; split its test owner before release`,
      );
    }
    return [
      {
        ...shard,
        timing_key: parentShardName,
        ...(seconds === undefined ? {} : { predictedSeconds: seconds }),
      },
    ];
  }
  const generation = (stripes: string[][]) =>
    createCompactSplitTimingGeneration({
      configs: shard.configs,
      env: shard.env,
      parentShardName,
      stripes,
    });
  const original = generation([files]);
  const currentGenerationSeconds = readCompleteSplitGenerationSeconds(
    timings,
    original.selectorKey,
  );
  const retainHistoricalTimings =
    RELEASE_TIMING_CONTINUITY_SHARDS.has(shard.shardName) &&
    timings[parentShardName] === undefined &&
    currentGenerationSeconds === undefined;
  const singletonKeys = generation(files.map((file) => [file])).timingKeys;
  const currentSingletons = new Set(
    singletonKeys.map((key) => key.match(/#include-1-[a-f0-9]{12}$/u)![0]),
  );
  const singletonCosts = new Map<string, number>();
  for (const [key, cost] of Object.entries(timings)) {
    const singleton = key.match(/#include-1-[a-f0-9]{12}$/u)?.[0];
    if (
      singleton &&
      currentSingletons.has(singleton) &&
      (key.startsWith(`${original.selectorKey}#generation-`) ||
        (retainHistoricalTimings &&
          parseCompactSplitTimingKey(key)?.parentShardName === parentShardName))
    ) {
      singletonCosts.set(singleton, Math.max(singletonCosts.get(singleton) ?? 0, cost));
    }
  }
  if ([...singletonCosts.values()].some((cost) => cost > budget)) {
    throw new Error(
      `Release shard ${shard.shardName} contains an indivisible test above the hosted budget; split that test before release`,
    );
  }
  let seconds = Math.max(
    timings[parentShardName] ?? 0,
    timings[original.timingKeys[0]!] ?? 0,
    currentGenerationSeconds ?? 0,
  );
  if (retainHistoricalTimings) {
    const selectors = new Set(
      Object.keys(timings).flatMap((key) => {
        const parsed = parseCompactSplitTimingKey(key);
        return parsed?.parentShardName === parentShardName ? [parsed.selectorKey] : [];
      }),
    );
    seconds = Math.max(
      0,
      ...Array.from(
        selectors,
        (selector) => readCompleteSplitGenerationSeconds(timings, selector) ?? 0,
      ),
    );
  }
  if (seconds <= budget) {
    return [
      {
        ...shard,
        timing_key: original.timingKeys[0]!,
        ...(seconds === 0 ? {} : { predictedSeconds: seconds }),
        ...(LONG_UNFITTED_RELEASE_SHARDS.has(shard.shardName) && seconds === 0
          ? { timeoutMinutes: Math.max(shard.timeoutMinutes ?? 60, 90) }
          : {}),
      },
    ];
  }
  const weight = (entries: readonly string[]) =>
    entries.reduce((sum, file) => sum + stripeFileWeight(file), 0);
  const totalWeight = weight(files);
  const knownFileCosts = new Map<string, number>();
  for (const [index, file] of files.entries()) {
    const singleton = singletonKeys[index]!.match(/#include-1-[a-f0-9]{12}$/u)![0];
    const cost = singletonCosts.get(singleton);
    if (cost !== undefined) {
      knownFileCosts.set(file, cost);
    }
  }
  const knownSeconds = [...knownFileCosts.values()].reduce((sum, cost) => sum + cost, 0);
  const unknownWeight = weight(files.filter((file) => !knownFileCosts.has(file)));
  const residualSeconds = Math.max(0, seconds - knownSeconds);
  const unknownSecondsPerWeight =
    unknownWeight > 0 ? Math.max(seconds / totalWeight, residualSeconds / unknownWeight) : 0;
  const knownResidualPerWeight = unknownWeight === 0 ? residualSeconds / totalWeight : 0;
  const projectedSeconds = (stripe: readonly string[]) =>
    stripe.reduce(
      (sum, file) =>
        sum +
        (knownFileCosts.get(file) ?? stripeFileWeight(file) * unknownSecondsPerWeight) +
        stripeFileWeight(file) * knownResidualPerWeight,
      0,
    );
  let count = Math.min(
    files.length,
    Math.max(
      2,
      Math.ceil(seconds / budget),
      Math.ceil(files.length / MAX_BUNDLED_NODE_TEST_PATTERNS),
    ),
  );
  for (;;) {
    const stripes = createStripedBatches(files, count, stripeFileWeight);
    const keys = generation(stripes).timingKeys;
    const predicted = stripes.map((stripe, index) =>
      Math.ceil(timings[keys[index]!] ?? projectedSeconds(stripe)),
    );
    if (
      predicted.every((cost) => cost <= budget) &&
      stripes.every((stripe) => stripe.length <= MAX_BUNDLED_NODE_TEST_PATTERNS)
    ) {
      const result: NodeTestShard[] = [];
      for (const [index, includePatterns] of stripes.entries()) {
        const shardName = `${shard.shardName}-hosted-${index + 1}`;
        result.push({
          ...shard,
          shardName,
          checkName: formatNodeTestShardCheckName(shardName),
          timing_key: keys[index]!,
          includePatterns,
          predictedSeconds: predicted[index]!,
        });
      }
      return result;
    }
    if (count === files.length) {
      throw new Error(
        `Release shard ${shard.shardName} contains an indivisible test above the hosted budget; split that test before release`,
      );
    }
    count += 1;
  }
}

type HostedToolingTailDonation = {
  parentShardName: string;
  file: string;
  freedSeconds: number;
};

function selectHostedToolingTailDonation(
  stripes: readonly string[][],
  secondsForFiles: (files: readonly string[]) => number,
  selectedFile?: string,
  selectedToolingFiles?: ReadonlySet<string>,
): { file: string; donorIndex: number; freedSeconds: number } | undefined {
  const tail = stripes.at(-1);
  if (!tail) {
    return undefined;
  }
  let best: { file: string; donorIndex: number; freedSeconds: number } | undefined;
  for (const [donorIndex, donor] of stripes.slice(0, -1).entries()) {
    const donorSeconds = secondsForFiles(donor);
    if (donor.length < 2 || donorSeconds <= COMPACT_EXCLUSIVE_JOB_SECONDS / 2) {
      continue;
    }
    for (const file of donor) {
      const freedSeconds = donorSeconds - secondsForFiles(donor.filter((entry) => entry !== file));
      if (
        (selectedFile !== undefined && file !== selectedFile) ||
        (selectedToolingFiles !== undefined && !selectedToolingFiles.has(file)) ||
        freedSeconds <= 0 ||
        secondsForFiles([...tail, file]) > COMPACT_EXCLUSIVE_JOB_SECONDS / 2
      ) {
        continue;
      }
      if (
        !best ||
        freedSeconds > best.freedSeconds ||
        (freedSeconds === best.freedSeconds && file.localeCompare(best.file) < 0)
      ) {
        best = { file, donorIndex, freedSeconds };
      }
    }
  }
  return best;
}

function hasStorageModuleWork(group: Pick<NodeTestShardGroup, "configs">): boolean {
  return group.configs.length === 1 && group.configs[0] === "test/vitest/vitest.infra.config.ts";
}

export function storageModuleWorkFloor(
  group: Pick<NodeTestShardGroup, "configs" | "includePatterns">,
  runnerBackend: string | undefined,
): number {
  if (runnerBackend === "github" || !hasStorageModuleWork(group)) {
    return 0;
  }
  const measured = (group.includePatterns ?? []).flatMap((file) => {
    const seconds = STORAGE_MODULE_WORK_SECONDS.get(file);
    return seconds === undefined ? [] : [seconds];
  });
  if (measured.length === 0) {
    return 0;
  }
  return (
    STORAGE_WRAPPER_SECONDS +
    Math.max(...measured, measured.reduce((sum, seconds) => sum + seconds, 0) / 2)
  );
}

type CompactGroupSplitOptions = {
  stripeTimingCache: CompactStripeTimingCache;
  observedSeconds?: number;
  observedRetrySeconds?: number;
  runtimePartition?: ReturnType<typeof partitionRuntimeTestFiles>;
  splitHostedToolingTails?: boolean;
  hostedToolingTailBudgets?: ReadonlyMap<string, number>;
  hostedToolingTailDonation?: HostedToolingTailDonation;
  onHostedToolingTailDonation?: (donation: HostedToolingTailDonation) => void;
  selectedToolingFiles?: ReadonlySet<string>;
  hostedMain?: boolean;
  fullInventory?: boolean;
  hostedTimeScale?: number;
};

type CompactGroupPrice = { seconds: number; retrySeconds?: number };
type PlannedCompactGroup = CompactGroupPrice & { group: NodeTestShardGroup };

function splitOversizedCompactGroup(
  group: NodeTestShardGroup,
  runnerBackend: string | undefined,
  {
    stripeTimingCache,
    observedSeconds = 0,
    observedRetrySeconds = 0,
    runtimePartition,
    splitHostedToolingTails = false,
    hostedToolingTailBudgets,
    hostedToolingTailDonation,
    onHostedToolingTailDonation,
    selectedToolingFiles,
    hostedMain = false,
    fullInventory = false,
    hostedTimeScale = 1,
  }: CompactGroupSplitOptions,
): PlannedCompactGroup[] {
  const usesHostedSplits = usesExpandedRunnerProfile(runnerBackend);
  const priceRetry = runnerBackend === "hybrid" && hostedTimeScale > 1;
  const isCliProcess = group.shard_name === "agentic-cli-process";
  const isTooling = isParallelToolingGroup(group);
  const timeScale = usesHostedSplits && !isTooling ? hostedTimeScale : 1;
  const splitTargetSeconds = COMPACT_GITHUB_MAX_PREDICTED_SECONDS * timeScale;
  const childTargetSeconds = COMPACT_SERIAL_NODE_TEST_JOB_SECONDS * timeScale;
  const usesHostedFileBounds = runnerBackend === "github" || priceRetry;
  const hostedFileLimit =
    (hostedMain ||
    (usesHostedFileBounds && (fullInventory || group.shard_name === "agentic-gateway-methods"))
      ? COMPACT_HOSTED_MAIN_MAX_FILES.get(group.shard_name)
      : undefined) ??
    (runnerBackend === "github" && fullInventory
      ? COMPACT_HOSTED_RELEASE_GATEWAY_MAX_FILES.get(group.shard_name)
      : undefined) ??
    (usesHostedFileBounds && group.shard_name === "core-runtime-infra-storage-state"
      ? COMPACT_HOSTED_STORAGE_STATE_MAX_FILES
      : undefined);
  const exceedsHostedFileLimit =
    hostedFileLimit !== undefined && (group.includePatterns?.length ?? 0) > hostedFileLimit;
  const needsExplicitHostedFiles = hostedFileLimit !== undefined && !group.includePatterns;
  const splitHostedUpdate =
    hostedMain &&
    (group.includePatterns?.length ?? 0) > 1 &&
    group.includePatterns!.includes(HOSTED_MAIN_UPDATE_TEST);
  const measuredProfileSeconds = Math.max(
    estimateCompactGroupSeconds(group, runnerBackend),
    observedSeconds,
    storageModuleWorkFloor(group, runnerBackend),
  );
  const measuredHostedSeconds = usesHostedSplits
    ? Math.max(
        estimateCompactGroupSeconds(group, "github"),
        observedRetrySeconds,
        observedSeconds > 0
          ? runnerBackend === "github"
            ? observedSeconds
            : estimateCompactStripeSeconds(group, "github", stripeTimingCache) ||
              observedSeconds * COMPACT_GITHUB_GROUP_SECONDS_SCALE
          : 0,
      )
    : 0;
  const pricedGroup = (
    child: NodeTestShardGroup,
    seconds: number,
    retrySeconds = measuredHostedSeconds,
  ): PlannedCompactGroup => ({
    group: child,
    seconds,
    ...(priceRetry ? { retrySeconds } : {}),
  });
  if (!canSplitWholeConfigGroup(group.shard_name)) {
    return [pricedGroup(group, measuredProfileSeconds)];
  }
  if (group.shard_name === COMMANDS_RUNTIME_GROUP && isParallelCommandsGroup(group)) {
    return [pricedGroup(group, measuredProfileSeconds)];
  }
  const parallelCommands = isParallelCommandsGroup(group);
  const parallelGateway = isParallelGatewayServerGroup(group);
  const parentWorkers = isAutoReplyReplyGroup(group)
    ? compactEffectiveFileWorkers(group, group.includePatterns?.length ?? 1)
    : effectiveAgentsCoreWorkers(group);
  const splitTimingParent = `${compactGroupTimingKey(group)}${parallelGateway ? "-stripes" : ""}`;
  const splitTimingPrefixes = [
    splitTimingParent,
    ...(parallelCommands ? [group.shard_name] : []),
  ].map((key) => `${key}#selector-`);
  const splitParentSeconds = {
    blacksmith: parallelGateway
      ? (readCompactGroupSeconds({ ...group, timing_key: splitTimingParent }, "blacksmith") ?? 0)
      : 0,
    github:
      usesHostedSplits && parallelGateway
        ? (readCompactGroupSeconds({ ...group, timing_key: splitTimingParent }, "github") ?? 0)
        : 0,
  };
  const hasSplitTimingHistory =
    !isTooling &&
    (["blacksmith", "github"] as const).some(
      (profile) =>
        (profile !== "github" || usesHostedSplits) &&
        (splitParentSeconds[profile] > 0 ||
          Object.keys(readCompactGroupTimings(profile)).some((key) =>
            splitTimingPrefixes.some((prefix) => key.startsWith(prefix)),
          )),
    );
  if (
    !isCliProcess &&
    !exceedsHostedFileLimit &&
    !needsExplicitHostedFiles &&
    !splitHostedUpdate &&
    !runtimePartition &&
    !hasSplitTimingHistory &&
    Math.max(measuredProfileSeconds, measuredHostedSeconds) <= splitTargetSeconds
  ) {
    return [pricedGroup(group, measuredProfileSeconds)];
  }
  const includePatterns = group.includePatterns ?? listWholeConfigSplitFiles(group.shard_name);
  const buildModes = new Map(
    includePatterns?.map((file) => [file, resolveTestFilesBuildMode([file])]) ?? [],
  );
  const packTooling = isTooling && (runnerBackend === "github" || runnerBackend === "hybrid");
  const agentsCoreFiles = isParallelAgentsCoreGroup(group)
    ? new Set(agentsCoreWorkFiles(group))
    : undefined;
  const weightForFile = isTooling
    ? toolingFileWeight
    : (file: string) =>
        !agentsCoreFiles || agentsCoreFiles.has(file)
          ? Math.max(
              stripeFileWeight(file),
              hasStorageModuleWork(group) ? (STORAGE_MODULE_WORK_SECONDS.get(file) ?? 0) : 0,
            )
          : 0;
  const totalWeight =
    includePatterns?.reduce((seconds, file) => seconds + weightForFile(file), 0) ?? 0;
  const profileSeconds = Math.max(measuredProfileSeconds, isCliProcess ? totalWeight : 0);
  const splitBuildMode =
    isCliProcess && !runtimePartition
      ? mergeVitestPretestBuildModes([...buildModes.values()])
      : undefined;
  const splitBuildSeconds = splitBuildMode ? VITEST_PRETEST_BUILD_SECONDS[splitBuildMode] : 0;
  const hostedProfileSeconds = Math.max(measuredHostedSeconds, isCliProcess ? totalWeight : 0);
  const splitSeconds = usesHostedSplits
    ? Math.max(
        profileSeconds + splitBuildSeconds,
        hostedProfileSeconds + Math.round(splitBuildSeconds * COMPACT_GITHUB_GROUP_SECONDS_SCALE),
      )
    : profileSeconds + splitBuildSeconds;
  if (!includePatterns || includePatterns.length < 2 || totalWeight === 0) {
    return [
      pricedGroup(
        needsExplicitHostedFiles && includePatterns ? { ...group, includePatterns } : group,
        profileSeconds,
        hostedProfileSeconds,
      ),
    ];
  }

  let tailDonation: HostedToolingTailDonation | undefined;
  const createStripes = (seconds: number) => {
    tailDonation = undefined;
    const files = runtimePartition?.otherFiles ?? includePatterns;
    const batchWeight = (patterns: readonly string[]) => {
      const mode = mergeVitestPretestBuildModes(patterns.map((file) => buildModes.get(file)));
      const weight = patterns.reduce((sum, file) => sum + weightForFile(file), 0);
      return (
        (isTooling
          ? estimateParallelToolingSeconds(group, patterns, packTooling ? "github" : runnerBackend)
          : weight) +
        Math.round(
          (mode ? VITEST_PRETEST_BUILD_SECONDS[mode] : 0) *
            (packTooling ? COMPACT_GITHUB_GROUP_SECONDS_SCALE : 1),
        )
      );
    };
    const weightForValue =
      isCliProcess || isTooling ? (file: string) => batchWeight([file]) : weightForFile;
    let stripes: string[][];
    if (packTooling) {
      const discoveryOrder = (a: string, b: string) => files.indexOf(a) - files.indexOf(b);
      const packFiles = (patterns: string[], secondsCap: number) =>
        packNodeTestGroups(
          patterns.toSorted(
            (a, b) => weightForValue(b) - weightForValue(a) || discoveryOrder(a, b),
          ),
          (bin, file) => {
            const combinedSeconds = batchWeight([...bin, file]);
            return (
              combinedSeconds <= secondsCap ||
              (bin.length === 1 &&
                combinedSeconds <= COMPACT_SERIAL_NODE_TEST_JOB_SECONDS &&
                combinedSeconds <= batchWeight(bin))
            );
          },
        ).map((batch) => batch.toSorted(discoveryOrder));
      const refineTooling =
        splitHostedToolingTails && !hostedToolingTailBudgets && !hostedToolingTailDonation;
      stripes = refineTooling
        ? packFiles(files, COMPACT_EXCLUSIVE_JOB_SECONDS / 2)
        : packFiles(files, COMPACT_EXCLUSIVE_JOB_SECONDS);
      const tail = stripes.at(-1);
      if (
        splitHostedToolingTails &&
        !refineTooling &&
        tail &&
        tail.length > 1 &&
        batchWeight(tail) <= COMPACT_EXCLUSIVE_JOB_SECONDS
      ) {
        const tailBudget =
          runtimePartition === undefined &&
          group.pretestBuildMode === undefined &&
          !group.requiresDist
            ? hostedToolingTailBudgets?.get(group.shard_name)
            : undefined;
        stripes.splice(-1, 1, ...packFiles(tail, tailBudget ?? COMPACT_EXCLUSIVE_JOB_SECONDS / 2));
      }
      const selectedDonation =
        hostedToolingTailDonation?.parentShardName === group.shard_name
          ? hostedToolingTailDonation
          : undefined;
      if (
        (onHostedToolingTailDonation || selectedDonation) &&
        runtimePartition === undefined &&
        group.pretestBuildMode === undefined &&
        !group.requiresDist
      ) {
        const donation = selectHostedToolingTailDonation(
          stripes,
          batchWeight,
          selectedDonation?.file,
          selectedToolingFiles,
        );
        if (donation) {
          if (selectedDonation) {
            stripes[donation.donorIndex] = stripes[donation.donorIndex]!.filter(
              (file) => file !== donation.file,
            );
            stripes[stripes.length - 1] = [...stripes.at(-1)!, donation.file].toSorted(
              discoveryOrder,
            );
          } else {
            tailDonation = {
              parentShardName: group.shard_name,
              file: donation.file,
              freedSeconds: donation.freedSeconds,
            };
          }
        }
      }
    } else {
      const remainingSeconds = isTooling
        ? estimateParallelToolingSeconds(group, files, packTooling ? "github" : runnerBackend)
        : runtimePartition
          ? (seconds * files.reduce((sum, file) => sum + weightForFile(file), 0)) / totalWeight
          : seconds;
      stripes = createStripedBatches(
        files,
        Math.min(
          agentsCoreFiles
            ? Math.max(1, files.filter((file) => agentsCoreFiles.has(file)).length)
            : files.length,
          Math.max(
            1,
            Math.ceil(remainingSeconds / splitTargetSeconds),
            hostedFileLimit ? Math.ceil(files.length / hostedFileLimit) : 1,
          ),
        ),
        weightForValue,
        isCliProcess || isTooling ? batchWeight : undefined,
        hostedFileLimit,
      );
    }
    const partitioned = runtimePartition ? [runtimePartition.runtimeFiles, ...stripes] : stripes;
    const bounded =
      hostedFileLimit === undefined
        ? partitioned
        : partitioned.flatMap((stripeFiles) =>
            Array.from({ length: Math.ceil(stripeFiles.length / hostedFileLimit) }, (_, index) =>
              stripeFiles.slice(index * hostedFileLimit, (index + 1) * hostedFileLimit),
            ),
          );
    return splitHostedUpdate
      ? bounded.flatMap((stripeFiles) =>
          stripeFiles.includes(HOSTED_MAIN_UPDATE_TEST) && stripeFiles.length > 1
            ? [
                [HOSTED_MAIN_UPDATE_TEST],
                stripeFiles.filter((file) => file !== HOSTED_MAIN_UPDATE_TEST),
              ]
            : [stripeFiles],
        )
      : bounded;
  };
  const timingEnv = parallelCommands ? { ...group.env, ...PINNED_COMPACT_GROUP_ENV } : group.env;
  let stripes = createStripes(splitSeconds);
  let timingGeneration = createCompactSplitTimingGeneration({
    configs: group.configs,
    env: timingEnv,
    parentShardName: splitTimingParent,
    stripes,
  });
  const previousWorkerEnv: Record<string, string> | undefined =
    !parallelCommands && usesMeasuredCompactWorkers(group, runnerBackend)
      ? { ...group.env, ...PINNED_COMPACT_GROUP_ENV }
      : undefined;
  if (previousWorkerEnv && MEASURED_GATEWAY_ISOLATED_GROUP_RE.test(group.shard_name)) {
    delete previousWorkerEnv.OPENCLAW_VITEST_MAX_WORKERS;
  }
  const previousWorkerGeneration = previousWorkerEnv
    ? createCompactSplitTimingGeneration({
        configs: group.configs,
        env: previousWorkerEnv,
        parentShardName: splitTimingParent,
        stripes,
      })
    : undefined;
  const previousGatewayWorkerGeneration =
    previousWorkerEnv && MEASURED_GATEWAY_ISOLATED_GROUP_RE.test(group.shard_name)
      ? createCompactSplitTimingGeneration({
          configs: group.configs,
          env: { ...group.env, OPENCLAW_VITEST_MAX_WORKERS: "8" },
          parentShardName: splitTimingParent,
          stripes,
        })
      : undefined;
  const selectors = (
    isTooling
      ? []
      : [
          timingGeneration.selectorKey,
          previousWorkerGeneration?.selectorKey,
          previousGatewayWorkerGeneration?.selectorKey,
        ]
  ).filter((selector): selector is string => selector !== undefined);
  const completeBlacksmithSeconds = Math.max(
    splitParentSeconds.blacksmith,
    ...selectors.map(
      (selector) =>
        readCompleteSplitGenerationSeconds(readCompactGroupTimings("blacksmith"), selector) ?? 0,
    ),
  );
  const completeHostedSeconds = usesHostedSplits
    ? Math.max(
        splitParentSeconds.github,
        ...selectors.map(
          (selector) =>
            readCompleteSplitGenerationSeconds(readCompactGroupTimings("github"), selector) ?? 0,
        ),
      )
    : 0;
  const completeMeasuredSeconds =
    runnerBackend === "github"
      ? completeHostedSeconds
      : runnerBackend === "hybrid"
        ? Math.max(completeBlacksmithSeconds, completeHostedSeconds)
        : completeBlacksmithSeconds;
  const measuredGroup =
    parallelCommands && completeMeasuredSeconds > 0 ? { ...group, env: timingEnv } : group;
  if (
    !runtimePartition &&
    !exceedsHostedFileLimit &&
    !needsExplicitHostedFiles &&
    !splitHostedUpdate &&
    (!parallelGateway || completeMeasuredSeconds === 0) &&
    Math.max(splitSeconds, completeMeasuredSeconds) <= splitTargetSeconds
  ) {
    return [
      pricedGroup(
        measuredGroup,
        Math.max(
          profileSeconds,
          runnerBackend === "github" ? completeHostedSeconds : completeBlacksmithSeconds,
        ),
        Math.max(hostedProfileSeconds, completeHostedSeconds),
      ),
    ];
  }
  if (completeMeasuredSeconds > splitSeconds) {
    stripes = createStripes(completeMeasuredSeconds);
    timingGeneration = createCompactSplitTimingGeneration({
      configs: group.configs,
      env: timingEnv,
      parentShardName: splitTimingParent,
      stripes,
    });
  }
  const completeProfileSeconds =
    runnerBackend === "github" ? completeHostedSeconds : completeBlacksmithSeconds;
  if (tailDonation) {
    onHostedToolingTailDonation?.(tailDonation);
  }
  const legacyCommandTimingKeys = parallelCommands
    ? createCompactSplitTimingGeneration({
        configs: group.configs,
        parentShardName: group.shard_name,
        stripes,
      }).timingKeys
    : [];
  const previousWorkerTimingKeys = previousWorkerGeneration
    ? createCompactSplitTimingGeneration({
        configs: group.configs,
        env: previousWorkerEnv,
        parentShardName: splitTimingParent,
        stripes,
      }).timingKeys
    : [];
  const gatewaySingletonWorkers = parallelGateway ? gatewayServerEffectiveWorkers(group) : 1;
  const parallelWeight = includePatterns.reduce(
    (sum, file) => sum + (gatewayServerSerialTestFiles.includes(file) ? 0 : weightForFile(file)),
    0,
  );
  const mixedPhaseSeconds = (
    patterns: string[],
    backend: string | undefined,
    parentSeconds: number,
    distributedSeconds: number,
  ) => {
    const parentSerialSeconds = gatewayServerSerialSeconds(includePatterns, backend);
    const childSerialSeconds = gatewayServerSerialSeconds(patterns, backend);
    const childParallelWeight = patterns.reduce(
      (sum, file) => sum + (gatewayServerSerialTestFiles.includes(file) ? 0 : weightForFile(file)),
      0,
    );
    if (parallelWeight === 0) {
      return (
        (Math.max(parentSeconds, distributedSeconds) * childSerialSeconds) / parentSerialSeconds
      );
    }
    const fraction = childParallelWeight / parallelWeight;
    const childWorkers = gatewayServerEffectiveWorkers({ ...group, includePatterns: patterns });
    return (
      childSerialSeconds +
      Math.max(
        (Math.max(0, parentSeconds - parentSerialSeconds) * gatewaySingletonWorkers) / childWorkers,
        Math.max(0, distributedSeconds - parentSerialSeconds),
      ) *
        fraction
    );
  };
  const serialChildSeconds = new Map<string, number>();
  const nativeProfile = runnerBackend === "github" ? "github" : "blacksmith";
  if (isParallelAgentsCoreGroup(group)) {
    const { OPENCLAW_VITEST_MAX_WORKERS: _workers, ...env } = group.env ?? {};
    const legacy = createCompactSplitTimingGeneration({
      configs: group.configs,
      env,
      parentShardName: group.shard_name,
      stripes,
    });
    const timingProfiles: Array<"blacksmith" | "github"> = priceRetry
      ? [nativeProfile, "github"]
      : [nativeProfile];
    for (const profile of timingProfiles) {
      for (const [key, seconds] of Object.entries(readCompactGroupTimings(profile))) {
        if (parseCompactSplitTimingKey(key)?.selectorKey !== legacy.selectorKey) {
          continue;
        }
        const membership = `${profile}:${key.slice(key.lastIndexOf("#include-"))}`;
        serialChildSeconds.set(
          membership,
          Math.max(serialChildSeconds.get(membership) ?? 0, seconds),
        );
      }
    }
  }
  return stripes.flatMap((patterns, index) => {
    const timingKey = timingGeneration.timingKeys[index]!;
    const child: NodeTestShardGroup = {
      ...measuredGroup,
      includePatterns: patterns,
      pretestBuildMode: mergeVitestPretestBuildModes(patterns.map((file) => buildModes.get(file))),
      shard_name: `${group.shard_name}-hosted-${index + 1}`,
      timing_key: timingKey,
    };
    if (isTooling) {
      return [
        pricedGroup(
          child,
          estimateParallelToolingSeconds(child, patterns, runnerBackend),
          priceRetry ? estimateParallelToolingSeconds(child, patterns, "github") : 0,
        ),
      ];
    }
    const projectSeconds = (
      backend: string | undefined,
      parentSeconds: number,
      completeSeconds: number,
    ) => {
      const distributedSeconds = Math.max(parentSeconds, completeSeconds);
      const childWorkers = isAutoReplyReplyGroup(child)
        ? compactEffectiveFileWorkers(child, patterns.length)
        : effectiveAgentsCoreWorkers(child);
      const weight = patterns.reduce((seconds, file) => seconds + weightForFile(file), 0);
      return parallelGateway
        ? gatewayServerSerialSeconds(includePatterns, backend) > 0
          ? mixedPhaseSeconds(patterns, backend, parentSeconds, distributedSeconds)
          : (Math.max(
              distributedSeconds,
              patterns.length === 1 ? parentSeconds * gatewaySingletonWorkers : 0,
            ) *
              weight) /
            totalWeight
        : Math.max(
            ((parentSeconds * weight) / totalWeight) * (parentWorkers / childWorkers),
            (completeSeconds * weight) / totalWeight,
            ((serialChildSeconds.get(
              `${backend === "github" ? "github" : "blacksmith"}:${timingKey.slice(timingKey.lastIndexOf("#include-"))}`,
            ) ?? 0) *
              (backend === "hybrid" ? COMPACT_HYBRID_GROUP_SECONDS_SCALE : 1)) /
              childWorkers,
          );
    };
    const retrySeconds = priceRetry
      ? Math.max(
          estimateCompactStripeSeconds(child, "github", stripeTimingCache),
          projectSeconds("github", hostedProfileSeconds, completeHostedSeconds),
          parallelCommands ? commandFileSecondsFloor(patterns, "github") : 0,
          legacyCommandTimingKeys[index]
            ? estimateLegacyCommandStripeSeconds(patterns, legacyCommandTimingKeys[index], "github")
            : 0,
          previousWorkerTimingKeys[index]
            ? estimateCompactStripeSeconds(
                { ...group, timing_key: previousWorkerTimingKeys[index] },
                "github",
                stripeTimingCache,
              )
            : 0,
        )
      : 0;
    const measuredChild = estimateCompactStripeSeconds(child, runnerBackend, stripeTimingCache);
    const fileWorkFloor = storageModuleWorkFloor(child, runnerBackend);
    const childFloor = Math.max(measuredChild, fileWorkFloor);
    if (childFloor > 0) {
      if (
        childFloor > childTargetSeconds &&
        !child.requiresDist &&
        !child.pretestBuildMode &&
        patterns.length > 1 &&
        isRuntimePlacementIncludePatterns(patterns) &&
        (child.env?.OPENCLAW_VITEST_MAX_WORKERS === "2" ||
          (child.env?.OPENCLAW_VITEST_MAX_WORKERS === undefined &&
            patterns.every((file) => STORAGE_MODULE_WORK_SECONDS.has(file)) &&
            fileWorkFloor >= childFloor))
      ) {
        return splitOversizedCompactGroup(
          { ...child, env: { ...child.env, ...PINNED_COMPACT_GROUP_ENV } },
          runnerBackend,
          {
            stripeTimingCache,
            observedSeconds: childFloor,
            observedRetrySeconds: retrySeconds,
            hostedTimeScale,
          },
        );
      }
      if (measuredChild > 0) {
        return [pricedGroup(child, childFloor, retrySeconds)];
      }
    }
    return [
      pricedGroup(
        child,
        Math.max(
          parallelCommands ? commandFileSecondsFloor(patterns, runnerBackend) : 0,
          legacyCommandTimingKeys[index]
            ? estimateLegacyCommandStripeSeconds(
                patterns,
                legacyCommandTimingKeys[index],
                runnerBackend,
              )
            : 0,
          projectSeconds(runnerBackend, profileSeconds, completeProfileSeconds),
          fileWorkFloor,
          previousWorkerTimingKeys[index]
            ? estimateCompactStripeSeconds(
                { ...group, timing_key: previousWorkerTimingKeys[index] },
                runnerBackend,
                stripeTimingCache,
              )
            : 0,
        ),
        retrySeconds,
      ),
    ];
  });
}

export function packNodeTestGroups<Group>(
  orderedGroups: readonly Group[],
  canShareJob: (bin: readonly [Group, ...Group[]], group: Group) => boolean,
  allowGroupExchange: boolean | ((group: Group) => boolean) = false,
): Array<[Group, ...Group[]]> {
  const bins: Array<[Group, ...Group[]]> = [];
  const admits = ([first, ...rest]: [Group, ...Group[]]) => {
    const admitted: [Group, ...Group[]] = [first];
    for (const entry of rest) {
      if (!canShareJob(admitted, entry)) {
        return false;
      }
      admitted.push(entry);
    }
    return true;
  };
  const exchange = (group: Group) => {
    for (const [leftIndex, left] of bins.entries()) {
      for (const right of bins.slice(leftIndex + 1)) {
        if (left.length === 1 && right.length === 1) {
          continue;
        }
        for (const [leftSlot, leftGroup] of left.entries()) {
          for (const [rightSlot, rightGroup] of right.entries()) {
            const nextLeft: [Group, ...Group[]] = [...left];
            const nextRight: [Group, ...Group[]] = [...right];
            nextLeft[leftSlot] = rightGroup;
            nextRight[rightSlot] = leftGroup;
            const target = canShareJob(nextLeft, group)
              ? nextLeft
              : canShareJob(nextRight, group)
                ? nextRight
                : undefined;
            if (target && admits(nextLeft) && admits(nextRight)) {
              target.push(group);
              left.splice(0, left.length, ...nextLeft);
              right.splice(0, right.length, ...nextRight);
              return true;
            }
          }
        }
      }
    }
    return false;
  };
  for (const group of orderedGroups) {
    const bin = bins.find((candidate) => canShareJob(candidate, group));
    if (bin) {
      bin.push(group);
    } else if (
      !(typeof allowGroupExchange === "function"
        ? allowGroupExchange(group)
        : allowGroupExchange) ||
      !exchange(group)
    ) {
      bins.push([group]);
    }
  }
  return bins;
}

export function createSelectedNodeTestShardBundles(
  targets: readonly string[],
  options: Pick<NodeTestPlanOptions, "runnerBackend"> &
    RuntimeTestSelection & {
      onFallback?: (reason: string) => void;
      preparedTestPlans?: ReadonlyMap<string, ReturnType<typeof buildVitestRunPlans>>;
      volumeContext?: NodeTestVolumeContext;
      onVolumePrepared?: (describe: ReturnType<typeof prepareNodeTestVolumes>) => void;
    } = {},
): CompactNodeTestShard[] | null {
  if (options.runnerBackend === "boat") {
    const selected = createSelectedNodeTestShardBundles(targets, {
      ...options,
      runnerBackend: "hybrid",
    });
    return selected && routeBoatNodeTestJobs(selected, COMPACT_NODE_TEST_JOB_CAP);
  }
  if (options.runnerBackend === "runson") {
    const selected = createSelectedNodeTestShardBundles(targets, {
      ...options,
      runnerBackend: "hybrid",
    });
    return selected && routeRunsOnJobs(selected, COMPACT_NODE_TEST_JOB_CAP);
  }
  const selected = new Set(
    targets.filter((file) => !isCiProofTestFile(file) && isRuntimeTestFileIncluded(file, options)),
  );
  const configs = new Map<string, string>();
  const changedTestPlans: ReturnType<typeof buildVitestRunPlans> = [];
  for (const target of selected) {
    const plans = options.preparedTestPlans?.get(target) ?? buildVitestRunPlans([target]);
    const exactFilter =
      plans.length === 1 &&
      plans[0]!.forwardedArgs.length === 1 &&
      plans[0]!.forwardedArgs[0] === target;
    if (
      !isTestFileTarget(target) ||
      !statSync(target, { throwIfNoEntry: false })?.isFile() ||
      plans.length !== 1 ||
      plans[0]!.watchMode ||
      (plans[0]!.forwardedArgs.length > 0 && !exactFilter) ||
      (plans[0]!.includePatterns
        ? plans[0]!.includePatterns.length !== 1 || plans[0]!.includePatterns[0] !== target
        : !exactFilter)
    ) {
      options.onFallback?.(
        `unsupported canonical target: ${target} (${plans.map((plan) => plan.config).join(", ")})`,
      );
      return null;
    }
    const config = resolveCanonicalNodeTestConfig(target, plans[0]!.config);
    if (!config) {
      options.onFallback?.(`missing canonical config: ${target} (${plans[0]!.config})`);
      return null;
    }
    configs.set(target, config);
    if (!target.endsWith(".live.test.ts")) {
      changedTestPlans.push(...plans);
    }
  }
  if (selected.size === 0) {
    return targets.length > 0 ? [] : null;
  }
  const tooling = new Set([...selected].filter((target) => configs.get(target) === TOOLING_CONFIG));
  const shards = createNodeTestShardsForOwners(
    fullSuiteVitestShards,
    {
      ...options,
      changedPaths: [...selected],
      includeReleaseOnlyPluginShards: false,
      includeProofTests: false,
    },
    tooling.size === selected.size,
    changedTestPlans,
  );
  const owners = new Set<NodeTestShard>();
  for (const target of tooling) {
    const matches = shards.filter(
      (shard) =>
        shard.configs.length === 1 &&
        shard.configs[0] === TOOLING_CONFIG &&
        shard.includePatterns?.includes(target),
    );
    if (matches.length !== 1) {
      options.onFallback?.(`canonical tooling owner count ${matches.length}: ${target}`);
      return null;
    }
    owners.add(matches[0]!);
  }
  const groupSeconds = new Map<NodeTestShardGroup, number>();
  const full =
    selected.size > tooling.size
      ? createCompactNodeTestShardBundles(
          shards,
          { ...options, groupSeconds, projectSelectedOwners: true },
          "pull-request",
        )
      : [];
  const canonicalGroups = full.flatMap((shard) => shard.groups);
  const describeVolume = options.volumeContext
    ? prepareNodeTestVolumes(options.volumeContext)
    : undefined;
  if (describeVolume) {
    options.onVolumePrepared?.(describeVolume);
  }
  const isWholeToolingPair = (group: NodeTestShardGroup) =>
    group.shard_name === "core-tooling-isolated" &&
    group.configs.length === 2 &&
    group.configs[0] === "test/vitest/vitest.tooling-docker.config.ts" &&
    group.configs[1] === TOOLING_ISOLATED_CONFIG;
  const selectedGroups = new Map<NodeTestShardGroup, string[]>();
  for (const target of selected) {
    if (tooling.has(target)) {
      continue;
    }
    const matches = canonicalGroups.filter(
      (group) =>
        group.configs.includes(configs.get(target)!) &&
        group.env?.OPENCLAW_NODE_TEST_VITEST_ARGS_JSON === undefined &&
        (!group.includePatterns || group.includePatterns.includes(target)),
    );
    if (matches.length !== 1) {
      options.onFallback?.(
        `canonical owner count ${matches.length}: ${target} (${configs.get(target)})`,
      );
      return null;
    }
    const owner = matches[0]!;
    selectedGroups.set(owner, [...(selectedGroups.get(owner) ?? []), target]);
  }
  const canonicalFamilies = new Map<NodeTestShardGroup, string | undefined>();
  const selectedTimings = readCompactGroupTimings(
    options.runnerBackend === "github" ? "github" : "blacksmith",
  );
  const projected = full.flatMap((shard) => {
    let retainedSeconds = 0;
    const groups = shard.groups.flatMap((group) => {
      const seconds = groupSeconds.get(group)!;
      const files = selectedGroups.get(group);
      if (!files?.length) {
        return [];
      }
      const selectedConfigs = group.configs.filter((config) =>
        files.some((file) => configs.get(file) === config),
      );
      if (group.requiresDist || (isWholeToolingPair(group) && selectedConfigs.length !== 1)) {
        retainedSeconds += seconds;
        canonicalFamilies.set(group, compactStripeFamily(group));
        return [group];
      }
      const inheritedWorkers = shard.env?.OPENCLAW_VITEST_MAX_WORKERS;
      const groupEnv =
        inheritedWorkers !== undefined
          ? {
              ...group.env,
              OPENCLAW_VITEST_MAX_WORKERS: String(
                Math.min(
                  Number(inheritedWorkers),
                  Number(group.env?.OPENCLAW_VITEST_MAX_WORKERS ?? inheritedWorkers),
                ),
              ),
            }
          : group.env;
      const includePatterns =
        group.includePatterns?.filter((file) => files.includes(file)) ?? files;
      const inventory =
        group.includePatterns ??
        listWholeConfigFiles(group.shard_name) ??
        (group.configs.length === 1 ? listNodeTestConfigFiles(group.configs[0]!) : undefined);
      const weight = (paths: readonly string[]) =>
        paths.reduce((total, file) => total + stripeFileWeight(file), 0);
      const fallbackSeconds = inventory?.length
        ? Math.min(
            seconds,
            Math.max(
              (seconds * weight(includePatterns)) / weight(inventory),
              DEFAULT_WHOLE_GROUP_SECONDS *
                (options.runnerBackend === "github" ? COMPACT_GITHUB_GROUP_SECONDS_SCALE : 1),
              ...includePatterns.map(stripeFileWeight),
            ),
          )
        : seconds;
      const canonicalTimingKey = compactGroupTimingKey(group);
      const timingParent =
        parseCompactSplitTimingKey(canonicalTimingKey)?.parentShardName ?? canonicalTimingKey;
      const { timingKeys } = createCompactSplitTimingGeneration({
        configs: selectedConfigs,
        env: groupEnv,
        parentShardName: timingParent.startsWith("changed-")
          ? timingParent
          : `changed-${timingParent}`,
        stripes: [includePatterns],
      });
      const projectedGroup = {
        ...group,
        env: groupEnv,
        configs: selectedConfigs,
        includePatterns,
        pretestBuildMode: resolveTestFilesBuildMode(includePatterns),
        timing_key: timingKeys[0]!,
      };
      const selectedSeconds = Math.max(
        fallbackSeconds,
        ...includePatterns.map(stripeFileWeight),
        selectedTimings[timingKeys[0]!] ?? 0,
        storageModuleWorkFloor(projectedGroup, options.runnerBackend),
      );
      retainedSeconds += selectedSeconds;
      groupSeconds.set(projectedGroup, selectedSeconds);
      canonicalFamilies.set(projectedGroup, compactStripeFamily(group));
      return [projectedGroup];
    });
    const env = { ...shard.env };
    if (
      groups.every(
        (group) =>
          group.env?.OPENCLAW_VITEST_MAX_WORKERS !== undefined &&
          Number(group.env.OPENCLAW_VITEST_MAX_WORKERS) <=
            Number(env.OPENCLAW_VITEST_MAX_WORKERS ?? Infinity) &&
          (group.fallbackMaxWorkers === undefined ||
            group.fallbackMaxWorkers <= Number(env.OPENCLAW_VITEST_MAX_WORKERS ?? Infinity)),
      )
    ) {
      delete env.OPENCLAW_VITEST_MAX_WORKERS;
    }
    const pretestBuildMode = mergeVitestPretestBuildModes(
      groups.map((group) => group.pretestBuildMode),
    );
    const { timeoutMinutes, ...job } = shard;
    const keepsTimeout =
      timeoutMinutes !== COMPACT_WHOLE_NODE_TEST_TIMEOUT_MINUTES ||
      groups.some((group) => !group.includePatterns);
    return groups.length
      ? [
          {
            ...job,
            ...(keepsTimeout && timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
            env: Object.keys(env).length > 0 ? env : undefined,
            checkName: `checks-node-changed-${shard.shardName}`,
            shardName: `changed-${shard.shardName}`,
            groups,
            pretestBuildMode,
            predictedSeconds: Math.ceil(
              retainedSeconds + compactPreparationSeconds(pretestBuildMode, options.runnerBackend),
            ),
          },
        ]
      : [];
  });
  const selectedJobs = [
    ...(tooling.size
      ? createCompactNodeTestShardBundles(
          shards.filter((shard) => owners.has(shard)),
          options,
          "pull-request",
          tooling,
        )
      : []),
    ...packSelectedNodeTestJobs(
      packSelectedNodeTestJobs(
        projected,
        options.runnerBackend,
        canonicalFamilies,
        groupSeconds,
      ).map(normalizeSingletonNodeTestJob),
      options.runnerBackend,
      canonicalFamilies,
      groupSeconds,
    ),
  ];
  for (const job of selectedJobs) {
    normalizeSingletonNodeTestJob(job);
    job.runner = resolveSelectedNodeTestRunner(job, options.runnerBackend);
  }
  const result = applyNativeSoloTimings(selectedJobs, options.runnerBackend);
  if (describeVolume && !options.onVolumePrepared) {
    for (const job of result) {
      for (const group of job.groups) {
        try {
          group.volume = describeVolume({ ...group, env: { ...job.env, ...group.env } });
        } catch {
          group.volume = {
            version: 1,
            revision: options.volumeContext!.revision,
            policy: options.volumeContext!.runtimePolicy,
            entries: [],
          };
        }
      }
    }
  }
  return result;
}

export function normalizeSingletonNodeTestJob<
  T extends Pick<NodeTestShard, "planConcurrency" | "groups" | "env">,
>(job: T): T {
  if (job.planConcurrency === 2 && job.groups?.length === 1) {
    job.planConcurrency = 1;
    if (job.groups[0]?.env?.OPENCLAW_VITEST_MAX_WORKERS === undefined) {
      job.env = {
        ...job.env,
        OPENCLAW_VITEST_MAX_WORKERS: String(
          Math.min(2, Number(job.env?.OPENCLAW_VITEST_MAX_WORKERS ?? 2)),
        ),
      };
    }
  }
  return job;
}

function compactPreparationSeconds(
  mode: NodeTestPretestBuildMode | undefined,
  runnerBackend: string | undefined,
) {
  return mode
    ? Math.round(
        VITEST_PRETEST_BUILD_SECONDS[mode] *
          (runnerBackend === "github" ? COMPACT_GITHUB_GROUP_SECONDS_SCALE : 1),
      )
    : 0;
}

function estimateParallelTestSeconds(
  groups: readonly NodeTestShardGroup[],
  estimateGroupSeconds: (group: NodeTestShardGroup) => number,
) {
  const slots = [0, 0];
  for (const group of groups) {
    const slot = slots[0]! <= slots[1]! ? 0 : 1;
    slots[slot]! += estimateGroupSeconds(group);
  }
  return Math.ceil(Math.max(...slots));
}

function packSelectedNodeTestJobs(
  jobs: CompactNodeTestShard[],
  runnerBackend: string | undefined,
  canonicalFamilies: ReadonlyMap<NodeTestShardGroup, string | undefined>,
  groupSeconds: ReadonlyMap<NodeTestShardGroup, number>,
) {
  const policy = (job: CompactNodeTestShard) =>
    JSON.stringify([
      job.runner,
      job.requiresDist,
      job.pretestBuildMode,
      job.planConcurrency,
      job.groups.some(isExclusiveCompactGroup),
      Object.entries(job.env ?? {}).toSorted(([a], [b]) => a.localeCompare(b)),
      job.planConcurrency === 1 ? undefined : job.timeoutMinutes,
    ]);
  const seconds = (bin: readonly CompactNodeTestShard[]) =>
    bin.reduce(
      (total, job) =>
        total +
        job.predictedSeconds! -
        compactPreparationSeconds(job.pretestBuildMode, runnerBackend),
      0,
    ) + compactPreparationSeconds(bin[0]!.pretestBuildMode, runnerBackend);
  const timeoutMinutes = (bin: readonly CompactNodeTestShard[]) =>
    Math.min(...bin.map((job) => job.timeoutMinutes ?? 60));
  const testSeconds = (bin: readonly CompactNodeTestShard[]) =>
    bin[0]!.planConcurrency === 2
      ? estimateParallelTestSeconds(
          bin.flatMap((job) => job.groups),
          (group) => groupSeconds.get(group)!,
        )
      : Math.max(
          0,
          Math.ceil(seconds(bin)) -
            compactPreparationSeconds(bin[0]!.pretestBuildMode, runnerBackend),
        );
  const cap = (bin: readonly CompactNodeTestShard[]) => {
    const first = bin[0]!;
    const groups = bin.flatMap((job) => job.groups);
    const hostedBuild = runnerBackend === "github" && first.pretestBuildMode;
    if (groups.some(isExclusiveCompactGroup) && !hostedBuild) {
      return runnerBackend === "hybrid" &&
        !first.pretestBuildMode &&
        bin.every((job) => job.predictedSeconds! <= COMPACT_EXCLUSIVE_JOB_SECONDS) &&
        groups.every((group) => COMPACT_SERIAL_CLI_GROUP_NAME_RE.test(group.shard_name))
        ? COMPACT_HYBRID_SERIAL_CLI_JOB_SECONDS
        : COMPACT_EXCLUSIVE_JOB_SECONDS;
    }
    if (first.pretestBuildMode === "runtime" && runnerBackend === "hybrid") {
      return COMPACT_HYBRID_RUNTIME_JOB_SECONDS;
    }
    if (first.planConcurrency === 2) {
      return COMPACT_FINAL_PARALLEL_NODE_TEST_JOB_SECONDS;
    }
    return usesExpandedRunnerProfile(runnerBackend)
      ? COMPACT_EXPANDED_NODE_TEST_JOB_SECONDS
      : resolveCiNodeTestRunnerClass(first.runner).secondsCap;
  };
  return packNodeTestGroups(
    jobs.toSorted(
      (a, b) => b.predictedSeconds! - a.predictedSeconds! || a.checkName.localeCompare(b.checkName),
    ),
    (bin, job) => {
      if (job.requiresDist || policy(bin[0]) !== policy(job)) {
        return false;
      }
      const combined = [...bin, job];
      const groups = combined.flatMap((entry) => entry.groups);
      const families = groups
        .map((group) => canonicalFamilies.get(group))
        .filter((family) => family !== undefined);
      return (
        groups.length <= COMPACT_NODE_TEST_JOB_GROUPS &&
        (job.planConcurrency === 1 || new Set(families).size === families.length) &&
        seconds(combined) <= cap(combined) &&
        seconds(combined) <= timeoutMinutes(combined) * 60 &&
        (job.planConcurrency !== 2 || testSeconds(combined) <= COMPACT_SERIAL_NODE_TEST_JOB_SECONDS)
      );
    },
  )
    .map((bin) =>
      Object.assign(bin[0], {
        groups: bin.flatMap((job) => job.groups),
        predictedSeconds: Math.ceil(seconds(bin)),
        predictedTestSeconds: testSeconds(bin),
        ...(bin.some((job) => job.timeoutMinutes !== bin[0]!.timeoutMinutes)
          ? { timeoutMinutes: timeoutMinutes(bin) }
          : {}),
      }),
    )
    .toSorted((a, b) => a.checkName.localeCompare(b.checkName));
}

export function packCompactNodeTestJobsToCapacity(
  jobs: CompactNodeTestShard[],
  options: {
    compactJobCap: number;
    runnerBackend: string;
    mainValidation?: boolean;
    estimateGroupSeconds: (group: NodeTestShardGroup) => number;
    canShare?: (groups: NodeTestShardGroup[], timeoutMinutes: number) => boolean;
    projectSelectedOwners?: boolean;
  },
): CompactNodeTestShard[] {
  if (jobs.length <= options.compactJobCap) {
    return jobs;
  }
  const packed = jobs.slice();
  const boundedWorkers = (job: CompactNodeTestShard) =>
    !job.requiresDist &&
    !job.pretestBuildMode &&
    Object.keys(job.env ?? {}).every((key) => key === "OPENCLAW_VITEST_MAX_WORKERS") &&
    Number(job.env?.OPENCLAW_VITEST_MAX_WORKERS ?? 2) <= 2 &&
    job.groups.every(
      (group) =>
        !group.requiresDist &&
        !group.pretestBuildMode &&
        Number(
          group.env?.OPENCLAW_VITEST_MAX_WORKERS ??
            job.env?.OPENCLAW_VITEST_MAX_WORKERS ??
            (job.runner === EXTRA_LARGE_NODE_TEST_RUNNER && job.planConcurrency === 1 ? 8 : 2),
        ) <= 2 &&
        (isParallelCompactGroup(group) || isParallelToolingGroup(group)),
    );
  while (packed.length > options.compactJobCap) {
    let best: { left: number; right: number; merged: CompactNodeTestShard } | undefined;
    for (let left = 0; left < packed.length; left += 1) {
      const first = packed[left]!;
      if (!boundedWorkers(first)) {
        continue;
      }
      for (let right = left + 1; right < packed.length; right += 1) {
        const second = packed[right]!;
        if (first.runner !== second.runner || !boundedWorkers(second)) {
          continue;
        }
        const groups = [...first.groups, ...second.groups];
        const timeoutMinutes = Math.min(first.timeoutMinutes ?? 60, second.timeoutMinutes ?? 60);
        const parallel = first.planConcurrency === 2 && second.planConcurrency === 2;
        const families = groups.map(compactStripeFamily).filter((family) => family !== undefined);
        const seconds = Math.ceil(
          Math.max(
            groups.reduce((sum, group) => sum + options.estimateGroupSeconds(group), 0),
            (first.predictedSeconds ?? 0) + (second.predictedSeconds ?? 0),
          ),
        );
        const testSeconds = parallel
          ? estimateParallelTestSeconds(groups, options.estimateGroupSeconds)
          : seconds;
        if (
          (!parallel && groups.length > COMPACT_NODE_TEST_JOB_GROUPS) ||
          new Set(families).size !== families.length ||
          seconds >
            (parallel
              ? COMPACT_FINAL_PARALLEL_NODE_TEST_JOB_SECONDS
              : groups.every(isParallelToolingGroup)
                ? compactToolingTestSecondsLimit(
                    groups,
                    options.runnerBackend,
                    options.mainValidation,
                  )
                : COMPACT_EXPANDED_NODE_TEST_JOB_SECONDS) ||
          (parallel && testSeconds > COMPACT_SERIAL_NODE_TEST_JOB_SECONDS) ||
          (options.canShare && !options.canShare(groups, timeoutMinutes)) ||
          (best && seconds >= best.merged.predictedSeconds!)
        ) {
          continue;
        }
        best = {
          left,
          right,
          merged: {
            ...first,
            groups,
            predictedSeconds: seconds,
            predictedTestSeconds: testSeconds,
            planConcurrency: parallel ? 2 : 1,
            env: { ...first.env, ...PINNED_COMPACT_GROUP_ENV },
            timeoutMinutes,
          },
        };
      }
    }
    if (!best) {
      if (options.projectSelectedOwners) {
        break;
      }
      throw new Error(
        `compact ${options.runnerBackend} node test plan exceeds ${options.compactJobCap} jobs (${packed.length} planned): no compatible bundles fit the existing limits`,
      );
    }
    packed[best.left] = best.merged;
    packed.splice(best.right, 1);
  }
  return packed;
}

function routeRunsOnJobs(
  jobs: CompactNodeTestShard[],
  compactNodeJobCap: number,
  projectSelectedOwners = false,
): CompactNodeTestShard[] {
  const cronGroups: NodeTestShardGroup[] = [];
  const cronTimeouts: number[] = [];
  const routed = jobs.flatMap((job) => {
    if (
      job.requiresDist ||
      job.pretestBuildMode ||
      (job.env?.OPENCLAW_VITEST_MAX_WORKERS !== undefined &&
        job.env.OPENCLAW_VITEST_MAX_WORKERS !== "2") ||
      Object.keys(job.env ?? {}).some((key) => key !== "OPENCLAW_VITEST_MAX_WORKERS")
    ) {
      return [job];
    }
    const retained = job.groups.filter((group) => {
      if (
        !/^core-runtime-cron-parallel-(?:core|isolated-agent|service)(?:-hosted-\d+)?$/u.test(
          group.shard_name,
        ) ||
        group.requiresDist ||
        group.pretestBuildMode ||
        group.configs.length !== 1 ||
        group.configs[0] !== "test/vitest/vitest.cron.config.ts" ||
        !group.includePatterns?.length ||
        group.includePatterns.some((file) => !file.startsWith("src/cron/")) ||
        (group.env?.OPENCLAW_VITEST_MAX_WORKERS !== undefined &&
          group.env.OPENCLAW_VITEST_MAX_WORKERS !== "2") ||
        (group.env?.OPENCLAW_VITEST_MAX_WORKERS === undefined &&
          job.env?.OPENCLAW_VITEST_MAX_WORKERS === undefined &&
          job.planConcurrency !== 2)
      ) {
        return true;
      }
      cronGroups.push(group);
      cronTimeouts.push(job.timeoutMinutes ?? 60);
      return false;
    });
    return retained.length === job.groups.length
      ? [job]
      : retained.length
        ? [{ ...job, groups: retained }]
        : [];
  });
  if (cronGroups.length > 0) {
    routed.push({
      checkName: "checks-node-runson-cron",
      shardName: "runson-cron",
      runner: "runson-c8i-8xlarge",
      groups: cronGroups,
      requiresDist: false,
      planConcurrency: 1,
      timeoutMinutes: Math.min(...cronTimeouts),
      env: { ...PINNED_COMPACT_GROUP_ENV },
    });
  }
  const jobCap = Math.min(
    COMPACT_NODE_TEST_JOB_CAP,
    compactNodeJobCap + routed.filter((job) => job.requiresDist).length,
  );
  if (!projectSelectedOwners && routed.length > jobCap) {
    throw new Error(
      `compact runson node test plan exceeds ${jobCap} jobs (${routed.length} planned)`,
    );
  }
  return routed.toSorted((a, b) => a.checkName.localeCompare(b.checkName));
}

function createCompactNodeTestShardBundles(
  sourceShards: readonly NodeTestShard[],
  options: NodeTestPlanOptions & {
    groupSeconds?: Map<NodeTestShardGroup, number>;
    hostedTimeScale?: number;
    projectSelectedOwners?: boolean;
  },
  compactMode: CompactNodeTestPlanMode,
  selectedToolingFiles?: ReadonlySet<string>,
  splitHostedToolingTails = false,
  hostedToolingTailBudgets?: ReadonlyMap<string, number>,
  hostedToolingTailDonation?: HostedToolingTailDonation,
  prioritizeSerialGateway = false,
): CompactNodeTestShard[] {
  if (options.runnerBackend === "runson") {
    return routeRunsOnJobs(
      createCompactNodeTestShardBundles(
        sourceShards,
        { ...options, runnerBackend: "hybrid" },
        compactMode,
        selectedToolingFiles,
        splitHostedToolingTails,
        hostedToolingTailBudgets,
        hostedToolingTailDonation,
        prioritizeSerialGateway,
      ),
      options.compactNodeJobCap ?? COMPACT_NODE_TEST_JOB_CAP,
      options.projectSelectedOwners,
    );
  }
  const fullHostedInventory =
    options.runnerBackend === "github" && options.includeReleaseOnlyRuntimeTests === true;
  const profileJobCap = fullHostedInventory
    ? COMPACT_GITHUB_FULL_NODE_TEST_JOB_CAP
    : options.runnerBackend === "github"
      ? COMPACT_GITHUB_NODE_TEST_JOB_CAP
      : COMPACT_NODE_TEST_JOB_CAP;
  const hostedTimeScale = usesExpandedRunnerProfile(options.runnerBackend)
    ? (options.hostedTimeScale ?? 1)
    : 1;
  const priceRetry = options.runnerBackend === "hybrid" && hostedTimeScale > 1;
  const hostedSeconds = (seconds: number) =>
    seconds * (options.runnerBackend === "github" ? hostedTimeScale : 1);
  const compactNodeJobCap = options.compactNodeJobCap ?? profileJobCap;
  if (!Number.isSafeInteger(compactNodeJobCap) || compactNodeJobCap < 1) {
    throw new Error("compact Node job cap must be a positive integer");
  }
  const effectiveJobCap = (bins: readonly (readonly NodeTestShardGroup[])[]) =>
    Math.min(profileJobCap, compactNodeJobCap + bins.filter((bin) => bin[0]?.requiresDist).length);
  const includeTooling = compactMode !== "push" && includesReleaseOnlyTooling(options);
  const keepPrExemptRuntimeFile = (file: string) =>
    options.includePrExemptRuntimeTests !== undefined &&
    isPrExemptRuntimeTestFile(file) &&
    isRuntimeTestFileIncluded(file, options);
  const isBlacksmithProfile = (options.runnerBackend ?? "blacksmith") === "blacksmith";
  const packsHostedTooling = compactMode === "pull-request" && options.runnerBackend === "github";
  let bestTailDonation: HostedToolingTailDonation | undefined;
  const collectTailDonation =
    packsHostedTooling && splitHostedToolingTails && !hostedToolingTailDonation
      ? (donation: HostedToolingTailDonation) => {
          if (
            !bestTailDonation ||
            donation.freedSeconds > bestTailDonation.freedSeconds ||
            (donation.freedSeconds === bestTailDonation.freedSeconds &&
              `${donation.parentShardName}/${donation.file}`.localeCompare(
                `${bestTailDonation.parentShardName}/${bestTailDonation.file}`,
              ) < 0)
          ) {
            bestTailDonation = donation;
          }
        }
      : undefined;
  const shards = sourceShards.filter(
    (shard) =>
      ((compactMode !== "push" || !COMPACT_PUSH_EXCLUDED_SHARDS.has(shard.shardName)) &&
        (includeTooling ||
          !shard.configs.every((config) => RELEASE_ONLY_TOOLING_CONFIGS.has(config)))) ||
      (shard.includePatterns ?? listToolingGroupFiles(shard.configs))?.some(
        keepPrExemptRuntimeFile,
      ),
  );
  const groupsByRunner = new Map<string, [NodeTestShardGroup, ...NodeTestShardGroup[]]>();
  const plannedGroupPrices = new Map<string, CompactGroupPrice>();
  const stripeTimingCache: CompactStripeTimingCache = new Map();
  const selectedToolingTimings =
    selectedToolingFiles && (isBlacksmithProfile || options.runnerBackend === "hybrid")
      ? readToolingFileTimings("blacksmith")
      : undefined;
  const runnerRank = (group: Pick<NodeTestShardGroup, "runner">) =>
    [BUNDLED_NODE_TEST_RUNNER, DEFAULT_NODE_TEST_RUNNER, EXTRA_LARGE_NODE_TEST_RUNNER].indexOf(
      group.runner,
    );

  for (const shard of shards) {
    const runner = resolveCiNodeTestRunner(shard);
    const group = applyCompactGroupWorkerPins(
      {
        configs: shard.configs,
        ...(shard.env ? { env: shard.env } : {}),
        ...(shard.includePatterns ? { includePatterns: shard.includePatterns } : {}),
        ...(shard.pretestBuildMode ? { pretestBuildMode: shard.pretestBuildMode } : {}),
        requiresDist: shard.requiresDist,
        runner,
        shard_name: shard.shardName,
        ...(shard.timing_key ? { timing_key: shard.timing_key } : {}),
      },
      options.runnerBackend,
    );
    const partitionFiles = group.pretestBuildMode
      ? (group.includePatterns ?? listWholeConfigSplitFiles(group.shard_name))
      : undefined;
    const partition = partitionFiles
      ? partitionRuntimeTestFiles(group.configs, partitionFiles)
      : undefined;
    const runtimePartition =
      partition?.runtimeFiles.length && partition.otherFiles.length ? partition : undefined;
    let plannedGroups: PlannedCompactGroup[] =
      usesExpandedRunnerProfile(options.runnerBackend) ||
      COMPACT_BLACKSMITH_SPLIT_OWNERS.has(group.shard_name) ||
      (isParallelToolingGroup(group) &&
        compactToolingTestSecondsLimit([group], options.runnerBackend) ===
          COMPACT_EXCLUSIVE_JOB_SECONDS) ||
      isParallelGatewayServerGroup(group) ||
      isParallelCommandsGroup(group) ||
      runtimePartition !== undefined ||
      (group.pretestBuildMode !== undefined && group.includePatterns === undefined)
        ? splitOversizedCompactGroup(group, options.runnerBackend, {
            stripeTimingCache,
            runtimePartition,
            splitHostedToolingTails,
            hostedToolingTailBudgets,
            hostedToolingTailDonation,
            onHostedToolingTailDonation: collectTailDonation,
            selectedToolingFiles,
            hostedMain:
              (options.runnerBackend === "github" ||
                (options.runnerBackend === "hybrid" && hostedTimeScale > 1)) &&
              (compactMode === "push" || options.mainValidation === true),
            fullInventory: options.includeReleaseOnlyRuntimeTests === true,
            hostedTimeScale,
          })
        : [
            {
              group,
              seconds: estimateCompactGroupSeconds(group, options.runnerBackend),
              ...(priceRetry ? { retrySeconds: estimateCompactGroupSeconds(group, "github") } : {}),
            },
          ];
    const reducedToolingTier =
      !includeTooling &&
      (shard.configs.every((config) => RELEASE_ONLY_TOOLING_CONFIGS.has(config)) ||
        plannedGroups.some((planned) =>
          (planned.group.includePatterns ?? listToolingGroupFiles(planned.group.configs))?.some(
            isReleaseOnlyToolingTestFile,
          ),
        ));
    const selectedTooling =
      (selectedToolingFiles && group.configs.includes(TOOLING_CONFIG)) || reducedToolingTier;
    if (selectedTooling) {
      plannedGroups = plannedGroups.flatMap((planned) => {
        const originalPatterns =
          planned.group.includePatterns ?? listToolingGroupFiles(planned.group.configs);
        const includePatterns = originalPatterns?.filter(
          (file) =>
            (!selectedToolingFiles || selectedToolingFiles.has(file)) &&
            (includeTooling ||
              (!planned.group.configs.every((config) => RELEASE_ONLY_TOOLING_CONFIGS.has(config)) &&
                !isReleaseOnlyToolingTestFile(file)) ||
              keepPrExemptRuntimeFile(file)),
        );
        if (!includePatterns?.length) {
          return [];
        }
        const measuredSelection =
          selectedToolingTimings &&
          isParallelToolingGroup(planned.group) &&
          !planned.group.requiresDist &&
          !planned.group.pretestBuildMode &&
          includePatterns.every((file) => selectedToolingTimings[file] !== undefined);
        let seconds = measuredSelection
          ? Math.max(
              DEFAULT_WHOLE_GROUP_SECONDS,
              estimateParallelToolingSeconds(
                planned.group,
                includePatterns,
                options.runnerBackend,
                selectedToolingTimings,
              ),
            )
          : planned.seconds;
        if (
          options.runnerBackend === "github" &&
          compactMode === "push" &&
          reducedToolingTier &&
          selectedToolingFiles === undefined &&
          isParallelToolingGroup(planned.group) &&
          planned.group.configs.length === 1 &&
          planned.group.configs[0] === TOOLING_CONFIG &&
          !planned.group.requiresDist &&
          planned.group.pretestBuildMode === undefined &&
          originalPatterns !== undefined &&
          includePatterns.length < originalPatterns.length
        ) {
          const githubTimings = readToolingFileTimings("github");
          const blacksmithTimings = readToolingFileTimings("blacksmith");
          const complete = includePatterns.every((file) => {
            const value = githubTimings[file] ?? blacksmithTimings[file];
            return typeof value === "number" && Number.isFinite(value) && value >= 0;
          });
          if (complete) {
            const reducedSeconds = Math.max(
              DEFAULT_WHOLE_GROUP_SECONDS,
              estimateParallelToolingSeconds(planned.group, includePatterns, "github"),
            );
            if (Number.isFinite(reducedSeconds) && reducedSeconds < planned.seconds) {
              seconds = reducedSeconds;
            }
          }
        }
        return [
          {
            ...planned,
            group: { ...planned.group, includePatterns },
            seconds,
          },
        ];
      });
      const generation = createCompactSplitTimingGeneration({
        configs: group.configs,
        env: group.env,
        parentShardName: reducedToolingTier ? `changed-${group.shard_name}` : group.shard_name,
        stripes: plannedGroups.map((planned) => planned.group.includePatterns!),
      });
      plannedGroups.forEach((planned, index) => {
        planned.group.timing_key = generation.timingKeys[index]!;
      });
    }
    for (const planned of plannedGroups) {
      planned.group.runner = resolveCiNodeTestRunner(
        {
          ...shard,
          includePatterns: planned.group.includePatterns,
        },
        options.runnerBackend ?? "blacksmith",
      );
      if (
        storageModuleWorkFloor(planned.group, options.runnerBackend) > COMPACT_EXCLUSIVE_JOB_SECONDS
      ) {
        planned.group.runner = EXTRA_LARGE_NODE_TEST_RUNNER;
      }
      const sharesOrdinaryCapacity =
        (options.runnerBackend === "github" ||
          ((isBlacksmithProfile || options.runnerBackend === "hybrid") &&
            !planned.group.pretestBuildMode)) &&
        !planned.group.requiresDist &&
        !isExclusiveCompactGroup(planned.group) &&
        runnerRank(planned.group) >= 0;
      const dedicatedHostedGroup =
        options.runnerBackend === "github" &&
        (((compactMode === "push" || !options.mainValidation) &&
          /^agentic-gateway-methods(?:-hosted-\d+)?$/u.test(planned.group.shard_name) &&
          (planned.group.includePatterns?.length ?? 0) > 32) ||
          (fullHostedInventory &&
            (COMPACT_HOSTED_RELEASE_GATEWAY_MAX_FILES.has(group.shard_name) ||
              group.shard_name === "agentic-control-plane-agent-chat" ||
              group.shard_name === "agentic-commands-doctor-sessions-cron" ||
              group.shard_name === "core-runtime-infra-system-runtime")) ||
          (compactMode === "push" &&
            (/^agentic-control-plane-agent-chat(?:-hosted-\d+)?$/u.test(planned.group.shard_name) ||
              planned.group.includePatterns?.includes(HOSTED_MAIN_UPDATE_TEST))));
      const key = JSON.stringify([
        sharesOrdinaryCapacity ? "ordinary" : planned.group.runner,
        shard.requiresDist,
        dedicatedHostedGroup ? planned.group.shard_name : undefined,
      ]);
      const groups = groupsByRunner.get(key);
      if (groups) {
        groups.push(planned.group);
      } else {
        groupsByRunner.set(key, [planned.group]);
      }
      plannedGroupPrices.set(compactGroupTimingKey(planned.group), planned);
    }
  }

  const stripeFacts = new Map<
    NodeTestShardGroup,
    CompactGroupPrice & {
      family: string | undefined;
      toolingSecondsLimit: number;
      parallel: boolean;
      tooling: boolean;
      serialCli: boolean;
      hostedBuild: boolean;
      exclusiveConfig: boolean;
    }
  >();
  const prepareStripe = (group: NodeTestShardGroup) => {
    let facts = stripeFacts.get(group);
    if (!facts) {
      const planned = plannedGroupPrices.get(compactGroupTimingKey(group));
      const tooling = isParallelToolingGroup(group);
      const seconds = Math.max(
        planned?.seconds ?? 0,
        estimateCompactStripeSeconds(group, options.runnerBackend, stripeTimingCache),
        storageModuleWorkFloor(group, options.runnerBackend),
      );
      facts = {
        seconds: isParallelCommandsGroup(group)
          ? Math.max(
              seconds,
              estimateCommandWorkerSeconds(
                group,
                seconds,
                Math.min(
                  options.runnerBackend === "github" ? 2 : 8,
                  readPositiveEnvInt("OPENCLAW_VITEST_MAX_WORKERS", group.env ?? {}, 8),
                ),
                options.runnerBackend,
              ).seconds,
            )
          : seconds,
        family: compactStripeFamily(group),
        parallel: isParallelCompactGroup(group),
        tooling,
        serialCli:
          !group.requiresDist &&
          !group.pretestBuildMode &&
          COMPACT_SERIAL_CLI_GROUP_NAME_RE.test(group.shard_name),
        hostedBuild: group.pretestBuildMode !== undefined && !group.requiresDist,
        exclusiveConfig: group.configs.some(isExclusiveCiTestConfig),
        toolingSecondsLimit: tooling
          ? compactToolingTestSecondsLimit([group], options.runnerBackend, options.mainValidation)
          : Infinity,
        ...(priceRetry
          ? {
              retrySeconds: Math.max(
                planned?.retrySeconds ?? estimateCompactGroupSeconds(group, "github"),
                estimateCompactStripeSeconds(group, "github", stripeTimingCache),
              ),
            }
          : {}),
      };
      stripeFacts.set(group, facts);
    }
    return facts;
  };
  const estimateStripeSeconds = (group: NodeTestShardGroup) => prepareStripe(group).seconds;
  const estimateBinSeconds = (groups: NodeTestShardGroup[], stripeSeconds?: number) => {
    const mode = mergeVitestPretestBuildModes(groups.map((group) => group.pretestBuildMode));
    return (
      (stripeSeconds ??
        groups.reduce((seconds, group) => seconds + estimateStripeSeconds(group), 0)) +
      compactPreparationSeconds(mode, options.runnerBackend)
    );
  };
  const fitsRetryDeadline = (groups: NodeTestShardGroup[], timeoutMinutes?: number) => {
    if (!priceRetry) {
      return true;
    }
    const deadline =
      timeoutMinutes ??
      (groups.some((group) => !group.includePatterns)
        ? COMPACT_WHOLE_NODE_TEST_TIMEOUT_MINUTES
        : 60);
    const mode = mergeVitestPretestBuildModes(groups.map((group) => group.pretestBuildMode));
    const seconds =
      groups.reduce((total, group) => total + prepareStripe(group).retrySeconds!, 0) +
      compactPreparationSeconds(mode, "github");
    return seconds <= deadline * 60;
  };
  const isHostedToolingGroup = (group: NodeTestShardGroup) =>
    !group.requiresDist &&
    group.pretestBuildMode === undefined &&
    /^core-tooling-\d+-hosted-\d+$/u.test(group.shard_name) &&
    group.configs.includes(TOOLING_CONFIG) &&
    runnerRank(group) >= 0;
  const hasDistinctStripeFamilies = (groups: NodeTestShardGroup[]) => {
    const families = new Set<string>();
    for (const group of groups) {
      const family = prepareStripe(group).family;
      if (family !== undefined) {
        if (families.has(family)) {
          return false;
        }
        families.add(family);
      }
    }
    return true;
  };
  const admitsCompactBin = (
    groups: NodeTestShardGroup[],
    secondsCap: number,
    seconds = estimateBinSeconds,
    {
      sharedFamily = false,
      parallel = false,
      distinctFamilies,
      stripeSeconds,
    }: {
      sharedFamily?: boolean;
      parallel?: boolean;
      distinctFamilies?: boolean;
      stripeSeconds?: number;
    } = {},
  ) =>
    groups.length > 0 &&
    (sharedFamily || (distinctFamilies ?? hasDistinctStripeFamilies(groups))) &&
    (parallel || groups.length <= COMPACT_NODE_TEST_JOB_GROUPS) &&
    seconds(groups, stripeSeconds) <= secondsCap &&
    fitsRetryDeadline(groups) &&
    (!parallel ||
      estimateParallelTestSeconds(groups, estimateStripeSeconds) <=
        COMPACT_SERIAL_NODE_TEST_JOB_SECONDS);
  const usesBlacksmithCapacity = (runner: string) =>
    isBlacksmithProfile ||
    (options.runnerBackend === "hybrid" &&
      [DEFAULT_NODE_TEST_RUNNER, BUNDLED_NODE_TEST_RUNNER, EXTRA_LARGE_NODE_TEST_RUNNER].includes(
        runner,
      ));
  const hostedToolingGroups: NodeTestShardGroup[] = [];
  const maximumInitialBinSeconds = Math.max(
    COMPACT_PARALLEL_NODE_TEST_JOB_SECONDS,
    compactToolingTestSecondsLimit([], options.runnerBackend, options.mainValidation),
    COMPACT_HYBRID_SERIAL_CLI_JOB_SECONDS,
    hostedSeconds(COMPACT_EXCLUSIVE_JOB_SECONDS),
    hostedSeconds(COMPACT_EXPANDED_NODE_TEST_JOB_SECONDS),
    COMPACT_LARGE_NODE_TEST_JOB_SECONDS,
    COMPACT_SMALL_NODE_TEST_JOB_SECONDS,
  );
  let packedBins = [...groupsByRunner.values()].flatMap((groups) => {
    const usesBlacksmithRunner = usesBlacksmithCapacity(groups[0].runner);
    const sortedGroups = groups
      .flatMap((group) => expandCompactGroup(group, options.runnerBackend))
      .toSorted(
        (a, b) =>
          (prioritizeSerialGateway
            ? Number(b.configs.some(isExclusiveCiTestConfig)) -
              Number(a.configs.some(isExclusiveCiTestConfig))
            : 0) ||
          estimateBinSeconds([b]) - estimateBinSeconds([a]) ||
          runnerRank(b) - runnerRank(a) ||
          a.shard_name.localeCompare(b.shard_name),
      );
    const anchorGroups = packsHostedTooling
      ? sortedGroups.filter((group) => !isHostedToolingGroup(group))
      : sortedGroups;
    if (packsHostedTooling) {
      hostedToolingGroups.push(...sortedGroups.filter(isHostedToolingGroup));
    }
    const canShareCompactJob = (
      candidate: readonly [NodeTestShardGroup, ...NodeTestShardGroup[]],
      group: NodeTestShardGroup,
    ) => {
      const exclusive = isExclusiveCompactGroup(group);
      if (isExclusiveCompactGroup(candidate[0]) !== exclusive) {
        return false;
      }
      if (
        (isBlacksmithProfile || (usesBlacksmithRunner && !exclusive && !group.requiresDist)) &&
        Boolean(candidate[0].pretestBuildMode) !== Boolean(group.pretestBuildMode)
      ) {
        return false;
      }
      const combined = [...candidate, group];
      let sharesSerialCliBudget = options.runnerBackend === "hybrid";
      let sharesHostedBuild = options.runnerBackend === "github";
      let allTooling = true;
      let toolingSecondsLimit = Infinity;
      let parallelEligible = usesBlacksmithRunner;
      let maximumStripeSeconds = 0;
      let exclusiveConfig = false;
      const families = new Set<string>();
      let distinctFamilies = true;
      let stripeSeconds = 0;
      for (const entry of combined) {
        const facts = prepareStripe(entry);
        stripeSeconds += facts.seconds;
        if (stripeSeconds > maximumInitialBinSeconds) {
          return false;
        }
        if (distinctFamilies && facts.family !== undefined) {
          if (families.has(facts.family)) {
            distinctFamilies = false;
          } else {
            families.add(facts.family);
          }
        }
        sharesSerialCliBudget &&= facts.serialCli && facts.seconds <= COMPACT_EXCLUSIVE_JOB_SECONDS;
        if (!distinctFamilies && !sharesSerialCliBudget) {
          return false;
        }
        sharesHostedBuild &&= facts.hostedBuild;
        allTooling &&= facts.tooling;
        toolingSecondsLimit = Math.min(toolingSecondsLimit, facts.toolingSecondsLimit);
        parallelEligible &&= facts.parallel;
        maximumStripeSeconds = Math.max(maximumStripeSeconds, facts.seconds);
        exclusiveConfig ||= facts.exclusiveConfig;
      }
      const serialSecondsCap = sharesSerialCliBudget
        ? COMPACT_HYBRID_SERIAL_CLI_JOB_SECONDS
        : allTooling
          ? toolingSecondsLimit
          : exclusive && !sharesHostedBuild
            ? hostedSeconds(COMPACT_EXCLUSIVE_JOB_SECONDS)
            : usesExpandedRunnerProfile(options.runnerBackend)
              ? hostedSeconds(COMPACT_EXPANDED_NODE_TEST_JOB_SECONDS)
              : resolveCiNodeTestRunnerClass(group.runner).secondsCap;
      const parallel = parallelEligible && maximumStripeSeconds <= serialSecondsCap;
      const secondsCap = parallel
        ? exclusiveConfig
          ? COMPACT_SERIAL_NODE_TEST_JOB_SECONDS
          : COMPACT_PARALLEL_NODE_TEST_JOB_SECONDS
        : serialSecondsCap;
      const limit = Math.min(secondsCap, maximumInitialBinSeconds);
      if (stripeSeconds > limit) {
        return false;
      }
      return admitsCompactBin(combined, limit, estimateBinSeconds, {
        sharedFamily: sharesSerialCliBudget,
        parallel,
        distinctFamilies,
        stripeSeconds,
      });
    };
    const bins = packNodeTestGroups(anchorGroups, canShareCompactJob, true);
    if (options.runnerBackend === "github") {
      for (const bin of bins) {
        bin.sort((a, b) => runnerRank(b) - runnerRank(a));
      }
    }
    bins.sort(
      (a, b) => Number(isExclusiveCompactGroup(a[0])) - Number(isExclusiveCompactGroup(b[0])),
    );
    return bins;
  });
  const canShareHostedGroup = (candidate: NodeTestShardGroup[], group: NodeTestShardGroup) => {
    const owner = candidate[0];
    const combined = [...candidate, group];
    return (
      owner !== undefined &&
      ((owner.runner === group.runner && owner.requiresDist === group.requiresDist) ||
        (combined.every(isHostedToolingGroup) && runnerRank(owner) > runnerRank(group))) &&
      isExclusiveCompactGroup(owner) === isExclusiveCompactGroup(group) &&
      candidate.length < COMPACT_NODE_TEST_JOB_GROUPS &&
      hasDistinctStripeFamilies(combined)
    );
  };
  const hostedBinBudget = (groups: NodeTestShardGroup[]) =>
    groups.every(isParallelToolingGroup)
      ? COMPACT_SERIAL_NODE_TEST_JOB_SECONDS
      : hostedSeconds(COMPACT_EXCLUSIVE_JOB_SECONDS);
  if (packsHostedTooling) {
    const anchors = packedBins;
    const hostedGroups = hostedToolingGroups.toSorted(
      (a, b) =>
        runnerRank(b) - runnerRank(a) ||
        estimateBinSeconds([b]) - estimateBinSeconds([a]) ||
        a.shard_name.localeCompare(b.shard_name),
    );
    const strongestGroupCount =
      hostedGroups.findLastIndex((group) => group.runner === hostedGroups[0]!.runner) + 1;
    type HostedUnit = [NodeTestShardGroup, ...NodeTestShardGroup[]];
    const units = [
      ...hostedGroups.slice(0, strongestGroupCount).map((group) => [group]),
      ...anchors,
      ...hostedGroups.slice(strongestGroupCount).map((group) => [group]),
    ] as HostedUnit[];
    const canShareHostedUnit = (
      candidate: readonly [HostedUnit, ...HostedUnit[]],
      unit: HostedUnit,
    ) => {
      if (!isHostedToolingGroup(unit[0])) {
        return false;
      }
      const groups = candidate.flat();
      if (!canShareHostedGroup(groups, unit[0])) {
        return false;
      }
      const combined = [...groups, ...unit];
      return estimateBinSeconds(combined) <= hostedBinBudget(combined);
    };
    const canExchangeHostedUnit = ([group]: HostedUnit) => isHostedToolingGroup(group);
    packedBins = packNodeTestGroups(units, canShareHostedUnit, canExchangeHostedUnit).map(
      (bin) => bin.flat() as HostedUnit,
    );
    if (splitHostedToolingTails && packedBins.length > effectiveJobCap(packedBins)) {
      const alternateUnits = [
        ...anchors,
        ...hostedGroups
          .toSorted(
            (a, b) =>
              estimateBinSeconds([b]) - estimateBinSeconds([a]) ||
              runnerRank(b) - runnerRank(a) ||
              a.shard_name.localeCompare(b.shard_name),
          )
          .map((group) => [group]),
      ] as HostedUnit[];
      const alternateBins = packNodeTestGroups(
        alternateUnits,
        canShareHostedUnit,
        canExchangeHostedUnit,
      ).map((bin) => bin.flat() as HostedUnit);
      if (alternateBins.length < packedBins.length) {
        packedBins = alternateBins;
      }
    }
  }

  const compactJobs: CompactNodeTestShard[] = [];
  const nextJobIndexByClass = new Map<string, number>();
  for (const bin of packedBins) {
    const [firstGroup] = bin;
    const { name: runnerClass } = resolveCiNodeTestRunnerClass(firstGroup.runner);
    const distSuffix = firstGroup.requiresDist ? "-dist" : "";
    const jobClass = `${runnerClass}${distSuffix}`;
    const jobIndex = (nextJobIndexByClass.get(jobClass) ?? 0) + 1;
    nextJobIndexByClass.set(jobClass, jobIndex);
    const checkName = `checks-node-compact-${jobClass}-${jobIndex}`;
    const runner = firstGroup.runner;
    const pretestBuildMode = mergeVitestPretestBuildModes(
      bin.map((group) => group.pretestBuildMode),
    );
    const planConcurrency =
      usesBlacksmithCapacity(firstGroup.runner) &&
      bin.length > 1 &&
      bin.every(isParallelCompactGroup)
        ? 2
        : 1;
    const capacityRunner =
      runner === EXTRA_LARGE_NODE_TEST_RUNNER ||
      planConcurrency === 2 ||
      (isBlacksmithProfile && bin.some((group) => group.configs.includes(TOOLING_CONFIG))) ||
      (options.runnerBackend === "hybrid" &&
        usesBlacksmithCapacity(runner) &&
        bin.some((group) =>
          group.includePatterns?.some((file) => TOOLING_LARGE_CAPACITY_TEST_FILES.has(file)),
        )) ||
      (usesBlacksmithCapacity(runner) &&
        bin.some((group) => MEASURED_CLI_GROUP_RE.test(group.shard_name)))
        ? EXTRA_LARGE_NODE_TEST_RUNNER
        : runner;
    compactJobs.push({
      checkName,
      groups: bin,
      ...(pretestBuildMode ? { pretestBuildMode } : {}),
      requiresDist: firstGroup.requiresDist,
      runner: capacityRunner,
      shardName: `compact-${jobClass}-${jobIndex}`,
      ...(bin.some((group) => !group.includePatterns)
        ? { timeoutMinutes: COMPACT_WHOLE_NODE_TEST_TIMEOUT_MINUTES }
        : {}),
      planConcurrency,
      predictedSeconds: Math.ceil(estimateBinSeconds(bin)),
    });
  }

  const compactJobCap = effectiveJobCap(packedBins);
  if (packsHostedTooling && compactJobs.length > compactJobCap && hostedTimeScale === 1) {
    if (!splitHostedToolingTails) {
      return createCompactNodeTestShardBundles(
        sourceShards,
        options,
        compactMode,
        selectedToolingFiles,
        true,
      );
    }
    if (hostedToolingTailBudgets === undefined && hostedToolingTailDonation === undefined) {
      const tailBudgets = new Map<string, number>();
      for (const group of packedBins.slice(compactJobCap).flat()) {
        if (!isHostedToolingGroup(group) || (group.includePatterns?.length ?? 0) < 2) {
          continue;
        }
        const available = Math.max(
          0,
          ...packedBins
            .filter((candidate) => canShareHostedGroup(candidate, group))
            .map(
              (candidate) => hostedBinBudget([...candidate, group]) - estimateBinSeconds(candidate),
            ),
        );
        if (available > 0) {
          tailBudgets.set(group.shard_name.replace(/-hosted-\d+$/u, ""), available);
        }
      }
      if (tailBudgets.size > 0) {
        return createCompactNodeTestShardBundles(
          sourceShards,
          options,
          compactMode,
          selectedToolingFiles,
          true,
          tailBudgets,
        );
      }
    }
    if (bestTailDonation) {
      return createCompactNodeTestShardBundles(
        sourceShards,
        options,
        compactMode,
        selectedToolingFiles,
        true,
        hostedToolingTailBudgets,
        bestTailDonation,
      );
    }
  }

  for (const job of compactJobs) {
    if (
      usesBlacksmithCapacity(job.runner) &&
      job.runner !== EXTRA_LARGE_NODE_TEST_RUNNER &&
      job.groups.some((group) => group.minTotalMemoryBytes !== undefined)
    ) {
      job.runner = EXTRA_LARGE_NODE_TEST_RUNNER;
      job.env = { ...job.env, ...PINNED_COMPACT_GROUP_ENV };
    }
    if (
      job.planConcurrency !== 2 ||
      !job.groups.some((group) => group.configs.some(isExclusiveCiTestConfig))
    ) {
      continue;
    }
    job.planConcurrency = 1;
    job.env = { ...job.env, ...PINNED_COMPACT_GROUP_ENV };
  }

  if (options.runnerBackend === "hybrid" && options.compactMode !== undefined) {
    const timings = readRuntimePlacementTimings("blacksmith");
    const placementJobs = compactJobs.filter(
      (job) =>
        job.pretestBuildMode !== "private-qa" &&
        !job.requiresDist &&
        runnerRank(job) >= 0 &&
        job.groups.every(
          (group) => group.pretestBuildMode !== "private-qa" && !isExclusiveCompactGroup(group),
        ),
    );
    const measured = (group: NodeTestShardGroup) => resolveRuntimePlacementSeconds(group, timings);
    if (placementJobs.some((job) => job.groups.some((group) => measured(group) !== undefined))) {
      const cost = (groups: NodeTestShardGroup[]) =>
        VITEST_PRETEST_BUILD_SECONDS.runtime +
        groups.reduce(
          (total, group) =>
            total +
            Math.max(
              estimateStripeSeconds(group),
              isParallelCommandsGroup(group) || measured(group) === undefined
                ? estimateCompactGroupSeconds(group, "hybrid")
                : Math.round(measured(group)! * COMPACT_HYBRID_GROUP_SECONDS_SCALE),
            ),
          0,
        );
      const admits = (groups: NodeTestShardGroup[], seconds = cost) =>
        admitsCompactBin(groups, COMPACT_HYBRID_RUNTIME_JOB_SECONDS, seconds);
      const prepareRecipient = (job: CompactNodeTestShard) => {
        if (job.planConcurrency !== 2) {
          return job.groups;
        }
        if (
          job.groups.some(
            (group) =>
              group.env?.OPENCLAW_VITEST_MAX_WORKERS === undefined &&
              !isParallelCommandsGroup(group) &&
              !isRuntimePlacementIncludePatterns(group.includePatterns),
          )
        ) {
          return undefined;
        }
        return job.groups.map((group) =>
          group.env?.OPENCLAW_VITEST_MAX_WORKERS !== undefined || isParallelCommandsGroup(group)
            ? group
            : Object.assign({}, group, { env: { ...group.env, ...PINNED_COMPACT_GROUP_ENV } }),
        );
      };
      rebalanceRuntimeTestJobs(placementJobs, { cost, admits, runnerRank, prepareRecipient });
    }
  }

  for (const job of compactJobs) {
    if (
      job.env?.OPENCLAW_VITEST_MAX_WORKERS !== "2" ||
      !job.groups.some((group) => usesMeasuredCompactWorkers(group, options.runnerBackend))
    ) {
      continue;
    }
    const { OPENCLAW_VITEST_MAX_WORKERS: _workers, ...env } = job.env;
    job.env = Object.keys(env).length > 0 ? env : undefined;
    job.groups = job.groups.map((group) =>
      usesMeasuredCompactWorkers(group, options.runnerBackend)
        ? group
        : Object.assign({}, group, {
            env: {
              ...group.env,
              OPENCLAW_VITEST_MAX_WORKERS: String(
                Math.min(2, Number(group.env?.OPENCLAW_VITEST_MAX_WORKERS ?? 2)),
              ),
            },
          }),
    );
  }

  const parallelJobs: CompactNodeTestShard[] = [];
  for (const job of compactJobs) {
    if (
      job.planConcurrency !== 2 ||
      job.runner !== EXTRA_LARGE_NODE_TEST_RUNNER ||
      !usesBlacksmithCapacity(job.runner) ||
      job.pretestBuildMode ||
      job.requiresDist ||
      !job.groups.every(isParallelCompactGroup) ||
      job.groups.some((group) => group.configs.some(isExclusiveCiTestConfig))
    ) {
      continue;
    }
    parallelJobs.push(job);
  }
  const retiredJobs = new Set<CompactNodeTestShard>();
  if (parallelJobs.length > 1) {
    const groups = parallelJobs
      .flatMap((job) => job.groups)
      .toSorted(
        (a, b) =>
          estimateStripeSeconds(b) - estimateStripeSeconds(a) ||
          a.shard_name.localeCompare(b.shard_name),
      );
    const bins = packNodeTestGroups(
      groups,
      (candidate, group) =>
        admitsCompactBin(
          [...candidate, group],
          COMPACT_FINAL_PARALLEL_NODE_TEST_JOB_SECONDS,
          estimateBinSeconds,
          { parallel: true },
        ),
      options.runnerBackend === "hybrid",
    );
    if (bins.length < parallelJobs.length) {
      parallelJobs.forEach((job, index) => {
        const bin = bins[index];
        if (!bin) {
          retiredJobs.add(job);
          return;
        }
        job.groups = bin;
        job.predictedSeconds = Math.ceil(estimateBinSeconds(bin));
        job.planConcurrency = bin.length > 1 ? 2 : 1;
        job.timeoutMinutes = bin.some((group) => !group.includePatterns)
          ? COMPACT_WHOLE_NODE_TEST_TIMEOUT_MINUTES
          : undefined;
        if (bin.length === 1) {
          job.env = { ...job.env, ...PINNED_COMPACT_GROUP_ENV };
        }
      });
    }
  }
  const finalJobs = compactJobs.filter((job) => !retiredJobs.has(job));
  for (const job of finalJobs) {
    job.runner = resolveCompactNodeTestRunner(
      job,
      options.runnerBackend,
      usesBlacksmithCapacity(job.runner),
    );
  }

  for (const job of finalJobs) {
    const workers =
      job.runner === EXTRA_LARGE_NODE_TEST_RUNNER &&
      job.planConcurrency === 1 &&
      job.env?.OPENCLAW_VITEST_MAX_WORKERS === undefined &&
      options.runnerBackend !== "github"
        ? 8
        : 2;
    let savedSeconds = 0;
    job.groups = job.groups.map((group) => {
      if (!isParallelCommandsGroup(group)) {
        return group;
      }
      const previousSeconds = estimateStripeSeconds(group);
      const adjusted = estimateCommandWorkerSeconds(
        group,
        previousSeconds,
        Math.min(
          workers,
          readPositiveEnvInt("OPENCLAW_VITEST_MAX_WORKERS", group.env ?? {}, workers),
        ),
        options.runnerBackend,
      );
      savedSeconds += previousSeconds - adjusted.seconds;
      const prepared = { ...group, timing_key: adjusted.timingKey };
      stripeFacts.set(prepared, { ...prepareStripe(group), seconds: adjusted.seconds });
      return prepared;
    });
    job.predictedSeconds = Math.ceil(job.predictedSeconds! - savedSeconds);
  }

  const hostedHourly = options.runnerBackend === "github" && compactMode === "push";
  const toolingFileTimings =
    options.runnerBackend === "hybrid" || hostedHourly
      ? readToolingFileTimings("blacksmith")
      : undefined;
  let measuredJobs =
    (options.runnerBackend === "hybrid" || hostedHourly) && options.compactMode !== undefined
      ? (hostedHourly
          ? [DEFAULT_NODE_TEST_RUNNER, BUNDLED_NODE_TEST_RUNNER]
          : [DEFAULT_NODE_TEST_RUNNER]
        ).reduce(
          (jobs, runner) =>
            rebalanceMeasuredSerialJobs(jobs, {
              runner,
              profile: hostedHourly
                ? "hosted-hourly"
                : options.mainValidation
                  ? "main-validation"
                  : "native",
              estimateGroup: (group) => ({
                seconds: estimateParallelToolingSeconds(
                  group,
                  group.includePatterns ?? [],
                  hostedHourly ? "github" : "blacksmith",
                  toolingFileTimings,
                ),
                complete: Boolean(
                  group.includePatterns?.every((file) => toolingFileTimings?.[file] !== undefined),
                ),
              }),
              ...(hostedHourly
                ? {}
                : {
                    testSecondsLimit: (groups: NodeTestShardGroup[]) =>
                      compactToolingTestSecondsLimit(
                        groups,
                        options.runnerBackend,
                        options.mainValidation,
                      ),
                  }),
              canShare: (groups) =>
                groups.length <= COMPACT_NODE_TEST_JOB_GROUPS &&
                hasDistinctStripeFamilies(groups) &&
                fitsRetryDeadline(groups),
            }),
          finalJobs,
        )
      : finalJobs;
  if (measuredJobs.length > compactJobCap) {
    if (
      (options.runnerBackend === "hybrid" ||
        (options.runnerBackend === "github" && options.mainValidation)) &&
      !prioritizeSerialGateway
    ) {
      return createCompactNodeTestShardBundles(
        sourceShards,
        options,
        compactMode,
        selectedToolingFiles,
        splitHostedToolingTails,
        hostedToolingTailBudgets,
        hostedToolingTailDonation,
        true,
      );
    }
    if (
      usesExpandedRunnerProfile(options.runnerBackend) &&
      hostedTimeScale < COMPACT_GITHUB_CAPACITY_TIME_SCALE_LIMIT
    ) {
      const nextScale = Math.min(
        COMPACT_GITHUB_CAPACITY_TIME_SCALE_LIMIT,
        Math.max(
          hostedTimeScale + 1,
          Math.ceil((hostedTimeScale * measuredJobs.length) / compactJobCap),
        ),
      );
      return createCompactNodeTestShardBundles(
        sourceShards,
        { ...options, hostedTimeScale: nextScale },
        compactMode,
        selectedToolingFiles,
        splitHostedToolingTails,
        hostedToolingTailBudgets,
        hostedToolingTailDonation,
        prioritizeSerialGateway,
      );
    }
    if (options.runnerBackend === "hybrid") {
      measuredJobs = packCompactNodeTestJobsToCapacity(measuredJobs, {
        compactJobCap,
        runnerBackend: options.runnerBackend,
        mainValidation: options.mainValidation,
        estimateGroupSeconds: estimateStripeSeconds,
        canShare: fitsRetryDeadline,
        projectSelectedOwners: options.projectSelectedOwners,
      });
    } else if (!options.projectSelectedOwners) {
      throw new Error(
        `compact ${options.runnerBackend ?? "blacksmith"} node test plan exceeds ${compactJobCap} jobs (${measuredJobs.length} planned)`,
      );
    }
  }

  for (const job of measuredJobs) {
    if (job.planConcurrency !== 2) {
      job.predictedTestSeconds = Math.max(
        0,
        (job.predictedSeconds ?? 0) -
          compactPreparationSeconds(job.pretestBuildMode, options.runnerBackend),
      );
      continue;
    }
    job.predictedTestSeconds = estimateParallelTestSeconds(job.groups, estimateStripeSeconds);
  }
  if (hostedTimeScale > 1) {
    const overdue = measuredJobs.find(
      (job) =>
        job.predictedSeconds! > (job.timeoutMinutes ?? 60) * 60 ||
        !fitsRetryDeadline(job.groups, job.timeoutMinutes ?? 60),
    );
    if (overdue) {
      throw new Error(
        `compact ${options.runnerBackend} node test plan exceeds the existing ${overdue.checkName} deadline`,
      );
    }
  }
  if (options.groupSeconds) {
    for (const job of measuredJobs) {
      const seconds = job.groups.map(estimateStripeSeconds);
      const total = seconds.reduce((sum, value) => sum + value, 0);
      const testSeconds = Math.max(
        0,
        job.predictedSeconds! -
          compactPreparationSeconds(job.pretestBuildMode, options.runnerBackend),
      );
      job.groups.forEach((group, index) =>
        options.groupSeconds!.set(
          group,
          total > 0 ? (testSeconds * seconds[index]!) / total : testSeconds / job.groups.length,
        ),
      );
    }
  }
  return measuredJobs.toSorted((a, b) => a.checkName.localeCompare(b.checkName));
}
