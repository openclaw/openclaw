import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { UnreadableWorkerEnvironment } from "./store.types.js";

export function unreadableWorkerEnvironmentMessage(row: UnreadableWorkerEnvironment): string {
  return `Worker environment ${row.environmentId} can't be read. ${row.reason} Ask your Gateway administrator to repair its saved data before retrying.`;
}

export class WorkerEnvironmentInventoryClosedError extends Error {
  constructor() {
    super("Worker environment inventory has closed");
    this.name = "WorkerEnvironmentInventoryClosedError";
  }
}

// The shared projection can outlive the module instance that created it. Keep the
// shutdown retry's instanceof check valid across that same lifetime.
const SharedMutationPendingError = resolveGlobalSingleton(
  Symbol.for("openclaw.workerEnvironmentMutationPendingError"),
  () =>
    class WorkerEnvironmentMutationPendingError extends Error {
      constructor(environmentId: string) {
        super(
          `Worker environment ${environmentId} has an unsettled mutation; retry after it completes`,
        );
        this.name = "WorkerEnvironmentMutationPendingError";
      }
    },
);

type SharedMutationPendingError = InstanceType<typeof SharedMutationPendingError>;
export { SharedMutationPendingError as WorkerEnvironmentMutationPendingError };
