/**
 * Compare the same sidecar under Node, once per arm of each serial A/A/B round.
 * node --import ./scripts/tsx.mjs scripts/perf/gateway-work-metrics-measure.ts \
 *   --state-dir <new-dir> --source <saved-server-work-metrics.ts>
 * Pass --source-dir to overlay any changed dependencies from the same Git ref.
 * Pass --allocation in separate rounds. The default measurement is 160 updates
 * paced at 20/s, normalized to a minute. Cold refresh is timed separately.
 * The session and run fixtures are synthetic and use the real SQLite projection,
 * run registry, session change stream, sidecar scheduler, and exporter listener.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { HeapProfiler } from "node:inspector";
import { Session } from "node:inspector/promises";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { transformSync } from "esbuild";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { listDirectoryTreeStrictSync } from "../../src/infra/directory-walk.js";
import type { GatewayWorkMetricsSnapshot } from "../../src/infra/gateway-work-metrics.js";
import { createGatewayBenchEnv } from "../lib/gateway-bench-runtime.ts";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";

const { values } = parseArgs({
  options: {
    "state-dir": { type: "string" },
    source: { type: "string" },
    "source-dir": { type: "string" },
    allocation: { type: "boolean", default: false },
    events: { type: "string" },
    sessions: { type: "string" },
  },
});
assert(values["state-dir"] && values.source);
const events = parseStrictIntegerOption({
  raw: values.events,
  label: "--events",
  min: 1,
  fallback: 160,
});
const sessions = parseStrictIntegerOption({
  raw: values.sessions,
  label: "--sessions",
  min: 42,
  fallback: 10_800,
});
const intervalMs = 50;
const active = 40;
const agentIds = ["main", "second", "third", "fourth"];
const cfg: OpenClawConfig = {
  agents: { ownership: "explicit", entries: Object.fromEntries(agentIds.map((id) => [id, {}])) },
  plugins: { enabled: false },
};
const root = path.resolve(values["state-dir"]);
mkdirSync(root, { mode: 0o700 });
const configPath = path.join(root, "openclaw.json");
writeFileSync(configPath, JSON.stringify(cfg));
mkdirSync(path.join(root, "tmp"));
process.env = {
  ...createGatewayBenchEnv(root, configPath, { startupTrace: false }),
  TMPDIR: path.join(root, "tmp"),
};

const ownerUrl = new URL("../../src/gateway/server-work-metrics.ts", import.meta.url);
const sources = new Map([[ownerUrl.href, readFileSync(values.source, "utf8")]]);
if (values["source-dir"]) {
  const sourceDir = realpathSync(values["source-dir"]);
  const repo = new URL("../../", import.meta.url);
  for (const { dirent, relativePath } of listDirectoryTreeStrictSync(sourceDir)) {
    if (dirent.isFile()) {
      sources.set(
        new URL(relativePath, repo).href,
        readFileSync(path.join(sourceDir, relativePath), "utf8"),
      );
    }
  }
}
const hooks = registerHooks({
  load(url, context, next) {
    const source = sources.get(url);
    if (source !== undefined) {
      return {
        format: "module",
        source: transformSync(source, {
          loader: "ts",
          format: "esm",
          target: "esnext",
          sourcefile: new URL(url).pathname,
          sourcemap: "inline",
        }).code,
        shortCircuit: true,
      };
    }
    return next(url, context);
  },
});
const [
  { startGatewayWorkMetrics },
  { setRuntimeConfigSnapshot },
  { writeSessionEntry },
  { closeOpenClawAgentDatabasesAsync, runOpenClawAgentWriteTransaction },
  { closeOpenClawStateDatabaseAsync },
  { createSessionRowProjection },
  { bindSessionRowProjection },
  { setDiagnosticsEnabledForProcess },
  { claimAgentRunContext, getAgentRunLifecycleGeneration, releaseAgentRunContext },
  { registerAgentRunCapacityWait },
  { onGatewayWorkMetrics, getSessionRowSelectionMetrics },
  { createMainThreadStallMonitor },
  { createSubsystemLogger },
  { sessionChanges },
] = await Promise.all([
  import(ownerUrl.href) as Promise<typeof import("../../src/gateway/server-work-metrics.js")>,
  import("../../src/config/runtime-snapshot.js"),
  import("../../src/config/sessions/session-accessor.sqlite-entry-store.js"),
  import("../../src/state/openclaw-agent-db.js"),
  import("../../src/state/openclaw-state-db.js"),
  import("../../src/gateway/session-row-projection.js"),
  import("../../src/gateway/session-row-projection-access.js"),
  import("../../src/infra/diagnostic-events.js"),
  import("../../src/infra/agent-run-registry.js"),
  import("../../src/infra/agent-run-capacity-wait.js"),
  import("../../src/infra/gateway-work-metrics.js"),
  import("../../src/infra/main-thread-stall.js"),
  import("../../src/logging/subsystem.js"),
  import("../../src/sessions/session-row-changes.js"),
]);
hooks.deregister();
setRuntimeConfigSnapshot(cfg, cfg);
const identity = (index: number) => {
  const agentId = agentIds[index % agentIds.length]!;
  return {
    agentId,
    sessionKey: `agent:${agentId}:synthetic-${index}`,
    sessionId: `synthetic-${index}`,
  };
};
for (const [agentIndex, agentId] of agentIds.entries()) {
  runOpenClawAgentWriteTransaction(
    (database) => {
      for (let index = agentIndex; index < sessions; index += agentIds.length) {
        const { sessionKey, sessionId } = identity(index);
        writeSessionEntry(database, sessionKey, {
          sessionId,
          updatedAt: 1_800_000_000_000 + index,
          label: `Synthetic session ${index}`,
          visibility: "shared",
          ...(index > active && index % 4 === 3 ? { archivedAt: 1_800_000_000_000 } : {}),
        });
      }
    },
    { agentId },
  );
}
const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
await projection.ensureMaterialized();
const context = bindSessionRowProjection({}, () => projection);
const claims = Array.from({ length: active }, (_, index) =>
  claimAgentRunContext(
    `run-${index}`,
    { ...identity(index), projectSessionActive: true },
    { trackOwner: true, ownsContext: true },
  ),
);
assert(claims.every(Boolean));
const monitor = createMainThreadStallMonitor();
setDiagnosticsEnabledForProcess(true);
const sidecar = startGatewayWorkMetrics({
  context,
  inspectors: {},
  log: createSubsystemLogger("gateway/work-metrics-measure"),
});
let receive: ((snapshot: GatewayWorkMetricsSnapshot) => void) | undefined;
const stopListening = onGatewayWorkMetrics((snapshot) => {
  if (snapshot) {
    receive?.(snapshot);
  }
});
async function publication(change?: () => void, queued = 0, extra = 0) {
  const started = performance.now();
  const published = Promise.withResolvers<GatewayWorkMetricsSnapshot>();
  const watchdog = setTimeout(
    () => published.reject(new Error("Missing metrics publication")),
    10_000,
  );
  receive = published.resolve;
  change?.();
  try {
    const snapshot = await published.promise;
    assert.deepEqual(snapshot, {
      sessions: { running: active + extra - queued, queued },
      work: { agentRuns: active + extra, chatRuns: 0, queuedTurns: 0 },
    });
    return { snapshot, elapsedMs: performance.now() - started };
  } finally {
    receive = undefined;
    clearTimeout(watchdog);
  }
}
const selectionRows = () =>
  Object.fromEntries(
    getSessionRowSelectionMetrics()
      .selections.filter(({ task }) => task === "work-metrics")
      .map(({ kind, rows }) => [kind, rows]),
  );
function sampledBytesUnder(node: HeapProfiler.SamplingHeapProfileNode, file: string): number {
  return node.callFrame.url.endsWith(file)
    ? sumSampledHeapBytes(node)
    : node.children.reduce((sum, child) => sum + sampledBytesUnder(child, file), 0);
}
let extraClaim: string | undefined;
try {
  const coldCpu = process.threadCpuUsage();
  const cold = await publication();
  const coldUsed = process.threadCpuUsage(coldCpu);
  const coldRows = selectionRows();
  let releaseWait: (() => void) | undefined;
  const emit = (index: number) => {
    if (index % 40 === 0) {
      releaseWait = registerAgentRunCapacityWait("run-0", getAgentRunLifecycleGeneration());
    } else if (index % 40 === 20) {
      releaseWait?.();
      releaseWait = undefined;
    }
    if (index % 40 === 5) {
      extraClaim = claimAgentRunContext(
        "extra-run",
        { ...identity(active), projectSessionActive: true },
        { trackOwner: true, ownsContext: true },
      );
      assert(extraClaim);
    } else if (index % 40 === 15) {
      releaseAgentRunContext("extra-run", extraClaim);
      extraClaim = undefined;
    }
    const changed =
      index % 2 === 0 ? index % active : active + 1 + (index % (sessions - active - 1));
    sessionChanges.emit({ ...identity(changed), scope: "runtime" });
  };
  const queuedAt = (index: number) => Number(index % 40 < 20);
  const extraAt = (index: number) => Number(index % 40 >= 5 && index % 40 < 15);
  for (let index = 0; index < 30; index++) {
    await publication(() => emit(index), queuedAt(index), extraAt(index));
  }
  const beforeRows = selectionRows();
  const beforeLoad = loadavg();
  const inspector = values.allocation ? new Session() : undefined;
  if (inspector) {
    await startCollectedHeapSampling(inspector, 4096);
  }
  const start = performance.now();
  const cpu = process.threadCpuUsage();
  const latencies: number[] = [];
  const snapshots = createHash("sha256");
  for (let index = 0; index < events; index++) {
    const wait = start + (index + 1) * intervalMs - performance.now();
    await delay(Math.max(0, wait));
    const result = await publication(() => emit(index), queuedAt(index), extraAt(index));
    latencies.push(result.elapsedMs);
    snapshots.update(JSON.stringify(result.snapshot));
  }
  const used = process.threadCpuUsage(cpu);
  const elapsedMs = performance.now() - start;
  const profile = inspector && (await inspector.post("HeapProfiler.stopSampling")).profile;
  inspector?.disconnect();
  const rows = selectionRows();
  latencies.sort((a, b) => a - b);
  const perMinute = 60_000 / (events * intervalMs);
  releaseWait?.();
  console.log(
    JSON.stringify({
      source: createHash("sha256")
        .update(JSON.stringify([...sources].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))))
        .digest("hex"),
      load: beforeLoad,
      sessions,
      active,
      events,
      elapsedMs,
      digest: snapshots.digest("hex"),
      cold: { ms: cold.elapsedMs, cpuMs: (coldUsed.user + coldUsed.system) / 1000, rows: coldRows },
      warm: {
        p50Ms: latencies[Math.ceil(events * 0.5) - 1],
        p95Ms: latencies[Math.ceil(events * 0.95) - 1],
        cpuMsPerMinute: ((used.user + used.system) / 1000) * perMinute,
        allocationBytesPerMinute: profile && sumSampledHeapBytes(profile.head) * perMinute,
        sidecarBytesPerMinute:
          profile && sampledBytesUnder(profile.head, "/server-work-metrics.ts") * perMinute,
        runProjectionBytesPerMinute:
          profile && sampledBytesUnder(profile.head, "/session-active-runs.ts") * perMinute,
        rows: Object.fromEntries(
          Object.entries(rows).map(([kind, count]) => [kind, count - (beforeRows[kind] ?? 0)]),
        ),
      },
    }),
  );
} finally {
  stopListening();
  await sidecar.stop();
  monitor.stop();
  projection.dispose();
  if (extraClaim) {
    releaseAgentRunContext("extra-run", extraClaim);
  }
  for (const [index, claim] of claims.entries()) {
    releaseAgentRunContext(`run-${index}`, claim);
  }
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
}
