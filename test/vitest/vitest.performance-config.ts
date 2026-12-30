import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vitest/config";
import type { CacheKeyIdGenerator } from "vitest/node";
type EnvMap = Record<string, string | undefined>;

const optimizerCacheKey: CacheKeyIdGenerator = ({ environment }) => environment.config.cacheDir;
export const VITEST_PROJECT_CACHE_IGNORED_FILES = [
  "vitest.agents-paths.mjs",
  "vitest.cli-process-paths.mjs",
  "vitest.database-worker-core-paths.mjs",
  "vitest.extension-database-workers-paths.mjs",
  "vitest.gateway-server-paths.mjs",
] as const;
const ignoredPaths = new Set(
  VITEST_PROJECT_CACHE_IGNORED_FILES.map((file) => fileURLToPath(new URL(file, import.meta.url))),
);
const affectsTransforms = (file: string): boolean => !ignoredPaths.has(path.resolve(file));

export function createVitestProjectCachePlugin(declaringConfigFile?: string): Plugin {
  return {
    name: "openclaw:vitest-project-cache",
    configureVitest({ vitest, project, defineCacheKeyGenerator }) {
      if (!project.config.fsModuleCache) {
        return;
      }
      const files = [
        ...new Set(
          [
            vitest.vite.config.configFile,
            ...vitest.vite.config.configFileDependencies,
            declaringConfigFile,
          ].filter((file): file is string => typeof file === "string" && affectsTransforms(file)),
        ),
      ].toSorted();
      const hash = createHash("sha256");
      for (const file of files) {
        hash.update(file).update("\0").update(readFileSync(file)).update("\0");
      }
      const fingerprint = hash.digest("hex");
      const narrowed = new WeakSet<object>();
      defineCacheKeyGenerator(({ environment }) => {
        if (!narrowed.has(environment)) {
          narrowed.add(environment);
          const config = environment.config as { configFileDependencies: string[] };
          config.configFileDependencies = config.configFileDependencies.filter(affectsTransforms);
        }
        return fingerprint;
      });
      defineCacheKeyGenerator(optimizerCacheKey);
    },
  };
}

const isEnabled = (value: string | undefined): boolean => {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
};

const isDisabled = (value: string | undefined): boolean => {
  const normalized = value?.trim().toLowerCase();
  return normalized === "0" || normalized === "false";
};

const isWindowsEnv = (env: EnvMap, platform: NodeJS.Platform): boolean => {
  if (platform === "win32") {
    return true;
  }
  const runnerOs = env.RUNNER_OS?.trim().toLowerCase();
  return runnerOs === "windows";
};

type VitestPerformanceConfig = {
  fsModuleCache: boolean;
  fsModuleCachePath?: string;
  experimental?: {
    importDurations?: { print: true };
    printImportBreakdown?: true;
  };
};

export function resolveVitestFsModuleCacheRoot(cwd = process.cwd()): string {
  return path.join(cwd, ".cache", "vitest");
}

export function loadVitestPerformanceConfig(
  env: EnvMap = process.env,
  platform: NodeJS.Platform = process.platform,
  cwd = process.cwd(),
): VitestPerformanceConfig {
  const windowsEnv = isWindowsEnv(env, platform);
  const config: VitestPerformanceConfig = {
    fsModuleCache: windowsEnv
      ? isEnabled(env.OPENCLAW_VITEST_FS_MODULE_CACHE)
      : !isDisabled(env.OPENCLAW_VITEST_FS_MODULE_CACHE),
  };
  if (config.fsModuleCache) {
    config.fsModuleCachePath =
      env.OPENCLAW_VITEST_FS_MODULE_CACHE_PATH?.trim() ||
      path.join(resolveVitestFsModuleCacheRoot(cwd), "default");
  }
  if (isEnabled(env.OPENCLAW_VITEST_IMPORT_DURATIONS)) {
    (config.experimental ??= {}).importDurations = { print: true };
  }
  if (isEnabled(env.OPENCLAW_VITEST_PRINT_IMPORT_BREAKDOWN)) {
    (config.experimental ??= {}).printImportBreakdown = true;
  }

  return config;
}
