import * as workerThreads from "node:worker_threads";

const DRAIN_ROUTES = "openclaw.worker.drainRoutes";

export function enableWorkerRouteDrain(): void {
  if (!process.versions.bun) {
    workerThreads.setEnvironmentData(DRAIN_ROUTES, true);
  }
}

export async function drainWorkerRoutes(): Promise<void> {
  if (
    typeof workerThreads.postMessageToThread !== "function" ||
    !workerThreads.getEnvironmentData(DRAIN_ROUTES)
  ) {
    return;
  }
  try {
    await workerThreads.postMessageToThread(-1, null);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ERR_WORKER_MESSAGING_FAILED") {
      return;
    }
    throw error;
  }
}
