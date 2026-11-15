import { threadId } from "node:worker_threads";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("worker/idle-gc");

/** Loaded only when an idle collection has a slow pause to report. */
export function logSlowWorkerIdleGc(params: {
  elapsedMs: number;
  before: Pick<NodeJS.MemoryUsage, "heapUsed" | "external">;
  after: Pick<NodeJS.MemoryUsage, "heapUsed" | "external">;
}): void {
  log.warn("slow idle worker garbage collection", {
    elapsedMs: params.elapsedMs,
    threadId,
    heapUsedBeforeBytes: params.before.heapUsed,
    heapUsedAfterBytes: params.after.heapUsed,
    externalBeforeBytes: params.before.external,
    externalAfterBytes: params.after.external,
  });
}
