import { getEnvironmentData, isMainThread, setEnvironmentData } from "node:worker_threads";
import type { WorkerPoolMemoryBudget } from "@openclaw/worker-runtime";
import { setFutureWorkerSemiSpaceMiB } from "../../worker-heap-flag.mjs";
import type { GatewayConfig } from "../config/types.gateway.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { GatewayResourceProfile } from "./gateway-resource-profile.js";
import { captureCgroupV2WorkingSetReader } from "./host-memory.js";
import { forEachTrackedWorker, getWorkerPoolId } from "./worker-cpu.js";
import { workerScriptName } from "./worker-diagnostic-script.js";
import {
  createWorkerMemoryBudget,
  workerMemoryPoolFloor,
  type HostedSlotPredicate,
  type WorkerMemoryBudgetSnapshot,
} from "./worker-memory-budget-ledger.js";

const CGROUP_BUDGET_SHARE = 0.85;
const HOST_BUDGET_SHARE = 0.4;

const FLOOR_ONLY_KEY = "openclaw.workerMemoryBudget.floorOnly";
const MiB = 1024 ** 2;
const LEAN_WORKER_SEMI_SPACE_MIB = 4;
const log = createSubsystemLogger("gateway/resources");
const state = resolveGlobalSingleton<{
  budget?: ReturnType<typeof createWorkerMemoryBudget>;
  hosted: HostedSlotPredicate;
  hasSharedHost: () => boolean;
  floorOnlyPublished?: true;
  youngGenerationBounded?: true;
}>(
  Symbol.for("openclaw.workerMemoryBudget"),
  () => ({ hosted: () => false, hasSharedHost: () => false }),
  (current) => {
    current.budget?.retire();
    current.budget = undefined;
    publishFloorOnly(current, false);
    boundWorkerYoungGeneration(current, false);
  },
);

function boundWorkerYoungGeneration(
  current: { youngGenerationBounded?: true },
  bounded: boolean,
): void {
  if (bounded) {
    current.youngGenerationBounded =
      setFutureWorkerSemiSpaceMiB(LEAN_WORKER_SEMI_SPACE_MIB) || undefined;
  } else if (current.youngGenerationBounded) {
    setFutureWorkerSemiSpaceMiB(0);
    current.youngGenerationBounded = undefined;
  }
}

function publishFloorOnly(current: { floorOnlyPublished?: true }, floorOnly: boolean): void {
  if (floorOnly) {
    setEnvironmentData(FLOOR_ONLY_KEY, true);
    current.floorOnlyPublished = true;
  } else if (current.floorOnlyPublished) {
    setEnvironmentData(FLOOR_ONLY_KEY, undefined);
    current.floorOnlyPublished = undefined;
  }
}

export function registerHostedMemoryPredicates(
  hosted: HostedSlotPredicate,
  hasSharedHost: () => boolean,
): void {
  state.hosted = hosted;
  state.hasSharedHost = hasSharedHost;
}

export function initializeWorkerMemoryBudget(
  profile: Readonly<GatewayResourceProfile>,
  resources: GatewayConfig["resources"],
): void {
  state.budget?.retire();
  state.budget = undefined;
  publishFloorOnly(state, profile.profile === "lean");
  boundWorkerYoungGeneration(state, profile.profile === "lean");
  if (profile.profile !== "lean") {
    return;
  }
  const readCgroupUsage =
    profile.memoryLimitSource === "cgroup-v2" ? captureCgroupV2WorkingSetReader() : undefined;
  const readUsageBytes = readCgroupUsage ?? (() => process.memoryUsage.rss());
  const configured = resources?.memoryBudgetMiB;
  const basis = configured
    ? "configured"
    : profile.memoryLimitSource === "cgroup-v2"
      ? "cgroup-85"
      : "host-40";
  state.budget = createWorkerMemoryBudget({
    limitBytes: profile.memoryLimitBytes,
    limitSource: profile.memoryLimitSource,
    budgetBytes: configured
      ? configured * MiB
      : Math.floor(
          profile.memoryLimitBytes *
            (basis === "cgroup-85" ? CGROUP_BUDGET_SHARE : HOST_BUDGET_SHARE),
        ),
    basis,
    readUsageBytes,
    baselineBytes: readUsageBytes() ?? 0,
    usageSource: readCgroupUsage ? "cgroup-v2-working-set" : "process-rss",
    countLive: () => {
      const pools = new Map<number, number>();
      const direct = new Map<string, number>();
      forEachTrackedWorker((script, poolId) => {
        if (poolId === undefined) {
          direct.set(script, (direct.get(script) ?? 0) + 1);
        } else {
          pools.set(poolId, (pools.get(poolId) ?? 0) + 1);
        }
      });
      return { pools, direct };
    },
    poolId: getWorkerPoolId,
    hosted: () => state.hosted,
    hasSharedHost: () => state.hasSharedHost(),
  });
  log.info(
    `Lean worker memory budget: ${Math.round(state.budget.budgetBytes / MiB)} MiB (${basis}) of ${Math.round(profile.memoryLimitBytes / MiB)} MiB ${profile.memoryLimitSource}; growth beyond each worker floor waits when it would exceed the budget.`,
  );
}

export function releaseWorkerPoolMemoryBudget(pool: object): void {
  state.budget?.releasePool(pool);
}

export function getWorkerMemoryBudgetSnapshot(): WorkerMemoryBudgetSnapshot | undefined {
  return state.budget?.snapshot();
}

export function captureWorkerMemoryBudgetEnvironmentData() {
  return [FLOOR_ONLY_KEY, getEnvironmentData(FLOOR_ONLY_KEY)] as const;
}

export function createWorkerPoolMemoryBudget(
  pool: object,
  url: URL,
  maxWorkers: number,
  canHost = true,
): WorkerPoolMemoryBudget | undefined {
  if (isMainThread) {
    return state.budget?.registerPool(pool, url, maxWorkers, canHost);
  }
  if (getEnvironmentData(FLOOR_ONLY_KEY) !== true) {
    return undefined;
  }
  return {
    floor: workerMemoryPoolFloor(workerScriptName(url), maxWorkers),
    isCurrent: () => true,
    admitGrowth: () => false,
    releaseGrowth() {},
    reservePointReadFloor() {},
    waitStarted() {},
    waitFinished() {},
  };
}
