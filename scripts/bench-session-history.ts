// Synthetic session-history owner benchmark. No operator state is read or changed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StatementSync } from "node:sqlite";
import { mock } from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { TranscriptEvent } from "../src/config/sessions/session-accessor.sqlite-contract.js";
import { runtimeNeedsTypeScriptLoader } from "../src/infra/runtime-worker-url.js";
import { parseStrictIntegerOption } from "./lib/strict-integer-option.ts";

const profiles = {
  small: { messages: 80, markers: false, reset: false },
  long: { messages: 10_000, markers: false, reset: false },
  sparse: { messages: 10_000, markers: false, reset: false },
  markers: { messages: 10_000, markers: true, reset: false },
  reset: { messages: 10_000, markers: true, reset: true },
  branch: { messages: 10_000, markers: true, reset: false },
  "sparse-branch": { messages: 10_000, markers: false, reset: false },
  trailing: { messages: 5_000, markers: false, reset: false },
} as const;
type Profile = keyof typeof profiles;
const operations = ["recent", "page", "gateway-tail"] as const;
type Operation = (typeof operations)[number];
const { values } = parseArgs({
  options: {
    profile: { type: "string" },
    samples: { type: "string", default: "30" },
    output: { type: "string" },
    worker: { type: "string" },
    operation: { type: "string" },
    analyze: { type: "boolean" },
    help: { type: "boolean" },
  },
});
const samples = parseStrictIntegerOption({
  fallback: 30,
  label: "--samples",
  min: 1,
  raw: values.samples,
});

function scopeFor(stateDir: string, profile: Profile) {
  const sessionId = `bench-${profile}`;
  return {
    agentId: "main",
    sessionId,
    sessionKey: `agent:main:${sessionId}`,
    storePath: path.join(stateDir, "agents/main/sessions/sessions.json"),
    env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
  };
}

function fixture(profile: Profile): TranscriptEvent[] {
  const spec = profiles[profile];
  const events: TranscriptEvent[] = [{ type: "session", version: 3, id: `bench-${profile}` }];
  let parentId: string | null = null;
  const append = (event: Record<string, unknown> & { id: string }) => {
    events.push({ ...event, parentId, timestamp: "2026-09-01T00:00:00.000Z" });
    parentId = event.id;
  };
  for (let index = 0; index < spec.messages; index += 1) {
    if (spec.reset && index === spec.messages - 1000) {
      append({
        type: "reset",
        id: "reset",
        reason: "new",
        firstKeptEntryId: `message-${index - 2}`,
      });
    }
    append({
      type: "message",
      id: `message-${index}`,
      message: {
        role: index % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: `Synthetic message ${index}: ${"x".repeat(1024)}` }],
      },
    });
    if (spec.markers) {
      append({
        type: "custom_message",
        id: `marker-${index}`,
        customType: "benchmark-notice",
        content: `Synthetic notice ${index}`,
        display: index % 2 === 0,
      });
    }
    if ((profile === "sparse" || profile === "sparse-branch") && index % 1000 === 0) {
      append({ type: "compaction", id: `compaction-${index}`, summary: "Synthetic compaction" });
    }
  }
  if (profile === "branch" || profile === "sparse-branch") {
    parentId = profile === "branch" ? "message-0" : `message-${spec.messages - 101}`;
    append({
      type: "custom_message",
      id: "branch-marker",
      customType: "benchmark-notice",
      content: "Synthetic branch notice",
      display: true,
    });
    for (let index = 0; index < 1000; index += 1) {
      append({
        type: "message",
        id: `branch-message-${index}`,
        message: {
          role: index % 2 === 0 ? "user" : "assistant",
          content: [{ type: "text", text: `Synthetic branch ${index}: ${"x".repeat(1024)}` }],
        },
      });
    }
  }
  if (profile === "trailing") {
    for (let index = 0; index < 5000; index += 1) {
      append({ type: "compaction", id: `trailing-${index}`, summary: "Synthetic compaction" });
    }
  }
  return events;
}

function percentile(numbers: number[], percent: number): number {
  const ordered = numbers.toSorted((a, b) => a - b);
  return Number(
    (ordered[Math.max(0, Math.ceil((percent / 100) * ordered.length) - 1)] ?? 0).toFixed(3),
  );
}

type Sample = { wallMs: number; cpuMs: number; heapDeltaBytes: number; rssBytes: number };
async function measure(read: () => Promise<unknown>): Promise<Sample> {
  const before = process.memoryUsage();
  const cpu = process.cpuUsage();
  const start = performance.now();
  await read();
  const wallMs = performance.now() - start;
  const usedCpu = process.cpuUsage(cpu);
  const after = process.memoryUsage();
  return {
    wallMs,
    cpuMs: (usedCpu.user + usedCpu.system) / 1000,
    heapDeltaBytes: after.heapUsed - before.heapUsed,
    rssBytes: after.rss,
  };
}

type QueryTrace = {
  sql: string;
  calls: number;
  rows: number;
  elapsedMs: number;
  bindings: unknown[];
};
async function trace(read: () => Promise<unknown>) {
  const queries = new Map<string, QueryTrace>();
  const originalParse = JSON.parse;
  const originalStringify = JSON.stringify;
  const originalGet = mock.method(StatementSync.prototype, "get");
  const originalAll = mock.method(StatementSync.prototype, "all");
  const originalIterate = mock.method(StatementSync.prototype, "iterate");
  let jsonParseCalls = 0;
  let jsonParseBytes = 0;
  let jsonStringifyCalls = 0;
  const query = (statement: StatementSync, bindings: unknown[]) => {
    const sql = statement.sourceSQL;
    let record = queries.get(sql);
    if (!record) {
      record = { sql, calls: 0, rows: 0, elapsedMs: 0, bindings };
      queries.set(sql, record);
    }
    record.calls += 1;
    return record;
  };
  Object.defineProperty(JSON, "parse", {
    configurable: true,
    writable: true,
    value(...args: unknown[]) {
      jsonParseCalls += 1;
      if (typeof args[0] === "string") {
        jsonParseBytes += Buffer.byteLength(args[0]);
      }
      return Reflect.apply(originalParse, JSON, args);
    },
  });
  Object.defineProperty(JSON, "stringify", {
    configurable: true,
    writable: true,
    value(...args: unknown[]) {
      jsonStringifyCalls += 1;
      return Reflect.apply(originalStringify, JSON, args);
    },
  });
  for (const [name, original] of [
    ["get", originalGet],
    ["all", originalAll],
  ] as const) {
    Object.defineProperty(StatementSync.prototype, name, {
      configurable: true,
      writable: true,
      value(this: StatementSync, ...args: unknown[]) {
        const record = query(this, args);
        const start = performance.now();
        const result: unknown = Reflect.apply(original.bind(this), undefined, args);
        record.elapsedMs += performance.now() - start;
        record.rows += Array.isArray(result) ? result.length : result === undefined ? 0 : 1;
        return result;
      },
    });
  }
  Object.defineProperty(StatementSync.prototype, "iterate", {
    configurable: true,
    writable: true,
    *value(this: StatementSync, ...args: unknown[]) {
      const record = query(this, args);
      const iterator = Reflect.apply(originalIterate.bind(this), undefined, args);
      try {
        while (true) {
          const start = performance.now();
          const next = iterator.next();
          record.elapsedMs += performance.now() - start;
          if (next.done) {
            break;
          }
          record.rows += 1;
          yield next.value;
        }
      } finally {
        iterator.return?.();
      }
    },
  });
  try {
    await read();
  } finally {
    JSON.parse = originalParse;
    JSON.stringify = originalStringify;
    originalGet.mock.restore();
    originalAll.mock.restore();
    originalIterate.mock.restore();
  }
  return { queries: [...queries.values()], jsonParseCalls, jsonParseBytes, jsonStringifyCalls };
}

async function closeBenchmarkState(stateDir: string): Promise<void> {
  const [
    { closeSessionTranscriptReconcileWorkerPool },
    { closeOpenClawAgentDatabasesAsync },
    { closeOpenClawStateDatabaseAsync },
  ] = await Promise.all([
    import("../src/config/sessions/session-transcript-reconcile-pool.js"),
    import("../src/state/openclaw-agent-db.js"),
    import("../src/state/openclaw-state-db.js"),
  ]);
  await closeSessionTranscriptReconcileWorkerPool();
  await closeOpenClawAgentDatabasesAsync(stateDir);
  await closeOpenClawStateDatabaseAsync();
}

async function worker(stateDir: string, profile: Profile, operation: Operation) {
  const scope = scopeFor(stateDir, profile);
  const { captureRuntimeConfigAsyncReader } = await import("../src/config/io.js");
  await captureRuntimeConfigAsyncReader()();
  const importStarted = performance.now();
  const [history, projection, historyQueries] = await Promise.all([
    import("../src/config/sessions/session-accessor.sqlite-history-events.js"),
    import("../src/config/sessions/session-accessor.sqlite-active-projection.js"),
    import("../src/config/sessions/session-accessor.sqlite-history-query.js"),
  ]);
  const gateway =
    operation === "gateway-tail"
      ? {
          tail: await import("../src/gateway/session-history-tail.js"),
          readers: await import("../src/gateway/session-transcript-readers.js"),
          profile: await import("../src/gateway/current-user-profile-display.js"),
        }
      : undefined;
  const { openOpenClawAgentDatabase } = await import("../src/state/openclaw-agent-db.js");
  const importMs = performance.now() - importStarted;
  const read = async () => {
    if (gateway) {
      const result = await gateway.tail.readIncrementalChatHistoryTail({
        readers: gateway.readers,
        resolveCurrentUserProfileDisplay: gateway.profile.resolveCurrentUserProfileDisplay,
        entry: undefined,
        readScope: scope,
        effectiveMaxChars: 8000,
        max: 20,
        maxBytes: 256 * 1024,
      });
      assert.ok(result.projected.length >= 20);
      return { returned: result.projected.length, total: result.readPage.totalMessages };
    }
    const result =
      operation === "recent"
        ? projection.withCurrentProjectionSnapshot(scope, (snapshot) =>
            historyQueries.readRecentSessionTranscriptHistoryEventsFromProjection(snapshot, {
              maxMessages: 20,
              maxLines: 20,
              maxBytes: 256 * 1024,
            }),
          )
        : history.readSessionTranscriptHistoryEventPage(scope, {
            maxMessages: 20,
            offset: 40,
            maxBytes: 256 * 1024,
          });
    assert.equal(result.events.length, 20);
    return { returned: result.events.length, total: result.totalMessages };
  };
  try {
    // Runtime config preparation and imports precede this first read; OS caches are not flushed.
    const firstRead = await measure(read);
    for (let index = 0; index < 5; index += 1) {
      await read();
    }
    const timings: Sample[] = [];
    for (let index = 0; index < samples; index += 1) {
      timings.push(await measure(read));
    }
    const warmElapsedMs = timings.reduce((total, sample) => total + sample.wallMs, 0);
    const warmCpuMs = timings.reduce((total, sample) => total + sample.cpuMs, 0);
    const traced = await trace(read);
    const database = openOpenClawAgentDatabase({ agentId: "main", env: scope.env });
    const queries = traced.queries.map(({ bindings, ...record }) => {
      const explain = database.db.prepare(`EXPLAIN QUERY PLAN ${record.sql}`);
      return { ...record, plan: Reflect.apply(explain.all.bind(explain), undefined, bindings) };
    });
    const timingPercentile = (metric: keyof Sample, percent: number) =>
      percentile(
        timings.map((sample) => sample[metric]),
        percent,
      );
    process.stdout.write(
      JSON.stringify({
        profile,
        operation,
        importMs,
        firstRead,
        warm: {
          samples,
          elapsedMs: warmElapsedMs,
          cpuMs: warmCpuMs,
          readsPerSecond: samples / (warmElapsedMs / 1000),
          p50Ms: timingPercentile("wallMs", 50),
          p95Ms: timingPercentile("wallMs", 95),
          cpuP50Ms: timingPercentile("cpuMs", 50),
          cpuP95Ms: timingPercentile("cpuMs", 95),
          heapDeltaP50Bytes: timingPercentile("heapDeltaBytes", 50),
          maxRssBytes: Math.max(...timings.map((sample) => sample.rssBytes)),
        },
        result: await read(),
        trace: { ...traced, queries },
      }),
    );
  } finally {
    await closeBenchmarkState(stateDir);
  }
}

async function main() {
  if (values.help) {
    process.stdout.write(
      "Usage: node --import tsx scripts/bench-session-history.ts [--profile small,long,sparse,markers,reset,branch,sparse-branch,trailing] [--operation recent|page|gateway-tail] [--samples 30] [--analyze] [--output report.json]\nReports a fresh-process first read after runtime config preparation and imports, warm measured elapsed/CPU totals and reads per second, warm p50/p95, RSS, heap deltas, and separate SQL/JSON tracing. Fixtures are synthetic and automatically removed; OS caches are not flushed.\n",
    );
    return;
  }
  const selected = values.profile
    ? values.profile.split(",")
    : Object.keys(profiles).filter((profile) => profile !== "trailing");
  for (const name of selected) {
    assert.ok(Object.hasOwn(profiles, name), `Unknown profile ${name}`);
  }
  const selectedOperations = values.operation ? [values.operation as Operation] : operations;
  for (const operation of selectedOperations) {
    assert.ok(operations.includes(operation), `Unknown operation ${operation}`);
  }
  if (values.worker) {
    assert.ok(values.profile && Object.hasOwn(profiles, values.profile));
    assert.ok(operations.includes(values.operation as Operation));
    await worker(values.worker, values.profile as Profile, values.operation as Operation);
    return;
  }
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-history-benchmark-"));
  const configPath = path.join(stateDir, "openclaw.json");
  fs.writeFileSync(configPath, "{}\n");
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  const { replaceTranscriptEvents } =
    await import("../src/config/sessions/session-accessor.sqlite-transcript-write.test-support.js");
  const { waitForSessionTranscriptIndexReconcilesInStateDir } =
    await import("../src/config/sessions/session-transcript-reconcile.js");
  const { openOpenClawAgentDatabase } = await import("../src/state/openclaw-agent-db.js");
  // Each measurement still starts a fresh process, but its source transforms can
  // be reused. Keep tsx away from the shared host cache and retire this cache
  // with the synthetic state; the tooling preload disables shared caching.
  const workerEnv: NodeJS.ProcessEnv = {
    ...process.env,
    TMPDIR: stateDir,
    TMP: stateDir,
    TEMP: stateDir,
  };
  delete workerEnv.TSX_DISABLE_CACHE;
  const workerEntry = fileURLToPath(import.meta.url);
  const workerArgs = runtimeNeedsTypeScriptLoader(workerEntry) ? ["--import", "tsx"] : [];
  const results: unknown[] = [];
  try {
    for (const name of selected) {
      const profile = name as Profile;
      await replaceTranscriptEvents(scopeFor(stateDir, profile), fixture(profile));
      // Projection readiness precedes lease release; a synchronous child would block that cleanup.
      await waitForSessionTranscriptIndexReconcilesInStateDir(stateDir);
      if (values.analyze) {
        openOpenClawAgentDatabase({
          agentId: "main",
          env: scopeFor(stateDir, profile).env,
        }).db.exec("ANALYZE");
      }
      await closeBenchmarkState(stateDir);
      for (const operation of selectedOperations) {
        const child = spawnSync(
          process.execPath,
          [
            ...workerArgs,
            workerEntry,
            "--worker",
            stateDir,
            "--profile",
            profile,
            "--operation",
            operation,
            "--samples",
            String(samples),
          ],
          { env: workerEnv, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
        );
        if (child.status !== 0) {
          throw new Error(child.stderr || child.stdout || String(child.error));
        }
        const result: unknown = JSON.parse(child.stdout);
        results.push(result);
        console.error(`${profile}/${operation} measured`);
      }
    }
    const report = {
      schemaVersion: 1,
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      cpus: os.cpus()[0]?.model,
      methodology:
        "Fresh-process first read excludes runtime config preparation and module import and includes database open; this is not whole-process startup time. OS caches are not flushed. Source workers may reuse an invocation-private TypeScript transform cache. Warm elapsed and CPU totals sum only measured reads; reads per second uses measured elapsed time. Warm samples exclude setup and tracing. Heap deltas are uncollected observations, not allocation totals. Trace counts rows delivered to JS, not rows scanned inside SQLite.",
      profiles,
      analyzed: values.analyze ?? false,
      results,
    };
    const output = `${JSON.stringify(report, null, 2)}\n`;
    if (values.output) {
      fs.writeFileSync(path.resolve(values.output), output);
    }
    process.stdout.write(output);
  } finally {
    await closeBenchmarkState(stateDir);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}

const { withConsoleLogsRoutedToStderrForJson } = await import("../src/cli/json-output-mode.js");
await withConsoleLogsRoutedToStderrForJson([], main, {
  machineOutput: true,
  retainRoutingUntilProcessExit: true,
});
