#!/usr/bin/env node
// Compare fully prepared source revisions with their own locked dependencies.
import childProcess from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createControlUiPrecompressedAssetVariants } from "../ui/vite.config.ts";
import { createControlUiBuildInputs } from "./lib/control-ui-build-inputs.mts";
import { copyWorkerNativeArchiveCache } from "./lib/fs-safe-worker-native-assets.mts";
import { assertRealOutputRoot } from "./lib/output-root-guard.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COMPARISON_BUILD_ENV = {
  GIT_BRANCH: "ci/control-ui-performance",
  GIT_COMMIT: "0123456789abcdef0123456789abcdef01234567",
  OPENCLAW_BUILD_TIMESTAMP: "2026-09-01T00:00:00.000Z",
  OPENCLAW_CONTROL_UI_BUILD_ID: "control-ui-performance-comparison",
  OPENCLAW_CONTROL_UI_RELEASE_BUILD: "1",
} satisfies NodeJS.ProcessEnv;

class CommandExitError extends Error {}

function run(
  command: string,
  args: string[],
  cwd = repoRoot,
  env = process.env,
  acceptFailure = false,
): boolean {
  const result = childProcess.spawnSync(command, args, { cwd, env, stdio: "inherit" });
  // A historical source mismatch may exit nonzero; a signal means no trustworthy
  // build outcome exists and must never enter the absolute-only fallback.
  if (result.error || result.signal !== null || result.status === null) {
    throw new Error(
      `${path.basename(command)} failed (${result.signal ?? result.status ?? "launch"})`,
      {
        cause: result.error,
      },
    );
  }
  if (!acceptFailure && result.status !== 0) {
    throw new CommandExitError(`${path.basename(command)} failed (${result.status})`);
  }
  return result.status === 0;
}

function resolveCommit(ref: string): string {
  const result = childProcess.spawnSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (result.status !== 0 || !/^[0-9a-f]{40}\n?$/u.test(result.stdout)) {
    throw new Error(`Cannot resolve local Control UI comparison commit: ${ref}`);
  }
  return result.stdout.trim();
}

function viteBuildArgs(uiRoot: string): string[] {
  const require = createRequire(path.join(uiRoot, "package.json"));
  const vite = require.resolve("vite/package.json");
  return [
    path.join(path.dirname(vite), "bin/vite.js"),
    "build",
    "--config",
    path.join(uiRoot, "vite.config.ts"),
  ];
}

async function main(): Promise<void> {
  const [baseRef, ...extra] = process.argv.slice(2);
  if (!baseRef || extra.length > 0 || !/^[0-9a-f]{40}$/u.test(baseRef)) {
    throw new Error("Usage: pnpm ui:check-performance:base <full-base-commit-sha>");
  }
  const base = resolveCommit(baseRef);
  const head = resolveCommit("HEAD");
  assertRealOutputRoot(path.join(repoRoot, "dist"));
  assertRealOutputRoot(path.join(repoRoot, "dist/control-ui"));
  const require = createRequire(path.join(repoRoot, "ui/package.json"));
  const vitePackagePath = require.resolve("vite/package.json");
  const viteVersion = (JSON.parse(fs.readFileSync(vitePackagePath, "utf8")) as { version: string })
    .version;
  const pakoVersion = (
    JSON.parse(fs.readFileSync(require.resolve("pako/package.json"), "utf8")) as { version: string }
  ).version;
  console.log(
    `Control UI comparison: working-tree head ${head}; base ${base}; Node ${process.version}; Vite ${viteVersion}; Pako ${pakoVersion}`,
  );

  // Native direct-run guards compare canonical module paths with argv paths.
  const temporaryRoot = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), "openclaw-ui-performance-base-"),
  );
  try {
    const baseRoot = path.join(temporaryRoot, "source");
    const archive = path.join(temporaryRoot, "source.tar.gz");
    const buildEnv = {
      ...process.env,
      ...COMPARISON_BUILD_ENV,
      OPENCLAW_CONTROL_UI_REQUIRE_PLUGIN_DISTRIBUTIONS: "1",
      GIT_DIR: path.join(temporaryRoot, "git-disabled"),
    };
    fs.mkdirSync(baseRoot);
    run("git", ["archive", "--format=tar.gz", "-1", "--output", archive, base]);
    run("tar", ["-xzf", archive, "-C", baseRoot]);
    const candidateEnv = { ...buildEnv, OPENCLAW_DEV_SOURCE_ROOT: repoRoot };
    const baseEnv = {
      ...buildEnv,
      OPENCLAW_DEV_SOURCE_ROOT: baseRoot,
      // A runner may redirect modules to its candidate cache. Share only the package store.
      PNPM_CONFIG_MODULES_DIR: "node_modules",
      PNPM_CONFIG_VIRTUAL_STORE_DIR: path.join(baseRoot, "node_modules/.pnpm"),
    };
    // Install failures are not historical build failures: never fall back to absolute budgets.
    run(
      "pnpm",
      ["install", "--frozen-lockfile", "--ignore-scripts", "--prefer-offline"],
      baseRoot,
      baseEnv,
    );
    // Ignored plugin distributions are source inputs too. Each revision must
    // produce its own assets before Vite or input equality can compare them.
    let basePreparationPassed = true;
    for (const [sourceRoot, env] of [
      [repoRoot, candidateEnv],
      [baseRoot, baseEnv],
    ] as const) {
      if (sourceRoot === baseRoot) {
        // Candidate preparation produces the pinned archives excluded by git archive.
        // Missing historical cache inputs still leave qualification to the real build.
        await copyWorkerNativeArchiveCache(
          repoRoot,
          baseRoot,
          path.join(baseRoot, "node_modules/@openclaw/fs-safe/package.json"),
          {
            optional: true,
          },
        );
      }
      const prepared = run(
        process.execPath,
        [
          "--import",
          path.join(sourceRoot, "scripts/tsx.mjs"),
          path.join(sourceRoot, "scripts/build-all.mts"),
          "sourcePerformance",
        ],
        sourceRoot,
        env,
        sourceRoot === baseRoot,
      );
      if (sourceRoot === baseRoot) {
        basePreparationPassed = prepared;
      }
    }

    // Run each locked Vite directly, leaving budget policy with the candidate.
    const candidateUiRoot = path.join(repoRoot, "ui");
    const baseUiRoot = path.join(baseRoot, "ui");
    run(process.execPath, viteBuildArgs(candidateUiRoot), candidateUiRoot, candidateEnv);
    const candidateDist = path.join(repoRoot, "dist/control-ui");
    let identicalInputs = false;
    if (basePreparationPassed) {
      try {
        const consumedInputs: string[] = JSON.parse(
          fs.readFileSync(path.join(candidateDist, ".build-inputs.json"), "utf8"),
        );
        const candidateInputs = await createControlUiBuildInputs(repoRoot, candidateEnv, ["build"]);
        const baseInputs = await createControlUiBuildInputs(baseRoot, baseEnv, ["build"]);
        identicalInputs =
          candidateInputs.inputSignature(consumedInputs) ===
          baseInputs.inputSignature(consumedInputs);
      } catch {
        // Historical input capture may be unavailable. The existing base build
        // owns that outcome and its absolute-budget fallback below.
      }
    }
    if (identicalInputs) {
      console.log("Control UI comparison: identical build inputs; reusing candidate as base.");
    }
    const baseBuildPassed =
      basePreparationPassed &&
      (identicalInputs ||
        run(process.execPath, viteBuildArgs(baseUiRoot), baseUiRoot, baseEnv, true));
    const loader = path.join(repoRoot, "scripts/tsx.mjs");
    run(process.execPath, [
      "--import",
      loader,
      "scripts/check-control-ui-precompressed-assets.mts",
    ]);
    if (!baseBuildPassed) {
      console.warn(
        "Base Control UI source does not build; enforcing candidate absolute budgets without a differential comparison.",
      );
      run(process.execPath, ["--import", loader, "scripts/check-control-ui-performance.mts"]);
      return;
    }
    const baseDist = identicalInputs ? candidateDist : path.join(baseRoot, "dist/control-ui");
    const baseAssets = path.join(baseDist, "assets");
    // Measure both CSS outputs with the candidate's canonical compressor.
    for (const entry of identicalInputs
      ? []
      : fs.readdirSync(baseAssets, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".css")) {
        continue;
      }
      const source = fs.readFileSync(path.join(baseAssets, entry.name));
      for (const variant of await createControlUiPrecompressedAssetVariants(
        `assets/${entry.name}`,
        source,
      )) {
        fs.writeFileSync(path.join(baseDist, variant.fileName), variant.source);
      }
    }
    if (!identicalInputs) {
      console.log("Base CSS sidecars normalized with the candidate's canonical compressor.");
    }
    try {
      run(process.execPath, [
        "--import",
        loader,
        "scripts/check-control-ui-performance.mts",
        "--base-dist",
        baseDist,
      ]);
    } catch (comparisonError) {
      // Attribute a completed failure before its paired archive is retired. An
      // interrupted or unlaunchable child must not dispatch more diagnostic work.
      if (comparisonError instanceof CommandExitError) {
        for (const [label, dist] of [
          ["candidate", candidateDist],
          ["baseline", baseDist],
        ] as const) {
          try {
            console.log(`Control UI ${label} failure attribution:`);
            run(process.execPath, [
              "--import",
              loader,
              "scripts/check-control-ui-performance.mts",
              "--report-only",
              "--module-attribution",
              "--json",
              "--dist",
              dist,
            ]);
          } catch (diagnosticError) {
            console.warn(`${label} attribution failed:`, diagnosticError);
            if (!(diagnosticError instanceof CommandExitError)) {
              break;
            }
          }
        }
      }
      throw comparisonError;
    }
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.error("[control-ui-performance-base] FAILED (exit 1)");
  process.exitCode = 1;
}
