import { parentPort, workerData } from "node:worker_threads";
import { usePluginFilesLocation, type PluginFilesLocation } from "./plugin-files.js";
import type { StorageWorkerInit } from "./storage-client.js";
import { installWorkerSdkResolver } from "./worker-sdk-resolver.js";

// SAFETY: storage-client.ts constructs this worker with exactly this workerData shape.
const data = workerData as {
  sdk: Record<string, string>;
  files: PluginFilesLocation;
} & (StorageWorkerInit | { config?: undefined });
installWorkerSdkResolver(data.sdk);
usePluginFilesLocation(data.files);
const { serve } = await import("./storage-host.js");
if (data.config) {
  serve(parentPort!, data);
} else {
  parentPort!.once("message", (init: StorageWorkerInit) => serve(parentPort!, init));
}
