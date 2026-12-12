// Warm captured-target patches through real SQLite workers with synthetic rows.
// node --expose-gc --import ./scripts/tsx.mjs scripts/perf/session-entry-patch-admission-measure.mjs
//   --checkout <baseline-or-candidate> --root <new-synthetic-directory>
//   --agents 6 --iterations 600 --mode count|timing|allocation
// Add --mixed --agents 36 --parallel 8 for native appends, patches, and actor fact retention.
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
import { isDeepStrictEqual, parseArgs } from "node:util";
import workers, { getEnvironmentData } from "node:worker_threads";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";

const { values } = parseArgs({
  options: {
    root: { type: "string" },
    checkout: { type: "string" },
    mode: { type: "string", default: "timing" },
    iterations: { type: "string", default: "1000" },
    agents: { type: "string", default: "1" },
    "worker-facts": { type: "boolean" },
    mixed: { type: "boolean" },
    parallel: { type: "string", default: "8" },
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
const parallel = Number(values.parallel);
assert(Number.isSafeInteger(parallel) && parallel > 0 && (!values.mixed || parallel <= agents));
assert(!values.mixed || !values["worker-facts"]);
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
const { openSqliteWorkerStore, runSqliteWorkerStoreOperation } = await load(
  "src/infra/sqlite-worker-store.ts",
);
const { peekSqliteDatabaseAdmissionForPath } = await load("src/infra/sqlite-database-admission.ts");
const env = { OPENCLAW_STATE_DIR: root };
const sessionsPerAgent = values.mixed ? 160 : 5000;
const mixed = values.mixed
  ? {
      appendTranscriptMessage: (
        await load("src/config/sessions/session-accessor.sqlite-transcript-write.ts")
      ).appendTranscriptMessage,
      readEntries: (await load("src/config/sessions/session-entry-read-runtime.ts"))
        .readSessionEntriesFromStoreInWorker,
    }
  : undefined;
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
let pathResolves = 0;
let factStore;
let statePath;
let stateSchemaVersion;
const benchmarkFact = { name: "benchmark.worker-fact" };
const stat = fs.statSync;
const resolvePath = path.resolve;
const setEnvironmentData = workers.setEnvironmentData;
let sequence = 0;
const cycle = async () => {
  const target = targets[(factStore ? Math.floor(sequence / 3) : sequence) % targets.length];
  const label = `patch-${++sequence}`;
  if (mixed) {
    const index = (sequence - 1) % targets.length;
    const round = Math.floor((sequence - 1) / targets.length);
    const sessionKey = target.target.canonicalKey;
    const sessionSource = { env, agentId: target.agentId, storePath: target.storePath };
    const operation = (round + index) % 3;
    if (operation === 0) {
      const appended = await mixed.appendTranscriptMessage(
        { ...sessionSource, sessionKey, sessionId: `${target.agentId}-42` },
        { message: { role: "user", content: label, timestamp: sequence } },
      );
      assert(appended);
      return;
    }
    if (operation === 2) {
      const freshKey = `agent:${target.agentId}:session-${43 + (round % 100)}`;
      const result = await mixed.readEntries({
        ...sessionSource,
        sessionKeys: [sessionKey, freshKey],
        includeAuthorization: true,
        includeMembers: true,
      });
      assert.equal(result.entries.length, 2);
      return;
    }
  }
  if (factStore && sequence % 3 !== 0) {
    const changed = sequence % 3 === 1;
    const result = await runSqliteWorkerStoreOperation(
      factStore,
      (scope) => scope.execute({ type: changed ? "publish" : "repeat", input: label }),
      undefined,
      () => {},
      () => ({
        nativeLocations: [statePath],
        admission: createSqliteWorkerOperationAdmission(() => {}),
      }),
    );
    assert.equal(result, stateSchemaVersion);
    if (changed) {
      assert.equal(peekSqliteDatabaseAdmissionForPath(statePath, benchmarkFact), label);
    }
    return;
  }
  const result = await patchSessionEntryTarget(target, () => ({ label }), {
    skipMaintenance: true,
  });
  assert.equal(result.label, label);
};

async function runWorkload(total, durations = []) {
  const width = mixed ? parallel : 1;
  const run = async () => {
    const at = performance.now();
    await cycle();
    durations.push(performance.now() - at);
  };
  for (let start = 0; start < total; start += width) {
    if (width === 1) {
      await run();
    } else {
      await Promise.all(Array.from({ length: Math.min(width, total - start) }, run));
    }
  }
}

// Count these in a separate run to keep the timing and heap samples uninstrumented.
async function countAdmissionWork() {
  const {
    sqliteDatabaseAdmissionState: { registry },
  } = await load("src/infra/sqlite-database-admission-context.ts");
  const { SQLITE_DATABASE_ADMISSIONS_KEY } = await load(
    "src/infra/sqlite-database-admission-key.ts",
  );
  const { isSqliteDatabaseAdmissionFactCurrent, isSqliteDatabaseAdmissionRetired } = await load(
    "src/infra/sqlite-database-admission-record.ts",
  );
  const { readSqliteDatabaseAdmissionIdentity } = await load("src/infra/sqlite-worker-identity.ts");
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
    installChanges: 0,
    installPublishes: 0,
    incomingSnapshots: 0,
    outgoingSnapshots: 0,
    publications: 0,
    publishedSnapshots: 0,
    recordsCreated: 0,
    selectedRecordVisits: 0,
    descriptorRetains: 0,
    retainedLiveRecords: 0,
    descriptorCustodiesCreated: 0,
    environmentWrites: 0,
    replacedFactMaps: 0,
    replacedReferenceMaps: 0,
    replacedScopeVectors: 0,
    recordScans: 0,
    descriptorScans: 0,
    scopeVisits: 0,
    recordRebuildHistogram: {},
    incomingChangeHistogram: {},
    factsByKey: {},
    changes: {},
    descriptorsByCaller: {},
    publishByCaller: {},
    totalBootstrapRows: 0,
  };
  const increment = (bucket, name) => {
    bucket[name] = (bucket[name] ?? 0) + 1;
  };
  const caller = () =>
    new Error().stack
      ?.split("\n")
      .slice(3, 6)
      .map((line) => line.trim().split(" ")[1])
      .join(" < ");
  let publishing = false;
  let installing = false;
  const { publish, install, capture, retainDescriptor } = registry;
  workers.setEnvironmentData = (key, value) => {
    counts.environmentWrites += Number(key === SQLITE_DATABASE_ADMISSIONS_KEY);
    setEnvironmentData(key, value);
  };
  syncBuiltinESMExports();
  registry.retainDescriptor = function (...args) {
    counts.descriptorRetains++;
    const existing = this.records.get(readSqliteDatabaseAdmissionIdentity(args[2]));
    increment(
      counts.descriptorsByCaller,
      `${caller()}: ${existing ? (isSqliteDatabaseAdmissionRetired(existing) ? "retired" : "live") : "missing"}`,
    );
    const createdBefore = counts.recordsCreated;
    const record = retainDescriptor.apply(this, args);
    counts.retainedLiveRecords += Number(counts.recordsCreated === createdBefore);
    return record;
  };
  registry.publish = function (...args) {
    counts.installPublishes += Number(installing);
    const before = getEnvironmentData(SQLITE_DATABASE_ADMISSIONS_KEY);
    if (args[0]) {
      counts.selectedRecordVisits += args[0] instanceof Map ? args[0].size : 1;
    }
    publishing = true;
    try {
      publish.apply(this, args);
    } finally {
      publishing = false;
    }
    const after = getEnvironmentData(SQLITE_DATABASE_ADMISSIONS_KEY);
    increment(counts.publishByCaller, caller());
    let rebuilt = 0;
    if (after !== before) {
      counts.publications++;
      counts.totalBootstrapRows += after.length;
      for (const record of after) {
        const previous = before?.find((row) => row.identity === record.identity);
        rebuilt += Number(record !== previous);
        counts.publishedSnapshots += Number(record !== previous);
        counts.replacedFactMaps += Number(record.facts !== previous?.facts);
        counts.replacedReferenceMaps += Number(record.references !== previous?.references);
        counts.replacedScopeVectors += Number(record.writeScopes !== previous?.writeScopes);
      }
    }
    increment(counts.recordRebuildHistogram, rebuilt);
  };
  registry.install = function (incoming, ...options) {
    counts.installs++;
    counts.incomingSnapshots += incoming.length;
    const fields = new Set();
    for (const row of incoming) {
      const prior = this.records.get(row.identity);
      if (
        !prior ||
        row.generationId !== prior.generationId ||
        isSqliteDatabaseAdmissionRetired(row)
      ) {
        fields.add(
          !prior
            ? "generation-missing"
            : row.generationId !== prior.generationId
              ? "generation-different"
              : "generation-retired",
        );
      }
      if (row.cleanCloseRefusal !== prior?.cleanCloseRefusal) {
        fields.add("refusal");
      }
      const snapshot = getEnvironmentData(SQLITE_DATABASE_ADMISSIONS_KEY)?.find(
        ({ identity }) => identity === row.identity,
      );
      if (snapshot && row.hostRevision !== snapshot.hostRevision) {
        fields.add("hostRevision");
      }
      if (snapshot && row.writeScopeRevision !== snapshot.writeScopeRevision) {
        fields.add("writeScopeRevision");
      }
      for (const [key, fact] of row.facts) {
        const previous = prior?.facts.get(key);
        if (previous?.publication === fact.publication) {
          increment(counts.changes, "echoed-facts");
          continue;
        }
        fields.add("fact-publication");
        if (previous?.revision !== fact.revision) {
          fields.add("fact-revision");
        }
        if (previous && !isSqliteDatabaseAdmissionFactCurrent(prior, previous)) {
          increment(counts.changes, "replaced-revoked-facts");
        }
        const reason = !isSqliteDatabaseAdmissionFactCurrent(row, fact)
          ? "stale"
          : !previous
            ? "new"
            : previous.revision === fact.revision && isDeepStrictEqual(previous.value, fact.value)
              ? "same-value-and-revision"
              : "changed";
        increment(counts.factsByKey, `${key.replace(/:[a-f0-9-]{36}$/, ":<uuid>")}: ${reason}`);
      }
      for (const [owner, references] of row.references) {
        const count = Atomics.load(new Int32Array(references), 0);
        increment(counts.changes, `ref-count-${count}`);
        if (!prior?.references.has(owner)) {
          fields.add("reference-membership");
        } else {
          increment(counts.changes, "known-reference-cell");
        }
      }
      for (const bucket of row.writeScopes) {
        for (const [key, receipt] of bucket) {
          const existing = prior?.writeScopes.get(key);
          if (!existing) {
            fields.add("scope-new");
          } else if (existing.identity !== receipt.identity) {
            fields.add("scope-incarnation");
          } else {
            increment(counts.changes, "echoed-scopes");
          }
        }
      }
    }
    for (const field of fields) {
      increment(counts.changes, field);
    }
    increment(
      counts.incomingChangeHistogram,
      [...fields].toSorted((left, right) => left.localeCompare(right)).join(",") ||
        (incoming.length ? "same" : "empty"),
    );
    installing = true;
    try {
      const changed = install.call(this, incoming, ...options);
      counts.installChanges += Number(changed);
      return changed;
    } finally {
      installing = false;
    }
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
    watchScopes(record.writeScopes);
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
  const scopes = new Set();
  function watchScopes(scope) {
    if (scopes.has(scope)) {
      return;
    }
    scopes.add(scope);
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
  for (const { writeScopes } of recordValues.call(records)) {
    watchScopes(writeScopes);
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
      Object.assign(registry, { publish, install, capture, retainDescriptor });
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
let firstUse;
try {
  const state = openOpenClawStateDatabase({ env });
  statePath = state.path;
  if (values["worker-facts"]) {
    stateSchemaVersion = state.db.prepare("PRAGMA user_version").get().user_version;
  }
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
  if (values.mode === "count") {
    counter = await countAdmissionWork();
  }
  if (values["worker-facts"]) {
    factStore = await openSqliteWorkerStore({
      moduleUrl: new URL("./session-entry-patch-admission-worker.mjs", import.meta.url),
      databasePath: statePath,
      existingOnly: true,
      input: checkout,
    });
    assert(factStore);
  }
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
  if (counter) {
    firstUse = counter.read();
    counter.stop();
  }
  await runWorkload((mixed ? 6 : 50) * agents);
  if (values.mode === "count") {
    counter = await countAdmissionWork();
    fs.statSync = function (...args) {
      if (paths.has(args[0]) || args[0] === statePath) {
        syncCalls++;
      }
      return Reflect.apply(stat, this, args);
    };
    path.resolve = function (...args) {
      if (paths.has(args[0]) || args[0] === statePath) {
        pathResolves++;
      }
      return Reflect.apply(resolvePath, this, args);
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
  const warmedOperations = sequence;
  const durations = [];
  await runWorkload(iterations, durations);
  const elapsedMs = performance.now() - started;
  const threadCpu = process.threadCpuUsage(thread);
  const processCpu = process.cpuUsage(cpu);
  let bytes;
  let admissionBytes;
  let publishBytes;
  let publishSelfBytes;
  if (values.mode === "allocation") {
    const { profile } = await inspector.post("HeapProfiler.stopSampling");
    bytes = sumSampledHeapBytes(profile.head) / iterations;
    const sumAdmission = (node) =>
      node.callFrame.url.includes("/sqlite-database-admission-")
        ? sumSampledHeapBytes(node)
        : node.children.reduce((total, child) => total + sumAdmission(child), 0);
    admissionBytes = sumAdmission(profile.head) / iterations;
    publishBytes = 0;
    publishSelfBytes = 0;
    const sumPublication = (node) => {
      if (
        node.callFrame.functionName === "publish" &&
        node.callFrame.url.endsWith("/sqlite-database-admission-record.ts")
      ) {
        publishBytes += sumSampledHeapBytes(node) / iterations;
        publishSelfBytes += node.selfSize / iterations;
      } else {
        node.children.forEach(sumPublication);
      }
    };
    sumPublication(profile.head);
    if (values["heap-profile"]) {
      fs.writeFileSync(values["heap-profile"], JSON.stringify(profile));
    }
  } else if (values["cpu-profile"]) {
    const { profile } = await inspector.post("Profiler.stop");
    fs.writeFileSync(values["cpu-profile"], JSON.stringify(profile));
  }
  durations.sort((a, b) => a - b);
  const admissionWork = counter?.read();
  if (factStore && admissionWork) {
    assert.equal(admissionWork.workerReplies, iterations);
    const patches = Math.floor(sequence / 3) - Math.floor(warmedOperations / 3);
    assert.equal(admissionWork.admissionRequests, iterations - patches);
  }
  console.log(
    JSON.stringify({
      mode: values.mode,
      sourceSha256: createHash("sha256").update(source).digest("hex"),
      iterations,
      agents,
      mixed: Boolean(mixed),
      parallel: mixed ? parallel : 1,
      sessions: sessionsPerAgent * agents,
      admissionWork,
      firstUse,
      syncCalls: values.mode === "count" ? syncCalls : undefined,
      pathResolves: values.mode === "count" ? pathResolves : undefined,
      elapsedMs: values.mode === "count" ? undefined : elapsedMs / iterations,
      wallP50Ms: values.mode === "timing" ? durations[Math.floor(iterations * 0.5)] : undefined,
      wallP95Ms: values.mode === "timing" ? durations[Math.floor(iterations * 0.95)] : undefined,
      threadUs:
        values.mode === "count" ? undefined : (threadCpu.user + threadCpu.system) / iterations,
      processUs:
        values.mode === "count" ? undefined : (processCpu.user + processCpu.system) / iterations,
      bytes,
      admissionBytes,
      publishBytes,
      publishSelfBytes,
      loadBefore,
      load: loadavg(),
    }),
  );
} finally {
  inspector.disconnect();
  counter?.stop();
  fs.statSync = stat;
  path.resolve = resolvePath;
  workers.setEnvironmentData = setEnvironmentData;
  syncBuiltinESMExports();
  await factStore?.close();
  for (const execution of retained) {
    await execution.release();
  }
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  await flushLogger();
  fs.rmSync(root, { recursive: true, force: true });
}
