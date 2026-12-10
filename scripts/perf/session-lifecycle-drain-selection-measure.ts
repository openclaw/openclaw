// node --expose-gc --import ./scripts/tsx.mjs scripts/perf/session-lifecycle-drain-selection-measure.ts --output <new-directory>
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import type { HeapProfiler } from "node:inspector";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import { BASE_GATEWAY_BENCH_CONFIG, createGatewayBenchEnv } from "../lib/gateway-bench-runtime.ts";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";

const { values } = parseArgs({
  options: {
    output: { type: "string" },
    history: { type: "string" },
    windows: { type: "string" },
    cycles: { type: "string" },
  },
});
assert(values.output, "--output must name a new synthetic directory");
const gc = global.gc;
assert(gc, "Run with --expose-gc");
const integer = (raw: string | undefined, label: string, fallback: number) =>
  parseStrictIntegerOption({ raw, label, fallback, min: 1 });
const history = integer(values.history, "--history", 20_000);
const windows = integer(values.windows, "--windows", 5);
const cycles = integer(values.cycles, "--cycles", 12);
const intervalMs = 60_000 / 190;
const samplingInterval = 4096;
const output = path.resolve(values.output);
mkdirSync(output);
mkdirSync(path.join(output, "tmp"));
const configPath = path.join(output, "openclaw.json");
const port = await getFreePort();
const config = {
  ...BASE_GATEWAY_BENCH_CONFIG,
  plugins: { enabled: false },
  cron: { enabled: false },
  agents: { entries: { main: { workspace: path.join(output, "workspace") } } },
  gateway: {
    ...BASE_GATEWAY_BENCH_CONFIG.gateway,
    controlUi: { enabled: false, allowedOrigins: [`http://127.0.0.1:${port}`] },
  },
};
writeFileSync(configPath, JSON.stringify(config));
process.env = createGatewayBenchEnv(path.join(output, "home"), configPath, {
  startupTrace: false,
  caseEnv: {
    OPENCLAW_SKIP_CHANNELS: "1",
    OPENCLAW_STATE_DIR: path.join(output, "state"),
    TMPDIR: path.join(output, "tmp"),
  },
});
const { setRuntimeConfigSnapshot, clearRuntimeConfigSnapshot } =
  await import("../../src/config/runtime-snapshot.js");
const { upsertSessionEntryCore } = await import("../../src/config/sessions/session-accessor.js");
const { closeOpenClawAgentDatabasesAsync } = await import("../../src/state/openclaw-agent-db.js");
const { startGatewayServer } = await import("../../src/gateway/server.js");
const { GatewayClient } = await import("../../src/gateway/client.js");
const { subagentRuns } =
  await import("../../src/agents/subagents/registry/subagent-registry-memory.js");
const targets = 64;
const now = Date.now();
const targetKey = (index: number) => `agent:main:drain-selection-${index % targets}`;
setRuntimeConfigSnapshot(config);
for (let i = 0; i < targets; i++) {
  const sessionKey = targetKey(i);
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    { sessionId: sessionKey, updatedAt: now },
  );
}
await closeOpenClawAgentDatabasesAsync();
clearRuntimeConfigSnapshot();
const server = await startGatewayServer(port, { bind: "loopback", controlUiEnabled: false });
const ready = Promise.withResolvers<void>();
const peer = new GatewayClient({
  url: `ws://127.0.0.1:${port}`,
  origin: `http://127.0.0.1:${port}`,
  clientName: "openclaw-control-ui",
  mode: "webchat",
  platform: "web",
  instanceId: "synthetic-drain-selection",
  scopes: ["operator.admin"],
  onHelloOk: () => ready.resolve(),
  onConnectError: ready.reject,
});
const inspector = new Session();
inspector.connect();
let nextTarget = 0;
async function workload(count: number, paced: boolean) {
  const timing = [];
  const started = performance.now();
  for (let i = 0; i < count; i++) {
    const key = targetKey(nextTarget++);
    const operations = [
      ["sessions.abort", { key }],
      ["sessions.patch", { key, archived: true, expectedSessionId: key }],
      ["sessions.patch", { key, archived: false, expectedSessionId: key }],
    ] as const;
    for (const [step, [method, params]] of operations.entries()) {
      if (paced) {
        await delay(Math.max(0, started + (3 * i + step) * intervalMs - performance.now()));
      }
      const start = performance.now();
      await peer.request(method, params);
      if (step === 1) {
        timing.push(performance.now() - start);
      }
    }
  }
  return timing.toSorted((a, b) => a - b);
}

function profileBytes(
  node: HeapProfiler.SamplingHeapProfileNode,
  inDrain = false,
  inSelection = false,
) {
  const frame = node.callFrame;
  inDrain ||= frame.url.endsWith("/sessions-lifecycle-drain.ts");
  inSelection ||= inDrain && frame.functionName === "captureExecRequestSubagentSelection";
  let drain = inDrain ? node.selfSize : 0;
  let selection = inSelection ? node.selfSize : 0;
  for (const child of node.children) {
    const bytes = profileBytes(child, inDrain, inSelection);
    drain += bytes.drain;
    selection += bytes.selection;
  }
  return { drain, selection };
}

try {
  peer.start();
  await ready.promise;
  for (let i = 0; i < history; i++) {
    const runId = `history-${i}`;
    const requester = `agent:main:unrelated-${i % 500}`;
    subagentRuns.set(runId, {
      runId,
      requesterSessionKey: requester,
      requesterAgentId: "main",
      requesterDisplayKey: requester,
      requesterTurnRunId: `historical-turn-${i}`,
      childSessionKey: `agent:main:subagent:${runId}`,
      task: "Synthetic historical task",
      cleanup: "keep",
      createdAt: now - 1000,
      execution: { status: "terminal", startedAt: now - 900, endedAt: now - 700 },
    });
  }

  await workload(1, false);
  await inspector.post("Profiler.enable");
  await inspector.post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
  await workload(3, false);
  const { result } = await inspector.post("Profiler.takePreciseCoverage");
  await inspector.post("Profiler.stopPreciseCoverage");
  await inspector.post("Profiler.disable");
  const calls = (file: string, name: string) =>
    result
      .filter((script) => script.url.endsWith(file))
      .flatMap((script) => script.functions)
      .find((fn) => fn.functionName === name)?.ranges[0]?.count;
  const coverage = {
    archives: 3,
    capturesIncludingStop: calls(
      "/subagent-control-scope.ts",
      "captureExecRequestSubagentSelection",
    ),
  };
  assert(coverage.capturesIncludingStop && coverage.capturesIncludingStop >= coverage.archives);

  const samples = [];
  for (let i = 0; i < windows; i++) {
    gc();
    await inspector.post("HeapProfiler.startSampling", {
      samplingInterval,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
    const started = performance.now();
    const timing = await workload(cycles, true);
    const elapsedMs = performance.now() - started;
    const { profile } = await inspector.post("HeapProfiler.stopSampling");
    const bytes = profileBytes(profile.head);
    samples.push({
      elapsedMs,
      rpcsPerMinute: (3 * cycles * 60_000) / elapsedMs,
      drainPrepares: cycles,
      totalRpcs: 3 * cycles,
      archiveMedianMs: timing[Math.floor(timing.length / 2)],
      archiveP95Ms: timing[Math.ceil(timing.length * 0.95) - 1],
      sampledDrainBytesPerPrepare: bytes.drain / cycles,
      sampledSelectionBytesPerPrepare: bytes.selection / cycles,
      loadAverage: loadavg(),
    });
    writeFileSync(path.join(output, `sample-${i + 1}.heapprofile`), JSON.stringify(profile));
  }
  const report = { node: process.version, history, targets, samplingInterval, coverage, samples };
  writeFileSync(path.join(output, "result.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  inspector.disconnect();
  peer.stop();
  subagentRuns.clear();
  await server.close({ reason: "synthetic drain selection finished" });
}
