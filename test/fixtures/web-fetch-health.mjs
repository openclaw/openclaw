import { setTimeout as delay } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";

// The Gateway's event loop can stall. Schedule and time requests outside it.
if (!parentPort || !Number.isInteger(workerData) || workerData < 1 || workerData > 65535) {
  throw new Error("Expected the loopback Gateway port");
}
const clock = () => Number(process.hrtime.bigint()) / 1e6;
let stopped = false;
parentPort.once("message", () => {
  stopped = true;
});
while (!stopped) {
  const start = clock();
  const response = await fetch(`http://127.0.0.1:${workerData}/healthz`, {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  await response.arrayBuffer();
  if (response.status !== 200) {
    throw new Error(`Gateway health returned ${response.status}`);
  }
  parentPort.postMessage({ start, end: clock() });
  await delay(10);
}
