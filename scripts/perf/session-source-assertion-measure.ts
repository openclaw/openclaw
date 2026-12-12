/**
 * Measure the Gateway's warm worker transcript assertion on a fixture from team-shape-fixture.ts.
 * node --import ./scripts/tsx.mjs scripts/perf/session-source-assertion-measure.ts --fixture <dir>
 * Run five rotated A/A/B rounds. Pass --baseline-source <saved module.ts> for both A arms.
 * Repeat with --mode allocation, and run --mode clones separately to verify the call stack.
 * Accept zero clones, lower CPU and allocation outside the A/A spread, and unchanged liveness.
 */
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { createGatewayBenchEnv } from "../lib/gateway-bench-runtime.ts";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";
import { registerPerfOwnerReplacement } from "../lib/perf-owner-replacement.ts";

const { values } = parseArgs({
  options: {
    fixture: { type: "string" },
    "baseline-source": { type: "string" },
    mode: { type: "string", default: "timing" },
  },
});
assert(values.fixture && ["timing", "allocation", "clones"].includes(values.mode));
const root = path.resolve(values.fixture);
const fixture = JSON.parse(readFileSync(path.join(root, "team-shape-summary.json"), "utf8"));
assert.equal(fixture.format, "openclaw-team-shape-v1");
process.env = createGatewayBenchEnv(path.join(root, "home"), path.join(root, "openclaw.json"), {
  startupTrace: false,
  caseEnv: { OPENCLAW_STATE_DIR: root, TMPDIR: path.join(root, "tmp") },
});

const owner = new URL(
  "../../src/gateway/worker-environments/worker-turn-transcript-target.ts",
  import.meta.url,
);
const replaced = registerPerfOwnerReplacement(owner.href, values["baseline-source"]);
const { captureWorkerTurnInputSource, withWorkerTurnTranscriptDatabase } =
  await import("../../src/gateway/worker-environments/worker-turn-transcript-target.js");
assert.equal(replaced(), Boolean(values["baseline-source"]));
const { upsertSessionEntryCore } = await import("../../src/config/sessions/session-accessor.js");
const { resolveOpenClawAgentSqlitePath } =
  await import("../../src/state/openclaw-agent-db.paths.js");
const { cleanupSessionStateForTest } =
  await import("../../src/test-utils/session-state-cleanup.js");
const sessionId = "team-shape-session-1";
const target = {
  agentId: "main",
  sessionKey: `agent:main:${sessionId}`,
  sessionId,
  storePath: resolveOpenClawAgentSqlitePath({ agentId: "main" }),
  expectedLifecycleRevision: "team-shape-1",
  expectedWriterRunId: "synthetic-worker",
};
const toolOverrides = {
  mcpToolsDeny: Object.fromEntries(
    Array.from({ length: 24 }, (_, server) => [
      `synthetic-server-${server}`,
      Array.from({ length: 32 }, (_unused, tool) => `synthetic-tool-${server}-${tool}`),
    ]),
  ),
};

try {
  const entry = await upsertSessionEntryCore(target, {
    sessionId,
    lifecycleRevision: target.expectedLifecycleRevision,
    activeWriterRunId: target.expectedWriterRunId,
    toolOverrides,
  });
  assert.deepEqual(entry?.toolOverrides, toolOverrides);
  let clones = 0;
  let cloneStack: string | undefined;
  let cloneEntryBytes: number | undefined;
  const originalClone = globalThis.structuredClone;
  const inspector = new Session();
  const batchSize = 1000;
  const durations = new Float64Array(values.mode === "clones" ? 1 : 100);
  const iterations = batchSize * durations.length;
  let cpuUs: number | undefined;
  let allocatedBytes: number | undefined;
  let source: ReturnType<typeof captureWorkerTurnInputSource> | undefined;
  await withWorkerTurnTranscriptDatabase(
    { ...target, sessionTarget: target },
    { assertCurrent() {}, prepareAuthority: async () => ({ isCurrent: () => true, release() {} }) },
    async (pinned) => {
      const assertion = captureWorkerTurnInputSource(pinned);
      source = assertion;
      const runBatch = () => {
        for (let index = 0; index < batchSize; index++) {
          assertion();
        }
      };
      for (let warmup = 0; warmup < 8; warmup++) {
        runBatch();
      }
      try {
        if (values.mode === "clones") {
          globalThis.structuredClone = (value, options) => {
            if (++clones === 1) {
              cloneStack = new Error().stack;
              cloneEntryBytes = Buffer.byteLength(JSON.stringify(value));
            }
            return originalClone(value, options);
          };
        }
        if (values.mode === "allocation") {
          await startCollectedHeapSampling(inspector, 4096);
        }
        const cpuStart = process.threadCpuUsage();
        for (let batch = 0; batch < durations.length; batch++) {
          const start = performance.now();
          runBatch();
          durations[batch] = ((performance.now() - start) * 1000) / batchSize;
        }
        const cpu = process.threadCpuUsage(cpuStart);
        cpuUs = (cpu.user + cpu.system) / iterations;
        if (values.mode === "allocation") {
          const { profile } = await inspector.post("HeapProfiler.stopSampling");
          allocatedBytes = sumSampledHeapBytes(profile.head) / iterations;
        }
      } finally {
        globalThis.structuredClone = originalClone;
        inspector.disconnect();
      }
    },
  );
  assert.ok(source);
  assert.throws(source, /transcript authority has been released/);
  durations.sort();
  console.log(
    JSON.stringify({
      mode: values.mode,
      iterations,
      sessionCount: fixture.sessionCount,
      ownerHash: hash("sha256", readFileSync(values["baseline-source"] ?? owner)),
      cpuUs: values.mode === "timing" ? cpuUs : undefined,
      wallMedianUs:
        values.mode === "timing" ? durations[Math.floor(0.5 * durations.length)] : undefined,
      wallP95Us:
        values.mode === "timing" ? durations[Math.floor(0.95 * durations.length)] : undefined,
      allocatedBytes,
      clonesPerCall: values.mode === "clones" ? clones / iterations : undefined,
      cloneEntryBytes,
      cloneStack,
      hostLoad: loadavg()[0],
    }),
  );
} finally {
  await cleanupSessionStateForTest({ stateDir: root });
}
