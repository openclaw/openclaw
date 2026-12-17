import { AsyncResource } from "node:async_hooks";

export function captureWorkerTaskContext(): <T>(operation: () => T) => T {
  const context = new AsyncResource("OpenClaw.WorkerTask");
  return (operation) => context.runInAsyncScope(operation);
}
