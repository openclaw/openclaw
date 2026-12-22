import path from "node:path";
import { waitForever } from "../src/cli/wait.ts";
import { assertTestHomeSelection, combineTestHomeSelections } from "../test/test-home-policy.mts";
import {
  DATABASE_WORKER_WATCH_OWNER_ENV_KEY,
  DATABASE_WORKER_WATCH_TESTS_ENV_KEY,
} from "../test/vitest/vitest.database-worker-core-paths.mjs";
import { databaseWorkerExtensionTestFiles } from "../test/vitest/vitest.extension-database-workers-paths.mjs";
import { collectVitestExcludePatterns } from "../test/vitest/vitest.pattern-file.ts";
import {
  filterCiTestRuntimeSelections,
  resolveCiTestRuntimePolicy,
  resolveCiTestRuntimeSelections,
} from "./lib/ci-test-runtime.mts";
import {
  createExtensionTestProcessTargetChunks,
  listExtensionTestFilesForRoots,
  resolveExtensionBatchPlan,
  shouldSplitExtensionTestProcesses,
  splitExtensionTestProcessTargets,
} from "./lib/extension-test-plan.mts";
import type { ExtensionBatchPlan, ExtensionTestPlanGroup } from "./lib/extension-test-plan.mts";
import {
  normalizeRelativePath,
  relativizeExtensionVitestArgs,
  relativizeExtensionVitestPath,
} from "./lib/extension-vitest-paths.mts";
import { parsePositiveInt } from "./lib/numeric-options.mjs";
import { runVitestBatch } from "./lib/vitest-batch-runner.mts";
import type { VitestBatchRunParams } from "./lib/vitest-batch-runner.mts";
import { prepareVitestRuntime } from "./lib/vitest-build-prerequisites.mts";
import { resolveVitestCacheRoot, resolveVitestCacheSlotPath } from "./lib/vitest-cache-slots.mts";
import { collectVitestFileFilters, resolveExplicitVitestMode } from "./lib/vitest-cli-mode.mts";
import { resolveVitestHomeSelection } from "./lib/vitest-home-selection.mts";
import { isCiLikeEnv, shouldContinueVitestFailures } from "./lib/vitest-local-scheduling.mts";
import { mergeVitestExitCodes, vitestInfrastructureExitCode } from "./lib/vitest-outcome.mts";
import { runVitestPlans } from "./lib/vitest-plan-scheduling.mts";
import {
  createVitestReportOwner,
  type VitestReportOwner,
  type VitestReportOutcome,
} from "./lib/vitest-report-owner.mts";
import { resolveVitestRuntimeCliSelections } from "./lib/vitest-runtime-selection.mts";
import { getVitestWorkerDescriptor } from "./lib/vitest-worker-descriptor.mts";
import { createVitestWorkerRun } from "./lib/vitest-worker-run.mts";

const DATABASE_WORKER_CONFIG = "test/vitest/vitest.extension-database-workers.config.ts";
const FS_MODULE_CACHE_PATH_ENV_KEY = "OPENCLAW_VITEST_FS_MODULE_CACHE_PATH";
const PARALLEL_ENV_KEY = "OPENCLAW_EXTENSION_BATCH_PARALLEL";
const ALLOW_NO_TESTS_FLAG = "--allow-no-tests";
const ALLOW_EMPTY_AFTER_EXCLUDE_FLAG = "--allow-empty-after-exclude";

function printUsage() {
  console.error(
    `Usage: pnpm test:extensions:batch <extension[,extension...]> [${ALLOW_NO_TESTS_FLAG}] [${ALLOW_EMPTY_AFTER_EXCLUDE_FLAG}] [vitest args...]`,
  );
  console.error(
    `       node scripts/test-extension-batch.mts <extension[,extension...]> [${ALLOW_NO_TESTS_FLAG}] [${ALLOW_EMPTY_AFTER_EXCLUDE_FLAG}] [vitest args...]`,
  );
}

export function parseExtensionIds(rawArgs: string[]) {
  const normalizedArgs = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const separatorIndex = normalizedArgs.indexOf("--");
  const args = separatorIndex >= 0 ? normalizedArgs.slice(0, separatorIndex) : [...normalizedArgs];
  const separatorPassthroughArgs =
    separatorIndex >= 0 ? normalizedArgs.slice(separatorIndex + 1) : [];
  const extensionIds: string[] = [];

  while (args[0] && !args[0].startsWith("-")) {
    const extensionArg = args.shift();
    if (!extensionArg) {
      break;
    }
    extensionIds.push(
      ...extensionArg
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean),
    );
  }

  return {
    extensionIds,
    passthroughArgs: separatorIndex >= 0 ? [...args, ...separatorPassthroughArgs] : args,
  };
}

export function resolveExtensionBatchParallelism(groupCount: number, env = process.env) {
  const raw = env[PARALLEL_ENV_KEY]?.trim();
  const override = raw ? parsePositiveInt(raw, PARALLEL_ENV_KEY) : 1;
  return Math.min(override, Math.max(1, groupCount));
}

function createGroupEnv({
  baseEnv,
  group,
  watchMode,
}: {
  baseEnv: NodeJS.ProcessEnv;
  group: ExtensionTestPlanGroup;
  watchMode: boolean;
}) {
  if (watchMode || baseEnv[FS_MODULE_CACHE_PATH_ENV_KEY]?.trim()) {
    return baseEnv;
  }

  return {
    ...baseEnv,
    [FS_MODULE_CACHE_PATH_ENV_KEY]: resolveVitestCacheSlotPath(
      resolveVitestCacheRoot(baseEnv),
      group.config,
    ),
  };
}

function orderPlanGroups(planGroups: ExtensionTestPlanGroup[], parallelism: number) {
  if (parallelism <= 1) {
    return planGroups;
  }
  return planGroups.toSorted((left, right) => {
    if (left.estimatedCost !== right.estimatedCost) {
      return right.estimatedCost - left.estimatedCost;
    }
    if (left.testFileCount !== right.testFileCount) {
      return right.testFileCount - left.testFileCount;
    }
    return left.config.localeCompare(right.config);
  });
}

function isExactExcludePath(inputPath: string) {
  return !/[*!?[\]{}]/u.test(inputPath);
}

function addExactExcludePath(excludePaths: Set<string>, value: string) {
  const normalized = normalizeRelativePath(value);
  excludePaths.add(normalized);
  if (!normalized.startsWith("extensions/")) {
    excludePaths.add(`extensions/${normalized}`);
  }
}

/**
 * Collects exact --exclude paths so empty groups can be reported accurately.
 */
export function parseExactVitestExcludePaths(vitestArgs: string[]) {
  const excludePaths = new Set<string>();
  for (const value of collectVitestExcludePatterns(vitestArgs)) {
    if (isExactExcludePath(value)) {
      addExactExcludePath(excludePaths, value);
    }
  }
  return excludePaths;
}

function resolveGroupTargets(group: ExtensionTestPlanGroup, exactExcludePaths: Set<string>) {
  if (exactExcludePaths.size === 0) {
    return group.roots;
  }

  const testFiles = listExtensionTestFilesForRoots(group.roots);
  if (!testFiles) {
    return group.roots;
  }

  return testFiles.filter(
    (file) =>
      !exactExcludePaths.has(file) &&
      (group.config === DATABASE_WORKER_CONFIG || !databaseWorkerExtensionTestFiles.includes(file)),
  );
}

function preparePlanGroup(
  group: ExtensionTestPlanGroup,
  env: NodeJS.ProcessEnv,
  vitestArgs: string[],
  exactExcludePaths: Set<string>,
) {
  const targets = resolveGroupTargets(group, exactExcludePaths);
  const hasFileFilters = collectVitestFileFilters(vitestArgs).length > 0;
  const targetChunks =
    targets.length === 0
      ? []
      : exactExcludePaths.size > 0
        ? shouldSplitExtensionTestProcesses(group.config, vitestArgs)
          ? splitExtensionTestProcessTargets(group.config, targets)
          : [targets]
        : createExtensionTestProcessTargetChunks(group.config, group.roots, vitestArgs);
  const invocations = targetChunks.map<VitestBatchRunParams & { env: NodeJS.ProcessEnv }>(
    (chunk) => ({
      args: relativizeExtensionVitestArgs(vitestArgs),
      config: group.config,
      env: createGroupEnv({
        baseEnv: env,
        group,
        watchMode: resolveExplicitVitestMode(["run", ...vitestArgs]) === "watch",
      }),
      targets: chunk.map((target) => {
        const relative = relativizeExtensionVitestPath(target);
        // Bound default discovery without widening an explicit CLI file selection.
        return !hasFileFilters && group.extensionIds.includes(relative) ? `${relative}/` : relative;
      }),
    }),
  );
  const bunInvocations: typeof invocations = [];
  return { group, invocations, bunInvocations };
}

function combineSinglePluginGroups(
  preparedGroups: ReturnType<typeof preparePlanGroup>[],
  vitestArgs: string[],
  env: NodeJS.ProcessEnv,
  homeMode: VitestBatchRunParams["homeMode"],
): ReturnType<typeof preparePlanGroup>[] {
  const worker = preparedGroups.find(({ group }) => group.config === DATABASE_WORKER_CONFIG);
  const owner = preparedGroups.find(({ group }) => group.config !== DATABASE_WORKER_CONFIG);
  if (
    preparedGroups.length !== 2 ||
    !worker ||
    !owner ||
    shouldSplitExtensionTestProcesses(DATABASE_WORKER_CONFIG, vitestArgs)
  ) {
    return preparedGroups;
  }
  const targets = [
    ...new Set(
      preparedGroups.flatMap(({ invocations }) =>
        invocations.flatMap((invocation) => invocation.targets),
      ),
    ),
  ];
  const config = "test/vitest/vitest.database-worker-watch.config.ts";
  return [
    {
      group: { ...owner.group, config },
      bunInvocations: preparedGroups.flatMap((group) => group.bunInvocations),
      invocations:
        targets.length === 0
          ? []
          : [
              {
                config,
                args: relativizeExtensionVitestArgs(vitestArgs),
                targets: targets.filter(
                  (target) =>
                    !targets.some(
                      (root) =>
                        root !== target &&
                        target.startsWith(root.endsWith("/") ? root : `${root}/`),
                    ),
                ),
                env: {
                  ...createGroupEnv({
                    baseEnv: env,
                    group: { ...owner.group, config },
                    watchMode: resolveExplicitVitestMode(["run", ...vitestArgs]) === "watch",
                  }),
                  [DATABASE_WORKER_WATCH_OWNER_ENV_KEY]: owner.group.config,
                  [DATABASE_WORKER_WATCH_TESTS_ENV_KEY]: JSON.stringify(worker.group.roots),
                },
                homeMode,
              },
            ],
    },
  ];
}

async function runPlanGroup(
  { group, invocations }: ReturnType<typeof preparePlanGroup>,
  runGroup: (params: ReturnType<typeof preparePlanGroup>["invocations"][number]) => Promise<number>,
  allowEmptyAfterExclude: boolean,
  isCancelled: () => boolean,
) {
  if (invocations.length === 0) {
    console.error(`[test-extension-batch] ${group.config}: no test files remain after excludes`);
    return allowEmptyAfterExclude ? 0 : 1;
  }
  let finalExitCode = 0;
  for (const [index, invocation] of invocations.entries()) {
    if (isCancelled()) {
      break;
    }
    console.log(
      `[test-extension-batch] ${invocation.config}${invocation.env.OPENCLAW_VITEST_RUNTIME === "bun" ? " [bun]" : ""}: ${group.extensionIds.join(", ")} (${invocation.targets.length} targets${invocations.length > 1 ? `, chunk ${index + 1}/${invocations.length}` : ""})`,
    );
    const exitCode = await runGroup(invocation);
    finalExitCode = mergeVitestExitCodes(finalExitCode, exitCode);
    if (exitCode !== 0 && exitCode !== 1) {
      break;
    }
  }
  return finalExitCode;
}

export async function runExtensionBatchPlan(
  batchPlan: ExtensionBatchPlan,
  params: {
    allowEmptyAfterExclude?: boolean;
    expandExactExcludes?: boolean;
    env?: NodeJS.ProcessEnv;
    runGroup?: (params: VitestBatchRunParams) => Promise<number>;
    vitestArgs?: string[];
  } = {},
) {
  const suppliedEnv = params.env ?? process.env;
  const runtimePolicy = resolveCiTestRuntimePolicy(suppliedEnv);
  const allRuntimes = runtimePolicy === "bun-all" || runtimePolicy === "dual-all";
  const selectedRuntime = suppliedEnv.OPENCLAW_CI_TEST_RUNTIME?.trim();
  // Validate the internal job selector even when this plan has no invocations.
  filterCiTestRuntimeSelections([], suppliedEnv);
  const env = allRuntimes
    ? { ...suppliedEnv, OPENCLAW_VITEST_RUNTIME: selectedRuntime || "node" }
    : suppliedEnv;
  const vitestArgs = params.vitestArgs ?? [];
  // Single-plugin CLI historically leaves exact exclusions to Vitest.
  const exactExcludePaths =
    params.expandExactExcludes === false
      ? new Set<string>()
      : parseExactVitestExcludePaths(vitestArgs);
  const runGroup = params.runGroup ?? runVitestBatch;
  const parallelism = resolveExtensionBatchParallelism(batchPlan.planGroups.length, env);
  const orderedGroups = orderPlanGroups(batchPlan.planGroups, parallelism);
  const allowEmptyAfterExclude = params.allowEmptyAfterExclude ?? false;

  if (parallelism > 1) {
    console.log(`[test-extension-batch] Running up to ${parallelism} config groups in parallel`);
  }

  const leafGroups = orderedGroups.map((group) =>
    preparePlanGroup(group, env, vitestArgs, exactExcludePaths),
  );
  const leafInvocations = leafGroups.flatMap((group) => group.invocations);
  const cwd = path.resolve(import.meta.dirname, "..");
  const homeMode = combineTestHomeSelections(
    leafInvocations.map(({ config, args, targets, env: invocationEnv }) =>
      resolveVitestHomeSelection(["--config", config, ...args, ...targets], {
        cwd,
        env: invocationEnv,
      }),
    ),
  );
  // Admit the whole selection before report or runtime preparation can import code.
  assertTestHomeSelection(env, homeMode);
  if (allRuntimes || selectedRuntime) {
    for (const leaf of leafGroups) {
      const selections = leaf.invocations.flatMap((invocation) =>
        filterCiTestRuntimeSelections(
          resolveCiTestRuntimeSelections(
            {
              configs: [invocation.config],
              includePatterns: invocation.targets.map((target) =>
                path.posix.join("extensions", target),
              ),
              vitestArgs: invocation.args,
              env: invocation.env,
            },
            runtimePolicy,
          ),
          suppliedEnv,
        ).map((selection) => {
          const cache = invocation.env[FS_MODULE_CACHE_PATH_ENV_KEY];
          return Object.assign({}, invocation, {
            args: [
              ...relativizeExtensionVitestArgs(selection.vitestArgs ?? []),
              ...invocation.args,
            ],
            targets:
              selection.includePatterns?.map((file) => relativizeExtensionVitestPath(file)) ??
              invocation.targets,
            env: {
              ...invocation.env,
              ...selection.env,
              OPENCLAW_VITEST_RUNTIME: selection.runtime,
              ...(selection.runtime === "bun" && cache
                ? { [FS_MODULE_CACHE_PATH_ENV_KEY]: `${path.resolve(cache)}-bun` }
                : {}),
            },
          });
        }),
      );
      leaf.bunInvocations = selections.filter(
        (invocation) => invocation.env.OPENCLAW_VITEST_RUNTIME === "bun",
      );
      leaf.invocations = selections.filter(
        (invocation) => invocation.env.OPENCLAW_VITEST_RUNTIME === "node",
      );
    }
  }
  // Prepare filtered leaf selections before single-plugin aggregation loses their exact targets.
  const preparationInvocations = leafGroups.flatMap((group) => [
    ...group.invocations,
    ...group.bunInvocations,
  ]);
  const preparedGroups =
    batchPlan.extensionCount === 1 && !allRuntimes && !selectedRuntime
      ? combineSinglePluginGroups(leafGroups, vitestArgs, env, homeMode)
      : // Skip absent runtime members, but keep genuinely empty exclusions for their normal outcome.
        leafGroups.filter(
          (group) =>
            !selectedRuntime ||
            group.invocations.length > 0 ||
            group.bunInvocations.length > 0 ||
            !leafInvocations.some((invocation) => invocation.config === group.group.config),
        );
  if (preparedGroups.length === 0) {
    return 0;
  }
  const phases =
    runtimePolicy === "dual-all" && !selectedRuntime
      ? [
          preparedGroups,
          preparedGroups
            .filter((group) => group.bunInvocations.length > 0)
            .map((group) => Object.assign({}, group, { invocations: group.bunInvocations })),
        ]
      : [
          preparedGroups.map((group) =>
            Object.assign({}, group, {
              invocations: [...group.invocations, ...group.bunInvocations],
            }),
          ),
        ];
  const invocations = phases.flatMap((groups) => groups.flatMap((group) => group.invocations));
  const reports = await createVitestReportOwner(
    invocations.map((invocation) => ({
      config: invocation.config,
      args: ["run", "--config", invocation.config, ...invocation.args, ...invocation.targets],
    })),
    cwd,
  );
  const termination: { signal: NodeJS.Signals | null } = { signal: null };
  const parentWorkers = getVitestWorkerDescriptor();
  // One upstream loan serves every group and the final report replay.
  const workers =
    parentWorkers && resolveExplicitVitestMode(["run", ...vitestArgs]) !== "watch"
      ? createVitestWorkerRun(env, parentWorkers)
      : undefined;
  const onSignal = (value: NodeJS.Signals) => {
    termination.signal ??= value;
  };
  if (reports || workers) {
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
  }
  // Only the native joined process path can publish invocation evidence.
  const nativeEvidence =
    isCiLikeEnv(env) &&
    !params.runGroup &&
    !reports &&
    resolveExplicitVitestMode(["run", ...vitestArgs]) !== "watch";
  let completedInvocations = 0;
  let failedInvocations = 0;
  let reportFailure: string | undefined;
  let exitCode = 0;
  let stopScheduling = false;
  const runInvocation = async (
    invocation: ReturnType<typeof preparePlanGroup>["invocations"][number],
  ) => {
    let attempt: ReturnType<NonNullable<VitestReportOwner>["attempt"]> | undefined;
    try {
      attempt = reports?.attempt(invocations.indexOf(invocation), invocation.args);
      if (!attempt) {
        const code = await runGroup({
          ...invocation,
          workerRun: workers,
          ...(nativeEvidence
            ? { evidenceLabel: `extension:${invocations.indexOf(invocation)}` }
            : {}),
          ...(workers || nativeEvidence
            ? {
                onComplete: (value: VitestReportOutcome) => {
                  termination.signal ??= value.signal;
                  if (!value.signal && (value.code === 0 || value.code === 1)) {
                    completedInvocations++;
                    failedInvocations += Number(value.code === 1);
                  }
                },
              }
            : {}),
        });
        exitCode = mergeVitestExitCodes(exitCode, code);
        stopScheduling ||= code !== 0 && code !== 1;
        return code;
      }
      let outcome: VitestReportOutcome | undefined;
      const code = await runGroup({
        ...invocation,
        workerRun: workers,
        args: attempt.args,
        onComplete(value) {
          outcome = value;
          termination.signal ??= value.signal;
        },
      });
      exitCode = mergeVitestExitCodes(exitCode, code);
      attempt.complete(outcome ?? { code, signal: null });
      if (code !== 0 && code !== 1) {
        stopScheduling = true;
      }
      return code;
    } catch (error) {
      stopScheduling = true;
      attempt?.fail(error);
      throw error;
    }
  };
  try {
    // No reader may start while a shared generation is being replaced. Select
    // from the exact emitted chunks, including existing exact-exclude expansion.
    const preparationCode = await prepareVitestRuntime(
      preparationInvocations.flatMap(({ config, args, targets, env: invocationEnv }) =>
        resolveVitestRuntimeCliSelections(config, [...args, ...targets], invocationEnv),
      ),
      env,
    );
    if (preparationCode !== 0) {
      exitCode = vitestInfrastructureExitCode(preparationCode);
      reportFailure = "Runtime preparation failed; invocations unstarted";
      return exitCode;
    }
    for (const groups of phases) {
      await runVitestPlans(groups, {
        concurrency: parallelism,
        shouldStop: () =>
          stopScheduling ||
          (exitCode !== 0 &&
            batchPlan.extensionCount > 1 &&
            runtimePolicy !== "dual-all" &&
            !shouldContinueVitestFailures(env)) ||
          termination.signal !== null,
        run: async (group) => {
          const code = await runPlanGroup(
            group,
            runInvocation,
            allowEmptyAfterExclude,
            () => stopScheduling || termination.signal !== null,
          );
          exitCode = mergeVitestExitCodes(exitCode, code);
        },
      });
    }
  } catch (error) {
    reportFailure = String(error);
    // The CLI catch must retain settled native results when a peer rejects.
    process.exitCode = mergeVitestExitCodes(
      Number(process.exitCode ?? 0),
      vitestInfrastructureExitCode(exitCode),
    );
    throw error;
  } finally {
    try {
      if (reports) {
        try {
          const reportCode = await reports.finish(
            async (mergeArgs) => {
              const args = mergeArgs.slice(1);
              const configIndex = args.indexOf("--config");
              const config = args.splice(configIndex, 2)[1]!;
              let outcome: VitestReportOutcome | undefined;
              const code = await runVitestBatch({
                config,
                args,
                targets: [],
                env,
                homeMode,
                workerRun: workers,
                onComplete(value) {
                  outcome = value;
                  termination.signal ??= value.signal;
                },
              });
              return outcome ?? { code, signal: null };
            },
            termination.signal ? `Cancelled by ${termination.signal}` : reportFailure,
          );
          exitCode = mergeVitestExitCodes(exitCode, reportCode);
        } catch (error) {
          exitCode = vitestInfrastructureExitCode(exitCode);
          console.error(error);
        }
      }
    } finally {
      try {
        await workers?.dispose({ interrupted: Boolean(termination.signal) });
      } catch (error) {
        // Keep the recorded native outcome when inherited worker cleanup also fails.
        exitCode = vitestInfrastructureExitCode(exitCode);
        console.error(error);
      } finally {
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
        if (termination.signal) {
          process.kill(process.pid, termination.signal);
          // Keep the loop alive for dependency signal handlers to finish cleanup
          // and re-raise; a numeric return can win the race with signal delivery.
          await waitForever();
        }
      }
    }
  }
  if (
    nativeEvidence &&
    !termination.signal &&
    !reportFailure &&
    completedInvocations === invocations.length &&
    completedInvocations > 0 &&
    (exitCode === 0 || exitCode === 1)
  ) {
    console.log(
      `[shard:completion] ${JSON.stringify({
        version: 1,
        planned: invocations.length,
        completed: completedInvocations,
        invocations: invocations.length,
        failedInvocations,
      })}`,
    );
  }
  return exitCode;
}

export async function runExtensionBatch() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
    printUsage();
    return;
  }

  const allowNoTests = rawArgs.includes(ALLOW_NO_TESTS_FLAG);
  const allowEmptyAfterExclude = rawArgs.includes(ALLOW_EMPTY_AFTER_EXCLUDE_FLAG);
  const controlArgs = new Set([ALLOW_NO_TESTS_FLAG, ALLOW_EMPTY_AFTER_EXCLUDE_FLAG]);
  const args = rawArgs.filter((arg) => !controlArgs.has(arg));
  const { extensionIds, passthroughArgs: vitestArgs } = parseExtensionIds(args);
  if (extensionIds.length === 0) {
    printUsage();
    process.exit(1);
  }

  const batchPlan = resolveExtensionBatchPlan({ cwd: process.cwd(), extensionIds });
  const noTestExtensionIds = batchPlan.noTestExtensionIds ?? [];
  if (noTestExtensionIds.length > 0 && !allowNoTests) {
    console.error(
      `[test-extension-batch] No tests found for requested extension(s): ${noTestExtensionIds.join(", ")}`,
    );
    process.exit(1);
  }
  if (!batchPlan.hasTests) {
    console.error("[test-extension-batch] No tests found for the requested extensions.");
    if (!allowNoTests) {
      process.exit(1);
    }
    return;
  }

  console.log(
    `[test-extension-batch] Running ${batchPlan.testFileCount} test files across ${batchPlan.extensionCount} extensions`,
  );

  const exitCode = await runExtensionBatchPlan(batchPlan, {
    allowEmptyAfterExclude,
    env: process.env,
    vitestArgs,
  });
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}
