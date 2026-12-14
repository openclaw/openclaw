import {
  createPluginRuntimeProcessEntrypoint,
  resolveRuntimeWorkerUrl,
  WorkerTaskPool,
} from "openclaw/plugin-sdk/process-runtime";
import type {
  WebContentExtractionRequest,
  WebContentExtractionResult,
} from "openclaw/plugin-sdk/web-content-extractor";

const pool = new WorkerTaskPool<WebContentExtractionRequest, WebContentExtractionResult | null>({
  workerUrl: resolveRuntimeWorkerUrl(
    createPluginRuntimeProcessEntrypoint("webReadability", import.meta.url),
  ),
  workerClass: "compute",
  sharedCompute: true,
});

export function extractInWorker(request: WebContentExtractionRequest) {
  return pool.run(request, { inputBytes: request.html.length * 2 });
}
