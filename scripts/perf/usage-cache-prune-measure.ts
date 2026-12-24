import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs/promises";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";

const { values } = parseArgs({
  options: {
    "state-dir": { type: "string" },
    unrelated: { type: "string" },
    rows: { type: "string", default: "10800" },
    passes: { type: "string", default: "3" },
    mode: { type: "string", default: "timing" },
  },
});
assert(values["state-dir"], "A new synthetic --state-dir is required");
const unrelated =
  values.unrelated === undefined
    ? undefined
    : parseStrictIntegerOption({
        raw: values.unrelated,
        fallback: 0,
        min: 0,
        label: "--unrelated",
      });
assert(
  unrelated === undefined
    ? values.mode === "timing" || values.mode === "allocation"
    : values.mode === "timing" || values.mode === "verify",
);
const rows = Number(values.rows);
const passes = Number(values.passes);
assert(Number.isSafeInteger(rows) && rows > 0);
assert(Number.isSafeInteger(passes) && passes > 0);
const stateDir = path.resolve(values["state-dir"]);
await fs.mkdir(path.dirname(stateDir), { recursive: true });
await fs.mkdir(stateDir);
process.env.OPENCLAW_STATE_DIR = stateDir;

const { setRuntimeConfigSnapshot, clearRuntimeConfigSnapshot } =
  await import("../../src/config/runtime-snapshot.js");
const { openOpenClawAgentDatabase, closeOpenClawAgentDatabasesAsync } =
  await import("../../src/state/openclaw-agent-db.js");
const { closeOpenClawStateDatabaseAsync } = await import("../../src/state/openclaw-state-db.js");
const { prepareSessionCostUsageRefreshLock } =
  await import("../../src/infra/session-cost-usage-cache.sqlite.js");
const { refreshCostUsageCacheForAgent } =
  await import("../../src/infra/session-cost-usage-aggregation.js");
const { readSessionCostUsageRollupRowsInDatabase } =
  await import("../../src/infra/session-cost-usage-cache.kernel.js");
const { withOpenClawAgentDatabaseReadOnly } =
  await import("../../src/state/openclaw-agent-db-readonly.js");
const { runOpenClawAgentWorkerWrite } =
  await import("../../src/state/openclaw-agent-write-admission.js");
const config = {};
setRuntimeConfigSnapshot(config);
const agentId = "prune-measure";
const database = openOpenClawAgentDatabase({ agentId });
const sessionsDir = path.join(stateDir, "agents", agentId, "sessions");
await fs.mkdir(sessionsDir, { recursive: true });
try {
  if (unrelated === undefined) {
    await measurePruning();
  } else {
    await measureArchiveAliases(unrelated);
  }
} finally {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  clearRuntimeConfigSnapshot();
}

async function measurePruning() {
  const inputs = Array.from({ length: rows }, (_, index) => ({
    rollupId: path.join(sessionsDir, `removed-${index}.jsonl`),
    valueJson: new TextEncoder().encode(JSON.stringify({ totalTokens: 10, index })),
    blob: null,
    updatedAt: 1,
    partitions: [{ date: "2026-10-01", valueJson: "{}", blob: new Uint8Array([1]) }],
  }));
  const diagnostic = channel("openclaw.agent-database.reservation");
  const percentile = (samples: number[], fraction: number) =>
    samples.toSorted((a, b) => a - b)[Math.max(0, Math.ceil(samples.length * fraction) - 1)] ??
    null;
  await refreshCostUsageCacheForAgent({ config, agentId });
  for (let pass = 0; pass < passes; pass++) {
    const owner = await prepareSessionCostUsageRefreshLock(agentId);
    try {
      assert(await owner.acquire());
      assert(await owner.writeRollup(inputs));
    } finally {
      await owner.release();
    }
    const holds: number[] = [];
    const queueWaits: number[] = [];
    const observe = (message: unknown) => {
      if (
        message &&
        typeof message === "object" &&
        "workerOperations" in message &&
        Array.isArray(message.workerOperations) &&
        message.workerOperations.includes("usageCache.prune") &&
        "writerExecutionMs" in message &&
        typeof message.writerExecutionMs === "number"
      ) {
        holds.push(message.writerExecutionMs);
      }
    };
    diagnostic.subscribe(observe);
    const inspector = new Session();
    try {
      if (values.mode === "allocation") {
        await startCollectedHeapSampling(inspector, 4096);
      }
      let finished = false;
      const pendingProbes: Promise<void>[] = [];
      const probeErrors: unknown[] = [];
      const probe = async () => {
        for (;;) {
          await delay(10);
          if (finished) {
            break;
          }
          const started = performance.now();
          pendingProbes.push(
            runOpenClawAgentWorkerWrite({ agentId, path: database.path }, async () => {}).then(
              () => {
                queueWaits.push(performance.now() - started);
              },
              (error: unknown) => {
                probeErrors.push(error);
              },
            ),
          );
        }
      };
      const loadBefore = loadavg();
      const cpuBefore = process.cpuUsage();
      const mainCpuBefore = process.threadCpuUsage();
      const started = performance.now();
      const probing = probe();
      try {
        assert.equal(await refreshCostUsageCacheForAgent({ config, agentId }), "refreshed");
      } finally {
        finished = true;
        await probing;
        await Promise.all(pendingProbes);
      }
      if (probeErrors.length) {
        throw new AggregateError(probeErrors, "Foreground writer probe failed");
      }
      const elapsedMs = performance.now() - started;
      const cpu = process.cpuUsage(cpuBefore);
      const mainCpu = process.threadCpuUsage(mainCpuBefore);
      let sampledBytes: number | undefined;
      if (values.mode === "allocation") {
        const { profile } = await inspector.post("HeapProfiler.stopSampling");
        sampledBytes = sumSampledHeapBytes(profile.head);
      }
      const remaining = withOpenClawAgentDatabaseReadOnly(
        ({ db }) => readSessionCostUsageRollupRowsInDatabase(db).length,
        { agentId },
      );
      assert(remaining.found && remaining.value === 0, "Refresh must remove every obsolete row");
      assert(holds.length > 0, "Measurement must observe the real prune writer");
      console.log(
        JSON.stringify({
          pass,
          rows,
          mode: values.mode,
          elapsedMs,
          cpuMs: (cpu.user + cpu.system) / 1000,
          mainCpuMs: (mainCpu.user + mainCpu.system) / 1000,
          sampledBytes,
          writerRequests: holds.length,
          writerHoldMs: holds,
          foreground: {
            samples: queueWaits.length,
            p50: percentile(queueWaits, 0.5),
            p95: percentile(queueWaits, 0.95),
            max: Math.max(0, ...queueWaits),
          },
          memory: process.memoryUsage(),
          loadBefore,
          loadAfter: loadavg(),
        }),
      );
    } finally {
      diagnostic.unsubscribe(observe);
      inspector.disconnect();
    }
  }
}

async function measureArchiveAliases(unrelatedRows: number) {
  const { loadSessionCostSummariesFromCache } =
    await import("../../src/infra/session-cost-usage-cache-runtime.js");
  const { ensureSessionUsageTables } =
    await import("../../src/state/openclaw-agent-session-usage-schema.js");
  const { db } = database;
  ensureSessionUsageTables(db);
  const insert = db.prepare(
    "INSERT INTO session_usage_sources (rollup_key, pricing_fingerprint, rollup_updated_at) VALUES (?, 'fixture', 1)",
  );
  const targets = ["cold", "warm"].map((phase) => {
    const primary = path.join(sessionsDir, phase + ".jsonl");
    return { phase, primary, archive: primary + ".reset.2026-09-23T12-00-00.000Z" };
  });
  for (const { archive } of targets) {
    await fs.writeFile(
      archive,
      JSON.stringify({
        type: "message",
        id: "reply",
        timestamp: "2026-09-23T12:00:00Z",
        message: {
          role: "assistant",
          usage: { input: 7, output: 3, totalTokens: 10, cost: { total: 1 } },
        },
      }) + "\n",
    );
  }
  db.exec("BEGIN");
  try {
    for (let i = 0; i < unrelatedRows; i++) {
      insert.run(path.join(sessionsDir, `unrelated-${i}.jsonl`));
    }
    for (const { archive } of targets) {
      insert.run(archive);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  for (const { phase, primary, archive } of targets) {
    const timing =
      values.mode === "timing"
        ? {
            load: loadavg(),
            rss: process.memoryUsage.rss(),
            cpu: process.cpuUsage(),
            mainCpu: process.threadCpuUsage(),
            start: performance.now(),
          }
        : undefined;
    const result = await refreshCostUsageCacheForAgent({
      config,
      agentId,
      sessionFiles: [archive],
    });
    if (timing) {
      const elapsedMs = performance.now() - timing.start;
      const cpu = process.cpuUsage(timing.cpu);
      const mainCpu = process.threadCpuUsage(timing.mainCpu);
      console.log(
        JSON.stringify({
          phase,
          unrelated: unrelatedRows,
          elapsedMs,
          cpuMs: (cpu.user + cpu.system) / 1000,
          mainCpuMs: (mainCpu.user + mainCpu.system) / 1000,
          rssBefore: timing.rss,
          rssAfter: process.memoryUsage.rss(),
          loadBefore: timing.load,
        }),
      );
    }
    assert.equal(result, "refreshed");
    assert.deepEqual(
      db
        .prepare("SELECT rollup_key FROM session_usage_sources WHERE rollup_key IN (?, ?)")
        .all(archive, primary)
        .map((row) => row.rollup_key),
      [primary],
    );
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM session_usage_sources").get()?.n,
      unrelatedRows + targets.length,
    );
  }
  const { summaries } = await loadSessionCostSummariesFromCache({
    config,
    agentId,
    sessions: targets.map(({ phase, archive }) => ({ sessionId: phase, sessionFile: archive })),
    requestRefresh: false,
  });
  assert.deepEqual(
    summaries.map((s) => [s?.totalTokens, s?.totalCost]),
    [
      [10, 1],
      [10, 1],
    ],
  );
  console.log(
    JSON.stringify({
      verified: true,
      targetCount: 2,
      unrelated: unrelatedRows,
      tokensPerTarget: 10,
      costPerTarget: 1,
    }),
  );
}
