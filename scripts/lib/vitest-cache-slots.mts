import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import type { FileLockHandle } from "@openclaw/fs-safe/file-lock";
import {
  loadVitestPerformanceConfig,
  resolveVitestFsModuleCacheRoot,
} from "../../test/vitest/vitest.performance-config.ts";
import type { VitestCacheAssignment } from "../test-projects.test-support.mts";
import { VITEST_OBSERVATION_CACHE_SUBDIR } from "./ci-test-observation-paths.mts";
import { findRepoRoot } from "./repo-root.mjs";
import { isCiLikeEnv } from "./vitest-local-scheduling.mts";

type CacheSpec = {
  config: string;
  env: NodeJS.ProcessEnv;
  watchMode: boolean;
  fsModuleCache?: boolean;
  recordDependencies?: boolean;
  nonRunCommand?: boolean;
  cacheAssignment?: VitestCacheAssignment;
};

function configCacheKey(config: string, cwd = process.cwd()) {
  const relativeConfig = path
    .relative(findRepoRoot(cwd) ?? cwd, path.resolve(cwd, config))
    .split(path.sep)
    .join("/");
  return createHash("sha256").update(relativeConfig).digest("hex");
}

export function resolveVitestCacheRoot(env: NodeJS.ProcessEnv, cwd = process.cwd()) {
  return (
    env.OPENCLAW_VITEST_FS_MODULE_CACHE_ROOT?.trim() ||
    resolveVitestFsModuleCacheRoot(findRepoRoot(cwd) ?? cwd)
  );
}

export function resolveVitestCacheSlotPath(
  root: string,
  config: string,
  slot = 0,
  cwd = process.cwd(),
) {
  return path.join(root, "slots", configCacheKey(config, cwd), String(slot));
}

async function withObservationCache<T extends CacheSpec, R extends { groupJoined: boolean }>(
  spec: T,
  run: (assigned: T) => Promise<R>,
  cwd: string,
): Promise<R> {
  const configName = path.basename(spec.config);
  if (
    spec.nonRunCommand ||
    !isCiLikeEnv(spec.env) ||
    (configName !== "vitest.unit-fast.config.ts" && configName !== "vitest.markdown.config.ts") ||
    (spec.recordDependencies && !spec.env.OPENCLAW_VITEST_OBSERVATION_DIR) ||
    !(spec.fsModuleCache ?? loadVitestPerformanceConfig(spec.env).fsModuleCache)
  ) {
    return run(spec);
  }
  const repoRoot = findRepoRoot(cwd) ?? cwd;
  const relativeDirectory = path.join(
    VITEST_OBSERVATION_CACHE_SUBDIR,
    configCacheKey(spec.config, cwd),
  );
  const directory = path.join(repoRoot, relativeDirectory);
  try {
    mkdirSync(directory, { recursive: true });
    if (realpathSync(directory) !== path.join(realpathSync(repoRoot), relativeDirectory)) {
      return run(spec);
    }
  } catch {
    return run(spec);
  }
  const assigned = {
    ...spec,
    env: { ...spec.env, OPENCLAW_VITEST_OBSERVATION_CACHE_DIR: directory },
  };
  if (!spec.env.OPENCLAW_VITEST_OBSERVATION_DIR) {
    return run(assigned);
  }
  let clearRecords: () => Promise<void>;
  let lock: FileLockHandle | undefined;
  try {
    const [{ acquireFileLock }, { root }] = await Promise.all([
      import("@openclaw/fs-safe/file-lock"),
      import("@openclaw/fs-safe/root"),
    ]);
    const cache = await root(path.dirname(directory), {
      symlinks: "reject",
      mutationSymlinks: "reject",
    });
    const cacheName = path.basename(directory);
    const lockPath = `${directory}.lock`;
    lock = await acquireFileLock(directory, {
      lockPath,
      lockRoot: cache,
      payload: () => ({ pid: process.pid }),
      timeoutMs: 0,
      retry: { retries: 0 },
      retainOnExit: true,
      staleRecovery: "fail-closed",
      shouldReclaim: () => false,
    });
    clearRecords = async () => {
      const projects = `${cacheName}/vitest`;
      if (await cache.exists(projects)) {
        const directories: string[] = [];
        for await (const project of cache.entries(projects, { symlinks: "reject" })) {
          if (project.isSymbolicLink) {
            throw new Error("Linked Vitest project cache");
          }
          if (project.isDirectory) {
            directories.push(project.name);
          }
        }
        for (const name of directories) {
          await cache.remove(`${projects}/${name}/dependencies.json`, { force: true });
        }
      }
    };
    await clearRecords();
  } catch {
    await lock?.release().catch(() => {});
    return run(spec);
  }
  const result = await run(assigned);
  if (result.groupJoined) {
    try {
      await clearRecords();
    } catch {
      console.warn("[vitest] completed observation cache could not be removed");
    }
    await lock.release().catch(() => {
      console.warn("[vitest] observation cache ownership retained; future captures use isolation");
    });
  }
  return result;
}

export function createVitestCacheSlots(platform = process.platform, cwd = process.cwd()) {
  const idleSlots = new Map<string, number[]>();
  const nextSlots = new Map<string, number>();
  return async <T extends CacheSpec, R extends { groupJoined: boolean }>(
    input: T,
    run: (assigned: T) => Promise<R>,
  ): Promise<R> => {
    let spec = input;
    if (spec.env.OPENCLAW_VITEST_OBSERVATION_CACHE_DIR !== undefined) {
      const env = { ...spec.env };
      delete env.OPENCLAW_VITEST_OBSERVATION_CACHE_DIR;
      spec = { ...spec, env };
    }
    if (platform === "win32" || spec.watchMode || spec.cacheAssignment?.kind !== "scheduler") {
      return run(spec);
    }
    const configKey = configCacheKey(spec.config, cwd);
    const cacheKey = path.join(path.resolve(cwd, spec.cacheAssignment.root), configKey);
    const available = idleSlots.get(cacheKey) ?? [];
    idleSlots.set(cacheKey, available);
    let slot = available.pop();
    if (slot === undefined) {
      slot = nextSlots.get(configKey) ?? 0;
      nextSlots.set(configKey, slot + 1);
    }
    const result = await withObservationCache(
      {
        ...spec,
        cacheAssignment: { ...spec.cacheAssignment, leased: true },
        env: {
          ...spec.env,
          OPENCLAW_VITEST_FS_MODULE_CACHE_PATH: path.join(
            spec.cacheAssignment.root,
            "slots",
            configKey,
            String(slot),
          ),
        },
      },
      run,
      cwd,
    );
    if (result.groupJoined) {
      available.push(slot);
    }
    return result;
  };
}
