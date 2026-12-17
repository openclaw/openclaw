import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";

assert(parentPort, "Run this sampler through sandbox-workspace-upgrade-measure.mjs");
assert.equal(typeof workerData?.url, "string");
const controller = new AbortController();
parentPort.on("message", (message) => {
  if (message === "stop") {
    controller.abort();
  }
});
const samples = [];
parentPort.postMessage({ type: "ready" }, []);
while (!controller.signal.aborted) {
  const startedAtMs = Date.now();
  const started = performance.now();
  let status = 0;
  let errorName;
  try {
    const response = await fetch(workerData.url, { signal: AbortSignal.timeout(10_000) });
    status = response.status;
    await response.arrayBuffer();
  } catch (error) {
    errorName = error instanceof Error ? error.name : "unknown";
  }
  samples.push({
    startedAtMs,
    finishedAtMs: Date.now(),
    ms: performance.now() - started,
    status,
    ...(errorName ? { error: errorName } : {}),
  });
  await delay(10);
}
parentPort.postMessage({ type: "complete", samples }, []);
parentPort.close();
