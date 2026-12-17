#!/usr/bin/env node
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseFlagArgs, stringFlag } from "./lib/arg-utils.mts";
import {
  assertSingleWorkflowAttempt,
  loadBenchmarkManifest,
  validateNodeCacheManifest,
  withTerminalManifest,
} from "./lib/vitest-pair-benchmark-contract.mts";
import {
  runNodeCacheBenchmark,
  runQualifiedNodeCacheBenchmark,
  runVitestPairBenchmark,
} from "./lib/vitest-pair-benchmark.mts";

function parseArgs(argv: string[]) {
  const knownOptions = [
    "baseline",
    "baseline-sha",
    "candidate",
    "candidate-sha",
    "manifest",
    "output",
    "pnpm-bin",
    "run-attempt",
    "scratch",
    "mode",
    "workload",
    "seed",
    "definition",
    "qualification",
    "harness-sha",
    "timeout-ms",
  ] as const;
  const values: Record<string, string | undefined> = {};
  parseFlagArgs(
    argv,
    values,
    knownOptions.map((option) =>
      stringFlag(`--${option}`, option, {
        allowEmpty: true,
        allowInline: false,
        missingValueMessage: `invalid argument near --${option}`,
      }),
    ),
    {
      duplicateOptionMessage: (flag) => `duplicate option ${flag}`,
      ignoreDoubleDash: false,
      onUnhandledArg(arg) {
        throw new Error(
          arg.startsWith("--") ? `unknown option ${arg}` : `invalid argument near ${arg}`,
        );
      },
    },
  );
  const hasOption = (name: string) => Object.hasOwn(values, name);
  const assertAllowedOptions = (allowed: readonly string[], modeName: string) => {
    for (const name of Object.keys(values)) {
      if (!allowed.includes(name)) {
        throw new Error(`--${name} is not supported in ${modeName} mode`);
      }
    }
  };
  const required = (name: string) => {
    const value = values[name];
    if (!value) {
      throw new Error(`--${name} is required`);
    }
    return value;
  };
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const mode = values.mode;
  const nodeCacheBaseOptions = [
    "mode",
    "definition",
    "workload",
    "output",
    "pnpm-bin",
    "harness-sha",
    "timeout-ms",
    "run-attempt",
  ] as const;
  if (mode === "node-cache-qualified-measurement") {
    assertAllowedOptions([...nodeCacheBaseOptions, "qualification", "scratch"], mode);
    return {
      mode,
      definitionPath: required("definition"),
      workloadDir: required("workload"),
      qualificationDir: required("qualification"),
      outputDir: required("output"),
      scratchDir: required("scratch"),
      pnpmBin: required("pnpm-bin"),
      harnessSha: required("harness-sha"),
      timeoutMs: Number(required("timeout-ms")),
      runAttempt: required("run-attempt"),
    } as const;
  }
  if (mode === "node-cache-qualification-admission") {
    assertAllowedOptions([...nodeCacheBaseOptions, "qualification"], mode);
    return {
      mode,
      definitionPath: required("definition"),
      workloadDir: required("workload"),
      qualificationDir: required("qualification"),
      outputDir: required("output"),
      pnpmBin: required("pnpm-bin"),
      harnessSha: required("harness-sha"),
      timeoutMs: Number(required("timeout-ms")),
      runAttempt: required("run-attempt"),
    } as const;
  }
  if (hasOption("qualification")) {
    throw new Error(
      "--qualification requires node-cache-qualification-admission or node-cache-qualified-measurement mode",
    );
  }
  if (mode === "node-cache-disabled-control" || mode === "node-cache-workload-qualification") {
    assertAllowedOptions([...nodeCacheBaseOptions, "scratch"], mode);
    return {
      mode,
      definitionPath: required("definition"),
      workloadDir: required("workload"),
      outputDir: required("output"),
      scratchDir: required("scratch"),
      pnpmBin: required("pnpm-bin"),
      harnessSha: required("harness-sha"),
      timeoutMs: Number(required("timeout-ms")),
      runAttempt: required("run-attempt"),
    } as const;
  }
  for (const name of ["definition", "harness-sha", "timeout-ms"]) {
    if (hasOption(name)) {
      throw new Error(`--${name} requires a node-cache control mode`);
    }
  }
  if (mode === "node-cache-diagnostics") {
    assertAllowedOptions(["mode", "output", "run-attempt"], "node-cache-diagnostics");
    return { mode, outputDir: required("output"), runAttempt: required("run-attempt") } as const;
  }
  if (mode !== undefined && mode !== "node-compile-cache") {
    throw new Error(`unknown benchmark mode: ${mode}`);
  }
  if (mode === "node-compile-cache") {
    for (const name of ["baseline", "baseline-sha", "candidate", "candidate-sha"]) {
      if (hasOption(name)) {
        throw new Error(`--${name} is not supported in node-compile-cache mode`);
      }
    }
    return {
      mode,
      workloadDir: required("workload"),
      seedDir: required("seed"),
      manifestPath: required("manifest"),
      outputDir: required("output"),
      pnpmBin: required("pnpm-bin"),
      runAttempt: required("run-attempt"),
      scratchDir: required("scratch"),
    } as const;
  }
  if (hasOption("workload") || hasOption("seed")) {
    throw new Error("--workload and --seed require node-compile-cache mode");
  }
  return {
    mode: "source-pair" as const,
    baselineDir: required("baseline"),
    baselineSha: required("baseline-sha"),
    candidateDir: required("candidate"),
    candidateSha: required("candidate-sha"),
    manifestPath: values.manifest ?? path.join(scriptDir, "vitest-pair-benchmark-lanes.json"),
    outputDir: required("output"),
    pnpmBin: required("pnpm-bin"),
    runAttempt: required("run-attempt"),
    scratchDir: required("scratch"),
  };
}

const options = parseArgs(process.argv.slice(2));
if (options.mode === "node-cache-qualified-measurement") {
  assertSingleWorkflowAttempt(options.runAttempt);
  const { readNodeCacheQualification } = await import("./lib/node-cache-qualification.mts");
  await runQualifiedNodeCacheBenchmark({
    ...options,
    admit: (deadline) => readNodeCacheQualification({ ...options, deadline }),
  });
} else if (options.mode === "node-cache-qualification-admission") {
  assertSingleWorkflowAttempt(options.runAttempt);
  const { admitNodeCacheQualification } = await import("./lib/node-cache-qualification.mts");
  await admitNodeCacheQualification(options);
} else if (
  options.mode === "node-cache-disabled-control" ||
  options.mode === "node-cache-workload-qualification"
) {
  assertSingleWorkflowAttempt(options.runAttempt);
  const { qualifyNodeCacheDisabledControl, qualifyNodeCacheWorkload } =
    await import("./lib/node-cache-disabled-control.mts");
  await (options.mode === "node-cache-disabled-control"
    ? qualifyNodeCacheDisabledControl(options)
    : qualifyNodeCacheWorkload(options));
} else if (options.mode === "node-cache-diagnostics") {
  assertSingleWorkflowAttempt(options.runAttempt);
  const { qualifyNodeCacheDiagnostics } = await import("./lib/node-compile-cache-diagnostics.mts");
  await qualifyNodeCacheDiagnostics(options.outputDir);
} else if (options.mode === "node-compile-cache") {
  assertSingleWorkflowAttempt(options.runAttempt);
  await runNodeCacheBenchmark({
    ...options,
    manifest: validateNodeCacheManifest(JSON.parse(readFileSync(options.manifestPath, "utf8"))),
  });
} else if (options.mode === "source-pair") {
  await withTerminalManifest(options.outputDir, async () => {
    assertSingleWorkflowAttempt(options.runAttempt);
    await runVitestPairBenchmark({
      baselineDir: options.baselineDir,
      baselineSha: options.baselineSha,
      candidateDir: options.candidateDir,
      candidateSha: options.candidateSha,
      manifest: loadBenchmarkManifest(options.manifestPath),
      outputDir: options.outputDir,
      pnpmBin: options.pnpmBin,
      scratchDir: options.scratchDir,
    });
  });
} else {
  throw new Error("Unhandled benchmark mode");
}
