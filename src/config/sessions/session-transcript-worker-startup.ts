import { channel as diagnosticsChannel } from "node:diagnostics_channel";
import { getHeapStatistics } from "node:v8";
import { workerData } from "node:worker_threads";
import {
  installDatabaseEngineSelection,
  type DatabaseEngineSelection,
} from "../../infra/database-engine/context.js";
const memoryPressure = diagnosticsChannel("openclaw.memory.critical");

export function publishTranscriptWorkerPressure(): void {
  // Pressure stays inside this isolate and drops decoded caches before the next snapshot.
  // Bun's compatibility probe walks the heap instead of describing a V8 allocation limit.
  const heap = process.versions.bun ? undefined : getHeapStatistics();
  if (heap && heap.used_heap_size >= heap.heap_size_limit * 0.8) {
    memoryPressure.publish(undefined);
  }
}

const startup: { databaseEngineSelection?: DatabaseEngineSelection } | undefined = workerData;
if (startup?.databaseEngineSelection) {
  installDatabaseEngineSelection(startup.databaseEngineSelection);
}
