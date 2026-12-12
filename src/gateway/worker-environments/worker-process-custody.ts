import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { NodeWorkerProcessesChanged } from "../../worker/worker-process-observation.js";
import type { WorkerEnvironmentServiceContract } from "./service-contract.js";

type ObservationOwner = Pick<WorkerEnvironmentServiceContract, "observeProcesses">;
type Refresh = (binding: NodeWorkerProcessesChanged, assertCurrent: () => void) => Promise<void>;
const refreshOwners = resolveGlobalSingleton(
  Symbol.for("openclaw.workerProcessCustodyOwners"),
  () => new WeakMap<ObservationOwner, Refresh>(),
);
export function bindWorkerProcessCustodyOwner(owner: ObservationOwner, refresh: Refresh): void {
  refreshOwners.set(owner, refresh);
}
export function refreshWorkerProcessCustody(
  owner: ObservationOwner | undefined,
  binding: NodeWorkerProcessesChanged,
  assertCurrent: () => void,
): Promise<void> {
  const refresh = owner && refreshOwners.get(owner);
  return refresh ? refresh(binding, assertCurrent) : Promise.resolve();
}
