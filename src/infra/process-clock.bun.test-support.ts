import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { readProcessClockNs } from "./process-clock.js";

if (isMainThread) {
  await sleep(1_000);
  const before = readProcessClockNs();
  const worker = new Worker(new URL(import.meta.url), { execArgv: process.execArgv });
  const [observed] = (await once(worker, "message")) as [bigint];
  const after = readProcessClockNs();
  await worker.terminate();
  assert.ok(observed >= before && observed <= after, `${before} <= ${observed} <= ${after}`);
  const repeated = Array.from({ length: 100 }, () => readProcessClockNs());
  assert.ok(repeated.every((value, index) => index === 0 || value > repeated[index - 1]!));
} else {
  parentPort!.postMessage(readProcessClockNs(), []);
}
