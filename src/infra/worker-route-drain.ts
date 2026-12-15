import * as workerThreads from "node:worker_threads";

// Only async retirement trees can wait for main-thread routing. Other native
// workers can be joined synchronously while the main thread is blocked.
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
  // Node queues child route removals on this worker's main-thread messaging
  // port, not its task port. Fence that FIFO before the parent can terminate
  // this worker. An exited worker's threadId (-1) cannot receive user data.
  try {
    await workerThreads.postMessageToThread(-1, null);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ERR_WORKER_MESSAGING_FAILED") {
      return;
    }
    throw error;
  }
}
