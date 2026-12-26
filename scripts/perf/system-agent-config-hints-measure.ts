import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import { SystemAgentChatHistory } from "../../src/system-agent/chat-history.js";
import { resolveSystemAgentConfigSchema } from "../../src/system-agent/config-redaction.js";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";

const turns = [
  "config set gateway.port 4242",
  "config set gateway.auth.token synthetic-only",
  "config set agents.defaults.timeoutSeconds 42",
  "config set agents.defaults.maxConcurrent 2",
  "config set gateway.auth.password synthetic-only",
  "config set tools.profile coding",
].map((text) => ({ role: "user" as const, text }));
const history = new SystemAgentChatHistory();
function replay() {
  history.clear();
  history.seed(turns);
  assert.deepEqual(
    history.since(0).map((turn) => turn.text),
    [
      "config set gateway.port 4242",
      "config set gateway.auth.token <redacted secret>",
      "config set agents.defaults.timeoutSeconds 42",
      "config set agents.defaults.maxConcurrent 2",
      "config set gateway.auth.password <redacted secret>",
      'config set tools.profile "coding"',
    ],
  );
}

assert(global.gc, "Run with --expose-gc");
global.gc();
const before = process.memoryUsage().heapUsed;
const first = performance.now();
replay();
const coldMs = performance.now() - first;
const hints = Object.keys(resolveSystemAgentConfigSchema().uiHints).length;
replay();
global.gc();
const retained = process.memoryUsage().heapUsed - before;
const iterations = 5;
const cpuStart = process.cpuUsage();
const start = performance.now();
for (let index = 0; index < iterations; index++) {
  replay();
}
const elapsed = performance.now() - start;
const cpu = process.cpuUsage(cpuStart);
const session = new Session();
await startCollectedHeapSampling(session, 16384);
replay();
const { profile } = await session.post("HeapProfiler.stopSampling");
session.disconnect();
console.log(
  JSON.stringify({
    hints,
    iterations,
    coldMs,
    cpuMsPerReplay: (cpu.user + cpu.system) / 1000 / iterations,
    wallMsPerReplay: elapsed / iterations,
    sampledBytesPerReplay: sumSampledHeapBytes(profile.head),
    retainedHeapDeltaBytes: retained,
    hostLoad: loadavg(),
  }),
);
