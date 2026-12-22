import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { Session } from "node:inspector/promises";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { PerformanceObserver } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";

const { values } = parseArgs({
  options: {
    workload: { type: "string", default: "version" },
    variant: { type: "string", default: "candidate" },
    events: { type: "string" },
    history: { type: "string" },
    payload: { type: "string" },
    "event-bytes": { type: "string" },
    "background-mib": { type: "string", default: "0" },
    "profile-dir": { type: "string" },
    "fixture-root": { type: "string" },
    phase: { type: "string", default: "all" },
    owner: { type: "string" },
    iterations: { type: "string", default: "2000" },
    sessions: { type: "string", default: "32" },
    "prompt-bytes": { type: "string", default: "131072" },
    allocations: { type: "boolean", default: false },
  },
});
const integer = (raw: string, label: string) =>
  parseStrictIntegerOption({ raw, label, min: 1, fallback: 1 });
const iterations = integer(values.iterations, "iterations");
const sessions = integer(values.sessions, "sessions");
const promptBytes = integer(values["prompt-bytes"], "prompt-bytes");
assert(["version", "code-mode-store", "yield-report"].includes(values.workload));
if (values.workload === "code-mode-store") {
  const { measureCodeModeMaintenance } = await import("./transcript-maintenance-measure.worker.ts");
  assert(values.variant === "baseline" || values.variant === "candidate");
  assert(["all", "cold-replay", "unchanged", "append"].includes(values.phase));
  const history = values.history ?? "all-matching";
  assert(
    history === "all-matching" ||
      history === "mixed" ||
      history === "mixed-pairs" ||
      history === "messages",
    "Invalid --history",
  );
  const payload = values.payload ?? "random";
  assert(payload === "random" || payload === "compressed", "Invalid --payload");
  const events = integer(
    values.events ?? (history === "all-matching" ? "14170" : "5041"),
    "events",
  );
  assert(
    history === "all-matching" || events === 5041,
    "Mixed history requires 5,040 events plus a header",
  );
  await measureCodeModeMaintenance({
    variant: values.variant,
    history,
    payload,
    iterations,
    sessions,
    events,
    eventBytes: integer(
      values["event-bytes"] ?? (payload === "compressed" ? "4096" : "1050"),
      "event-bytes",
    ),
    backgroundMiB: parseStrictIntegerOption({
      raw: values["background-mib"],
      label: "background-mib",
      min: 0,
      fallback: 0,
    }),
    allocations: values.allocations,
    owner: values.owner,
    profileDir: values["profile-dir"],
    fixtureRoot: values["fixture-root"],
    phase: values.phase,
  });
} else {
  assert(values.history === undefined, "--history requires --workload code-mode-store");
  assert(values.payload === undefined, "--payload requires --workload code-mode-store");
  const yieldReport = values.workload === "yield-report";
  const messageCount = yieldReport ? integer(values.events ?? "128", "events") : 128;
  assert(!yieldReport || !values.owner, "Run the yield report on each checkout");
  const ownerUrl = new URL(
    yieldReport
      ? "../../src/config/sessions/session-accessor.sqlite-transcript-reports.kernel.ts"
      : "../../src/config/sessions/session-transcript-maintenance-read.ts",
    import.meta.url,
  );
  let replaced = false;
  if (values.owner) {
    const replacement = pathToFileURL(path.resolve(values.owner)).href;
    registerHooks({
      load(url, context, nextLoad) {
        if (url !== ownerUrl.href) {
          return nextLoad(url, context);
        }
        replaced = true;
        const loaded = nextLoad(replacement, context);
        return { format: loaded.format, source: loaded.source, shortCircuit: true };
      },
    });
  }
  const parent = path.resolve(".local");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, "maintenance-measure-"));
  const env = { ...process.env, OPENCLAW_STATE_DIR: root, OPENCLAW_HOME: root };
  Object.assign(process.env, { OPENCLAW_STATE_DIR: root, OPENCLAW_HOME: root });
  const { setRuntimeConfigSnapshot } = await import("../../src/config/runtime-snapshot.js");
  setRuntimeConfigSnapshot({
    logging: { level: "silent", consoleLevel: "silent", file: path.join(root, "run.log") },
  });
  const agent = await import("../../src/state/openclaw-agent-db.js");
  const { closeOpenClawStateDatabaseAsync } = await import("../../src/state/openclaw-state-db.js");
  const { replaceSessionEntryInDatabase } =
    await import("../../src/config/sessions/session-accessor.sqlite-entry-mutation.js");
  const { replaceSqliteTranscriptEventsInTransaction } =
    await import("../../src/config/sessions/session-accessor.sqlite-transcript-store.js");
  const { runWithSqliteWorkerStateContext } =
    await import("../../src/infra/sqlite-worker-state-context.js");
  const { startSqliteStatementTiming } =
    await import("../../src/infra/database-engine/observation.js");
  const { readSessionTranscriptMaintenance: read } =
    await import("../../src/config/sessions/session-transcript-maintenance-read.js");
  assert(!values.owner || replaced, "Baseline override did not load");
  const digest = (value: unknown) => hash("sha256", JSON.stringify(value), "hex");
  try {
    await runWithSqliteWorkerStateContext({ environment: env }, async () => {
      const options = { agentId: "main", env, path: path.join(root, "agent.sqlite") };
      const database = agent.openOpenClawAgentDatabase(options);
      const targets = Array.from({ length: sessions }, (_, i) => ({
        agentId: "main",
        storePath: database.path,
        env,
        sessionId: `synthetic-${i}`,
        sessionKey: `agent:main:synthetic-${i}`,
      }));
      agent.runOpenClawAgentWriteTransaction(() => {
        for (const [index, target] of targets.entries()) {
          replaceSessionEntryInDatabase(database, target.sessionKey, {
            sessionId: target.sessionId,
            updatedAt: 1,
            lifecycleRevision: `revision-${index}`,
            skillsSnapshot: { prompt: "synthetic ".padEnd(promptBytes, "x"), skills: [] },
          });
          replaceSqliteTranscriptEventsInTransaction(
            database,
            target,
            [
              {
                type: "session",
                id: target.sessionId,
                version: 3,
                timestamp: "2026-01-01T00:00:00.000Z",
                cwd: "/synthetic",
              },
              ...Array.from({ length: messageCount }, (_, seq) => ({
                type: "message",
                id: `event-${seq}`,
                parentId: seq ? `event-${seq - 1}` : null,
                timestamp: "2026-01-01T00:00:00.000Z",
                message: {
                  role: seq % 2 ? "assistant" : "user",
                  content: `Synthetic ${seq}`.padEnd(
                    yieldReport ? (seq % 5 === 1 ? 8192 : 64) : 1024,
                    "x",
                  ),
                },
              })),
            ],
            { rebuildProjectionSynchronously: true, scheduleProjectionReconcile: false },
          );
        }
      }, options);
      const storedDigest = () =>
        digest([
          database.db.prepare("SELECT * FROM session_nodes ORDER BY session_key").all(),
          database.db
            .prepare("SELECT * FROM session_entry_snapshots ORDER BY session_key, field")
            .all(),
          database.db.prepare("SELECT * FROM transcript_events ORDER BY session_id, seq").all(),
        ]);
      const beforeDigest = storedDigest();
      const reportReaders = yieldReport
        ? await Promise.all([
            import("../../src/config/sessions/session-accessor.sqlite-transcript-reports.kernel.js"),
            import("../../src/config/sessions/session-accessor.sqlite-scope.js"),
            import("../../src/infra/sqlite-transaction.js"),
          ])
        : undefined;
      const readers = targets.map((target) => {
        if (!reportReaders) {
          return () => read(database, target, { operation: "version" });
        }
        const [reports, scopes, transactions] = reportReaders;
        const resolved = scopes.resolveSqliteTranscriptScope(target);
        return () =>
          transactions.runSqliteReadSnapshotSync(database.db, () =>
            reports.prepareTranscriptReportSelection(database, resolved, {
              kind: "custom",
              customTypes: [],
            }),
          );
      });
      const firstCpu = process.threadCpuUsage();
      const firstMemory = process.memoryUsage();
      const firstStart = performance.now();
      const first = readers[0]!();
      const coldMs = performance.now() - firstStart;
      const coldCpu = process.threadCpuUsage(firstCpu);
      const coldMemory = process.memoryUsage();
      const expected = readers.map((reader, index) => {
        const result = index === 0 ? first : reader();
        assert.equal(result.appendParentId, `event-${messageCount - 1}`);
        if (yieldReport) {
          assert.deepEqual(result, {
            appendParentId: `event-${messageCount - 1}`,
            latest: undefined,
            suppressed: false,
          });
        } else {
          assert("version" in result);
          assert.equal(result.lifecycleRevision, `revision-${index}`);
          assert.equal(result.version?.rawSeq, 128);
        }
        return result;
      });
      const statements: Array<{ sql: string; durationMs: number }> = [];
      const observe = (value: unknown) => {
        if (
          isRecord(value) &&
          typeof value.sql === "string" &&
          typeof value.durationMs === "number"
        ) {
          statements.push({ sql: value.sql, durationMs: value.durationMs });
        }
      };
      const events = channel("openclaw.database.statement");
      events.subscribe(observe);
      const stop = startSqliteStatementTiming();
      let timing;
      try {
        assert.deepEqual(readers[0]!(), expected[0]);
      } finally {
        events.unsubscribe(observe);
        timing = stop();
      }
      let selectedRows: number | undefined;
      if (yieldReport) {
        const summary = timing.summarize();
        const rows = summary.statements.reduce(
          (count, statement) => count + (statement.rows ?? 0),
          0,
        );
        assert.equal(
          summary.statements.reduce((count, statement) => count + statement.count, 0),
          summary.count,
        );
        assert(rows > 0);
        selectedRows = rows;
      }
      globalThis.gc?.();
      await setImmediate();
      const gc: number[] = [];
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          gc.push(entry.duration);
        }
      });
      observer.observe({ entryTypes: ["gc"] });
      const inspector = new Session();
      if (values.allocations) {
        await startCollectedHeapSampling(inspector, 4096);
      }
      const hostLoad = loadavg();
      const cpu = process.threadCpuUsage();
      const started = performance.now();
      const durations: number[] = [];
      for (let i = 0; i < iterations; i++) {
        const index = i % sessions;
        const before = performance.now();
        const result = readers[index]!();
        durations.push(performance.now() - before);
        assert.deepEqual(result, expected[index]);
      }
      const elapsedMs = performance.now() - started;
      const used = process.threadCpuUsage(cpu);
      const allocatedBytes = values.allocations
        ? sumSampledHeapBytes((await inspector.post("HeapProfiler.stopSampling")).profile.head)
        : undefined;
      if (values.allocations) {
        inspector.disconnect();
      }
      await setImmediate();
      await setImmediate();
      observer.disconnect();
      assert.equal(storedDigest(), beforeDigest);
      const sorted = durations.toSorted((a, b) => a - b);
      console.log(
        JSON.stringify({
          iterations,
          sessions,
          promptBytes,
          ...(yieldReport
            ? {
                workload: values.workload,
                selectedRows,
                messageCount,
                cold: {
                  elapsedMs: coldMs,
                  cpuMs: (coldCpu.user + coldCpu.system) / 1000,
                  heapDeltaBytes: coldMemory.heapUsed - firstMemory.heapUsed,
                  rssBytes: coldMemory.rss,
                },
                rangeMs: [sorted[0], sorted.at(-1)],
              }
            : {}),
          sourceSha256: hash("sha256", await readFile(values.owner ?? ownerUrl), "hex"),
          elapsedMs,
          cpuMs: (used.user + used.system) / 1000,
          allocatedBytes,
          latencyMs: {
            p50: sorted[Math.floor(iterations * 0.5)],
            p95: sorted[Math.floor(iterations * 0.95)],
            p99: sorted[Math.floor(iterations * 0.99)],
            samples: iterations,
          },
          gcMs: gc.reduce((sum, ms) => sum + ms, 0),
          gcCount: gc.length,
          gcMaxMs: Math.max(0, ...gc),
          memory: process.memoryUsage(),
          hostLoad,
          storedRowsUnchanged: true,
          statements,
        }),
      );
    });
  } finally {
    await agent.closeOpenClawAgentDatabasesAsync(root);
    await closeOpenClawStateDatabaseAsync();
    await rm(root, { recursive: true, force: true });
  }
}
