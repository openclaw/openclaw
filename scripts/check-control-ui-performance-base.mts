#!/usr/bin/env node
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
  const args = process.argv.slice(2);
  let baseRef: string | undefined;
  let exportBaseDistDir: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--export-base-dist") {
      const next = args[i + 1];
      if (!next || exportBaseDistDir !== undefined) {
        throw new Error(
          "Usage: pnpm ui:check-performance:base <full-base-commit-sha> [--export-base-dist <dir>]",
        );
      }
      exportBaseDistDir = path.resolve(repoRoot, next);
      i += 1;
      continue;
    }
    if (baseRef !== undefined || !/^[0-9a-f]{40}$/u.test(arg)) {
      throw new Error(
        "Usage: pnpm ui:check-performance:base <full-base-commit-sha> [--export-base-dist <dir>]",
      );
    }
    baseRef = arg;
  }
  if (!baseRef) {
    throw new Error(
      "Usage: pnpm ui:check-performance:base <full-base-commit-sha> [--export-base-dist <dir>]",
    );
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
      PNPM_CONFIG_MODULES_DIR: "node_modules",
      PNPM_CONFIG_VIRTUAL_STORE_DIR: path.join(baseRoot, "node_modules/.pnpm"),
    };
    run(
      "pnpm",
      ["install", "--frozen-lockfile", "--ignore-scripts", "--prefer-offline"],
      baseRoot,
      baseEnv,
    );
    let basePreparationPassed = true;
    for (const [sourceRoot, env] of [
      [repoRoot, candidateEnv],
      [baseRoot, baseEnv],
    ] as const) {
      if (sourceRoot === baseRoot) {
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
      } catch {}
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
    const writeExportStatus = (
      payload: { status: "exported" | "identical" } | { status: "unavailable"; reason: string },
    ) => {
      if (!exportBaseDistDir) {
        return;
      }
      try {
        fs.mkdirSync(exportBaseDistDir, { recursive: true });
        fs.writeFileSync(
          path.join(exportBaseDistDir, ".export-status.json"),
          JSON.stringify(payload),
          { encoding: "utf8", flag: "wx" },
        );
      } catch {
        // Best-effort status marker; workflow treats a missing PR status marker as unavailable.
      }
    };
    if (exportBaseDistDir) {
      assertRealOutputRoot(exportBaseDistDir);
      if (fs.existsSync(exportBaseDistDir)) {
        throw new Error(
          `Refusing to overwrite existing --export-base-dist directory: ${exportBaseDistDir}`,
        );
      }
    }
    if (!baseBuildPassed) {
      console.warn(
        "Base Control UI source does not build; enforcing candidate absolute budgets without a differential comparison.",
      );
      writeExportStatus({
        status: "unavailable",
        reason: "Base Control UI source does not build",
      });
      run(process.execPath, ["--import", loader, "scripts/check-control-ui-performance.mts"]);
      return;
    }
    const baseDist = identicalInputs ? candidateDist : path.join(baseRoot, "dist/control-ui");
    const baseAssets = path.join(baseDist, "assets");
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
    if (exportBaseDistDir) {
      if (identicalInputs) {
        writeExportStatus({ status: "identical" });
      } else {
        try {
          fs.mkdirSync(path.dirname(exportBaseDistDir), { recursive: true });
          fs.cpSync(baseDist, exportBaseDistDir, { recursive: true, dereference: true });
          writeExportStatus({ status: "exported" });
        } catch (exportError: unknown) {
          fs.rmSync(exportBaseDistDir, { recursive: true, force: true });
          const detail = exportError instanceof Error ? exportError.message : String(exportError);
          writeExportStatus({
            status: "unavailable",
            reason: `failed to export baseline UI dist (${detail})`,
          });
          console.warn(
            `WARN [export-base-dist]: failed to export baseline UI dist (${detail}); continuing without exported baseline.`,
          );
        }
      }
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
