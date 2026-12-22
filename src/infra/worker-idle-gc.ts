import { Session } from "node:inspector/promises";
import { isMainThread, threadId } from "node:worker_threads";

declare const Bun: { gc(full: boolean): number };

const IDLE_HEAP_GC_DELAY_MS = 5_000;
const IDLE_EXTERNAL_GC_DELAY_MS = 1_000;
const IDLE_GC_GROWTH_BYTES = 32 * 1024 * 1024;
const SLOW_IDLE_GC_MS = 1_000;
const bun = typeof Bun === "object" ? Bun : undefined;
let collectedMemory: NodeJS.MemoryUsage | undefined;
let session: Session | undefined;
let pending: NodeJS.Timeout | undefined;
let collecting = false;

function idleGcDelay(memory: NodeJS.MemoryUsage): number | undefined {
  if (memory.external > (collectedMemory?.external ?? 0) + IDLE_GC_GROWTH_BYTES) {
    return IDLE_EXTERNAL_GC_DELAY_MS;
  }
  if (!collectedMemory || memory.heapUsed > collectedMemory.heapUsed + IDLE_GC_GROWTH_BYTES) {
    return IDLE_HEAP_GC_DELAY_MS;
  }
  return undefined;
}

async function collectWorkerIdleGarbage(before: NodeJS.MemoryUsage): Promise<void> {
  collecting = true;
  const startedAt = Date.now();
  try {
    if (bun) {
      bun.gc(true);
    } else {
      if (!session) {
        const connection = new Session();
        connection.connect();
        session = connection;
      }
      await session.post("HeapProfiler.collectGarbage");
    }
    collectedMemory = process.memoryUsage();
    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs >= SLOW_IDLE_GC_MS) {
      const fields = {
        elapsedMs,
        threadId,
        heapUsedBeforeBytes: before.heapUsed,
        heapUsedAfterBytes: collectedMemory.heapUsed,
        externalBeforeBytes: before.external,
        externalAfterBytes: collectedMemory.external,
      };
      void import("./worker-idle-gc-report.runtime.js")
        .then(({ reportSlowIdleWorkerGc }) => reportSlowIdleWorkerGc(fields))
        .catch((error: unknown) => {
          process.emitWarning(error instanceof Error ? error : String(error));
        });
    }
  } catch (error) {
    process.emitWarning(error instanceof Error ? error : String(error));
  } finally {
    collecting = false;
  }
}

export function scheduleWorkerIdleGc(): void {
  if (isMainThread || collecting) {
    return;
  }
  if (pending) {
    cancelWorkerIdleGc();
  }
  const delay = idleGcDelay(process.memoryUsage());
  if (delay === undefined) {
    return;
  }
  const idleSince = performance.now();
  const onIdle = () => {
    pending = undefined;
    const before = process.memoryUsage();
    const required = idleGcDelay(before);
    if (required === undefined) {
      return;
    }
    const remaining = idleSince + required - performance.now();
    if (required > delay && remaining > 0) {
      pending = setTimeout(onIdle, Math.ceil(remaining)).unref();
      return;
    }
    void collectWorkerIdleGarbage(before);
  };
  pending = setTimeout(onIdle, delay).unref();
}

export function cancelWorkerIdleGc(): void {
  clearTimeout(pending);
  pending = undefined;
}
