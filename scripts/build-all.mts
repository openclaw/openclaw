#!/usr/bin/env node
// Builds OpenClaw packages and plugin SDK artifacts with cache-aware orchestration.

import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { isNodeCompilerArg } from "../node-runtime-env.mjs";
import { resolveNodeRuntimeExecutable } from "../src/infra/node-runtime-executable.ts";
import {
  finalizeBuildStepCache,
  resetBuildCacheInputs,
  resolveBuildStepCacheState,
  restoreBuildStepCacheOutputs,
  writeBuildCacheInputs,
  type BuildCacheStep,
} from "./lib/build-artifact-cache.mts";
import { readCurrentGitCommit, resolveBuildIdentityEnvironment } from "./lib/build-identity.mts";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import {
  distArtifactEntryArgs,
  withDistArtifactOwnership,
} from "./lib/dist-artifact-ownership.mts";
import { formatDurationElapsed } from "./lib/format-duration.mts";
import { resolveLiveManagedGatewayDistFence } from "./lib/live-gateway-dist-fence.mts";
import {
  BUILD_STAMP_FILE,
  RUNTIME_POSTBUILD_STAMP_FILE,
  writeBuildStamp,
  writeRuntimePostBuildStamp,
} from "./lib/local-build-metadata.mts";
import { runManagedCommand } from "./lib/managed-child-process.mts";
import type { MemoryLimitParams } from "./lib/process-memory.mts";
import { resolveRunNodeInputSignature } from "./lib/run-node-input-state.mts";
import { preflightInstalledSourceArtifacts } from "./lib/source-update-artifact-preflight.mts";
import { TSDOWN_PACKAGE_CONFIG_GROUP } from "./lib/tsdown-config-groups.mts";
import { resolveTsdownDeclarationGeneratorInputs } from "./lib/tsdown-declaration-generator-inputs.mts";
import {
  TSDOWN_PACKAGE_OUTPUT_ROOTS,
  tsdownPackageOutputRoot,
} from "./lib/tsdown-output-roots.mts";
import {
  TSDOWN_DECLARATION_EXTENSIONS,
  TSDOWN_PACKAGES_CACHE_INPUT,
  listTsdownOutputRoots,
  resolveTsdownBuildPlan,
} from "./tsdown-build.mts";

const nodeBin = resolveNodeRuntimeExecutable() ?? process.execPath;

export type BuildAllStep = BuildCacheStep & { args: string[] };

type BuildAllTiming = { label: string; durationMs: number; status: string };

export type BuildAllResult = {
  exitCode: number;
  timings: BuildAllTiming[];
  admissionRefused?: true;
};
type BuildAllStepParams = {
  env?: NodeJS.ProcessEnv;
  nodeExecPath?: string;
  deferIsolatedAssets?: boolean;
  controlUiAssetsPrepared?: boolean;
};
const RUN_NODE_SKIP_DTS_BUILD_ENV = "OPENCLAW_RUN_NODE_SKIP_DTS_BUILD";
const TSDOWN_AI_OUTPUT_ROOT = tsdownPackageOutputRoot("ai");
const TSDOWN_MAIN_PACKAGE_OUTPUT_ROOTS = TSDOWN_PACKAGE_OUTPUT_ROOTS.filter(
  (root) => root !== TSDOWN_AI_OUTPUT_ROOT,
);
const tsxScript = (script: string, ...args: string[]) => ["--import", "tsx", script, ...args];
const nodeStep = (label: string, args: string[]): BuildAllStep => ({
  label,
  args,
});
const tsxStep = (label: string, script: string, ...args: string[]) =>
  nodeStep(label, tsxScript(script, ...args));
const declarationStep = (
  label: string,
  config: string,
  roots: string[],
  ...args: string[]
): BuildAllStep => ({
  ...tsxStep(label, "scripts/tsdown-build.mts", "--config", config, ...args),
  cache: {
    inputs: (root) => [
      ...resolveTsdownDeclarationGeneratorInputs(root, "scripts/tsdown-build.mts", config),
      "scripts/build-all.mts",
      "tsconfig.packages.json",
      TSDOWN_PACKAGES_CACHE_INPUT,
    ],
    outputs: roots.map((root) => ({ path: root, extensions: TSDOWN_DECLARATION_EXTENSIONS })),
    restore: "always",
    runOnHit: { env: { OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: "1" } },
  },
});
const pluginAssetStep = (phase: "build" | "copy") =>
  nodeStep(`plugins:assets:${phase}`, [
    "--import",
    "./scripts/tsx.mjs",
    "scripts/bundled-plugin-assets.mts",
    "--phase",
    phase,
  ]);
export const BUILD_ALL_STEPS: BuildAllStep[] = [
  nodeStep("runtime:scripts:check", [
    "--import",
    "./scripts/tsx.mjs",
    "scripts/generate-runtime-script-assets.mjs",
    "--check",
  ]),
  nodeStep("native-protocol", ["scripts/prepare-native-protocol.mjs"]),
  nodeStep("clean:dist", [
    "-e",
    'require("node:fs").rmSync("dist", { recursive: true, force: true })',
  ]),
  pluginAssetStep("build"),
  {
    ...tsxStep("tsdown", "scripts/tsdown-build.mts"),
    env: { OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: "1" },
  },
  declarationStep("tsdown-ai", "tsdown.ai.config.ts", [TSDOWN_AI_OUTPUT_ROOT]),
  declarationStep(
    "tsdown-packages",
    "tsdown.config.ts",
    TSDOWN_MAIN_PACKAGE_OUTPUT_ROOTS,
    "--filter",
    TSDOWN_PACKAGE_CONFIG_GROUP,
  ),
  {
    ...tsxStep("write-unified-entry-dts", "scripts/write-unified-entry-dts.ts"),
    env: { OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: "0" },
  },
  tsxStep("external-plugins:local-dist", "scripts/build-external-plugin-local-dist.mts"),
  tsxStep("check-cli-bootstrap-imports", "scripts/check-cli-bootstrap-imports.mts"),
  pluginAssetStep("copy"),
  tsxStep("runtime-postbuild", "scripts/runtime-postbuild.mts"),
  tsxStep("build-stamp", "scripts/build-stamp.mts"),
  tsxStep("runtime-postbuild-stamp", "scripts/runtime-postbuild-stamp.mts"),
  {
    ...tsxStep("write-plugin-sdk-entry-dts", "scripts/write-plugin-sdk-entry-dts.ts"),
    env: { OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: "0" },
  },
  tsxStep("check-plugin-sdk-exports", "scripts/check-plugin-sdk-exports.mts"),
  {
    ...nodeStep("ui:build", ["scripts/ui.js", "build"]),
    env: { OPENCLAW_CONTROL_UI_REQUIRE_PLUGIN_DISTRIBUTIONS: "1" },
    // The UI owner caches its bundles and refreshes release identity before publication.
    cache: undefined,
  },
  tsxStep("write-build-info", "scripts/write-build-info.ts"),
  {
    ...tsxStep("write-cli-startup-metadata", "scripts/write-cli-startup-metadata.ts"),
    cache: {
      inputs: [
        "scripts/write-cli-startup-metadata.ts",
        "scripts/lib/cli-startup-root-help-bundle.ts",
      ],
      outputs: ["dist/cli-startup-metadata.json"],
      restore: "always",
      runOnHit: { finalize: "refresh" },
    },
  },
];

const RUNTIME_SETUP_STEP_LABELS = [
  "external-plugins:local-dist",
  "check-cli-bootstrap-imports",
] as const;
const RUNTIME_FINALIZE_STEP_LABELS = [
  "runtime-postbuild",
  "build-stamp",
  "runtime-postbuild-stamp",
] as const;
const RUNTIME_STEP_LABELS = [...RUNTIME_SETUP_STEP_LABELS, ...RUNTIME_FINALIZE_STEP_LABELS];
const RUNTIME_SOURCE_CHECK_STEP_LABELS = ["runtime:scripts:check"];
const ASSET_RUNTIME_STEP_LABELS = [
  ...RUNTIME_SOURCE_CHECK_STEP_LABELS,
  "plugins:assets:build",
  "tsdown",
  ...RUNTIME_SETUP_STEP_LABELS,
  // Copy after compiler cleanup, before postbuild records the generated asset inventory.
  "plugins:assets:copy",
  ...RUNTIME_FINALIZE_STEP_LABELS,
];
const BUILD_METADATA_STEP_LABELS = ["write-build-info", "write-cli-startup-metadata"] as const;
const FINAL_BUILD_ARTIFACTS_STEP_LABELS = ["ui:build", ...BUILD_METADATA_STEP_LABELS] as const;
// The final runtime pass rewrites package JS without declaration modules, whose
// shared helpers otherwise change chunk boundaries between full/runtime builds.
// Isolated plugin assets finish before declarations capture their inputs.
const PACKAGE_DECLARATION_RUNTIME_STEP_LABELS = ASSET_RUNTIME_STEP_LABELS.flatMap((step) =>
  step === "tsdown" ? ["tsdown-ai", "tsdown-packages", "tsdown"] : [step],
);
// Each package declaration program sees only its own `/// <reference lib>`
// directives; the shared core typecheck admits every directive in the repo.
const CI_ARTIFACT_STEP_LABELS = [
  "native-protocol",
  ...PACKAGE_DECLARATION_RUNTIME_STEP_LABELS,
  "write-plugin-sdk-entry-dts",
  "check-plugin-sdk-exports",
  ...FINAL_BUILD_ARTIFACTS_STEP_LABELS,
];
const FULL_RUNTIME_STEP_LABELS = PACKAGE_DECLARATION_RUNTIME_STEP_LABELS.flatMap((step) =>
  step === "external-plugins:local-dist" ? [step, "write-unified-entry-dts"] : [step],
);
// Ordinary and update builds skip the plugin SDK artifact check; CI artifact and package
// builds run it, so its maintainer budgets never fail a user's build.
const FULL_BUILD_STEP_LABELS = [
  "native-protocol",
  ...FULL_RUNTIME_STEP_LABELS,
  ...FINAL_BUILD_ARTIFACTS_STEP_LABELS,
];
const RUNTIME_ONLY_STEP_LABELS = [
  "native-protocol",
  ...ASSET_RUNTIME_STEP_LABELS,
  "ui:build",
  ...BUILD_METADATA_STEP_LABELS,
];

const BUILD_ALL_PROFILES: Record<string, string[]> = {
  full: [...FULL_BUILD_STEP_LABELS],
  package: [
    "clean:dist",
    "native-protocol",
    ...FULL_RUNTIME_STEP_LABELS,
    "check-plugin-sdk-exports",
    ...FINAL_BUILD_ARTIFACTS_STEP_LABELS,
  ],
  runtime: RUNTIME_ONLY_STEP_LABELS,
  ciArtifacts: [...CI_ARTIFACT_STEP_LABELS],
  // Smoke builds retain typed compilation and publication checks without the UI/metadata tail.
  strictSmoke: [...FULL_RUNTIME_STEP_LABELS, "check-plugin-sdk-exports"],
  pluginSdkStrictSmoke: [
    ...FULL_RUNTIME_STEP_LABELS.filter((step) => !step.startsWith("plugins:assets:")),
    "check-plugin-sdk-exports",
  ],
  gatewayWatch: [...RUNTIME_SOURCE_CHECK_STEP_LABELS, "tsdown", ...RUNTIME_STEP_LABELS],
  qaRuntime: [...ASSET_RUNTIME_STEP_LABELS],
  sourcePerformance: [...ASSET_RUNTIME_STEP_LABELS, "write-build-info"],
  cliStartup: [
    ...RUNTIME_SOURCE_CHECK_STEP_LABELS,
    "tsdown",
    ...RUNTIME_STEP_LABELS,
    "write-cli-startup-metadata",
  ],
};

const FULL_BUILD_PROFILE_STEP_ENV = {
  tsdown: {
    OPENCLAW_PRESERVE_CLI_STARTUP_METADATA: "1",
  },
};
const BUILD_ALL_PROFILE_STEP_ENV: Record<string, Record<string, NodeJS.ProcessEnv>> = {
  full: FULL_BUILD_PROFILE_STEP_ENV,
  package: FULL_BUILD_PROFILE_STEP_ENV,
  ciArtifacts: {
    // PR CI's only package declaration check; an ambient skip must not disable it.
    "tsdown-ai": { OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: "0" },
    "tsdown-packages": { OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: "0" },
    tsdown: {
      // Global declaration emission is ~95% of the tsdown wall clock and PR
      // CI's dist consumers are runtime JS only; the plugin-sdk gate below
      // stages the canonical SDK-only declaration graph instead. Release/package builds
      // (full profile, docker packaging) keep canonical dts.
      OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: "1",
      OPENCLAW_PRESERVE_CLI_STARTUP_METADATA: "1",
    },
  },
  gatewayWatch: {
    tsdown: {
      OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: "1",
    },
    "runtime-postbuild": {
      OPENCLAW_RUNTIME_POSTBUILD_STATIC_ASSETS: "0",
    },
  },
  qaRuntime: {
    tsdown: {
      OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: "1",
    },
  },
  sourcePerformance: {
    tsdown: {
      OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: "1",
    },
  },
  cliStartup: {
    tsdown: {
      OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: "1",
      OPENCLAW_PRESERVE_CLI_STARTUP_METADATA: "1",
    },
    "runtime-postbuild": {
      OPENCLAW_RUNTIME_POSTBUILD_STATIC_ASSETS: "0",
    },
  },
};

function buildAllUsage() {
  return [
    "Usage: node --import tsx scripts/build-all.mts [profile]",
    "",
    "Builds OpenClaw artifacts for the selected profile.",
    "",
    "Profiles:",
    ...Object.keys(BUILD_ALL_PROFILES).map((profile) => `  ${profile}`),
    "",
    "Options:",
    "  -h, --help  Show this help.",
  ].join("\n");
}

export function parseBuildAllArgs(argv: string[]) {
  const args = {
    help: false,
    profile: "full",
  };
  let sawProfile = false;
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown argument: ${arg}\n\n${buildAllUsage()}`);
    } else if (sawProfile) {
      throw new Error(`unexpected argument: ${arg}\n\n${buildAllUsage()}`);
    } else {
      args.profile = arg;
      sawProfile = true;
    }
  }
  if (!args.help && !BUILD_ALL_PROFILES[args.profile]) {
    throw new Error(`Unknown build profile: ${args.profile}\n\n${buildAllUsage()}`);
  }
  return args;
}

export function resolveBuildAllSteps(
  profile = "full",
  buildEnv: NodeJS.ProcessEnv = process.env,
): BuildAllStep[] {
  const profileLabels = BUILD_ALL_PROFILES[profile];
  if (!profileLabels) {
    throw new Error(`Unknown build profile: ${profile}`);
  }
  // A cold runtime-only build has no declarations for the canonical SDK gates.
  // Its uncached graph cannot seed the declaration-only caches used by full builds.
  const runtimeOnly = buildEnv[RUN_NODE_SKIP_DTS_BUILD_ENV] === "1";
  const labels =
    profile === "full" && runtimeOnly
      ? RUNTIME_ONLY_STEP_LABELS
      : profile === "package" && runtimeOnly
        ? ["clean:dist", ...RUNTIME_ONLY_STEP_LABELS]
        : profileLabels;
  const envOverrides = BUILD_ALL_PROFILE_STEP_ENV[profile === "runtime" ? "full" : profile] ?? {};
  // Only runtime-only builds may omit the sealed worker deploy bundle. Full, package and
  // CI artifact builds run tsdown without declarations too, so pin the bundle on for them.
  const keepsWorkerBundle =
    (profile === "full" && !runtimeOnly) || profile === "package" || profile === "ciArtifacts";
  return labels.map((label) => {
    const step = BUILD_ALL_STEPS.find((candidate) => candidate.label === label);
    if (!step) {
      throw new Error(`Build profile ${profile} references unknown step: ${label}`);
    }
    const env =
      keepsWorkerBundle && step.label === "tsdown"
        ? { ...envOverrides[step.label], OPENCLAW_BUILD_WORKER_DEPLOY_BUNDLE: "1" }
        : envOverrides[step.label];
    if (!env && profile !== "runtime") {
      return step;
    }
    const mergedEnv = Object.assign({}, "env" in step ? step.env : undefined, env);
    if (profile === "runtime") {
      mergedEnv[RUN_NODE_SKIP_DTS_BUILD_ENV] = "1";
    }
    // Source-run rebuilds share qaRuntime but retain the caller's explicit
    // declaration choice. The other partial profiles remain runtime-only.
    if (profile === "qaRuntime" && step.label === "tsdown") {
      mergedEnv[RUN_NODE_SKIP_DTS_BUILD_ENV] =
        buildEnv[RUN_NODE_SKIP_DTS_BUILD_ENV] ?? mergedEnv[RUN_NODE_SKIP_DTS_BUILD_ENV];
    }
    return Object.assign({}, step, { env: mergedEnv });
  });
}

/** Pin one source identity for every child process that contributes to this build. */
export function resolveBuildAllEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  now: () => Date = () => new Date(),
  readGitCommit: () => string | null = readCurrentGitCommit,
) {
  const buildEnv = resolveBuildIdentityEnvironment({
    commitLabel: "build commit",
    env,
    now,
    readGitCommit,
  });
  // Older installed updaters already send this marker to candidate builds.
  if (buildEnv.OPENCLAW_UPDATE_IN_PROGRESS === "1") {
    // Published updaters can still pass the serving checkout's source root.
    // Rebind before plugin asset hooks resolve SDK aliases in this candidate.
    buildEnv.OPENCLAW_DEV_SOURCE_ROOT = process.cwd();
  }
  return buildEnv;
}

function resolveBuildAllTsdownPlan(
  profile: string,
  env: NodeJS.ProcessEnv,
  params: Omit<MemoryLimitParams, "env"> = {},
): {
  env: NodeJS.ProcessEnv;
  heapShortfall: ReturnType<typeof resolveTsdownBuildPlan>["heapShortfall"];
} {
  if (
    !["full", "package", "runtime", "ciArtifacts", "strictSmoke", "pluginSdkStrictSmoke"].includes(
      profile,
    )
  ) {
    return { env, heapShortfall: null };
  }
  const plan = resolveTsdownBuildPlan({ ...params, env });
  return {
    // Direct Node steps need NODE_OPTIONS; tsdown descendants also need the frozen budget.
    env: plan.env,
    heapShortfall: plan.heapShortfall,
  };
}

export function resolveBuildAllStep(step: BuildAllStep, params: BuildAllStepParams = {}) {
  const env = step.env
    ? Object.assign({}, params.env ?? process.env, step.env)
    : (params.env ?? process.env);
  const assetArgs =
    params.deferIsolatedAssets && step.label === "plugins:assets:build" ? ["--defer-isolated"] : [];
  return {
    command: params.nodeExecPath ?? nodeBin,
    args: [
      ...step.args,
      ...assetArgs,
      ...(params.controlUiAssetsPrepared && step.label === "external-plugins:local-dist"
        ? ["--control-ui-assets-prepared"]
        : []),
    ],
    options: {
      stdio: "inherit",
      env,
      // Managed commands default to a Windows shell; Node needs literal argv,
      // including percent-encoded file URLs passed to --import.
      shell: false,
    } satisfies SpawnSyncOptions,
  };
}

function resolveBuildAllStepOnCacheHit(step: BuildAllStep) {
  if (!step.cache?.runOnHit) {
    return null;
  }
  return {
    ...step,
    env: Object.assign({}, step.env, step.cache.runOnHit.env),
  };
}

function formatBuildAllDuration(durationMs: number) {
  const clampedMs = Math.max(0, durationMs);
  const roundedMs =
    clampedMs < 1000
      ? Math.round(clampedMs)
      : clampedMs < 10_000
        ? Math.round(clampedMs / 10) * 10
        : Math.round(clampedMs / 100) * 100;
  return formatDurationElapsed(roundedMs, {
    secondsDecimalDigits: clampedMs < 10_000 ? 2 : 1,
  });
}

export function formatBuildAllTimingSummary(
  timings: BuildAllTiming[],
  totalMs = timings.reduce((sum, timing) => sum + timing.durationMs, 0),
) {
  if (timings.length === 0) {
    return "[build-all] phase timings: no phases ran";
  }
  const phases = timings
    .toSorted((left, right) => right.durationMs - left.durationMs)
    .map((timing) => {
      const status = timing.status === "ran" ? "" : ` (${timing.status})`;
      return `${timing.label}${status} ${formatBuildAllDuration(timing.durationMs)}`;
    })
    .join("; ");
  return `[build-all] phase timings: total ${formatBuildAllDuration(totalMs)}; slowest ${phases}`;
}

export async function runBuildAllSteps(
  profile: string,
  params: {
    cacheEnabled?: boolean;
    signal?: AbortSignal;
    requireVerifiedGatewayFence?: boolean;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    finalizeCache?: typeof finalizeBuildStepCache;
    logger?: Pick<Console, "error" | "warn">;
    memoryLimit?: Omit<MemoryLimitParams, "env">;
    now?: () => number;
    resolveCacheState?: typeof resolveBuildStepCacheState;
    restoreCache?: typeof restoreBuildStepCacheOutputs;
    runStep?: (
      invocation: ReturnType<typeof resolveBuildAllStep>,
    ) => { status: number | null } | Promise<{ status: number | null }>;
    steps?: BuildAllStep[];
  } = {},
): Promise<BuildAllResult> {
  params.signal?.throwIfAborted();
  await preflightInstalledSourceArtifacts(params.env ?? process.env);
  params.signal?.throwIfAborted();
  const { env: buildEnv, heapShortfall } = resolveBuildAllTsdownPlan(
    profile,
    resolveBuildAllEnvironment(params.env),
    params.memoryLimit,
  );
  const steps = params.steps ?? resolveBuildAllSteps(profile, buildEnv);
  const deferIsolatedAssets = steps.some((step) => step.label === "external-plugins:local-dist");
  const cacheEnabled = params.cacheEnabled ?? buildEnv.OPENCLAW_BUILD_CACHE !== "0";
  const logger = params.logger ?? console;
  // One owner for both `pnpm build` and run-node dirty-tree auto-build: both
  // enter here before clean:dist can delete hashed modules a live Gateway still imports.
  const fence = await resolveLiveManagedGatewayDistFence(params.cwd ?? process.cwd(), {
    env: buildEnv,
    requireVerified: params.requireVerifiedGatewayFence,
    outputPaths: listTsdownOutputRoots(),
  });
  params.signal?.throwIfAborted();
  if (fence.refuse) {
    logger.error(fence.message);
    return {
      exitCode: 1,
      timings: [] satisfies BuildAllTiming[],
      admissionRefused: true,
    };
  }
  const now = params.now ?? performance.now.bind(performance);
  const resolveCacheState = params.resolveCacheState ?? resolveBuildStepCacheState;
  const restoreCache = params.restoreCache ?? restoreBuildStepCacheOutputs;
  const finalizeCache = params.finalizeCache ?? finalizeBuildStepCache;
  const cwd = params.cwd ?? process.cwd();
  if (!params.runStep) {
    resetBuildCacheInputs(cwd);
  }
  const inputDeps = { cwd, distRoot: path.join(cwd, "dist"), fs, env: buildEnv, spawnSync };
  const capturesNativeInputs =
    !params.runStep && steps.some((step) => step.label.endsWith("build-stamp"));
  const hasAssetBuild =
    capturesNativeInputs && steps.some((step) => step.label === "plugins:assets:build");
  let buildInputSignature =
    capturesNativeInputs && !hasAssetBuild && steps.some((step) => step.label === "build-stamp")
      ? resolveRunNodeInputSignature(inputDeps, "build")
      : null;
  const runtimeEnv = {
    ...buildEnv,
    ...steps.find((step) => step.label === "runtime-postbuild")?.env,
  };
  let runtimeInputSignature =
    capturesNativeInputs &&
    !hasAssetBuild &&
    steps.some((step) => step.label === "runtime-postbuild-stamp")
      ? resolveRunNodeInputSignature({ ...inputDeps, env: runtimeEnv }, "runtime")
      : null;
  let stampsInvalidated = false;
  const invalidateInputStamps = () => {
    // Injected steps own their fixture writes; native writers share this lifecycle.
    if (
      stampsInvalidated ||
      params.runStep ||
      !steps.some((step) => step.label.endsWith("build-stamp"))
    ) {
      return;
    }
    for (const name of [BUILD_STAMP_FILE, RUNTIME_POSTBUILD_STAMP_FILE]) {
      fs.rmSync(path.join(cwd, "dist", name), { force: true });
    }
    stampsInvalidated = true;
  };
  const runStep =
    params.runStep ??
    (async (invocation: ReturnType<typeof resolveBuildAllStep>) => {
      const script = invocation.args[2];
      if (
        script === "scripts/build-stamp.mts" ||
        script === "scripts/runtime-postbuild-stamp.mts"
      ) {
        const buildStamp = script === "scripts/build-stamp.mts";
        (buildStamp ? writeBuildStamp : writeRuntimePostBuildStamp)({
          cwd,
          env: buildStamp ? buildEnv : runtimeEnv,
          inputSignature: buildStamp ? buildInputSignature : runtimeInputSignature,
        });
        return { status: 0 };
      }
      return {
        status: await runManagedCommand({
          bin: invocation.command,
          args: [
            // Steps start on this runtime directly, past any PATH node shim: keep its compiler flags.
            ...process.execArgv.filter(isNodeCompilerArg),
            ...(invocation.args[0] === "scripts/ui.js"
              ? distArtifactEntryArgs("scripts/ui.js", invocation.args.slice(1), { native: true })
              : script === "scripts/tsdown-build.mts" ||
                  script === "scripts/write-unified-entry-dts.ts" ||
                  script === "scripts/write-plugin-sdk-entry-dts.ts" ||
                  script === "scripts/runtime-postbuild.mts"
                ? distArtifactEntryArgs(script, invocation.args.slice(3))
                : invocation.args),
          ],
          ...invocation.options,
          signal: params.signal,
          requireProcessTreeExit: process.platform !== "win32",
        }),
      };
    });
  const timings: BuildAllTiming[] = [];
  let controlUiAssetsPrepared = false;
  if (heapShortfall) {
    if (heapShortfall.fatal) {
      logger.error(heapShortfall.message);
      return { exitCode: 1, timings };
    }
    logger.warn(heapShortfall.message);
  }
  const runSteps = async (sequence: BuildAllStep[]) => {
    for (const step of sequence) {
      params.signal?.throwIfAborted();
      const cacheStartedAt = now();
      const cacheState = resolveCacheState(step, { env: buildEnv });
      const cacheDurationMs = now() - cacheStartedAt;
      const startedAt = now();
      let stepToRun = step;
      let reusedCache = false;
      if (cacheEnabled && cacheState.fresh) {
        if (cacheState.restorable) {
          invalidateInputStamps();
          if (!restoreCache(cacheState)) {
            throw new Error(
              `Build cache changed before restoration: ${step.label}; rerun the build`,
            );
          }
        }
        const cacheHitStep = resolveBuildAllStepOnCacheHit(step);
        if (!cacheHitStep) {
          const durationMs = cacheDurationMs + now() - startedAt;
          timings.push({ label: step.label, status: "cached", durationMs });
          logger.error(`[build-all] ${step.label} (cached) ${formatBuildAllDuration(durationMs)}`);
          continue;
        }
        reusedCache = true;
        stepToRun = cacheHitStep;
      }
      logger.error(`[build-all] ${step.label}${reusedCache ? " (cache restored)" : ""}`);
      const invocation = resolveBuildAllStep(stepToRun, {
        env: buildEnv,
        deferIsolatedAssets,
        controlUiAssetsPrepared,
      });
      invalidateInputStamps();
      const result = await runStep(invocation);
      params.signal?.throwIfAborted();
      const durationMs = cacheDurationMs + now() - startedAt;
      if (result.status !== 0) {
        timings.push({ label: step.label, status: "failed", durationMs });
        logger.error(
          `[build-all] ${step.label} failed after ${formatBuildAllDuration(durationMs)}`,
        );
        return typeof result.status === "number" ? result.status : 1;
      }
      if (step.label === "plugins:assets:build") {
        controlUiAssetsPrepared = true;
        if (!params.runStep) {
          buildInputSignature = resolveRunNodeInputSignature(inputDeps, "build");
          runtimeInputSignature = resolveRunNodeInputSignature(
            { ...inputDeps, env: runtimeEnv },
            "runtime",
          );
        }
      }
      // Runtime-only tsdown cleans its output roots. Cache hits restore
      // declarations again after that pass so the full build stays complete.
      if (!finalizeCache(step, cacheState, { env: buildEnv, reusedCache })) {
        throw new Error(`Build cache changed during ${step.label}; rerun the build`);
      }
      timings.push({ label: step.label, status: reusedCache ? "reused" : "ran", durationMs });
      logger.error(`[build-all] ${step.label} done in ${formatBuildAllDuration(durationMs)}`);
    }
    return 0;
  };
  const startedAt = now();
  const uiIndex = steps.findIndex((step) => step.label === "ui:build");
  const runtimeIndex =
    steps.findLastIndex(
      (step) =>
        step.label.startsWith("tsdown") ||
        step.label === "external-plugins:local-dist" ||
        step.label === "runtime-postbuild" ||
        step.label === "write-unified-entry-dts" ||
        step.label === "write-plugin-sdk-entry-dts",
    ) + 1;
  let exitCode: number;
  if (runtimeIndex > 0 && uiIndex > runtimeIndex) {
    exitCode = await runSteps(steps.slice(0, runtimeIndex));
    if (exitCode === 0) {
      // Compilers and plugin bundles retain the serial memory budget. UI owns
      // its staged subtree; join it with runtime checks before final metadata.
      const results = await Promise.allSettled([
        runSteps(steps.slice(runtimeIndex, uiIndex)),
        runSteps([steps[uiIndex]!]),
      ]);
      for (const result of results) {
        if (result.status === "rejected") {
          throw result.reason;
        }
        exitCode ||= result.value;
      }
      if (exitCode === 0) {
        exitCode = await runSteps(steps.slice(uiIndex + 1));
      }
    }
    timings.sort(
      (left, right) =>
        steps.findIndex((step) => step.label === left.label) -
        steps.findIndex((step) => step.label === right.label),
    );
  } else {
    exitCode = await runSteps(steps);
  }
  logger.error(formatBuildAllTimingSummary(timings, now() - startedAt));
  if (exitCode === 0 && !params.runStep) {
    writeBuildCacheInputs(cwd);
  }
  return { exitCode, timings };
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  let args;
  try {
    args = parseBuildAllArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
  if (args?.help) {
    console.log(buildAllUsage());
  } else if (args) {
    const { runLegacySourceUpdateBuild } = await import("./lib/source-update-build.mts");
    const legacyExit = await runLegacySourceUpdateBuild(args.profile, (env) =>
      runBuildAllSteps(args.profile, { env }),
    );
    const exitCode =
      legacyExit ??
      (await withDistArtifactOwnership(process.cwd(), () => runBuildAllSteps(args.profile)))
        .exitCode;
    if (exitCode !== 0) {
      process.exitCode = exitCode;
    }
  }
}
