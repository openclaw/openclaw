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

export class WorkerEnvironmentMutationPendingError extends Error {
  constructor(environmentId: string) {
    super(
      `Worker environment ${environmentId} has an unsettled mutation; retry after it completes`,
    );
    this.name = "WorkerEnvironmentMutationPendingError";
  }
}
