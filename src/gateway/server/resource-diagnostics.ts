import { getGatewayResourceProfile } from "../../infra/gateway-resource-profile.js";
import { getTrackedWorkerPoolSnapshot } from "../../infra/worker-cpu.js";
import { getWorkerMemoryBudgetSnapshot } from "../../infra/worker-memory-budget.js";

export function readGatewayResourceDiagnostics() {
  const profile = getGatewayResourceProfile();
  if (!profile) {
    return undefined;
  }
  const memory = getTrackedWorkerPoolSnapshot();
  const memoryBudget = getWorkerMemoryBudgetSnapshot();
  return {
    ...profile,
    workerCount: memory.workerCount,
    workerMemoryScope: memory.workerMemoryScope,
    workerHeapSampledCount: memory.workerHeapSampledCount,
    workerCensus: memory.workerCensus,
    ...(memoryBudget ? { memoryBudget } : {}),
  };
}
