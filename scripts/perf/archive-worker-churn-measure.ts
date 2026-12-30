import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { Session } from "node:inspector/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import type { SessionLifecycleArchivedTranscript } from "../../src/config/sessions/session-accessor.sqlite-contract.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import type { OpenClawAgentDatabase } from "../../src/state/openclaw-agent-db.js";
import { readSessionArchiveText } from "../../test/helpers/session-archive.ts";
import { startCollectedHeapSampling } from "../lib/heap-sampling.ts";

const { values } = parseArgs({
  options: {
    output: { type: "string" },
    "owner-dir": { type: "string" },
    iterations: { type: "string" },
    sessions: { type: "string" },
    stores: { type: "string" },
    "interval-ms": { type: "string", default: "0" },
    allocations: { type: "boolean", default: false },
    operation: { type: "string", default: "cold" },
    entry: { type: "string" },
  },
});
assert(values.output, "--output must name a new, task-owned directory");
const root = path.resolve(values.output);
const owner = values["owner-dir"] ? path.resolve(values["owner-dir"]) : null;
const repository = fileURLToPath(new URL("../../", import.meta.url));
const integer = (value: string, min = 1) => {
  const number = Number(value);
  assert(Number.isSafeInteger(number) && number >= min, `invalid count: ${value}`);
  return number;
};
const cleanup = values.operation === "cleanup";
const sessions = integer(values.sessions ?? (cleanup ? "201" : "10000"));
const stores = integer(values.stores ?? (cleanup ? "1" : "2"));
const maxTranscriptsPerPass = 128;
const cleanupPasses = Math.ceil(sessions / maxTranscriptsPerPass);
const iterations = integer(values.iterations ?? (cleanup ? String(cleanupPasses) : "40"));
const intervalMs = integer(values["interval-ms"], 0);
assert(cleanup || values.operation === "cold" || values.operation === "maintenance");
assert(!cleanup || stores === 1, "cleanup measures one store");
assert(
  !cleanup || iterations >= cleanupPasses,
  `cleanup requires at least ${cleanupPasses} passes`,
);
assert(values.operation !== "maintenance" || (stores === 1 && sessions > iterations));
assert(sessions >= stores);
await mkdir(path.dirname(root), { recursive: true });
await mkdir(root);
for (const directory of ["home", "tmp", "state", "worker-profiles"]) {
  await mkdir(path.join(root, directory));
}
Object.assign(process.env, {
  HOME: path.join(root, "home"),
  OPENCLAW_HOME: path.join(root, "home"),
  OPENCLAW_STATE_DIR: path.join(root, "state"),
  OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
  OPENCLAW_SKIP_CHANNELS: "1",
  TMPDIR: path.join(root, "tmp"),
});
const overlay = owner ?? path.join(root, "empty-overlay");
if (!owner) {
  await mkdir(overlay);
}
process.env.OPENCLAW_BENCH_BASELINE_DIR = overlay;
await import("./worker-retained-heap-preload.ts");
const load = (relative: string) => import(pathToFileURL(path.join(repository, relative)).href);
const agentDb: typeof import("../../src/state/openclaw-agent-db.js") = await load(
  "src/state/openclaw-agent-db.ts",
);
const stateDb: typeof import("../../src/state/openclaw-state-db.js") = await load(
  "src/state/openclaw-state-db.ts",
);
const cold: typeof import("../../src/config/sessions/session-cold-storage.js") = await load(
  "src/config/sessions/session-cold-storage.ts",
);
const coldState: typeof import("../../src/config/sessions/session-cold-storage-state.js") =
  await load("src/config/sessions/session-cold-storage-state.ts");
const codec: typeof import("../../src/config/sessions/session-cold-storage-codec.js") = await load(
  "src/config/sessions/session-cold-storage-codec.ts",
);
const workers: typeof import("../../src/infra/worker-cpu.js") =
  await load("src/infra/worker-cpu.ts");
const lifecycle: typeof import("../../src/shared/global-singleton.js") = await load(
  "src/shared/global-singleton.ts",
);
const role: typeof import("../../src/infra/database-engine/admission-scope.js") = await load(
  "src/infra/database-engine/admission-scope.ts",
);
const maintenance: typeof import("../../src/config/sessions/session-accessor.sqlite-maintenance.js") =
  await load("src/config/sessions/session-accessor.sqlite-maintenance.ts");
const snapshots: typeof import("../../src/config/sessions/session-accessor.sqlite-delete-snapshot.js") =
  await load("src/config/sessions/session-accessor.sqlite-delete-snapshot.ts");
const plans: typeof import("../../src/config/sessions/session-accessor.sqlite-maintenance-store.js") =
  await load("src/config/sessions/session-accessor.sqlite-maintenance-store.ts");
const scopes: typeof import("../../src/config/sessions/session-accessor.sqlite-scope.js") =
  await load("src/config/sessions/session-accessor.sqlite-scope.ts");
role.installDatabaseProcessRole("gateway");
const agentIds = Array.from({ length: stores }, (_, index) =>
  index ? `fixture-${index}` : "main",
);
const config: OpenClawConfig = {
  logging: { file: path.join(root, "gateway.log"), level: "debug", consoleLevel: "warn" },
  agents: { entries: Object.fromEntries(agentIds.map((id) => [id, {}])) },
  session: { maintenance: { mode: "warn", coldStorage: { enabled: true, afterDays: 365000 } } },
};
await writeFile(process.env.OPENCLAW_CONFIG_PATH!, JSON.stringify(config));
const oldId = "synthetic-0";
const oldKey = "agent:main:subagent:synthetic-0";
const original = [
  { type: "session", id: oldId, version: 3 },
  { type: "message", id: "proof", message: { role: "assistant", content: "Synthetic 🦞 archive" } },
];
const seededAt = performance.now();
for (const [agentIndex, agentId] of agentIds.entries()) {
  agentDb.runOpenClawAgentWriteTransaction(
    ({ db }) => {
      const node = db.prepare(`INSERT INTO session_nodes
      (session_key,current_session_id,entry_json,updated_at,status,entry_valid)
      VALUES (?,?,?,?,'done',1)`);
      const window = db.prepare(`INSERT INTO session_windows
      (session_id,session_key,created_at,updated_at,transcript_updated_at,status)
      VALUES (?,?,?,?,?,'done')`);
      const watermark = db.prepare(`INSERT INTO transcript_rewrite_watermarks
      (session_id,generation,updated_at) VALUES (?,?,?)`);
      const event = db.prepare(`INSERT INTO transcript_events
      (session_id,seq,event_json,event_utf8_bytes,created_at) VALUES (?,?,?,?,?)`);
      const archive = cleanup
        ? db.prepare(`INSERT INTO session_transcript_cold_archives
            (session_id,generation,archive_name,archive_sha256,event_count,raw_bytes,archive_bytes,last_seq,archived_at,storage)
            VALUES (?,'generation',?,?,1,1,1,0,1,'file')`)
        : undefined;
      for (let index = agentIndex; index < sessions; index += stores) {
        const sessionId = `synthetic-${index}`;
        const sessionKey = `agent:${agentId}:subagent:${sessionId}`;
        const now = index === 0 ? 1 : Date.now();
        node.run(
          sessionKey,
          sessionId,
          JSON.stringify({ sessionId, updatedAt: now, status: "done" }),
          now,
        );
        window.run(sessionId, sessionKey, now, now, now);
        watermark.run(sessionId, `generation-${index}`, now);
        if (archive) {
          const id = `clean-${index}`;
          const hash = createHash("sha256").update(id).digest("hex");
          const header = JSON.stringify({ type: "session", id, version: 3 });
          window.run(id, sessionKey, 1, 1, 1);
          archive.run(id, `${hash}.jsonl.zst`, hash);
          event.run(id, 0, header, Buffer.byteLength(header), 1);
        }
        const events = index === 0 ? original : [{ type: "session", id: sessionId, version: 3 }];
        for (const [seq, value] of events.entries()) {
          const json = JSON.stringify(value);
          event.run(sessionId, seq, json, Buffer.byteLength(json), now);
        }
      }
    },
    { agentId, env: process.env },
  );
}
await agentDb.closeOpenClawAgentDatabasesAsync();
await stateDb.closeOpenClawStateDatabaseAsync();
const seedMs = performance.now() - seededAt;
if (values.allocations || values.entry) {
  if (values.allocations) {
    process.env.OPENCLAW_ARCHIVE_CHURN_PROFILE_DIR = path.join(root, "worker-profiles");
  }
  const preload = pathToFileURL(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "archive-worker-churn-preload.mjs"),
  ).href;
  const workerThreads: typeof import("node:worker_threads") = createRequire(import.meta.url)(
    "node:worker_threads",
  );
  const NativeWorker = workerThreads.Worker;
  workerThreads.Worker = class extends NativeWorker {
    constructor(
      inputFilename: string | URL,
      inputOptions: import("node:worker_threads").WorkerOptions = {},
    ) {
      const archive = inputOptions.workerData?.type === "sqlite-transcript-archive-v2";
      const filename =
        archive && values.entry ? pathToFileURL(path.resolve(values.entry)) : inputFilename;
      const options =
        archive && values.entry
          ? {
              ...inputOptions,
              execArgv: [
                "--import",
                new URL("./team-shape-stress-loader.mjs", import.meta.url).href,
              ],
            }
          : inputOptions;
      const target = archive && values.allocations;
      super(
        filename,
        target
          ? {
              ...options,
              execArgv: [...(options.execArgv ?? process.execArgv), "--import", preload],
            }
          : options,
      );
    }
  };
  syncBuiltinESMExports();
}
const inspector = new Session();
const loop = monitorEventLoopDelay({ resolution: 10 });
const counts = () =>
  workers
    .getTrackedWorkerLifecycleSnapshot()
    .workerLifecycle.find(({ script }) => script === "session-accessor.sqlite-archive.worker.js");
const before = counts();
const memoryBefore = process.memoryUsage();
let peakRssBytes = memoryBefore.rss;
const sampler = setInterval(() => {
  peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
}, 25);
sampler.unref();
const measurements = [];
const writes = channel("openclaw.session.write");
const cleanupWrites: { operation: string; writerExecutionMs: number }[] = [];
const observeCleanup = (event: unknown) => {
  if (
    isRecord(event) &&
    event.reclamationKind === "cold-maintain" &&
    typeof event.operation === "string" &&
    typeof event.writerExecutionMs === "number"
  ) {
    cleanupWrites.push({ operation: event.operation, writerExecutionMs: event.writerExecutionMs });
  }
};
let sampledMainBytes: number | null = null;
let measurementEnd: ReturnType<typeof process.memoryUsage> | undefined;
try {
  if (values.allocations) {
    await startCollectedHeapSampling(inspector, 4096);
  }
  loop.enable();
  if (cleanup) {
    writes.subscribe(observeCleanup);
  }
  for (let iteration = 0; iteration < iterations; iteration++) {
    const database: OpenClawAgentDatabase | undefined =
      values.operation === "maintenance"
        ? agentDb.openOpenClawAgentDatabase({ agentId: "main", env: process.env })
        : undefined;
    const sessionId = `synthetic-${iteration + 1}`;
    const sessionKey = `agent:main:subagent:${sessionId}`;
    const plan = plans.emptySessionEntryMaintenancePlan();
    if (database) {
      const deletion = snapshots.planSessionStateDeleteIfUnreferenced({
        database,
        sessionId,
        archiveDirectory: scopes.resolveSqliteTranscriptArchiveDirectory({
          agentId: "main",
          path: database.path,
          env: process.env,
        }),
        referencedSessionIds: new Set(),
      });
      assert(deletion);
      const row: Record<string, import("node:sqlite").SQLOutputValue> | undefined = database.db
        .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
        .get(sessionKey);
      assert(typeof row?.entry_json === "string");
      plan.stateDeletePlans.push(deletion);
      plan.entryRemovals.push({
        sessionKey,
        expectedEntry: JSON.parse(row.entry_json),
        maintenanceReason: "pruned",
      });
    }
    const started = performance.now();
    const cpu = process.cpuUsage();
    const thread = process.threadCpuUsage();
    const startedWorkers = counts()?.started ?? 0;
    const result:
      | Awaited<
          ReturnType<
            typeof maintenance.finalizeSessionEntryMaintenancePlansAfterWriterReleaseBestEffort
          >
        >
      | Awaited<ReturnType<typeof cold.runSessionColdStorageMaintenance>> = database
      ? await maintenance.finalizeSessionEntryMaintenancePlansAfterWriterReleaseBestEffort(
          { agentId: "main", env: process.env, path: database.path },
          [plan],
        )
      : await cold.runSessionColdStorageMaintenance({ config });
    const elapsedMs = performance.now() - started;
    const used = process.cpuUsage(cpu);
    const main = process.threadCpuUsage(thread);
    if (database) {
      assert("pruned" in result && result.pruned === 1, JSON.stringify(result));
      assert(Array.isArray(result.archivedTranscripts) && result.archivedTranscripts.length === 1);
      const published: SessionLifecycleArchivedTranscript | undefined =
        result.archivedTranscripts[0];
      assert(published);
      assert.equal(
        readSessionArchiveText(published.archivedPath).trim(),
        JSON.stringify({ type: "session", id: sessionId, version: 3 }),
      );
      assert.equal(
        database.db
          .prepare("SELECT COUNT(*) AS n FROM transcript_events WHERE session_id = ?")
          .get(sessionId)?.n,
        0,
      );
    } else {
      assert.deepEqual(result, { archivedTranscripts: 0, externalizedTranscripts: 0 });
    }
    measurements.push({
      elapsedMs,
      processCpuMs: (used.user + used.system) / 1000,
      mainThreadCpuMs: (main.user + main.system) / 1000,
      archiveStarts: (counts()?.started ?? 0) - startedWorkers,
      ...(cleanup ? { cleanupWrites: cleanupWrites.splice(0) } : {}),
      load: loadavg(),
    });
    if (iteration + 1 < iterations && intervalMs > 0) {
      await delay(Math.max(0, intervalMs - (performance.now() - started)));
    }
  }
  loop.disable();
  clearInterval(sampler);
  measurementEnd = process.memoryUsage();
  const after = counts();
  if (values.allocations) {
    const { profile } = await inspector.post("HeapProfiler.stopSampling");
    await writeFile(path.join(root, "main.heapprofile"), JSON.stringify(profile));
    sampledMainBytes = 0;
    const nodes = [profile.head];
    for (const node of nodes) {
      sampledMainBytes += node.selfSize;
      nodes.push(...node.children);
    }
  }
  if (cleanup) {
    const { db } = agentDb.openOpenClawAgentDatabase({ agentId: "main", env: process.env });
    const marks = db
      .prepare("SELECT count(verified_rule) AS n FROM session_transcript_cold_cleanup_marks")
      .get();
    assert.equal(marks?.n, sessions, "run enough iterations to verify every clean archive");
  }
  await agentDb.closeOpenClawAgentDatabasesAsync();
  await stateDb.closeOpenClawStateDatabaseAsync();
  const workerProfiles = await Promise.all(
    (await readdir(path.join(root, "worker-profiles"))).map(async (file) =>
      JSON.parse(await readFile(path.join(root, "worker-profiles", file), "utf8")),
    ),
  );
  delete process.env.OPENCLAW_ARCHIVE_CHURN_PROFILE_DIR;
  const correctnessConfig: OpenClawConfig = {
    ...config,
    session: { maintenance: { mode: "warn", coldStorage: { enabled: true, afterDays: 30 } } },
  };
  assert.deepEqual(await cold.runSessionColdStorageMaintenance({ config: correctnessConfig }), {
    archivedTranscripts: 1,
    externalizedTranscripts: 0,
  });
  const options = { agentId: "main", env: process.env };
  const database = agentDb.openOpenClawAgentDatabase(options);
  const archive = coldState.readSessionColdTranscript(database.db, oldId);
  assert(archive);
  assert.equal(archive.storage, "file");
  const bytes = await codec.readVerifiedSessionColdArchive({
    storePath: database.path,
    archive: { ...archive, archive_blob: null },
  });
  const records = Array.from(codec.decodeSessionColdRecords(bytes, archive));
  assert.deepEqual(
    records
      .filter((record) => record.kind === "event")
      .map((record) => JSON.parse(record.row.event_json)),
    original,
  );
  await cold.restoreSessionColdTranscript({
    agentId: "main",
    storePath: database.path,
    sessionKey: oldKey,
    sessionId: oldId,
  });
  const restored = agentDb
    .openOpenClawAgentDatabase(options)
    .db.prepare("SELECT event_json FROM transcript_events WHERE session_id = ? ORDER BY seq")
    .all(oldId);
  assert.deepEqual(
    restored.map((row) => JSON.parse(String(row.event_json))),
    original,
  );
  await agentDb.closeOpenClawAgentDatabasesAsync();
  await stateDb.closeOpenClawStateDatabaseAsync();
  await lifecycle.drainGlobalSingletonLifecycleState("close");
  const summary = {
    format: "archive-worker-churn-v1",
    owner,
    iterations,
    sessions,
    stores,
    operation: values.operation,
    entry: values.entry ?? null,
    intervalMs,
    allocations: values.allocations,
    seedMs,
    measurements,
    archiveStarts: (after?.started ?? 0) - (before?.started ?? 0),
    lifecycleBefore: before,
    lifecycleAfter: after,
    sampledMainBytes,
    memoryBefore,
    memoryAfter: measurementEnd,
    peakRssBytes,
    loop: { samples: loop.count, p99Ms: loop.percentile(99) / 1e6, maxMs: loop.max / 1e6 },
    workerProfiles,
    correctness: "one eligible archive and restored event bytes match",
    gaps: "Owner workload only. Worker V8 allocation uses the native counter when available, plus a separate GC-based estimate; RSS is process-wide. First-result profiles include module load plus one operation. Profiling timings are not gates.",
  };
  await writeFile(path.join(root, "result.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary));
} finally {
  if (cleanup) {
    writes.unsubscribe(observeCleanup);
  }
  clearInterval(sampler);
  loop.disable();
  if (values.allocations) {
    inspector.disconnect();
  }
  await agentDb.closeOpenClawAgentDatabasesAsync();
  await stateDb.closeOpenClawStateDatabaseAsync();
  await lifecycle.drainGlobalSingletonLifecycleState("close");
  await (await import("esbuild")).stop();
}
