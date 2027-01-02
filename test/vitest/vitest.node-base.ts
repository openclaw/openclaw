import "../helpers/postgres-pool-roots.ts";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ViteUserConfig } from "vitest/config";
import { resolveTsxImport } from "../../scripts/lib/local-check-runtime.mts";
import {
  isCiLikeEnv,
  resolveLocalVitestScheduling,
} from "../../scripts/lib/vitest-local-scheduling.mts";
import type { LocalVitestScheduling } from "../../scripts/lib/vitest-local-scheduling.mts";
import { resolveTestBunSourceArgs } from "../../src/test-utils/bun-process.ts";
import {
  createVitestProjectCachePlugin,
  loadVitestPerformanceConfig,
} from "./vitest.performance-config.ts";
import { createRedactingReporterPlugin } from "./vitest.reporters.ts";
import { shouldPrintVitestThrottle } from "./vitest.system-load.ts";
import { DEFAULT_VITEST_TEST_TIMEOUT_MS } from "./vitest.timeouts.ts";

if (process.versions.bun) {
  await import("./vitest.bun-umask.ts");
  await import("./vitest.sqlite-preload.mts");
}

export type { LocalVitestScheduling };

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export function resolveRepoRootPath(value: string): string {
  return path.isAbsolute(value) ? value : path.join(repoRoot, value);
}
const isCI = isCiLikeEnv(process.env);
const isWindows = process.platform === "win32";
const localScheduling = resolveLocalVitestScheduling();

function hasWorkerOverride(env: Record<string, string | undefined>): boolean {
  return Boolean((env.OPENCLAW_VITEST_MAX_WORKERS ?? env.OPENCLAW_TEST_WORKERS)?.trim());
}

export function resolveSharedVitestWorkerConfig(params: {
  env?: Record<string, string | undefined>;
  isCI?: boolean;
  isWindows?: boolean;
  localScheduling?: LocalVitestScheduling;
}): Pick<LocalVitestScheduling, "fileParallelism" | "maxWorkers"> & {
  pool: "forks" | "threads";
} {
  const env = params.env ?? process.env;
  const local = params.localScheduling ?? localScheduling;
  const windows = params.isWindows ?? isWindows;
  const pool = windows ? "forks" : "threads";
  if (hasWorkerOverride(env)) {
    return {
      pool,
      fileParallelism: local.fileParallelism,
      maxWorkers: local.maxWorkers,
    };
  }
  if (params.isCI ?? isCI) {
    return {
      pool,
      fileParallelism: true,
      maxWorkers: windows ? 2 : 3,
    };
  }
  return {
    pool,
    fileParallelism: local.fileParallelism,
    maxWorkers: local.maxWorkers,
  };
}

const workerConfig = resolveSharedVitestWorkerConfig({
  env: process.env,
  isCI,
  isWindows,
  localScheduling,
});
const dependencyModuleDirectories = ["/node_modules/", "/openclaw-pnpm-node-modules/"];
const dependencyExternalPatterns = [
  /\/openclaw-pnpm-node-modules\/(?!.*\/?vite\w*\/dist\/client\/env\.mjs$).*\.(?:cjs\.js|mjs)$/u,
];
if (!isCI && localScheduling.throttledBySystem && shouldPrintVitestThrottle(process.env)) {
  console.error(
    `[vitest] throttling local workers to ${localScheduling.maxWorkers}${
      localScheduling.fileParallelism ? "" : " with file parallelism disabled"
    } because the host already looks busy.`,
  );
}

export const nodeVitestConfig = {
  root: repoRoot,
  envDir: false as const,
  plugins: [
    {
      name: "openclaw:node-worker-policy",
      config: {
        order: "pre" as const,
        handler: (config: ViteUserConfig) => ({
          test: {
            environment: config.test?.environment ?? "node",
            globalSetup: [resolveRepoRootPath("test/vitest/vitest.node-policy.global-setup.ts")],
          },
        }),
      },
    },
    createVitestProjectCachePlugin(),
    createRedactingReporterPlugin(),
  ],
  test: {
    dir: repoRoot,
    root: repoRoot,
    environment: "node",
    tags: [{ name: "postgres-backup", description: "Backup tests requiring a PostgreSQL backend" }],
    reporters: ["verbose", ...(process.env.GITHUB_ACTIONS === "true" ? ["github-actions"] : [])],
    testTimeout: DEFAULT_VITEST_TEST_TIMEOUT_MS,
    clearMocks: false,
    hookTimeout: 180_000,
    unstubEnvs: true,
    unstubGlobals: true,
    isolate: false,
    pool: workerConfig.pool,
    execArgv: [
      ...(process.versions.bun
        ? resolveTestBunSourceArgs(repoRoot)
        : ["--import", resolveTsxImport(repoRoot)]),
      process.versions.bun
        ? `--preload=${fileURLToPath(new URL("./vitest.jsdom-preload.mts", import.meta.url))}`
        : `--import=${new URL("./vitest.jsdom-preload.mts", import.meta.url).href}`,
    ],
    maxWorkers: workerConfig.maxWorkers,
    fileParallelism: workerConfig.fileParallelism,
    deps: {
      moduleDirectories: dependencyModuleDirectories,
    },
    server: {
      deps: {
        inline: [/@(?:codemirror|lezer)\//u],
        external: dependencyExternalPatterns,
      },
    },
    ...loadVitestPerformanceConfig(process.env, process.platform, repoRoot),
  },
};
