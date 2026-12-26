import assert from "node:assert/strict";
import { once } from "node:events";
import { createRequire } from "node:module";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import bunPin from "../../scripts/lib/openclaw-bun.json" with { type: "json" };

const host: object = globalThis;
const runtime = "Bun" in host ? host.Bun : undefined;
if (
  process.platform !== "linux" ||
  process.arch !== "x64" ||
  !runtime ||
  typeof runtime !== "object" ||
  !("revision" in runtime) ||
  runtime.revision === bunPin.commit
) {
  process.exit(0);
}

let wallMs = 10_000;
Date.now = () => wallMs;

function blockLibc() {
  const ffi: unknown = createRequire(import.meta.url)("bun:ffi");
  assert.ok(ffi && typeof ffi === "object" && "dlopen" in ffi);
  ffi.dlopen = () => {
    throw new Error("simulated unavailable libc");
  };
}

async function sampleWorker(mode: string) {
  const worker = new Worker(new URL(import.meta.url), { workerData: mode });
  try {
    const [value]: unknown[] = await once(worker, "message");
    return value;
  } finally {
    await worker.terminate();
  }
}

if (!isMainThread) {
  if (workerData === "blocked") {
    blockLibc();
  }
  const clock = await import("./process-clock.js");
  if (workerData === "blocked" || workerData === "early") {
    const reason = workerData === "early" ? /did not inherit/ : /Inherited CLOCK_MONOTONIC/;
    assert.throws(clock.readProcessClockNs, reason);
    assert.throws(clock.readProcessTimeMs, reason);
    parentPort!.postMessage("refused", []);
  } else {
    parentPort!.postMessage({ ns: clock.readProcessClockNs(), ms: clock.readProcessTimeMs() }, []);
  }
} else if (process.argv.includes("without-libc")) {
  assert.equal(await sampleWorker("early"), "refused");
  blockLibc();
  const clock = await import("./process-clock.js");
  assert.equal(clock.readProcessClockNs(), 10_000_000_000n);
  const observed = await sampleWorker("fallback");
  assert.ok(observed && typeof observed === "object" && "ns" in observed);
  assert.equal(observed.ns, 10_000_000_000n);
} else {
  const clock = await import("./process-clock.js");
  const lower = clock.readProcessClockNs();
  const lowerMs = clock.readProcessTimeMs();
  clock.readProcessClockNs();
  const observed = await sampleWorker("later");
  assert.ok(
    observed &&
      typeof observed === "object" &&
      "ns" in observed &&
      typeof observed.ns === "bigint" &&
      "ms" in observed &&
      typeof observed.ms === "number",
  );
  wallMs -= 5_000;
  assert.ok(lower < observed.ns && observed.ns < clock.readProcessClockNs(), "checkpoint ordering");
  assert.ok(lowerMs < observed.ms && observed.ms < clock.readProcessTimeMs(), "worker timing");
  assert.equal(await sampleWorker("blocked"), "refused");
}
