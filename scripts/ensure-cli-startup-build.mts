#!/usr/bin/env node

// Ensures CLI startup benchmark assets are built before checks.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readPositiveEnvInt } from "./lib/numeric-options.mjs";
import { resolveRepoRoot } from "./lib/repo-root.mjs";
const repoRoot = resolveRepoRoot(import.meta.url);
const DEFAULT_BUILD_TIMEOUT_MS = 10 * 60 * 1000;

export type StartupBuildParams = Partial<{
  env: NodeJS.ProcessEnv;
  killSignal: NodeJS.Signals;
  nodeExecPath: string;
  rootDir: string;
  spawnSync: (...args: Parameters<typeof spawnSync>) => Partial<ReturnType<typeof spawnSync>>;
  stdio: "inherit" | "pipe";
  timeoutMs: number;
}>;

export function resolveCliStartupBuildTimeoutMs(env: NodeJS.ProcessEnv = process.env) {
  return readPositiveEnvInt("OPENCLAW_CLI_STARTUP_BUILD_TIMEOUT_MS", env, DEFAULT_BUILD_TIMEOUT_MS);
}

export function runCliStartupBuild(params: StartupBuildParams = {}) {
  const rootDir = params.rootDir ?? repoRoot;
  const nodeExecPath = params.nodeExecPath ?? process.execPath;
  const spawn = params.spawnSync ?? spawnSync;
  const buildScript = path.join(rootDir, "scripts", "build-all.mts");

  const result = spawn(nodeExecPath, ["--import", "tsx", buildScript, "cliStartup"], {
    cwd: rootDir,
    env: params.env ?? process.env,
    killSignal: params.killSignal ?? "SIGKILL",
    stdio: params.stdio ?? "inherit",
    timeout: params.timeoutMs ?? resolveCliStartupBuildTimeoutMs(params.env ?? process.env),
  });
  if (result.error) {
    throw result.error;
  }
  const status = result.status ?? (result.signal ? 1 : 0);
  if (status !== 0) {
    throw new Error(`cliStartup build profile failed with exit code ${status}`);
  }
  return { built: true };
}

export function ensureCliStartupBuild(params: StartupBuildParams = {}) {
  // The build owner validates cached inputs; existing outputs alone may be stale.
  console.error("[cli-startup-build] ensuring current assets with cliStartup build profile");
  return runCliStartupBuild(params);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    ensureCliStartupBuild();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
