// Run with node --expose-gc --import ./scripts/tsx.mjs scripts/perf/codex-proxy-frame-decode.ts
// Pass counts, allocation, or timing, followed by an optional git-show snapshot of inference-dispatch.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { loadavg } from "node:os";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";

const [mode = "timing", baseline] = process.argv.slice(2);
assert(mode === "counts" || mode === "allocation" || mode === "timing");
const owner = new URL(
  "../../extensions/codex/src/app-server/inference-dispatch.ts",
  import.meta.url,
);
const hooks = baseline
  ? registerHooks({
      load(url, context, nextLoad) {
        return url === owner.href
          ? {
              format: "module",
              source: stripTypeScriptTypes(readFileSync(baseline, "utf8")),
              shortCircuit: true,
            }
          : nextLoad(url, context);
      },
    })
  : undefined;
const { isTerminalResponse } =
  await import("../../extensions/codex/src/app-server/inference-dispatch.ts");
hooks?.deregister();

const frameCount = 10_000;
const frames = Array.from({ length: frameCount }, (_, sequence_number) => {
  const frame =
    sequence_number % 1000 === 999
      ? { type: "response.completed", response: { id: `synthetic-${sequence_number}` } }
      : sequence_number % 20 === 0
        ? { type: "response.function_call_arguments.delta", delta: '{"synthetic":'.repeat(40) }
        : {
            type: "response.output_text.delta",
            delta: "Synthetic text 🦞".repeat((sequence_number % 8) + 1),
          };
  return Buffer.from(JSON.stringify({ ...frame, sequence_number }));
});

function classifyStream() {
  let terminals = 0;
  for (const frame of frames) {
    terminals += Number(isTerminalResponse(frame));
  }
  return terminals;
}

for (let i = 0; i < 5; i++) {
  assert.equal(classifyStream(), 10);
}
globalThis.gc?.();
const inspector = new Session();
if (mode === "allocation") {
  await startCollectedHeapSampling(inspector, 1024);
}
const originalDecode = Buffer.prototype.toString;
let decodes = 0;
if (mode === "counts") {
  Buffer.prototype.toString = function (this: Buffer, ...args: Parameters<Buffer["toString"]>) {
    decodes++;
    return originalDecode.apply(this, args);
  };
}
const start = performance.now();
let terminals: number;
try {
  terminals = classifyStream();
} finally {
  Buffer.prototype.toString = originalDecode;
}
const elapsedMs = performance.now() - start;
let sampledBytes: number | undefined;
if (mode === "allocation") {
  try {
    const { profile } = await inspector.post("HeapProfiler.stopSampling");
    sampledBytes = sumSampledHeapBytes(profile.head);
  } finally {
    inspector.disconnect();
  }
}
assert.equal(terminals, 10);
console.log(
  JSON.stringify({
    revision: baseline ? "baseline" : "candidate",
    mode,
    frameCount,
    terminals,
    decodes: mode === "counts" ? decodes : undefined,
    sampledBytes,
    elapsedMs: mode === "timing" ? elapsedMs : undefined,
    load: loadavg(),
  }),
);
