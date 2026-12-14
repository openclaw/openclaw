import { createHash } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  loadPatternListFromEnv,
  matchesVitestCliSelection,
  matchesVitestGlob,
} from "../../test/vitest/vitest.pattern-file.ts";
import { fullSuiteVitestShards } from "../../test/vitest/vitest.test-shards.mjs";
import { controlUiE2eTestGlobs, controlUiTestGlobs } from "../../test/vitest/vitest.ui-paths.mjs";
import {
  getUnitFastIsolatedTestFiles,
  getUnitFastTestFiles,
  getUnitFastTimerTestFiles,
} from "../../test/vitest/vitest.unit-fast-paths.mjs";
import { buildVitestRunPlans } from "../test-projects.test-support.mts";
import {
  listNodeTestConfigFiles,
  listNodeTestVolumeConfigFiles,
  listWholeConfigFiles,
} from "./ci-node-test-inventory.mts";
import nativeBunQualification from "./ci-test-native-bun-qualification.json" with { type: "json" };
import { vitestOptionConsumesNextArg } from "./vitest-cli-mode.mts";

export type CiTestRuntimePolicy = "node" | "bun-all" | "dual-all";
type TestRuntime = "node" | "bun";
type TestSelection = {
  configs?: readonly string[];
  targets?: readonly string[];
  includePatterns?: readonly string[] | null;
  env?: Record<string, unknown> | null;
  vitestArgs?: readonly string[];
};
type TestShard = TestSelection & { groups?: readonly TestSelection[] };
type VitestRuntimeSelection = {
  runtime: TestRuntime;
  engine?: "vitest";
  configs?: string[];
  vitestArgs?: string[];
  targets?: string[];
  includePatterns?: string[];
  includeAfterShard?: true;
  env?: Readonly<Record<string, string>>;
};
export type CiTestRuntimeSelection =
  | VitestRuntimeSelection
  | {
      runtime: "bun";
      engine: "bun-test";
      files: string[];
      configs?: never;
      targets?: never;
      vitestArgs?: never;
      includePatterns?: never;
      includeAfterShard?: never;
      env?: never;
    };

export const BUN_UI_TEST_ENV = {
  BUN_JSC_thresholdForFTLOptimizeAfterWarmUp: "512000",
  BUN_JSC_thresholdForFTLOptimizeSoon: "8000",
  BUN_JSC_gcMaxHeapSize: "268435456",
  MIMALLOC_PURGE_HOLES_MIN_INTERVAL: "1000",
} as const;

const unitFastConfig = "test/vitest/vitest.unit-fast.config.ts";
const exactTestFilePattern = /^[\w./-]+\.test\.[cm]?[jt]sx?$/u;
const globMetacharacters = /[*?[\]{}()!+@]/u;
const nativeBunTestHashes: Readonly<Record<string, string>> = nativeBunQualification.tests;
const nativeBunHelperHashes: Readonly<Record<string, Readonly<Record<string, string>>>> =
  nativeBunQualification.helpers;
const nodeRequiredProcessFiles = new Set([
  "src/process/spawn-broker/callback-context.test.ts",
  "src/process/spawn-broker/cleanup.test.ts",
  "src/process/spawn-broker/command-startup.test.ts",
  "src/process/spawn-broker/detached-cleanup.test.ts",
  "src/process/spawn-broker/execa.test.ts",
  "src/process/spawn-broker/execution-deadline.test.ts",
  "src/process/spawn-broker/handoff-crash.test.ts",
  "src/process/spawn-broker/handoff.test.ts",
  "src/process/spawn-broker/host.test.ts",
  "src/process/spawn-broker/spawn-failure.test.ts",
  "src/process/spawn-broker/stdin-handoff.test.ts",
  "src/process/spawn-utils.test.ts",
  "src/process/supervisor/adapters/child.service-lifecycle.test.ts",
  "src/process/supervisor/service-child-relay-host.retirement.test.ts",
]);
const nodeRequiredFiles = new Set([
  ...nodeRequiredProcessFiles,
  "src/infra/exec-host.socket.test.ts",
  "src/cron/service.delegated-memory-admission.test.ts",
  "src/infra/directory-watch-host.test.ts",
  "src/infra/git-release.test.ts",
  "test/scripts/upgrade-survivor-sqlite-observer.test.ts",
  "test/scripts/upgrade-survivor-bulk-access.test.ts",
  "test/scripts/upgrade-survivor-migration-chain.test.ts",
  "src/cli/cli-process-diagnostics.test.ts",
  "test/scripts/bench-session-history.test.ts",
  "src/infra/gc-observer.test.ts",
  "src/infra/worker-heap-flag.test.ts",
  "src/logging/diagnostic-heap-profile.test.ts",
  "src/gateway/server-methods/diagnostics.heap-snapshot.test.ts",
  "src/agents/harness/lifecycle-hook-helpers.test.ts",
  "packages/ai/src/transports/openai-responses-websocket.test.ts",
  "src/agents/agent-tools.execution-validation.test.ts",
  "src/config/sessions/session-accessor.pending-input-retention.test.ts",
  "src/gateway/session-list-history-retention.test.ts",
  "src/gateway/session-row-projection.retention.test.ts",
  "src/gateway/session-database-retention.test.ts",
  "ui/src/components/desktop/desktop-mobile-keyboard-retention.test.ts",
  "ui/src/pages/chat/chat-history-inflight-loading.test.ts",
  "ui/src/pages/chat/chat-history-progress-loading.test.ts",
  "ui/src/pages/chat/chat-pane-retention.test.ts",
  "ui/src/pages/chat/chat-pane-resident-navigation.test.ts",
  "ui/src/pages/chat/chat-thread-retention.test.ts",
  "ui/src/pages/chat/components/chat-transcript-layout-retention.test.ts",
  "ui/src/pages/chat/components/chat-transcript-message-index-long-runs.test.ts",
  "ui/src/pages/chat/session-message-cache-retention.test.ts",
  "ui/src/pages/chat/session-snapshot-store-retention.test.ts",
  "ui/src/pages/usage/usage-page-retention.test.ts",
]);
const bothHostFiles = new Set([
  "test/scripts/node-cache-disabled-control.test.ts",
  "test/scripts/node-cache-qualification.test.ts",
  "test/scripts/vitest-pair-benchmark.test.ts",
  "test/vitest-performance-config.test.ts",
  "src/agents/prepared-model-catalog-worker.integration.test.ts",
  "src/agents/code-mode.bridge.lifecycle.test.ts",
  "src/agents/code-mode-engine-parity.test.ts",
  "src/agents/code-mode.failure-phase.test.ts",
  "src/cli/update-cli/update-command-admission-terminal.test.ts",
  "src/decisions/clawrouter.integration.test.ts",
  "src/infra/sqlite-database-admission.worker.test.ts",
  "src/infra/sqlite-schema-facts.physical-cache.test.ts",
  "src/infra/update-run-recovery-admission.test.ts",
  "src/state/openclaw-agent-db-schema-refresh.test.ts",
  "src/state/openclaw-agent-db.worker-admission.test.ts",
  "src/state/openclaw-agent-db-maintenance.schema-renewal.test.ts",
]);
const knownConfigs = new Set([
  "ui/vitest.config.ts",
  ...fullSuiteVitestShards.flatMap(({ config, projects }) => [config, ...(projects ?? [])]),
]);

function unitFastFiles(includePatterns?: string[]): string[] {
  const otherOwners = new Set([
    ...getUnitFastTimerTestFiles(includePatterns),
    ...getUnitFastIsolatedTestFiles(includePatterns),
  ]);
  return getUnitFastTestFiles(includePatterns).filter((file) => !otherOwners.has(file));
}

function nativeBunSourceHash(file: string, cwd: string): string | undefined {
  try {
    return createHash("sha256")
      .update(readFileSync(path.join(cwd, file)))
      .digest("hex");
  } catch {
    return undefined;
  }
}

function matchesNativeBunSource(file: string, sha256: string, cwd: string): boolean {
  return nativeBunSourceHash(file, cwd) === sha256;
}

export function inspectNativeBunQualifications(cwd = process.cwd()): {
  staleEntries: string[];
  changedInputs: { file: string; reason: "changed" | "unreadable" }[];
} {
  const hashes = new Map<string, string | undefined>();
  const changedInputs = new Map<string, "changed" | "unreadable">();
  const changed = (file: string, expected: string): boolean => {
    if (!hashes.has(file)) {
      hashes.set(file, nativeBunSourceHash(file, cwd));
    }
    const actual = hashes.get(file);
    if (actual === expected) {
      return false;
    }
    changedInputs.set(file, actual === undefined ? "unreadable" : "changed");
    return true;
  };
  const sharedChanged = Object.entries(nativeBunQualification.setup)
    .map(([file, sha256]) => changed(file, sha256))
    .some(Boolean);
  const staleEntries = Object.entries(nativeBunTestHashes)
    .filter(([file, sha256]) => {
      const testChanged = changed(file, sha256);
      const helperChanged = Object.entries(nativeBunHelperHashes[file] ?? {})
        .map(([helper, hash]) => changed(helper, hash))
        .some(Boolean);
      return sharedChanged || testChanged || helperChanged;
    })
    .map(([file]) => file)
    .toSorted();
  return {
    staleEntries,
    changedInputs: [...changedInputs.keys()]
      .toSorted()
      .map((file) => ({ file, reason: changedInputs.get(file)! })),
  };
}

function qualifiedNativeBunFiles(files: readonly string[], cwd: string): string[] {
  const candidates = files.filter((file) => nativeBunTestHashes[file]);
  if (
    !candidates.length ||
    !Object.entries(nativeBunQualification.setup).every(([file, sha256]) =>
      matchesNativeBunSource(file, sha256, cwd),
    )
  ) {
    return [];
  }
  return candidates.filter(
    (file) =>
      matchesNativeBunSource(file, nativeBunTestHashes[file]!, cwd) &&
      Object.entries(nativeBunHelperHashes[file] ?? {}).every(([helper, sha256]) =>
        matchesNativeBunSource(helper, sha256, cwd),
      ),
  );
}

function selectionVitestArgs(selection: TestSelection): string[] | undefined {
  let args: unknown = selection.vitestArgs;
  if (!args) {
    try {
      const encoded = selection.env?.OPENCLAW_NODE_TEST_VITEST_ARGS_JSON;
      args = typeof encoded === "string" && encoded.trim() ? JSON.parse(encoded) : [];
    } catch {
      return undefined;
    }
  }
  return Array.isArray(args) && args.every((arg) => typeof arg === "string") ? args : undefined;
}

function supportsRuntimePartition(args: string[]): boolean {
  return args.every(
    (arg) =>
      arg === "--testNamePattern=(?!)" ||
      /^--(?:maxWorkers|testTimeout|hookTimeout)=\d+$/u.test(arg) ||
      /^--exclude=[\w./-]+\.test\.[cm]?[jt]sx?$/u.test(arg),
  );
}

function supportsUiRuntime(args: string[]): boolean {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const consumesNext = vitestOptionConsumesNextArg(arg, args[index + 1]);
    const separator = arg.indexOf("=");
    const option = separator < 0 ? arg : arg.slice(0, separator);
    const value = consumesNext
      ? args[++index]
      : separator < 0
        ? undefined
        : arg.slice(separator + 1);
    if (/^--(?:maxWorkers|testTimeout|hookTimeout)$/u.test(option) && /^\d+$/u.test(value ?? "")) {
      continue;
    }
    if (option === "--shard" && /^[1-9]\d*\/[1-9]\d*$/u.test(value ?? "")) {
      const [shard, count] = value!.split("/").map(Number);
      if (shard! <= count!) {
        continue;
      }
    }
    if (
      option === "--reporter" &&
      ["verbose", "github-actions", "./scripts/lib/vitest-resource-reporter.mts"].includes(
        value ?? "",
      )
    ) {
      continue;
    }
    return false;
  }
  return true;
}

export function resolveCiTestRuntimePolicy(
  env: NodeJS.ProcessEnv = process.env,
): CiTestRuntimePolicy {
  const policy = env.OPENCLAW_CI_TEST_RUNTIME_POLICY?.trim() || "node";
  if (policy !== "node" && policy !== "bun-all" && policy !== "dual-all") {
    throw new Error(
      `Invalid OPENCLAW_CI_TEST_RUNTIME_POLICY: ${policy}; expected node, bun-all, or dual-all`,
    );
  }
  return policy;
}

function resolveAllRuntimeSelections(
  selection: TestSelection,
  policy: "bun-all" | "dual-all",
  cwd: string,
  configInventories?: ReadonlyMap<string, readonly string[]>,
): CiTestRuntimeSelection[] {
  const node: CiTestRuntimeSelection = { runtime: "node" };
  const args = selectionVitestArgs(selection);
  const configs = selection.configs ?? [];
  const relativePath = (value: string) =>
    (path.isAbsolute(value) ? path.relative(cwd, value) : value)
      .replaceAll("\\", "/")
      .replace(/^(?:\.\.?\/)+/u, "");
  const targets = selection.targets?.map(relativePath);
  const exactTargets =
    Boolean(targets?.length) && targets!.every((file) => exactTestFilePattern.test(file));
  const ui = configs.length === 1 && configs[0] === "ui/vitest.config.ts";
  const supportsArgs = args && (ui ? supportsUiRuntime(args) : supportsRuntimePartition(args));
  const uiFiles =
    ui && supportsArgs
      ? globSync(controlUiTestGlobs, { cwd, exclude: controlUiE2eTestGlobs })
          .map((file) => file.replaceAll("\\", "/"))
          .toSorted()
      : undefined;
  const patterns = (key: string) => {
    const value = selection.env?.[key];
    return loadPatternListFromEnv(key, { [key]: typeof value === "string" ? value : undefined });
  };
  const includes = selection.includePatterns?.length
    ? selection.includePatterns
    : patterns("OPENCLAW_VITEST_INCLUDE_FILE");
  const postIncludes = patterns("OPENCLAW_VITEST_POST_SHARD_INCLUDE_FILE");
  const ownerConfigs =
    !ui && supportsArgs && !includes && !exactTargets
      ? configs.flatMap(
          (config) =>
            fullSuiteVitestShards.find((shard) => shard.config === config)?.projects ?? [config],
        )
      : [];
  const inventories = ownerConfigs.map((config) => {
    const inventory =
      listNodeTestConfigFiles(config) ??
      (config === "test/vitest/vitest.unit-fast-fake-timers.config.ts" ||
      config === "test/vitest/vitest.unit-fast-isolated.config.ts"
        ? listNodeTestVolumeConfigFiles(config)
        : undefined);
    if (inventory) {
      return inventory;
    }
    const owner = fullSuiteVitestShards.find(
      ({ projects }) => projects?.length === 1 && projects[0] === config,
    );
    const aggregateInventory = owner ? listWholeConfigFiles(owner.name) : undefined;
    return (
      aggregateInventory ?? (knownConfigs.has(config) ? configInventories?.get(config) : undefined)
    );
  });
  const unresolvedConfigs = ownerConfigs.filter((_, index) => !inventories[index]);
  const matches = (file: string, include: readonly string[]) =>
    include.some((pattern) => {
      const relative = relativePath(pattern);
      if (!globMetacharacters.test(relative)) {
        return file === relative || file.endsWith(`/${relative}`);
      }
      return file
        .split("/")
        .some((_, index, parts) => matchesVitestGlob(parts.slice(index).join("/"), relative));
    });
  const files = exactTargets ? targets! : [...nodeRequiredFiles, ...bothHostFiles];
  const nodeFiles = files.filter((file) => {
    if (
      (!nodeRequiredFiles.has(file) && !bothHostFiles.has(file)) ||
      (postIncludes && !matches(file, postIncludes))
    ) {
      return false;
    }
    if (includes && !matches(file, includes)) {
      return false;
    }
    if (exactTargets) {
      return true;
    }
    if (
      targets?.length &&
      !targets.some((target) => file.includes(target) || matches(file, [target]))
    ) {
      return false;
    }
    if (includes) {
      return true;
    }
    if (!supportsArgs || !configs.length || configs.some((config) => !knownConfigs.has(config))) {
      return true;
    }
    if (uiFiles) {
      return uiFiles.includes(file);
    }
    return (
      inventories.some((inventory) => inventory?.includes(file)) ||
      (unresolvedConfigs.length > 0 &&
        buildVitestRunPlans([file], cwd).some((plan) => unresolvedConfigs.includes(plan.config)))
    );
  });
  const exceptions = nodeFiles.filter((file) => nodeRequiredFiles.has(file));
  if (
    (exactTargets && exceptions.length === files.length) ||
    (includes?.length && includes.every((file) => nodeRequiredFiles.has(relativePath(file))))
  ) {
    return [node];
  }
  if (uiFiles) {
    const bunFiles = uiFiles.filter(
      (file) => !nodeRequiredFiles.has(file) && (!postIncludes || matches(file, postIncludes)),
    );
    return [
      ...(policy === "dual-all"
        ? [node]
        : exceptions.length
          ? [
              {
                runtime: "node" as const,
                includePatterns: exceptions,
                includeAfterShard: true as const,
              },
            ]
          : []),
      { runtime: "bun", includePatterns: bunFiles, includeAfterShard: true, env: BUN_UI_TEST_ENV },
    ];
  }
  if (
    !selection.env?.OPENCLAW_VITEST_INCLUDE_FILE &&
    !postIncludes &&
    args?.length === 0 &&
    (exactTargets || (configs.length === 1 && configs[0] === unitFastConfig))
  ) {
    const literalIncludes = new Set(
      includes?.filter((pattern) => !globMetacharacters.test(pattern)),
    );
    const globIncludes = includes?.filter((pattern) => globMetacharacters.test(pattern)) ?? [];
    const inventory = exactTargets
      ? targets!
      : unitFastFiles(includes ? [...includes] : undefined).filter(
          (file) =>
            !includes ||
            literalIncludes.has(file) ||
            globIncludes.some((pattern) => matchesVitestGlob(file, pattern)),
        );
    const bunFiles = inventory.filter((file) => !nodeRequiredFiles.has(file));
    const nativeFiles = qualifiedNativeBunFiles(bunFiles, cwd);
    if (nativeFiles.length && (!exactTargets || nativeFiles.length === inventory.length)) {
      const nativeSet = new Set(nativeFiles);
      const vitestFiles = bunFiles.filter((file) => !nativeSet.has(file));
      return [
        ...(policy === "dual-all"
          ? [node]
          : exceptions.length
            ? [
                {
                  runtime: "node" as const,
                  ...(exactTargets ? { targets: exceptions } : { includePatterns: exceptions }),
                },
              ]
            : []),
        ...(vitestFiles.length ? [{ runtime: "bun" as const, includePatterns: vitestFiles }] : []),
        { runtime: "bun", engine: "bun-test", files: nativeFiles },
      ];
    }
  }

  const bunIncludes = includes?.map(relativePath).filter((file) => !exceptions.includes(file));
  const bunInventories =
    bunIncludes?.length && configs.length > 1
      ? configs.map((config) => listNodeTestConfigFiles(config))
      : undefined;
  const bunConfigs =
    bunInventories?.every(Boolean) &&
    bunIncludes!.every((file) => bunInventories.some((inventory) => inventory!.includes(file)))
      ? configs.filter((_, index) =>
          bunIncludes!.some((file) => bunInventories[index]!.includes(file)),
        )
      : undefined;
  return [
    ...(policy === "dual-all"
      ? [node]
      : nodeFiles.length
        ? [
            {
              runtime: "node" as const,
              ...(selection.targets?.length
                ? { targets: nodeFiles }
                : { vitestArgs: nodeFiles.map((file) => path.resolve(cwd, file)) }),
            },
          ]
        : []),
    {
      runtime: "bun",
      ...(bunConfigs && bunConfigs.length < configs.length ? { configs: bunConfigs } : {}),
      ...(ui ? { env: BUN_UI_TEST_ENV } : {}),
      ...(exceptions.length
        ? { vitestArgs: exceptions.map((file) => `--exclude=${path.resolve(cwd, file)}`) }
        : {}),
    },
  ];
}

export function resolveCiTestRuntimeSelections(
  selection: TestSelection,
  policy: CiTestRuntimePolicy,
  cwd = process.cwd(),
): CiTestRuntimeSelection[] {
  return policy === "node"
    ? [{ runtime: "node" }]
    : resolveAllRuntimeSelections(selection, policy, cwd);
}

export function filterCiTestRuntimeSelections(
  selections: CiTestRuntimeSelection[],
  env: NodeJS.ProcessEnv,
): CiTestRuntimeSelection[] {
  const runtime = env.OPENCLAW_CI_TEST_RUNTIME?.trim();
  if (!runtime) {
    return selections;
  }
  if (runtime !== "node" && runtime !== "bun") {
    throw new Error(`Invalid OPENCLAW_CI_TEST_RUNTIME: ${runtime}; expected node or bun`);
  }
  return selections.filter((selection) => selection.runtime === runtime);
}

export function resolveCiTestRuntimeInventory(
  config: string,
  files: readonly string[],
  env: Record<string, string | undefined> | undefined,
  policy: CiTestRuntimePolicy,
  execution?: Pick<TestSelection, "configs" | "includePatterns" | "targets">,
  configInventory?: readonly string[],
) {
  if (
    env?.OPENCLAW_VITEST_INCLUDE_FILE ||
    env?.OPENCLAW_VITEST_POST_SHARD_INCLUDE_FILE ||
    (env?.OPENCLAW_NODE_TEST_VITEST_ARGS_JSON && env.OPENCLAW_NODE_TEST_VITEST_ARGS_JSON !== "[]")
  ) {
    return undefined;
  }
  const executionSelection = {
    ...(execution ?? { configs: [config], includePatterns: files }),
    env,
  };
  const selections =
    configInventory === undefined || policy === "node"
      ? resolveCiTestRuntimeSelections(executionSelection, policy)
      : resolveAllRuntimeSelections(
          executionSelection,
          policy,
          process.cwd(),
          new Map([[config, configInventory]]),
        );
  return selections
    .filter((selection) => !selection.configs || selection.configs.includes(config))
    .map((selection) => {
      if (selection.engine === "bun-test") {
        return {
          runtime: selection.runtime,
          engine: selection.engine,
          args: [],
          files: selection.files.filter((file) => files.includes(file)),
        };
      }
      if (selection.includeAfterShard) {
        return undefined;
      }
      const args = selection.vitestArgs ?? [];
      return {
        runtime: selection.runtime,
        engine: "vitest" as const,
        args,
        files: files.filter((file) =>
          matchesVitestCliSelection(
            file,
            [file],
            args,
            "",
            {},
            selection.includePatterns ?? [file],
          ),
        ),
      };
    });
}

export function ciTestShardRuntimes(
  shard: TestShard,
  policy: CiTestRuntimePolicy,
  cwd = process.cwd(),
): TestRuntime[] {
  const selections = shard.targets?.length
    ? shard.targets.map((target) => ({ ...shard, targets: [target] }))
    : shard.groups?.length
      ? shard.groups.map((group) => ({
          ...group,
          vitestArgs: group.vitestArgs ?? shard.vitestArgs,
          env: {
            ...shard.env,
            ...group.env,
            OPENCLAW_TEST_PROJECTS_PARALLEL:
              typeof group.env?.OPENCLAW_TEST_PROJECTS_PARALLEL === "string"
                ? group.env.OPENCLAW_TEST_PROJECTS_PARALLEL
                : "1",
          },
        }))
      : [shard];
  const runtimes = new Set(
    selections.flatMap((selection) =>
      resolveCiTestRuntimeSelections(selection, policy, cwd).map(({ runtime }) => runtime),
    ),
  );
  return (["node", "bun"] as const).filter((runtime) => runtimes.has(runtime));
}

export function ciTestShardRequiresBun(
  shard: TestShard,
  policy: CiTestRuntimePolicy,
  cwd = process.cwd(),
): boolean {
  return ciTestShardRuntimes(shard, policy, cwd).includes("bun");
}
