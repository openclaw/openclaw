import { isDirectRunUrl } from "./direct-run.mjs";
import { parsePositiveInt } from "./numeric-options.mjs";
import { readProcessMemoryCapacity, type MemoryLimitParams } from "./process-memory.mts";
import {
  DEFAULT_TSDOWN_MAX_OLD_SPACE_MB,
  TSDOWN_MAX_OLD_SPACE_MB_ENV,
} from "./tsdown-heap-budget.mts";

const DEFAULT_WINDOWS_TSDOWN_MAX_OLD_SPACE_MB = 8192;
const DOCKER_BUILD_ENV = "OPENCLAW_INTERNAL_DOCKER_BUILD";
const DOCKER_TSDOWN_MAX_OLD_SPACE_MB_ENV = "OPENCLAW_DOCKER_BUILD_TSDOWN_MAX_OLD_SPACE_MB";
const TSDOWN_CGROUP_MEMORY_HEADROOM_MB = 768;

type TsdownMemoryBudget = {
  maxOldSpaceMb: number;
  unresolvedCgroupMemory: boolean;
  capacityBytes: number | null;
};
export type ResolvedMemoryLimitParams = MemoryLimitParams & {
  resolvedMemoryBudget?: TsdownMemoryBudget;
};

function resolveHeapOverrideEnv(env: NodeJS.ProcessEnv) {
  return env[DOCKER_BUILD_ENV] === "1"
    ? DOCKER_TSDOWN_MAX_OLD_SPACE_MB_ENV
    : TSDOWN_MAX_OLD_SPACE_MB_ENV;
}

function readHeapOverride(env: NodeJS.ProcessEnv) {
  const value = env[TSDOWN_MAX_OLD_SPACE_MB_ENV]?.trim();
  return value ? parsePositiveInt(value, resolveHeapOverrideEnv(env)) : null;
}

export function resolveTsdownMemoryBudget(
  params: ResolvedMemoryLimitParams = {},
): TsdownMemoryBudget {
  if (params.resolvedMemoryBudget) {
    return params.resolvedMemoryBudget;
  }
  const defaultMaxOldSpaceMb =
    (params.platform ?? process.platform) === "win32"
      ? DEFAULT_WINDOWS_TSDOWN_MAX_OLD_SPACE_MB
      : DEFAULT_TSDOWN_MAX_OLD_SPACE_MB;
  const envOverride = readHeapOverride(params.env ?? process.env);
  const { limitBytes, unresolved, capacityBytes } = readProcessMemoryCapacity(params);
  if (envOverride !== null) {
    return { maxOldSpaceMb: envOverride, unresolvedCgroupMemory: false, capacityBytes };
  }
  if (unresolved) {
    return { maxOldSpaceMb: 1, unresolvedCgroupMemory: true, capacityBytes };
  }
  if (limitBytes === null) {
    return { maxOldSpaceMb: defaultMaxOldSpaceMb, unresolvedCgroupMemory: false, capacityBytes };
  }

  const limitMb = Math.floor(limitBytes / 1024 / 1024);
  const cgroupCap = Math.max(1, limitMb - TSDOWN_CGROUP_MEMORY_HEADROOM_MB);
  return {
    maxOldSpaceMb: Math.min(defaultMaxOldSpaceMb, cgroupCap),
    unresolvedCgroupMemory: false,
    capacityBytes,
  };
}

const MEASURED_MIN_TSDOWN_HEAP_MB = 4352;

export function describeInsufficientTsdownHeap(
  params: ResolvedMemoryLimitParams = {},
  budget = resolveTsdownMemoryBudget(params),
) {
  const { maxOldSpaceMb } = budget;
  if (maxOldSpaceMb >= MEASURED_MIN_TSDOWN_HEAP_MB) {
    return null;
  }
  const env = params.env ?? process.env;
  const explicitHeapMb = readHeapOverride(env);
  const heapOverrideEnv = resolveHeapOverrideEnv(env);
  const fatal = explicitHeapMb === null;
  const outcome = fatal
    ? [
        "Stopping before any build output is removed. Pick one:",
        budget.unresolvedCgroupMemory
          ? "  - run the build where the process cgroup limit is visible"
          : "  - give this machine or container more memory",
        `  - set ${heapOverrideEnv}=<MB> to explicitly attempt the build anyway`,
      ]
    : [
        `Continuing because ${heapOverrideEnv} explicitly requests ${explicitHeapMb}MB. Existing build output will now be cleaned; the build may stall or fail.`,
      ];
  return {
    fatal,
    message: [
      budget.unresolvedCgroupMemory
        ? "[tsdown-build] The process memory limit is not visible through this cgroup mount namespace, so OpenClaw cannot choose a safe default heap."
        : `[tsdown-build] The resolved OpenClaw build heap is ${maxOldSpaceMb}MB, ` +
          `and a full build needs ${MEASURED_MIN_TSDOWN_HEAP_MB}MB of Node heap. ` +
          "Runtime bundling alone has peaked near 4.7GB including native allocations. Other build stages can require more memory.",
      ...outcome,
    ].join("\n"),
  };
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  const shortfall = describeInsufficientTsdownHeap();
  if (shortfall?.fatal) {
    console.error(shortfall.message);
    console.error("  - use the default npm installation to skip building from source");
    process.exitCode = 1;
  }
}
