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
