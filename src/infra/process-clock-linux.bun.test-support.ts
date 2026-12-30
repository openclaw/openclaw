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

function loadFfi() {
  try {
    return createRequire(import.meta.url)("bun:ffi") as {
      dlopen(
        path: string,
        symbols: Record<string, { args: string[]; returns: string }>,
      ): {
        symbols: { clock_gettime(id: number, time: BigInt64Array): number };
        close(): void;
      };
    };
  } catch {
    return undefined;
  }
}

function canReadMonotonicClock() {
  try {
    const libc = loadFfi()?.dlopen("libc.so.6", {
      clock_gettime: { args: ["i32", "ptr"], returns: "i32" },
    });
    if (!libc) {
      return false;
    }
    try {
      return libc.symbols.clock_gettime(1, new BigInt64Array(2)) === 0;
    } finally {
      libc.close();
    }
  } catch {
    return false;
  }
}

function blockLibc() {
  const ffi = loadFfi();
  if (ffi) {
    ffi.dlopen = () => {
      throw new Error("simulated unavailable libc");
    };
  }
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
} else if (process.argv.includes("without-libc") || !canReadMonotonicClock()) {
  assert.equal(await sampleWorker("early"), "refused");
  if (process.argv.includes("without-libc")) {
    blockLibc();
  }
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
