import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createCipheriv, createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { getHeapStatistics } from "node:v8";
import { isMainThread, Worker } from "node:worker_threads";
import type { UsageCostSqliteCheckpoint } from "../../src/infra/session-cost-usage-rollup-codec.js";
import type { UsageCostWorkerHostEffects } from "../../src/infra/session-cost-usage-worker.types.js";
import { readThreadDiskReadBytes } from "../../src/infra/thread-disk-io.js";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";
import { evictLinuxFilePageCache } from "../lib/linux-page-cache.ts";

const { values } = parseArgs({
  options: {
    root: { type: "string" },
    prepare: { type: "boolean" },
    sessions: { type: "string", default: "5000" },
    events: { type: "string", default: "280" },
    "body-kib": { type: "string", default: "32" },
    "large-sessions": { type: "string", default: "0" },
    "large-events": { type: "string", default: "20000" },
    cold: { type: "boolean", default: false },
    samples: { type: "string", default: "5" },
    mode: { type: "string", default: "timing" },
    label: { type: "string", default: "candidate" },
    revision: { type: "string" },
    selected: { type: "string", default: "5000" },
    scenario: { type: "string", default: "stats" },
    "seed-summary": { type: "boolean" },
  },
});
assert(values.root, "--root must name a synthetic fixture directory");
assert(["timing", "allocation", "profile", "sql"].includes(values.mode));
assert(["stats", "unchanged", "dirty", "append", "summary", "absent"].includes(values.scenario));
const absent = values.scenario === "absent";
if (absent && !values.prepare && isMainThread) {
  const sampleCount = Number(values.samples);
  assert(Number.isSafeInteger(sampleCount) && sampleCount > 0);
  if (sampleCount === 1) {
    const worker = new Worker(new URL(import.meta.url), { argv: process.argv.slice(2) });
    const [code] = await once(worker, "exit");
    assert.equal(code, 0);
    process.exit(0);
  }
  const childArgv: string[] = [];
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i]!;
    if (arg === "--samples") {
      i++;
      continue;
    }
    if (arg.startsWith("--samples=")) {
      continue;
    }
    childArgv.push(arg);
  }
  childArgv.push("--samples", "1");
  let combined: Record<string, unknown> | undefined;
  const collected: unknown[] = [];
  const childArgvNoLabel: string[] = [];
  for (let i = 0; i < childArgv.length; i++) {
    const arg = childArgv[i]!;
    if (arg === "--label") {
      i++;
      continue;
    }
    if (arg.startsWith("--label=")) {
      continue;
    }
    childArgvNoLabel.push(arg);
  }
  for (let sample = 0; sample < sampleCount; sample++) {
    const worker = new Worker(new URL(import.meta.url), {
      argv: [...childArgvNoLabel, "--label", `${values.label}-s${sample}`],
      stdout: true,
    });
    let out = "";
    worker.stdout.setEncoding("utf8");
    worker.stdout.on("data", (chunk: string) => {
      out += chunk;
    });
    const [code] = await once(worker, "exit");
    assert.equal(code, 0);
    const lines = out.trim().split("\n").filter(Boolean);
    const report = JSON.parse(lines.at(-1)!) as Record<string, unknown> & {
      samples: Array<Record<string, unknown>>;
    };
    if (!combined) {
      combined = report;
    }
    const entry = report.samples[0]!;
    collected.push({ ...entry, sample });
  }
  console.log(JSON.stringify({ ...combined, samples: collected }));
  process.exit(0);
}
assert(!values.cold || process.platform === "linux", "--cold requires Linux posix_fadvise");
const positive = (value: string) => {
  const number = Number(value);
  assert(Number.isSafeInteger(number) && number > 0);
  return number;
};
const sessions = positive(values.sessions);
const events = positive(values.events);
const largeSessions = Number(values["large-sessions"]);
const largeEvents = positive(values["large-events"]);
assert(Number.isSafeInteger(largeSessions) && largeSessions >= 0 && largeSessions <= sessions);
assert(!largeSessions || largeEvents >= events);
const bodyBytes = positive(values["body-kib"]) * 1024;
const root = path.resolve(values.root);
const manifestPath = path.join(root, "usage-refresh-stats-fixture.json");
const ownerPath =
  values.scenario === "summary"
    ? "src/infra/session-cost-usage-worker-overview.ts"
    : values.scenario === "stats"
      ? "src/config/sessions/session-accessor.sqlite-transcript-stats.ts"
      : "src/infra/session-cost-usage-refresh-inputs.worker.ts";
const ownerUrl = pathToFileURL(path.resolve(ownerPath)).href;
const source = values.revision
  ? (() => {
      const result = spawnSync("git", ["show", `${values.revision}:${ownerPath}`], {
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    })()
  : readFileSync(ownerPath, "utf8");
const pinnedSources = new Map([[ownerUrl, source]]);
if (values.revision && (values.scenario === "summary" || absent)) {
  for (const file of [
    "src/infra/session-cost-usage-worker.ts",
    "src/infra/session-cost-usage-worker-refresh.ts",
    "src/infra/session-cost-usage-refresh-inputs.worker.ts",
    "src/infra/session-cost-usage-collection.ts",
    "src/infra/session-cost-usage-rollup-codec.ts",
    "src/infra/session-cost-usage-worker-prune.ts",
  ]) {
    const result: SpawnSyncReturns<string> = spawnSync(
      "git",
      ["show", `${values.revision}:${file}`],
      {
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
      },
    );
    assert.equal(result.status, 0, result.stderr);
    pinnedSources.set(pathToFileURL(path.resolve(file)).href, result.stdout);
  }
}
if (values.revision) {
  registerHooks({
    load(url, context, nextLoad) {
      const pinned = pinnedSources.get(url);
      return pinned === undefined
        ? nextLoad(url, context)
        : { source: pinned, format: "module-typescript", shortCircuit: true };
    },
  });
}
const sourceSha256 = createHash("sha256").update(source).digest("hex");
process.env.OPENCLAW_STATE_DIR = root;
process.env.OPENCLAW_HOME = path.join(root, "home");
process.env.OPENCLAW_CONFIG_PATH = path.join(root, "openclaw.json");
const { openOpenClawAgentDatabase, closeOpenClawAgentDatabasesAsync } =
  await import("../../src/state/openclaw-agent-db.js");
const { openNodeSqliteDatabase } = await import("../../src/infra/node-sqlite.js");
const { admitSqliteSchema } = await import("../../src/infra/sqlite-schema-facts.js");
const { prepareTranscriptPayload } =
  await import("../../src/config/sessions/transcript-payload.js");
const { readTranscriptStatsBatchFromDatabase } =
  await import("../../src/config/sessions/session-accessor.sqlite-transcript-stats.js");
const { createUsageCostCollectionAccess } =
  await import("../../src/infra/session-cost-usage-refresh-inputs.worker.js");
const { executeUsageCostWorker } = await import("../../src/infra/session-cost-usage-worker.js");
const { writeSessionCostUsageRollupsInDatabase } =
  await import("../../src/infra/session-cost-usage-cache.kernel.js");
const { formatSqliteSessionFileMarker } =
  await import("../../src/config/sessions/legacy-sqlite-marker.js");
const { OpenClawAgentDatabaseReadOnlyScope } =
  await import("../../src/state/openclaw-agent-db-readonly-scope.js");
const { withOpenClawAgentDatabaseReadOnly } =
  await import("../../src/state/openclaw-agent-db-readonly.js");
const { ensureSessionUsageTables } =
  await import("../../src/state/openclaw-agent-session-usage-schema.js");

const sessionId = (index: number) => `synthetic-usage-${String(index).padStart(5, "0")}`;
type TranscriptShape = { events: number; maxSeq: number; bytes: number; lastBytes: number };
if (values.prepare) {
  assert(!existsSync(root), "Refusing to replace an existing fixture directory");
  mkdirSync(root, { recursive: true });
  const opened = openOpenClawAgentDatabase({ agentId: "main", env: process.env });
  const db = opened.db;
  const now = 1_793_528_460_000;
  const node = db.prepare(
    "INSERT INTO session_nodes(session_key,current_session_id,entry_json,entry_valid,updated_at) VALUES(?,?,?,1,?)",
  );
  const window = db.prepare(
    "INSERT INTO session_windows(session_id,session_key,created_at,updated_at,transcript_updated_at,transcript_observed_at) VALUES(?,?,?,?,?,?)",
  );
  const rewrite = db.prepare(
    "INSERT INTO transcript_rewrite_watermarks(session_id,generation,updated_at) VALUES(?,?,?)",
  );
  db.exec("BEGIN IMMEDIATE");
  for (let index = 0; index < sessions; index++) {
    const id = sessionId(index);
    const key = `agent:main:${id}`;
    node.run(key, id, JSON.stringify({ sessionId: id, updatedAt: now }), now);
    window.run(id, key, now, now, now, now);
    rewrite.run(id, id, now - 1);
  }
  db.exec("COMMIT");
  const insert = db.prepare(`INSERT INTO transcript_events(
    session_id,seq,event_json,created_at,event_zstd,event_utf8_bytes,navigation_json,
    navigation_type,navigation_custom_type,navigation_display,message_role,
    navigation_last_type,navigation_last_custom_type,navigation_valid
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const identity = db.prepare(`INSERT INTO transcript_event_identities
    (session_id,event_id,seq,event_type,parent_id,created_at) VALUES(?,?,?,'message',?,?)`);
  const active = db.prepare(`INSERT INTO session_transcript_active_events
    (session_id,active_position,event_seq,message_position,context_eligible) VALUES(?,?,?,?,1)`);
  const projection = db.prepare(`INSERT INTO session_transcript_index_state
    (session_id,indexed_seq,leaf_event_id,needs_rebuild,active_event_count,active_message_count,updated_at)
    VALUES(?,?,?,0,?,?,?)`);
  const cipher = createCipheriv(
    "aes-256-ctr",
    createHash("sha256").update("synthetic-usage-refresh-stats-v1").digest(),
    Buffer.alloc(16),
  );
  let totalUtf8Bytes = 0;
  let compressedRows = 0;
  let insertedRows = sessions;
  const sequence = (index: number) => (absent ? index * 200 : index);
  const shapes: TranscriptShape[] = Array.from({ length: sessions }, (_, index) => ({
    events: (index < largeSessions ? largeEvents : events) + 1,
    maxSeq: sequence(index < largeSessions ? largeEvents : events),
    bytes: 0,
    lastBytes: 0,
  }));
  db.exec("BEGIN IMMEDIATE");
  for (let index = 0; index < sessions; index++) {
    const id = sessionId(index);
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id,
      timestamp: new Date(now).toISOString(),
    });
    const bytes = Buffer.byteLength(header);
    insert.run(id, 0, header, now, null, bytes, null, "session", null, 0, null, "session", null, 1);
    shapes[index]!.bytes = bytes;
    totalUtf8Bytes += bytes;
  }
  db.exec("COMMIT");
  const started = performance.now();
  for (let seq = 1; seq <= Math.max(events, largeSessions ? largeEvents : 0); seq++) {
    const text = cipher
      .update(Buffer.alloc(Math.ceil((bodyBytes * 3) / 4)))
      .toString("base64")
      .slice(0, bodyBytes);
    const tool = absent && seq % 8 === 1;
    const event = {
      type: "message",
      id: `event-${seq}`,
      parentId: seq > 1 ? `event-${seq - 1}` : null,
      timestamp: new Date(now).toISOString(),
      message: {
        role: tool ? "toolResult" : seq % 2 ? "user" : "assistant",
        content: [{ type: "text", text: absent ? text.slice(0, bodyBytes / 2).repeat(2) : text }],
        ...(seq % 2 ? {} : { usage: { input: 100, output: 25, cost: { total: 0.001 } } }),
      },
    };
    const json = JSON.stringify(event);
    const payload = prepareTranscriptPayload(db, json, event);
    assert(payload.event_zstd, "Random base64 should still produce a compressed UTF-8 payload");
    const utf8Bytes = Buffer.byteLength(json);
    const participating = seq <= events ? sessions : largeSessions;
    insertedRows += participating;
    totalUtf8Bytes += utf8Bytes * participating;
    for (let offset = 0; offset < participating; offset += 250) {
      db.exec("BEGIN IMMEDIATE");
      for (let index = offset; index < Math.min(participating, offset + 250); index++) {
        shapes[index]!.bytes += utf8Bytes;
        shapes[index]!.lastBytes = utf8Bytes;
        const compressed = index % 2 === 1;
        insert.run(
          sessionId(index),
          sequence(seq),
          compressed ? null : json,
          now,
          compressed ? payload.event_zstd : null,
          utf8Bytes,
          payload.navigation_json,
          payload.navigation_type,
          payload.navigation_custom_type,
          payload.navigation_display,
          payload.message_role,
          payload.navigation_last_type,
          payload.navigation_last_custom_type,
          payload.navigation_valid,
        );
        compressedRows += Number(compressed);
        identity.run(sessionId(index), event.id, sequence(seq), event.parentId, now);
        active.run(sessionId(index), seq - 1, sequence(seq), seq - 1);
      }
      db.exec("COMMIT");
    }
    if (seq % (seq <= events ? 20 : 2000) === 0) {
      console.error(
        JSON.stringify({ preparedEvents: insertedRows, elapsedMs: performance.now() - started }),
      );
    }
  }
  cipher.final();
  db.exec("BEGIN IMMEDIATE");
  for (const [index, shape] of shapes.entries()) {
    projection.run(
      sessionId(index),
      shape.maxSeq,
      `event-${shape.events - 1}`,
      shape.events - 1,
      shape.events - 1,
      now,
    );
  }
  db.exec("COMMIT");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const manifest = {
    format: "openclaw-usage-refresh-stats-v1",
    databasePath: opened.path,
    sessions,
    eventsPerSession: events,
    bodyBytes,
    now,
    totalUtf8Bytes,
    compressedRows,
    shapes,
    databaseBytes: statSync(opened.path).size,
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
  await closeOpenClawAgentDatabasesAsync();
  console.log(
    JSON.stringify({ prepared: { ...manifest, shapes: undefined, largeSessions, largeEvents } }),
  );
} else {
  const fixture: {
    format: string;
    databasePath: string;
    sessions: number;
    eventsPerSession: number;
    databaseBytes: number;
    now: number;
    totalUtf8Bytes: number;
    shapes: TranscriptShape[];
  } = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(fixture.format, "openclaw-usage-refresh-stats-v1");
  if (values["seed-summary"]) {
    const { createUsageRollupScan } =
      await import("../../src/infra/session-cost-usage-rollup-scan.js");
    const { parseUsageCostTranscriptRecord } =
      await import("../../src/infra/session-cost-usage-pricing.js");
    const { partitionUsageCostRollup, USAGE_COST_PARTITION_SCOPE, usageCostPartitionKey } =
      await import("../../src/infra/session-cost-usage-partitions.js");
    const { USAGE_COST_ROLLUP_SCOPE } =
      await import("../../src/infra/session-cost-usage-rollup-codec.js");
    const { USAGE_COST_QUARTER_SCOPE } =
      await import("../../src/infra/session-cost-usage-quarters.js");
    const opened = openOpenClawAgentDatabase({ agentId: "main", env: process.env });
    const insert = opened.db
      .prepare(`INSERT INTO cache_entries(scope,key,value_json,blob,updated_at)
      VALUES(?,?,?,?,?) ON CONFLICT(scope,key) DO UPDATE SET
      value_json=excluded.value_json,blob=excluded.blob,updated_at=excluded.updated_at`);
    const entries = new Map<
      number,
      ReturnType<ReturnType<typeof createUsageRollupScan>["finish"]>
    >();
    for (const shape of fixture.shapes) {
      if (entries.has(shape.maxSeq)) {
        continue;
      }
      const scan = createUsageRollupScan({
        appendOnly: false,
        pricingFingerprint: "synthetic",
        resolveCosts: async (pairs) => pairs.map(() => undefined),
      });
      const usageRecords = Array.from({ length: shape.maxSeq }, (_, index) => {
        const seq = index + 1;
        return parseUsageCostTranscriptRecord({
          type: "message",
          timestamp: new Date(fixture.now).toISOString(),
          message: {
            role: seq % 2 ? "user" : "assistant",
            content: [],
            ...(seq % 2 ? {} : { usage: { input: 100, output: 25, cost: { total: 0.001 } } }),
          },
        });
      }).filter((event) => event !== null);
      await scan.addEntries(usageRecords);
      entries.set(
        shape.maxSeq,
        scan.finish({
          kind: "sqlite",
          generation: null,
          maxSeq: shape.maxSeq,
          eventCount: shape.events,
          size: shape.bytes + shape.events - 1,
          mtimeMs: fixture.now,
          anchorHash: "synthetic-summary-no-replay",
        }),
      );
    }
    opened.db.exec("BEGIN IMMEDIATE");
    for (const [index, shape] of fixture.shapes.entries()) {
      const key = formatSqliteSessionFileMarker({
        agentId: "main",
        storePath: fixture.databasePath,
        sessionId: sessionId(index),
      });
      const entry = entries.get(shape.maxSeq)!;
      const encoded = partitionUsageCostRollup({
        ...entry,
        checkpoint: {
          ...entry.checkpoint,
          kind: "sqlite",
          generation: sessionId(index),
          rewriteUpdatedAtMs: fixture.now - 1,
          maxSeq: shape.maxSeq,
          eventCount: shape.events,
          size: shape.bytes + shape.events - 1,
          mtimeMs: fixture.now,
        },
      });
      insert.run(USAGE_COST_ROLLUP_SCOPE, key, encoded.valueJson, encoded.blob, fixture.now);
      for (const partition of encoded.partitions) {
        const monthKey = usageCostPartitionKey(key, partition.date);
        insert.run(
          USAGE_COST_PARTITION_SCOPE,
          monthKey,
          partition.valueJson,
          partition.blob,
          fixture.now,
        );
        insert.run(
          USAGE_COST_QUARTER_SCOPE,
          monthKey,
          partition.quarters!.valueJson,
          partition.quarters!.blob,
          fixture.now,
        );
      }
    }
    opened.db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
    await closeOpenClawAgentDatabasesAsync();
    console.log(JSON.stringify({ seededSummaries: fixture.sessions }));
    process.exit(0);
  }
  const selected =
    values.scenario === "summary"
      ? fixture.sessions
      : Math.min(positive(values.selected), fixture.sessions);
  const ids = Array.from({ length: selected }, (_, index) => sessionId(index));
  const samples = positive(values.samples);
  const summaries = [];
  for (let sample = 0; sample < samples; sample++) {
    if (values.cold) {
      assert(path.resolve(fixture.databasePath).startsWith(`${root}${path.sep}`));
      evictLinuxFilePageCache(fixture.databasePath);
    }
    using db = openNodeSqliteDatabase(fixture.databasePath, { readOnly: !absent });
    db.exec("PRAGMA cache_size=-2048; PRAGMA mmap_size=0");
    admitSqliteSchema(db);
    if (absent) {
      ensureSessionUsageTables(db);
      assert.equal(db.prepare("SELECT 1 FROM session_usage_sources LIMIT 1").get(), undefined);
      db.exec("BEGIN IMMEDIATE");
    }
    const database = { agentId: "main", path: fixture.databasePath };
    const scope = new OpenClawAgentDatabaseReadOnlyScope();
    if (values.scenario !== "stats") {
      scope.run(database, () => {
        const opened = withOpenClawAgentDatabaseReadOnly(
          (handle) => handle.db.exec("PRAGMA cache_size=-2048; PRAGMA mmap_size=0"),
          { ...database, env: process.env },
        );
        assert(opened.found);
      });
    }
    const statements: string[] = [];
    let aggregateQueries = 0;
    let headerQueries = 0;
    let payloadQueries = 0;
    // oxlint-disable-next-line typescript/unbound-method -- Proxy preserves the native database receiver.
    const originalPrepare = DatabaseSync.prototype.prepare;
    if (values.mode === "sql" || absent) {
      DatabaseSync.prototype.prepare = new Proxy(originalPrepare, {
        apply(prepare, receiver, args) {
          const statement: StatementSync = Reflect.apply(prepare, receiver, args);
          if (absent) {
            const sql = statement.sourceSQL;
            if (!sql.includes('"transcript_events"')) {
              return statement;
            }
            if (sql.includes('as "event_bytes"') || sql.includes('as "maxSeq"')) {
              const aggregate = sql.includes('as "event_bytes"');
              statement.get = new Proxy(statement.get.bind(statement), {
                apply(execute, target, bindings) {
                  if (aggregate) {
                    aggregateQueries++;
                  } else {
                    headerQueries++;
                  }
                  return Reflect.apply(execute, target, bindings);
                },
              });
            } else if (sql.includes('as "text_bytes"')) {
              statement.iterate = new Proxy(statement.iterate.bind(statement), {
                apply(iterate, target, bindings) {
                  payloadQueries++;
                  return Reflect.apply(iterate, target, bindings);
                },
              });
            }
            return statement;
          }
          const capture = <T extends StatementSync["all"] | StatementSync["get"]>(read: T) =>
            new Proxy(read, {
              apply(execute, target, bindings) {
                const rows = Reflect.apply(execute, target, bindings);
                if (
                  /\b(?:transcript_events|session_windows|cache_entries|transcript_rewrite_watermarks)\b/.test(
                    statement.sourceSQL,
                  ) &&
                  !/sqlite_schema|sqlite_master/.test(statement.sourceSQL)
                ) {
                  statements.push(statement.expandedSQL);
                }
                return rows;
              },
            });
          statement.all = capture(statement.all.bind(statement));
          statement.get = capture(statement.get.bind(statement));
          statement.iterate = new Proxy(statement.iterate.bind(statement), {
            apply(iterate, statementReceiver, bindings) {
              const rows = Reflect.apply(iterate, statementReceiver, bindings);
              statements.push(statement.expandedSQL);
              return rows;
            },
          });
          return statement;
        },
      });
    }
    const { shapes } = fixture;
    assert.equal(shapes.length, fixture.sessions, "Use a freshly prepared fixture");
    const checkpoints = new Map(
      (absent ? [] : ids).map((id, index) => {
        const shape = shapes[index]!;
        const append = Number(values.scenario === "append");
        const checkpoint: UsageCostSqliteCheckpoint = {
          kind: "sqlite",
          generation: id,
          rewriteUpdatedAtMs: fixture.now - 1,
          maxSeq: shape.maxSeq - append,
          eventCount: shape.events - append,
          size: shape.bytes + shape.events - 1 - append * (shape.lastBytes + 1),
          mtimeMs:
            fixture.now - Number(values.scenario === "dirty" || values.scenario === "append"),
          anchorHash: "synthetic",
        };
        return [id, checkpoint];
      }),
    );
    const collection = createUsageCostCollectionAccess({
      input: {
        kind: "usage-cost",
        databases: [database],
        location: {
          agentId: "main",
          databasePath: fixture.databasePath,
          storePath: fixture.databasePath,
          env: process.env,
        },
        stores: [{ agentId: "main", storePath: fixture.databasePath, database }],
        archiveStorePaths: [fixture.databasePath],
        operation: { kind: "refresh", pricingFingerprint: "synthetic" },
      },
      target: () => database,
      readStore: async (_agentId, _storePath, read) => scope.run(database, read),
      yieldRead: async () => {},
      ...(values.revision && {
        readCheckpoint: async (marker: { sessionId: string }) => checkpoints.get(marker.sessionId),
      }),
      readCheckpoints: async (batch) => batch.map((marker) => checkpoints.get(marker.sessionId)),
    });
    const markers = ids.map((id) => ({
      agentId: "main",
      sessionId: id,
      storePath: fixture.databasePath,
    }));
    const sessionFiles = absent ? markers.map(formatSqliteSessionFileMarker) : undefined;
    let peakHeapBytes = 0;
    const measureHeap = () => {
      peakHeapBytes = Math.max(peakHeapBytes, getHeapStatistics().used_heap_size);
    };
    global.gc?.();
    const inspector = new Session();
    if (values.mode === "allocation") {
      await startCollectedHeapSampling(inspector, 4096);
    } else if (values.mode === "profile") {
      inspector.connect();
      await inspector.post("Profiler.enable");
      await inspector.post("Profiler.start");
    }
    measureHeap();
    const cpu = process.threadCpuUsage();
    const readBefore = readThreadDiskReadBytes();
    const started = performance.now();
    const result =
      values.scenario === "summary" || absent
        ? await executeUsageCostWorker(
            {
              kind: "usage-cost",
              databases: [database],
              stores: [{ agentId: "main", storePath: fixture.databasePath, database }],
              archiveStorePaths: [fixture.databasePath],
              location: {
                agentId: "main",
                databasePath: fixture.databasePath,
                storePath: fixture.databasePath,
                env: process.env,
              },
              operation: absent
                ? { kind: "refresh", pricingFingerprint: "synthetic", sessionFiles }
                : {
                    kind: "summary",
                    pricingFingerprint: "synthetic",
                    startMs: Date.UTC(2026, 10, 1),
                    endMs: Date.UTC(2026, 11, 1) - 1,
                    dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
                  },
            },
            {
              consumeInput() {},
              notify() {},
              async request(value) {
                assert(absent, "Aligned summary must not replay transcript or write");
                assert(value && typeof value === "object" && "kind" in value && "input" in value);
                if (value.kind === "refresh-session") {
                  return { input: undefined, consumed() {} };
                }
                assert(Array.isArray(value.input));
                if (value.kind === "pricing") {
                  return { input: value.input.map(() => undefined), consumed() {} };
                }
                assert.equal(value.kind, "write");
                const batch: UsageCostWorkerHostEffects["write"]["input"] = value.input;
                const written = writeSessionCostUsageRollupsInDatabase(
                  db,
                  batch.map((row) => ({
                    rollupId: row.key,
                    valueJson: row.value,
                    blob: row.blob,
                    updatedAt: row.updatedAt,
                    partitions: row.partitions,
                    removedDates: row.removedDates,
                    replacePartitions: row.replacePartitions,
                    usage: row.usage,
                    recount: row.recount,
                  })),
                );
                measureHeap();
                return { input: written, consumed() {} };
              },
            },
            {
              signal: new AbortController().signal,
              runNativeSection: async (run) => run(),
              throwIfCancelled() {},
            },
            async (target, read) => {
              const rows = scope.run(target, read);
              if (absent) {
                measureHeap();
              }
              return rows;
            },
          )
        : values.scenario === "stats"
          ? readTranscriptStatsBatchFromDatabase({ db }, ids, { includeGeneration: true })
          : await collection.access.readSqliteStats(markers);
    const elapsedMs = performance.now() - started;
    const used = process.threadCpuUsage(cpu);
    const readAfter = readThreadDiskReadBytes();
    measureHeap();
    let allocatedBytes: number | undefined;
    let cpuProfilePath: string | undefined;
    if (values.mode === "allocation") {
      const { profile } = await inspector.post("HeapProfiler.stopSampling");
      allocatedBytes = sumSampledHeapBytes(profile.head);
      inspector.disconnect();
    } else if (values.mode === "profile") {
      const { profile } = await inspector.post("Profiler.stop");
      cpuProfilePath = path.join(root, `${values.label}-${sample}.cpuprofile`);
      writeFileSync(cpuProfilePath, JSON.stringify(profile));
      inspector.disconnect();
    }
    if (!Array.isArray(result) && result.kind === "refresh") {
      assert(result.changed && !result.remainingFiles);
      assert(headerQueries > 0 && payloadQueries > 0);
      const stored = db
        .prepare(`SELECT session_id,
        json_extract(rollup_facts, '$.checkpoint.maxSeq') AS maxSeq,
        json_extract(rollup_facts, '$.checkpoint.eventCount') AS eventCount,
        json_extract(rollup_facts, '$.checkpoint.size') AS bytes,
        (SELECT sum(total_tokens) FROM session_usage_quarters q WHERE q.source_id = s.source_id) AS tokens
        FROM session_usage_sources s ORDER BY session_id`)
        .all();
      assert.equal(stored.length, selected);
      for (const [index, row] of stored.entries()) {
        const shape = shapes[index]!;
        assert.equal(row.session_id, ids[index]);
        assert.equal(row.maxSeq, shape.maxSeq);
        assert.equal(row.eventCount, shape.events);
        assert.equal(row.bytes, shape.bytes + shape.events - 1);
        assert.equal(row.tokens ?? 0, Math.floor((shape.events - 1) / 2) * 125);
      }
      db.exec("ROLLBACK");
    } else if (!Array.isArray(result)) {
      assert.equal(result.kind, "summary");
      assert(result.kind === "summary");
      const messages = fixture.shapes.reduce((sum, shape) => sum + Math.floor(shape.maxSeq / 2), 0);
      assert.equal(result.summary.totals.totalTokens, messages * 125);
      assert(Math.abs(result.summary.totals.totalCost - messages * 0.001) < 1e-7);
      assert.equal(result.summary.cacheStatus?.status, "fresh");
      assert.equal(result.staleSessionFiles.length, 0);
    } else {
      assert.equal(result.length, selected);
      assert(result.every((row, index) => row?.maxSeq === shapes[index]!.maxSeq));
      for (const [index, row] of result.entries()) {
        const shape = shapes[index]!;
        const append = values.scenario === "append";
        assert.equal(row?.eventCount, shape.events - Number(append));
        assert.equal(
          row?.sizeBytes,
          shape.bytes + shape.events - 1 - (append ? shape.lastBytes + 1 : 0),
        );
      }
    }
    DatabaseSync.prototype.prepare = originalPrepare;
    scope.close();
    let pager: { pageMisses: number; logicalBytes: number; plans: string } | undefined;
    if (values.mode === "sql" && !absent) {
      assert(statements.length > 0);
      const sql = statements.map((statement) => `${statement};`).join("\n");
      writeFileSync(path.join(root, `${values.label}-${sample}.sql`), sql);
      const replay = spawnSync("sqlite3", ["-readonly", fixture.databasePath], {
        input: `PRAGMA mmap_size=0; PRAGMA cache_size=-2048;\n.stats on\n${sql}\n`,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      });
      assert.equal(replay.status, 0, replay.stderr);
      const pageMisses = [...replay.stdout.matchAll(/Page cache misses:\s+(\d+)/g)].reduce(
        (sum, match) => sum + Number(match[1]),
        0,
      );
      const plans = spawnSync("sqlite3", ["-readonly", fixture.databasePath], {
        input: statements.map((statement) => `EXPLAIN QUERY PLAN ${statement};`).join("\n"),
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
      });
      assert.equal(plans.status, 0, plans.stderr);
      pager = { pageMisses, logicalBytes: pageMisses * 4096, plans: plans.stdout };
    }
    summaries.push({
      sample,
      elapsedMs,
      cpuMs: (used.user + used.system) / 1000,
      ...(absent ? { aggregateQueries, headerQueries, payloadQueries, peakHeapBytes } : {}),
      allocatedBytes,
      cpuProfilePath,
      readBytes:
        readBefore !== undefined && readAfter !== undefined ? readAfter - readBefore : undefined,
      digest: createHash("sha256")
        .update(
          JSON.stringify(
            Array.isArray(result)
              ? result.map((row) => ({
                  eventCount: row?.eventCount,
                  maxSeq: row?.maxSeq,
                  sizeBytes: row?.sizeBytes,
                  lastMutationAtMs: row?.lastMutationAtMs,
                  generation: row?.generation,
                  cold: row?.cold,
                }))
              : result.kind === "summary"
                ? {
                    totals: result.summary.totals,
                    daily: result.summary.daily,
                    cacheStatus: result.summary.cacheStatus,
                  }
                : result,
          ),
        )
        .digest("hex"),
      pager,
    });
  }
  console.log(
    JSON.stringify({
      label: values.label,
      mode: values.mode,
      scenario: values.scenario,
      sourceSha256,
      revision: values.revision ?? "working-tree",
      fixture: { ...fixture, shapes: undefined },
      selected,
      pageCacheCold: values.cold,
      hostLoad: loadavg(),
      node: process.version,
      samples: summaries,
    }),
  );
}
