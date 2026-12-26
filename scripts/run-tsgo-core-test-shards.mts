#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import type { CoreTsgoGraph } from "./check-tsgo-core-boundary.mts";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { withDistArtifactOwnership } from "./lib/dist-artifact-ownership.mts";
import { resolveLocalCheckEnv } from "./lib/local-check-runtime.mts";
import { hasUnjoinedWork } from "./lib/managed-child-process.mts";
import { resolveRepoRoot } from "./lib/repo-root.mjs";
import { buildTsgoCoreTestTypedRuntimeDist } from "./lib/tsgo-core-test-dist-build.mts";
import {
  expandTsgoExecutionGraphs,
  TSGO_ROOT_TEST_SHARDS,
  selectTsgoCoreTestShards,
  selectChangedTsgoCoreTestShards,
  orderChangedTsgoCoreTestShards,
  selectDistDependentTsgoCoreTestConfigs,
  TSGO_CORE_TEST_DIST_DEPENDENT_FILES,
  selectChangedCiTsgoGraphs,
  resolveChangedCiTsgoInputs,
  resolveCiTsgoGraphs,
  TSGO_CI_GRAPHS,
  TSGO_CORE_TEST_SHARDS,
  selectTsgoCoreTestStripe,
} from "./lib/tsgo-core-test-shards.mts";
import { isCiLikeEnv } from "./lib/vitest-local-scheduling.mts";
import { prepareTsgoCommand, runPreparedTsgoCommand } from "./run-tsgo.mts";

const repoRoot = resolveRepoRoot(import.meta.url);
async function runShard(
  config: string,
  env: NodeJS.ProcessEnv,
  evidenceId: string,
  concurrency: number,
) {
  const command = await prepareTsgoCommand(
    [
      "-p",
      config,
      "--incremental",
      ...(config === "test/tsconfig/tsconfig.test.root.json"
        ? ["--tsBuildInfoFile", ".artifacts/tsgo-cache/test-root.tsbuildinfo"]
        : []),
    ],
    env,
    repoRoot,
    concurrency,
  );
  let verified = false;
  const code = command
    ? await runPreparedTsgoCommand(command, {
        evidenceId,
        onEvidence: () => {
          verified = true;
        },
      })
    : 0;
  return { code, verified };
}

async function runTsgoCoreTestShards(
  shards: readonly { name: string; config: string }[],
  options: { concurrency?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<number> {
  const executionGraphs = expandTsgoExecutionGraphs(shards);
  const isRootPartition = (graph: { config: string }) =>
    TSGO_ROOT_TEST_SHARDS.some((root) => root.config === graph.config);
  const hasRootPartitions = executionGraphs.some(isRootPartition);
  const concurrency = Math.min(
    hasRootPartitions ? 1 : (options.concurrency ?? 1),
    executionGraphs.length,
  );
  const env = resolveLocalCheckEnv(options.env ?? process.env);
  const evidenceMode = env.OPENCLAW_CI_STATIC_EVIDENCE === "1" && process.platform !== "win32";
  const ci = isCiLikeEnv(env);
  const id = randomUUID();
  const leaves: string[] = [];
  const resultCode = await withDistArtifactOwnership(repoRoot, async () => {
    // A shard owning a dist-dependent test resolves `../../dist/*.js` imports, so
    // build the typed runtime dist entries first or those imports report TS2307.
    // Gate on the file existing: synthetic fixtures select the full shard list
    // without carrying the real test, and must not start a build they cannot run.
    if (
      selectDistDependentTsgoCoreTestConfigs(executionGraphs).length > 0 &&
      TSGO_CORE_TEST_DIST_DEPENDENT_FILES.some((entry) =>
        existsSync(path.join(repoRoot, entry.file)),
      )
    ) {
      const buildCode = await buildTsgoCoreTestTypedRuntimeDist(env, repoRoot);
      if (buildCode !== 0) {
        return buildCode;
      }
    }
    const queue = executionGraphs.map((shard, index) => ({
      ...shard,
      evidenceId: `${id}:${index}`,
    }));
    let failureCode = 0;
    let stopped = false;
    const workers = Array.from({ length: concurrency }, async () => {
      for (;;) {
        const shard = queue.shift();
        if (!shard || stopped) {
          return;
        }
        const startedAt = performance.now();
        const { code, verified } = await runShard(
          shard.config,
          env,
          shard.evidenceId,
          concurrency,
        ).catch((error: unknown) => {
          stopped = true;
          failureCode = 1;
          throw error;
        });
        console.error(
          `[tsgo:${shard.name}] ${code === 0 ? "passed" : `failed (exit ${code})`} in ${((performance.now() - startedAt) / 1000).toFixed(1)}s`,
        );
        if (code !== 0 && (failureCode === 0 || code === 124 || code >= 128)) {
          failureCode = code;
        }
        if (verified) {
          leaves.push(shard.evidenceId);
        }
        if (
          code === 124 ||
          code >= 128 ||
          (!ci &&
            ((isRootPartition(shard) && code !== 0) || (evidenceMode ? !verified : code !== 0)))
        ) {
          stopped = true;
          failureCode ||= 1;
        }
      }
    });
    const results = await Promise.allSettled(workers);
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length > 0) {
      throw new AggregateError(failures, "tsgo core test shards failed");
    }
    return failureCode;
  });
  if (evidenceMode && leaves.length === executionGraphs.length) {
    console.log(
      `[ci-static:tsgo:completion] ${JSON.stringify({ version: 1, id, planned: executionGraphs.length, completed: leaves.length, leaves })}`,
    );
  }
  return resultCode;
}

export function createChangedCoreTestCheck(
  paths: readonly string[],
  env: NodeJS.ProcessEnv,
  stripeShards?: readonly { name: string; config: string }[],
) {
  const stripeConfigs = stripeShards && new Set(stripeShards.map((shard) => shard.config));
  let graphs: CoreTsgoGraph[] | undefined;
  return {
    async checkBoundary(): Promise<number> {
      graphs = undefined;
      const { checkCoreTsgoGraphBoundary, CoreTsgoBoundaryInterruptedError } =
        await import("./check-tsgo-core-boundary.mts");
      try {
        graphs = await checkCoreTsgoGraphBoundary();
        return 0;
      } catch (error) {
        if (error instanceof CoreTsgoBoundaryInterruptedError) {
          console.error(error.message);
          return error.exitCode;
        }
        throw error;
      }
    },
    async checkTypes(concurrency = 1): Promise<number> {
      const inspected = graphs;
      graphs = undefined;
      const shards = inspected && selectChangedTsgoCoreTestShards(paths, inspected);
      const candidates = shards ?? TSGO_CORE_TEST_SHARDS;
      const selected = stripeConfigs
        ? candidates.filter((shard) => stripeConfigs.has(shard.config))
        : candidates;
      const ordered = inspected
        ? orderChangedTsgoCoreTestShards(selected, paths, inspected)
        : selected;
      console.error(
        `[check:changed] core test graphs: ${ordered.map((shard) => shard.name).join(", ")}`,
      );
      return await runTsgoCoreTestShards(ordered, { env, concurrency });
    },
  };
}

export async function createChangedCiTypeCheckPlan(
  paths: readonly string[],
  options: { cwd?: string; coreBoundaryOwner?: "additional-checks" } = {},
) {
  const cwd = realpathSync(options.cwd ?? repoRoot);
  const compilerPaths = resolveChangedCiTsgoInputs(paths, (file) =>
    existsSync(path.resolve(cwd, file)),
  );
  if (!compilerPaths) {
    return { mode: "full", graphs: TSGO_CI_GRAPHS };
  }
  const scope =
    options.coreBoundaryOwner === "additional-checks" &&
    compilerPaths.every((file) => file.startsWith("extensions/"))
      ? "noncore"
      : "all";
  const physicalInputs = () => {
    try {
      return compilerPaths.every((file) => {
        const absolute = path.resolve(cwd, file);
        return (
          path.relative(cwd, absolute).split(path.sep).join("/") === file &&
          lstatSync(absolute).isFile() &&
          realpathSync(absolute) === absolute
        );
      });
    } catch {
      return false;
    }
  };
  if (scope === "noncore" && !physicalInputs()) {
    return { mode: "full", graphs: TSGO_CI_GRAPHS };
  }
  const { inspectCiTsgoCheckGraphs } = await import("./check-tsgo-core-boundary.mts");
  const inspected = await inspectCiTsgoCheckGraphs({ cwd, scope });
  const selected =
    compilerPaths.every((file) => existsSync(path.resolve(cwd, file))) &&
    (!(scope === "noncore" || compilerPaths.some((file) => file.endsWith(".json"))) ||
      physicalInputs())
      ? selectChangedCiTsgoGraphs(paths, inspected, { scope })
      : undefined;
  return { mode: selected ? "changed" : "full", graphs: selected ?? TSGO_CI_GRAPHS };
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  const concurrencyFlagIndex = process.argv.indexOf("--concurrency");
  let concurrency = 1;
  if (concurrencyFlagIndex >= 0) {
    const rawConcurrency = process.argv[concurrencyFlagIndex + 1] ?? "";
    concurrency = Number(rawConcurrency);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
      console.error(`Invalid shard concurrency (expected 1-4): ${rawConcurrency}`);
      process.exit(1);
    }
  }

  const stripeFlagIndex = process.argv.indexOf("--stripe");
  let stripeShards;
  if (stripeFlagIndex >= 0) {
    const stripeSpec = process.argv[stripeFlagIndex + 1] ?? "";
    stripeShards = selectTsgoCoreTestStripe(stripeSpec);
    if (!stripeShards) {
      console.error(`Invalid core test stripe (expected i/n or first-last/n): ${stripeSpec}`);
      process.exit(1);
    }
  }

  const ciGraphsIndex = process.argv.indexOf("--ci-graphs-json");
  const changedPathsIndex = process.argv.indexOf("--changed-paths-json");
  const rootStripeIndex = process.argv.indexOf("--root-stripe");
  if (rootStripeIndex >= 0) {
    const spec = process.argv[rootStripeIndex + 1] ?? "";
    const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(spec);
    const index = Number(match?.[1]);
    const count = Number(match?.[2]);
    if (
      !Number.isSafeInteger(index) ||
      !Number.isSafeInteger(count) ||
      index > count ||
      count > TSGO_ROOT_TEST_SHARDS.length
    ) {
      throw new Error(`Invalid root test stripe: ${spec}`);
    }
    process.exitCode = await runTsgoCoreTestShards(
      TSGO_ROOT_TEST_SHARDS.filter((_, offset) => offset % count === index - 1),
    );
  } else if (ciGraphsIndex >= 0) {
    const names: unknown = JSON.parse(process.argv[ciGraphsIndex + 1] ?? "null");
    if (!Array.isArray(names) || !names.every((name) => typeof name === "string")) {
      throw new Error("--ci-graphs-json requires a JSON string array");
    }
    process.exitCode = await runTsgoCoreTestShards(resolveCiTsgoGraphs(names), { concurrency });
  } else if (changedPathsIndex >= 0) {
    const paths: unknown = JSON.parse(process.argv[changedPathsIndex + 1] ?? "null");
    if (
      !Array.isArray(paths) ||
      paths.length === 0 ||
      !paths.every((file) => typeof file === "string")
    ) {
      throw new Error("--changed-paths-json requires a nonempty JSON string array");
    }
    const check = createChangedCoreTestCheck(paths, process.env, stripeShards);
    let boundaryCode: number;
    try {
      boundaryCode = await check.checkBoundary();
    } catch (error) {
      if (hasUnjoinedWork(error)) {
        throw error;
      }
      console.error(error);
      boundaryCode = 1;
    }
    if (boundaryCode >= 128) {
      process.exitCode = boundaryCode;
    } else {
      const typesCode = await check.checkTypes(concurrency);
      process.exitCode =
        typesCode === 124 || typesCode >= 128 ? typesCode : boundaryCode || typesCode;
    }
  } else {
    let shards = stripeShards;
    if (!shards) {
      const requestedGroup = process.argv[2];
      shards = selectTsgoCoreTestShards(requestedGroup);
      if (!shards) {
        console.error(`Unknown core test shard group: ${requestedGroup}`);
        process.exit(1);
      }
    }
    process.exitCode = await runTsgoCoreTestShards(shards, { concurrency });
  }
}
