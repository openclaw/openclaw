import type { SpawnOptions } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { assertTestHomeSelection, combineTestHomeSelections } from "../test/test-home-policy.mts";
import { loadPatternListFromEnv } from "../test/vitest/vitest.pattern-file.ts";
import { formatMs } from "./lib/check-timing-summary.mts";
import { isExclusiveCiTestConfig } from "./lib/local-check-runtime.mts";
import { signalExitCode } from "./lib/managed-child-process.mts";
import { readProcessMemoryCapacity } from "./lib/process-memory.mts";
import { findRepoRoot, resolveRepoRoot } from "./lib/repo-root.mjs";
import {
  prepareE2eVitestRuntime,
  useE2eSource,
  prepareVitestRuntime,
  resolveVitestCliEntry,
} from "./lib/vitest-build-prerequisites.mts";
import { createVitestCacheSlots } from "./lib/vitest-cache-slots.mts";
import { hasNonRunVitestSubcommand } from "./lib/vitest-cli-mode.mts";
import { parseVitestExecutionArgs } from "./lib/vitest-cli.mts";
import { resolveVitestHomeSelection } from "./lib/vitest-home-selection.mts";
import {
  isCiLikeEnv,
  resolveLocalFullSuiteProfile,
  shouldContinueVitestFailures,
} from "./lib/vitest-local-scheduling.mts";
import { resolveVitestNodeArgs } from "./lib/vitest-node-args.mts";
import {
  VITEST_INFRASTRUCTURE_EXIT_CODE,
  mergeVitestExitCodes,
  vitestInfrastructureExitCode,
} from "./lib/vitest-outcome.mts";
import { resolveCiVitestPlanConcurrency, runVitestPlans } from "./lib/vitest-plan-scheduling.mts";
import { resolveVitestProcessEnv } from "./lib/vitest-process-env.mts";
import type { exitVitestBySignal } from "./lib/vitest-process.mts";
import {
  createVitestReportOwner,
  canParallelizeVitestOutput,
  writeEmptyVitestListing,
  type VitestReportOwner,
} from "./lib/vitest-report-owner.mts";
import {
  resolveVitestRuntimeCliSelections,
  shouldPrepareVitestCoreWorkers,
  selectVitestWorkerPreset,
  canRunE2eFromSource,
  canUseRuntimeVitestWorkers,
  shouldUseToolingOnlyVitestWorkers,
} from "./lib/vitest-runtime-selection.mts";
import {
  createShardTimingSample,
  readShardTimings,
  writeShardTimings,
} from "./lib/vitest-shard-timings.mts";
import { getVitestWorkerDescriptor } from "./lib/vitest-worker-descriptor.mts";
import { createVitestWorkerRun, type VitestWorkerRun } from "./lib/vitest-worker-run.mts";
import {
  resolveVitestSpawnParams,
  spawnWatchedVitestProcess,
  type VitestCliLaunch,
} from "./run-vitest.mts";
import {
  applyDefaultVitestCachePaths,
  applyDefaultVitestNoOutputTimeout,
  applyFullExtensionsHeapBudget,
  applyParallelVitestCachePaths,
  buildFullSuiteVitestRunPlans,
  createVitestArgs,
  createVitestPreflightPnpmArgs,
  createVitestRunSpecs,
  findUnmatchedExplicitTestTargets,
  formatFailedShardDigest,
  formatNoChangedTestTargetLines,
  isTestFileTarget,
  listFullExtensionVitestProjectConfigs,
  listUnrunnableVitestConfigTargets,
  orderFullSuiteSpecsForParallelRun,
  parseTestProjectsArgs,
  resolveParallelFullSuiteConcurrency,
  resolveChangedTestTargetPlanForArgs,
  type FailedVitestShard,
  type VitestRunSpec as BaseVitestRunSpec,
  type VitestCacheAssignment,
  writeVitestIncludeFile,
} from "./test-projects.test-support.mts";
import { shouldUseDetachedVitestProcessGroup } from "./vitest-process-group.mts";

type VitestRunSpec = BaseVitestRunSpec & {
  timingIncludePatterns?: string[];
  continueOnFailure?: boolean;
  reportIndex?: number;
  workerRun?: VitestWorkerRun;
  cliLaunch?: VitestCliLaunch;
  cacheAssignment?: VitestCacheAssignment;
  fsModuleCache?: boolean;
  recordDependencies?: boolean;
  nonRunCommand?: boolean;
};
type VitestCommandOutcome = Awaited<ReturnType<typeof runPnpmSpecCommand>>;

type ShardTiming = NonNullable<ReturnType<typeof createShardTimingSample>>;

function assertCacheLeaseJoined(spec: VitestRunSpec, result: VitestCommandOutcome) {
  if (
    spec.cacheAssignment?.kind === "scheduler" &&
    spec.cacheAssignment.leased &&
    !result.groupJoined
  ) {
    throw new Error("Cannot continue a Vitest cache lease without verified group completion");
  }
}

function printHelp() {
  console.log(`Usage: node scripts/test-projects.mts [--changed <base>] [--watch] [targets...] [-- vitest-args...]

Runs the Vitest project shards that own the requested targets. With no targets,
this runs the full local suite. Use explicit targets for local edit loops.`);
}

function cleanupVitestRunSpec(spec: VitestRunSpec) {
  if (!spec.includeFilePath) {
    return;
  }
  try {
    fs.rmSync(spec.includeFilePath, { force: true });
  } catch {}
}

async function runPnpmSpecCommand(
  spec: VitestRunSpec,
  pnpmArgs: string[],
  workerRun?: VitestWorkerRun,
  homeMode?: Parameters<typeof spawnWatchedVitestProcess>[0]["homeMode"],
  cliLaunch?: VitestCliLaunch,
) {
  let noOutputTimedOut = false;
  const { completion, getForwardedSignal } = spawnWatchedVitestProcess({
    workerRun,
    cliLaunch,
    homeMode,
    pnpmArgs,
    env: spec.env,
    onNoOutputTimeout: () => {
      noOutputTimedOut = true;
    },
    spawnParams: {
      cwd: process.cwd(),
      ...resolveVitestSpawnParams(spec.env),
      stdio: ["inherit", "pipe", "pipe"] satisfies SpawnOptions["stdio"],
    },
  });
  const { code, signal, groupJoined } = await completion.catch((error: unknown) => {
    throw error instanceof Error ? error : new Error(String(error));
  });
  const exitSignal = getForwardedSignal() ?? signal;
  return {
    code: exitSignal ? signalExitCode(exitSignal) : (code ?? VITEST_INFRASTRUCTURE_EXIT_CODE),
    exitedNormally: typeof code === "number" && !exitSignal,
    noOutputTimedOut,
    signal: exitSignal,
    groupJoined,
  };
}

async function runVitestSpec(
  spec: VitestRunSpec,
  reports: VitestReportOwner,
  observe: (outcome: VitestCommandOutcome) => void,
) {
  let preflightJoined = true;
  if (spec.includeFilePath && spec.includePatterns) {
    writeVitestIncludeFile(spec.includeFilePath, spec.includePatterns, {
      expandGlobs: !spec.watchMode,
    });
  }
  try {
    if (spec.preflightPnpmArgs) {
      console.error(`[test] preflight ${spec.config}`);
      const preflightResult = await runPnpmSpecCommand(
        spec,
        spec.preflightPnpmArgs,
        undefined,
        "tooling",
      );
      preflightJoined = preflightResult.groupJoined;
      if (preflightResult.code !== 0 || preflightResult.signal) {
        return { ...preflightResult, code: vitestInfrastructureExitCode(preflightResult.code) };
      }
      assertCacheLeaseJoined(spec, preflightResult);
    }
    const attempt = reports?.attempt(spec.reportIndex!, spec.pnpmArgs);
    try {
      const result = await runPnpmSpecCommand(
        spec,
        attempt?.args ?? spec.pnpmArgs,
        spec.workerRun,
        undefined,
        spec.cliLaunch,
      );
      observe(result);
      attempt?.complete(result);
      return { ...result, groupJoined: preflightJoined && result.groupJoined };
    } catch (error) {
      attempt?.fail(error);
      throw error;
    }
  } finally {
    cleanupVitestRunSpec(spec);
  }
}

function applyDefaultParallelVitestWorkerBudget(
  specs: VitestRunSpec[],
  env: NodeJS.ProcessEnv,
  concurrency: number,
) {
  if (env.OPENCLAW_VITEST_MAX_WORKERS || env.OPENCLAW_TEST_WORKERS || isCiLikeEnv(env)) {
    return specs;
  }
  const { vitestMaxWorkers } = resolveLocalFullSuiteProfile(env);
  return specs.map((spec) => ({
    ...spec,
    env: {
      ...spec.env,
      OPENCLAW_VITEST_MAX_WORKERS: String(
        isExclusiveCiTestConfig(spec.config) ? concurrency : vitestMaxWorkers,
      ),
    },
  }));
}

async function runLoggedVitestSpec(
  spec: VitestRunSpec,
  reports: VitestReportOwner,
  observe: (outcome: VitestCommandOutcome) => void,
) {
  console.error(`[test] starting ${spec.config}`);
  const startedAt = performance.now();
  const result = await runVitestSpec(spec, reports, observe);
  const durationMs = performance.now() - startedAt;
  if (result.noOutputTimedOut) {
    console.error(`[test] ${spec.config} exceeded no-output timeout`);
    return {
      ...result,
      code: vitestInfrastructureExitCode(result.code),
      signal: null,
      timing: null,
    };
  }
  if (result.signal) {
    console.error(`[test] ${spec.config} exited by signal ${result.signal}`);
    return { ...result, timing: null };
  }
  return {
    ...result,
    timing: createShardTimingSample(
      {
        ...spec,
        nonRunCommand: hasNonRunVitestSubcommand(
          spec.pnpmArgs.slice(spec.pnpmArgs.indexOf(resolveVitestCliEntry()) + 1),
        ),
      },
      durationMs,
    ),
  };
}

function isFullExtensionsProjectRun(specs: VitestRunSpec[]) {
  const fullExtensionProjectConfigs = new Set(listFullExtensionVitestProjectConfigs());
  return (
    specs.length > 1 &&
    specs.every(
      (spec) =>
        !spec.watchMode &&
        spec.includePatterns === null &&
        fullExtensionProjectConfigs.has(spec.config),
    )
  );
}

function printNoChangedTestTargets(skippedBroadFallbackPaths: string[]) {
  for (const line of formatNoChangedTestTargetLines(skippedBroadFallbackPaths)) {
    console.error(line);
  }
}

async function runVitestSpecs(
  specs: VitestRunSpec[],
  concurrency: number,
  reports: VitestReportOwner,
  termination: { signal: NodeJS.Signals | null; exitCode: number },
  automatic = false,
  continueOnFailure = false,
  stopOnFailure = false,
) {
  let stopScheduling = false;
  let completed = 0;
  const failures: FailedVitestShard[] = [];
  const timings: ShardTiming[] = [];
  const withCacheSlot = createVitestCacheSlots();
  await runVitestPlans(specs, {
    concurrency,
    isExclusive: (spec) => isExclusiveCiTestConfig(spec.config),
    shouldStop: () => stopScheduling || Boolean(termination.signal),
    run: async (spec, index) => {
      let result: Awaited<ReturnType<typeof runLoggedVitestSpec>>;
      try {
        result = await withCacheSlot(spec, (assigned) => {
          if (termination.signal) {
            cleanupVitestRunSpec(assigned);
            const code = signalExitCode(termination.signal);
            termination.exitCode = mergeVitestExitCodes(termination.exitCode, code);
            return Promise.resolve({
              code,
              signal: termination.signal,
              exitedNormally: false,
              noOutputTimedOut: false,
              groupJoined: true,
              timing: null,
            });
          }
          return runLoggedVitestSpec(assigned, reports, (outcome) => {
            termination.exitCode = mergeVitestExitCodes(termination.exitCode, outcome.code);
            if (!outcome.noOutputTimedOut) {
              termination.signal ??= outcome.signal;
            }
          });
        });
      } catch (error) {
        stopScheduling = true;
        throw error;
      }
      if (result.signal) {
        termination.signal ??= result.signal;
        stopScheduling = true;
      }
      if (automatic && !result.groupJoined) {
        throw new Error("Automatic Vitest plan descendant completion is unverified");
      }
      completed += 1;
      if (result.code !== 0) {
        termination.exitCode = mergeVitestExitCodes(termination.exitCode, result.code);
        const continueOrdinaryFailure =
          continueOnFailure &&
          result.exitedNormally &&
          (result.groupJoined || process.platform === "win32") &&
          !result.noOutputTimedOut;
        if (
          result.code !== 1 ||
          (!continueOrdinaryFailure &&
            (automatic ||
              ((concurrency === 1 || stopOnFailure) && spec.continueOnFailure !== true)))
        ) {
          stopScheduling = true;
        }
        failures.push({
          code: result.code,
          config: spec.config,
          includePatterns: spec.includePatterns,
          noOutputTimedOut: result.noOutputTimedOut,
          order: index,
          signal: result.signal,
        });
      }
      if (result.timing) {
        timings.push(result.timing);
      }
    },
  });
  return { failures, timings, stopScheduling, completed };
}

export async function runTestProjects(
  exitBySignal: typeof exitVitestBySignal,
  args: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  cliLaunch?: VitestCliLaunch,
) {
  const suiteStartedAt = performance.now();
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    printHelp();
    return;
  }
  const baseEnv = resolveVitestProcessEnv(env);
  const { targetArgs, forwardedArgs, nonTargetArgs, nativeCommand } = parseTestProjectsArgs(
    args,
    process.cwd(),
  );
  const unmatchedExplicitTargets = findUnmatchedExplicitTestTargets(args, process.cwd());
  const unrunnableConfigs = listUnrunnableVitestConfigTargets(targetArgs, process.cwd());
  if (unmatchedExplicitTargets.length > 0 || unrunnableConfigs.length > 0) {
    for (const unmatched of unmatchedExplicitTargets) {
      const suffix = unmatched.includePattern ? ` (tried: ${unmatched.includePattern})` : "";
      console.error(
        `[test] explicit test target matched no test files: ${unmatched.target}${suffix}`,
      );
    }
    for (const config of unrunnableConfigs) {
      console.error(
        `[test] ${config} cannot run through test-projects; no tests were started. If it is a standalone config, use \`node scripts/run-vitest.mjs ${nativeCommand === "list" ? "list" : "run"} --config <config>\` with the working directory, build and environment it needs.`,
      );
    }
    printTestSummary(
      "failed",
      unmatchedExplicitTargets.length > 0 ? 1 : 0,
      performance.now() - suiteStartedAt,
    );
    process.exitCode = 1;
    return;
  }
  const changedTargetPlan =
    targetArgs.length === 0
      ? resolveChangedTestTargetPlanForArgs(args, process.cwd(), undefined, { env: baseEnv })
      : null;
  const changedTargetArgs =
    changedTargetPlan && changedTargetPlan.mode !== "broad" ? changedTargetPlan.targets : null;
  const rawRunSpecs: VitestRunSpec[] =
    targetArgs.length === 0 && changedTargetArgs === null
      ? buildFullSuiteVitestRunPlans(args, process.cwd()).map((plan) => ({
          config: plan.config,
          timingTargets: plan.timingTargets,
          continueOnFailure: true,
          env: baseEnv,
          includeFilePath: null,
          includePatterns: null,
          pnpmArgs: createVitestArgs({
            ...plan,
            env: baseEnv,
            nativeCommand,
          }),
          preflightPnpmArgs: createVitestPreflightPnpmArgs(plan.config),
          watchMode: plan.watchMode,
        }))
      : createVitestRunSpecs(args, {
          baseEnv,
          cwd: process.cwd(),
          changedTargetArgs,
        });
  const inheritedIncludePatterns = rawRunSpecs.some((spec) => !spec.includeFilePath)
    ? loadPatternListFromEnv("OPENCLAW_VITEST_INCLUDE_FILE", baseEnv)
    : null;
  for (const spec of rawRunSpecs) {
    spec.cliLaunch = cliLaunch;
    if (!spec.includeFilePath && inheritedIncludePatterns !== null) {
      spec.timingIncludePatterns = inheritedIncludePatterns;
    }
  }
  const runSpecs: VitestRunSpec[] = applyDefaultVitestCachePaths(
    applyDefaultVitestNoOutputTimeout(
      applyFullExtensionsHeapBudget(rawRunSpecs, { env: baseEnv }),
      {
        env: baseEnv,
      },
    ),
    { cwd: process.cwd(), env: baseEnv },
  );

  if (runSpecs.length === 0) {
    if (targetArgs.length === 0) {
      printNoChangedTestTargets(changedTargetPlan?.skippedBroadFallbackPaths ?? []);
    }
    const listingCode = await writeEmptyVitestListing(forwardedArgs, process.cwd());
    if (listingCode !== null) {
      process.exitCode = listingCode;
      printTestSummary(
        listingCode === 0 ? "passed" : "failed",
        0,
        performance.now() - suiteStartedAt,
      );
      return;
    }
    if (targetArgs.length > 0) {
      const files = loadPatternListFromEnv("OPENCLAW_VITEST_INCLUDE_FILE", baseEnv);
      const selection = files ? ` (files: ${files.join(", ") || "none"})` : "";
      console.error(`[test] planned 0 test runs for ${targetArgs.join(", ")}${selection}`);
      process.exitCode = 1;
      printTestSummary("failed", 0, performance.now() - suiteStartedAt);
      return;
    }
    printTestSummary("skipped", 0, performance.now() - suiteStartedAt);
    return;
  }

  if (cliLaunch?.maxInvocations !== undefined && runSpecs.length > cliLaunch.maxInvocations) {
    throw new Error(
      `Profiling needs ${runSpecs.length} test invocations. Narrow the selection or use an explicit --config for a native multi-project run.`,
    );
  }
  if (cliLaunch && runSpecs.some((spec) => spec.preflightPnpmArgs)) {
    throw new Error(
      "Profiling does not provision test environments; prepare the suite prerequisites and use an explicit --config.",
    );
  }
  const { prepareProtocolValidators } = await import("./prepare-protocol-validators.mjs");
  prepareProtocolValidators(
    "available",
    findRepoRoot(process.cwd()) ?? resolveRepoRoot(import.meta.url),
  );
  const { parseCLI } = await import("vitest/node");
  let exactTargetRun = false;
  const selectedTargets = changedTargetArgs ?? targetArgs;
  if (
    selectedTargets.length &&
    !runSpecs.some((spec) => spec.watchMode) &&
    !hasNonRunVitestSubcommand(forwardedArgs)
  ) {
    const execution = parseVitestExecutionArgs(
      nativeCommand === "run" ? forwardedArgs : ["run", ...forwardedArgs],
      parseCLI,
    );
    const filters = changedTargetArgs ?? execution?.filter ?? [];
    if (
      execution &&
      !execution.options.watch &&
      execution.options.run !== false &&
      filters.length > 0 &&
      filters.every(
        (file) => isTestFileTarget(file) && /[/\\]/u.test(file) && !/[*?[\]{}]|[@+!]\(/u.test(file),
      )
    ) {
      exactTargetRun = true;
      if (targetArgs.length && !Object.hasOwn(execution.options, "passWithNoTests")) {
        for (const spec of runSpecs) {
          const separator = spec.pnpmArgs.indexOf("--");
          spec.pnpmArgs.splice(
            separator < 0 ? spec.pnpmArgs.length : separator,
            0,
            "--passWithNoTests=false",
          );
        }
      }
    }
  }

  runSpecs.forEach((spec, index) => {
    spec.reportIndex = index;
  });
  const homeMode = combineTestHomeSelections(
    runSpecs.map((spec) => resolveVitestHomeSelection(spec.pnpmArgs, { env: spec.env })),
  );
  assertTestHomeSelection(baseEnv, homeMode);
  const reports = await createVitestReportOwner(
    runSpecs.map((spec) => ({
      config: spec.config,
      includePatterns: spec.includePatterns,
      args: spec.pnpmArgs.slice(spec.pnpmArgs.indexOf(resolveVitestCliEntry()) + 1),
    })),
    process.cwd(),
  );
  const termination: { signal: NodeJS.Signals | null; exitCode: number } = {
    signal: null,
    exitCode: 0,
  };
  const preparationAbort = new AbortController();
  let preparingWorkers = false;
  let workers: VitestWorkerRun | undefined;
  const onSignal = (signal: NodeJS.Signals) => {
    termination.signal ??= signal;
    preparationAbort.abort();
    if (preparingWorkers) {
      void workers?.dispose().catch(() => {});
    }
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  let reportFailure: string | undefined;
  let printCompletedSummary: (() => void) | undefined;
  try {
    const admitted = runSpecs.map((spec) => {
      const cliArgs = spec.pnpmArgs.slice(spec.pnpmArgs.indexOf(resolveVitestCliEntry()) + 1);
      const execution = parseVitestExecutionArgs(cliArgs, parseCLI);
      spec.fsModuleCache = execution?.options.fsModuleCache;
      spec.recordDependencies = execution?.options.experimental?.recordDependencies;
      spec.nonRunCommand = hasNonRunVitestSubcommand(nonTargetArgs);
      if (!execution || execution.options.fsModuleCachePath !== undefined) {
        spec.cacheAssignment = { kind: "caller" };
      }
      if (!execution) {
        spec.preflightPnpmArgs = null;
      }
      return { spec, cliArgs, execution };
    });
    const runnable = admitted.filter(({ execution }) => execution !== null);
    const e2eRuns = runnable.filter(
      ({ spec }) => spec.config === "test/vitest/vitest.e2e.config.ts",
    );
    const e2eFromSource =
      e2eRuns.length > 0 &&
      e2eRuns.length === runnable.length &&
      e2eRuns.every(({ spec, cliArgs }) =>
        canRunE2eFromSource(cliArgs, spec.env, spec.includePatterns),
      );
    if (e2eRuns.length > 0) {
      const preparedEnv = e2eFromSource ? useE2eSource() : await prepareE2eVitestRuntime(baseEnv);
      for (const { spec } of e2eRuns) {
        spec.env = { ...spec.env, ...preparedEnv };
      }
    }
    const compiled = runnable.filter(
      ({ spec, execution }) => !spec.watchMode && !execution?.options.watch,
    );
    const code = await prepareVitestRuntime(
      runnable.flatMap((entry) => {
        const { spec, cliArgs } = entry;
        const selections = resolveVitestRuntimeCliSelections(
          spec.config,
          cliArgs,
          spec.env,
          !compiled.includes(entry),
        );
        for (const selection of selections) {
          selection.includePatterns = spec.includePatterns;
        }
        return selections;
      }),
      baseEnv,
      { runtimePrepared: e2eRuns.length > 0 && !e2eFromSource, signal: preparationAbort.signal },
    );
    if (code !== 0) {
      printTestSummary("failed", 0, performance.now() - suiteStartedAt);
      process.exitCode = vitestInfrastructureExitCode(code);
      return;
    }

    if (termination.signal) {
      return;
    }
    if (compiled.length) {
      const supportsPreset = (selection: typeof canUseRuntimeVitestWorkers) =>
        compiled.every(
          ({ spec, cliArgs, execution }) =>
            execution &&
            execution.options.root === undefined &&
            execution.options.dir === undefined &&
            execution.options.project === undefined &&
            execution.options.run !== false &&
            selection(
              spec.config,
              cliArgs,
              spec.env,
              execution.options.testNamePattern,
              spec.includePatterns ?? undefined,
            ),
        );
      workers = createVitestWorkerRun(
        baseEnv,
        getVitestWorkerDescriptor(),
        selectVitestWorkerPreset(
          supportsPreset(canUseRuntimeVitestWorkers),
          supportsPreset(shouldUseToolingOnlyVitestWorkers),
          getVitestWorkerDescriptor()?.preset,
        ),
      );
      for (const { spec } of compiled) {
        spec.workerRun = workers;
      }
      if (
        compiled.some(
          ({ spec, cliArgs, execution }) =>
            execution &&
            execution.options.root === undefined &&
            execution.options.dir === undefined &&
            execution.options.project === undefined &&
            execution.options.run !== false &&
            shouldPrepareVitestCoreWorkers(spec.config, cliArgs, spec.env, spec.includePatterns),
        )
      ) {
        preparingWorkers = true;
        try {
          await workers.prepare();
        } finally {
          preparingWorkers = false;
        }
      }
    }
    if (termination.signal) {
      return;
    }
    const isFullSuiteRun =
      targetArgs.length === 0 &&
      changedTargetArgs === null &&
      !runSpecs.some((spec) => spec.watchMode);
    const focusedCiShard =
      !isFullSuiteRun &&
      isCiLikeEnv(baseEnv) &&
      Boolean(baseEnv.OPENCLAW_VITEST_SHARD_NAME?.trim());
    const isExplicitParallelMultiConfigRun =
      Boolean(baseEnv.OPENCLAW_TEST_PROJECTS_PARALLEL) &&
      runSpecs.length > 1 &&
      !runSpecs.some((spec) => spec.watchMode);
    const isParallelShardRun =
      isFullSuiteRun || isFullExtensionsProjectRun(runSpecs) || isExplicitParallelMultiConfigRun;
    const hostedCi = baseEnv.GITHUB_ACTIONS === "true";
    const consoleDefaults =
      !hostedCi &&
      !runSpecs.some((spec) => /e2e|package-contract|tui-pty/u.test(spec.config)) &&
      runnable.every(({ execution }) => {
        const { api, inspect, inspectBrk } = execution!.options;
        return !api && !inspect && !inspectBrk;
      });
    const automatic =
      exactTargetRun &&
      runSpecs.length > 1 &&
      isCiLikeEnv(baseEnv) &&
      !baseEnv.OPENCLAW_TEST_PROJECTS_PARALLEL?.trim() &&
      baseEnv.OPENCLAW_TEST_PROJECTS_SERIAL !== "1" &&
      shouldUseDetachedVitestProcessGroup() &&
      runnable.every(({ execution }) =>
        canParallelizeVitestOutput(execution!.options, reports !== null, consoleDefaults),
      ) &&
      runSpecs.every((spec) => spec.cacheAssignment?.kind === "scheduler");
    let scheduledSpecs = runSpecs;
    const concurrency = automatic
      ? resolveCiVitestPlanConcurrency(runSpecs.length, {
          logicalCpuCount: os.availableParallelism(),
          totalMemoryBytes: os.totalmem(),
          ...(hostedCi ? {} : { memoryCapacityBytes: readProcessMemoryCapacity({}).capacityBytes }),
        })
      : isParallelShardRun
        ? resolveParallelFullSuiteConcurrency(runSpecs.length, baseEnv)
        : 1;
    if (focusedCiShard) {
      console.error(`[test] inner parallelism ${concurrency}`);
    }
    if (automatic) {
      console.error(
        `[test] running ${runSpecs.length} exact-target plans with parallelism ${concurrency} and joined exclusive barriers`,
      );
    } else if (isParallelShardRun) {
      if (!isCiLikeEnv(baseEnv) && runSpecs.length > 1) {
        console.warn(
          `[test] warning: broad local run will start ${runSpecs.length} Vitest shards; use \`pnpm test:changed\` for routine checks.`,
        );
      }
      if (concurrency > 1) {
        const shardTimings = readShardTimings(process.cwd(), baseEnv);
        const orderedSpecs = orderFullSuiteSpecsForParallelRun(runSpecs, shardTimings);
        scheduledSpecs = applyDefaultParallelVitestWorkerBudget(
          applyParallelVitestCachePaths(orderedSpecs, {
            cwd: process.cwd(),
            env: baseEnv,
          }),
          baseEnv,
          concurrency,
        );
        console.error(
          `[test] running ${scheduledSpecs.length} Vitest shards with parallelism ${concurrency}`,
        );
      }
    }

    const result = await runVitestSpecs(
      scheduledSpecs,
      concurrency,
      reports,
      termination,
      automatic,
      shouldContinueVitestFailures(baseEnv),
      focusedCiShard,
    );
    if (concurrency === 1 && termination.signal) {
      return;
    }
    process.exitCode = mergeVitestExitCodes(Number(process.exitCode ?? 0), termination.exitCode);
    if (concurrency > 1 || !result.stopScheduling) {
      writeShardTimings(result.timings, process.cwd(), baseEnv);
    }
    printCompletedSummary = () =>
      printTestSummary(
        process.exitCode ? "failed" : "passed",
        result.completed,
        performance.now() - suiteStartedAt,
        concurrency > 1 ? "Vitest summaries above are per-shard, not aggregate totals." : undefined,
      );
    if (concurrency > 1) {
      for (const line of formatFailedShardDigest(result.failures)) {
        console.error(line);
      }
    }
  } catch (error) {
    reportFailure = String(error);
    process.exitCode = vitestInfrastructureExitCode(
      mergeVitestExitCodes(Number(process.exitCode ?? 0), termination.exitCode),
    );
    throw error;
  } finally {
    try {
      await workers
        ?.dispose({ interrupted: Boolean(termination.signal) })
        .catch((error: unknown) => {
          reportFailure ??= String(error);
          process.exitCode = vitestInfrastructureExitCode(Number(process.exitCode));
          console.error(error);
        });
      if (reports) {
        const reportCode = await reports.finish(
          async (mergeArgs) => {
            const outcome = await runPnpmSpecCommand(
              { ...runSpecs[0]!, env: baseEnv },
              [
                "exec",
                "node",
                ...resolveVitestNodeArgs(baseEnv),
                resolveVitestCliEntry(),
                ...mergeArgs,
              ],
              undefined,
              homeMode,
            );
            termination.signal ??= outcome.signal;
            return outcome;
          },
          termination.signal ? `Cancelled by ${termination.signal}` : reportFailure,
        );
        process.exitCode = mergeVitestExitCodes(Number(process.exitCode ?? 0), reportCode);
      }
      printCompletedSummary?.();
    } finally {
      process.off("SIGTERM", onSignal);
      process.off("SIGINT", onSignal);
      if (termination.signal) {
        await exitBySignal(termination.signal);
      }
    }
  }
}

function printTestSummary(
  status: "failed" | "passed" | "skipped",
  shardCount: number,
  durationMs: number,
  detail?: string,
) {
  const suffix = detail ? `; ${detail}` : "";
  console.error(
    `[test] ${status} ${shardCount} Vitest shard${shardCount === 1 ? "" : "s"} in ${formatMs(durationMs)}${suffix}`,
  );
}
