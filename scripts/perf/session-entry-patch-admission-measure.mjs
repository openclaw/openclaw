// Warm captured-target patches through real SQLite workers with synthetic rows.
// node --expose-gc --import ./scripts/tsx.mjs scripts/perf/session-entry-patch-admission-measure.mjs
//   --checkout <baseline-or-candidate> --root <new-synthetic-directory>
//   --agents 6 --iterations 600 --mode count|timing|allocation
// Count separately; alternate A1/B/A2 five times for timing and sampled allocation.
// Timing/allocation do not instrument the admission registry or filesystem builtins.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { Session } from "node:inspector/promises";
import { syncBuiltinESMExports } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { getEnvironmentData } from "node:worker_threads";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";

const { values } = parseArgs({
  options: {
    root: { type: "string" },
    checkout: { type: "string" },
    mode: { type: "string", default: "timing" },
    iterations: { type: "string", default: "1000" },
    agents: { type: "string", default: "1" },
    "heap-profile": { type: "string" },
    "cpu-profile": { type: "string" },
  },
});
assert(values.root && global.gc, "Use --root and --expose-gc");
assert(["count", "timing", "allocation"].includes(values.mode));
const iterations = Number(values.iterations);
const agents = Number(values.agents);
assert(Number.isSafeInteger(iterations) && iterations > 0);
assert(Number.isSafeInteger(agents) && agents > 0);
assert(!values["heap-profile"] || values.mode === "allocation");
assert(!values["cpu-profile"] || values.mode === "timing");
const root = path.resolve(values.root);
fs.mkdirSync(root);
process.env.OPENCLAW_STATE_DIR = root;
assert(values.checkout);
const checkout = path.resolve(values.checkout);
const load = (relative) => import(pathToFileURL(path.join(checkout, relative)).href);
const source = [
  "src/config/sessions/session-entry-patch-source.ts",
  "src/config/sessions/session-accessor.sqlite-replacement-worker.ts",
  "src/state/openclaw-agent-execution.worker.ts",
]
  .map((name) => fs.readFileSync(path.join(checkout, name), "utf8"))
  .join("\n");
const { applyLoggingConfig, flushLogger } = await load("src/logging/logger.ts");
applyLoggingConfig({
  level: "error",
  file: path.join(root, "measure.log"),
  consoleLevel: "silent",
});
const {
  openOpenClawAgentDatabase,
  closeOpenClawAgentDatabasesAsync,
  runOpenClawAgentWriteTransaction,
} = await load("src/state/openclaw-agent-db.ts");
const { openOpenClawStateDatabase, closeOpenClawStateDatabaseAsync } = await load(
  "src/state/openclaw-state-db.ts",
);
const { writeSessionEntry } = await load(
  "src/config/sessions/session-accessor.sqlite-entry-store.ts",
);
const { captureOpenClawAgentDatabaseExecution: captureExecution } = await load(
  "src/state/openclaw-agent-execution.ts",
);
const { createSqliteWorkerOperationAdmission } = await load(
  "src/infra/sqlite-worker-operation-admission.ts",
);
const { patchSessionEntryTarget } = await load(
  "src/config/sessions/session-accessor.sqlite-entry.ts",
);
const { readSessionEntryInWorker } = await load(
  "src/config/sessions/session-entry-read-writable.ts",
);
const env = { OPENCLAW_STATE_DIR: root };
const sessionsPerAgent = 5000;
const requestSource = {
  assertCurrent() {},
  createAdmission(binding) {
    return () => ({
      nativeLocations: binding.nativeLocations,
      admission: createSqliteWorkerOperationAdmission((request, grant) => {
        binding.authorize(request);
        assert(grant());
      }, binding.attachment),
    });
  },
};
const retained = [];
const targets = [];
const paths = new Set();
let syncCalls = 0;
const stat = fs.statSync;
let sequence = 0;
const cycle = async () => {
  const target = targets[sequence % targets.length];
  const label = `patch-${++sequence}`;
  const result = await patchSessionEntryTarget(target, () => ({ label }), {
    skipMaintenance: true,
  });
  assert.equal(result.label, label);
};

// Count these in a separate run to keep the timing and heap samples uninstrumented.
async function countAdmissionWork() {
  const {
    sqliteDatabaseAdmissionState: { registry },
  } = await load("src/infra/sqlite-database-admission-context.ts");
  const { SQLITE_DATABASE_ADMISSIONS_KEY } = await load(
    "src/infra/sqlite-database-admission-key.ts",
  );
  const { getWorkerMessageMetrics } = await load("src/infra/worker-message-metrics.ts");
  const receivedCount = (kind) =>
    getWorkerMessageMetrics().find(
      (metric) => metric.kind === kind && metric.direction === "from_worker",
    )?.messages ?? 0;
  const repliesBefore = receivedCount("sqlite_reply");
  const admissionBefore = receivedCount("admission");
  const counts = {
    residentRecords: registry.records.size,
    installs: 0,
    incomingSnapshots: 0,
    outgoingSnapshots: 0,
    publications: 0,
    publishedSnapshots: 0,
    recordsCreated: 0,
    descriptorCustodiesCreated: 0,
    recordScans: 0,
    descriptorScans: 0,
    scopeVisits: 0,
  };
  let publishing = false;
  const { publish, install, capture } = registry;
  registry.publish = function (...args) {
    const before = getEnvironmentData(SQLITE_DATABASE_ADMISSIONS_KEY);
    publishing = true;
    try {
      publish.apply(this, args);
    } finally {
      publishing = false;
    }
    const after = getEnvironmentData(SQLITE_DATABASE_ADMISSIONS_KEY);
    if (after !== before) {
      counts.publications++;
      counts.publishedSnapshots += after.filter((record) => !before?.includes(record)).length;
    }
  };
  registry.install = function (incoming) {
    counts.installs++;
    counts.incomingSnapshots += incoming.length;
    return install.call(this, incoming);
  };
  registry.capture = function (...args) {
    const snapshots = capture.apply(this, args);
    counts.outgoingSnapshots += snapshots.length;
    return snapshots;
  };
  const { records, descriptors } = registry;
  const { values: recordValues, set: setRecord } = records;
  records.values = function* () {
    for (const record of recordValues.call(this)) {
      counts.recordScans += Number(publishing);
      yield record;
    }
  };
  records.set = function (key, record) {
    counts.recordsCreated += Number(this.get(key) !== record);
    return setRecord.call(this, key, record);
  };
  const { [Symbol.iterator]: descriptorEntries, set: setDescriptor } = descriptors;
  descriptors[Symbol.iterator] = function* () {
    for (const entry of descriptorEntries.call(this)) {
      counts.descriptorScans += Number(publishing);
      yield entry;
    }
  };
  descriptors.set = function (key, descriptor) {
    counts.descriptorCustodiesCreated += Number(this.get(key) !== descriptor);
    return setDescriptor.call(this, key, descriptor);
  };
  const scopes = [...recordValues.call(records)].map(({ writeScopes }) => writeScopes);
  for (const scope of scopes) {
    const { get, forEach } = scope;
    scope.get = function (key) {
      counts.scopeVisits += Number(publishing);
      return get.call(this, key);
    };
    scope.forEach = function (visit) {
      return forEach.call(this, (value, key) => {
        counts.scopeVisits += Number(publishing);
        visit(value, key);
      });
    };
  }
  return {
    read() {
      return {
        ...counts,
        workerReplies: receivedCount("sqlite_reply") - repliesBefore,
        admissionRequests: receivedCount("admission") - admissionBefore,
      };
    },
    stop() {
      Object.assign(registry, { publish, install, capture });
      Object.assign(records, { values: recordValues, set: setRecord });
      Object.assign(descriptors, { [Symbol.iterator]: descriptorEntries, set: setDescriptor });
      for (const scope of scopes) {
        delete scope.get;
        delete scope.forEach;
      }
    },
  };
}

const inspector = new Session();
let counter;
try {
  openOpenClawStateDatabase({ env });
  for (let agent = 0; agent < agents; agent++) {
    const agentId = `synthetic-${agent}`;
    const options = { agentId, env };
    const seeded = openOpenClawAgentDatabase(options);
    paths.add(seeded.path);
    runOpenClawAgentWriteTransaction((database) => {
      for (let i = 0; i < sessionsPerAgent; i++) {
        writeSessionEntry(database, `agent:${agentId}:session-${i}`, {
          sessionId: `${agentId}-${i}`,
          updatedAt: i + 1,
        });
      }
    }, options);
  }
  await closeOpenClawAgentDatabasesAsync();
  for (const [index, storePath] of [...paths].entries()) {
    const agentId = `synthetic-${index}`;
    const options = { agentId, env };
    const execution = captureExecution(options);
    retained.push(execution);
    await execution.prepare(requestSource);
    await readSessionEntryInWorker(
      { ...options, storePath, sessionKey: `agent:${agentId}:session-42` },
      undefined,
      undefined,
      (captured) => targets.push(captured),
    );
    assert(targets[index]?.readSource);
  }
  for (let i = 0; i < 50 * agents; i++) {
    await cycle();
  }
  if (values.mode === "count") {
    counter = await countAdmissionWork();
    fs.statSync = function (...args) {
      if (paths.has(String(args[0]))) {
        syncCalls++;
      }
      return Reflect.apply(stat, this, args);
    };
    syncBuiltinESMExports();
  }
  global.gc();
  const loadBefore = loadavg();
  if (values.mode === "allocation") {
    await startCollectedHeapSampling(inspector, 4096);
  } else if (values["cpu-profile"]) {
    inspector.connect();
    await inspector.post("Profiler.enable");
    await inspector.post("Profiler.start");
  }
  const cpu = process.cpuUsage();
  const thread = process.threadCpuUsage();
  const started = performance.now();
  const durations = [];
  for (let i = 0; i < iterations; i++) {
    const at = performance.now();
    await cycle();
    durations.push(performance.now() - at);
  }
  const elapsedMs = performance.now() - started;
  const threadCpu = process.threadCpuUsage(thread);
  const processCpu = process.cpuUsage(cpu);
  let bytes;
  let admissionBytes;
  if (values.mode === "allocation") {
    const { profile } = await inspector.post("HeapProfiler.stopSampling");
    bytes = sumSampledHeapBytes(profile.head) / iterations;
    const sumAdmission = (node) =>
      node.callFrame.url.includes("/sqlite-database-admission-")
        ? sumSampledHeapBytes(node)
        : node.children.reduce((total, child) => total + sumAdmission(child), 0);
    admissionBytes = sumAdmission(profile.head) / iterations;
    if (values["heap-profile"]) {
      fs.writeFileSync(values["heap-profile"], JSON.stringify(profile));
    }
  } else if (values["cpu-profile"]) {
    const { profile } = await inspector.post("Profiler.stop");
    fs.writeFileSync(values["cpu-profile"], JSON.stringify(profile));
  }
  durations.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      mode: values.mode,
      sourceSha256: createHash("sha256").update(source).digest("hex"),
      iterations,
      agents,
      sessions: sessionsPerAgent * agents,
      admissionWork: counter?.read(),
      syncCalls: values.mode === "count" ? syncCalls : undefined,
      elapsedMs: values.mode === "count" ? undefined : elapsedMs / iterations,
      wallP50Ms: values.mode === "timing" ? durations[Math.floor(iterations * 0.5)] : undefined,
      wallP95Ms: values.mode === "timing" ? durations[Math.floor(iterations * 0.95)] : undefined,
      threadUs:
        values.mode === "count" ? undefined : (threadCpu.user + threadCpu.system) / iterations,
      processUs:
        values.mode === "count" ? undefined : (processCpu.user + processCpu.system) / iterations,
      bytes,
      admissionBytes,
      loadBefore,
      load: loadavg(),
    }),
  );
} finally {
  inspector.disconnect();
  counter?.stop();
  fs.statSync = stat;
  syncBuiltinESMExports();
  for (const execution of retained) {
    await execution.release();
  }
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  await flushLogger();
  fs.rmSync(root, { recursive: true, force: true });
}
