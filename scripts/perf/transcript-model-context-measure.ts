import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import os from "node:os";
import path from "node:path";
import { PerformanceObserver } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isMainThread, parentPort, type MessagePort } from "node:worker_threads";
import type { TranscriptEvent } from "../../src/config/sessions/session-accessor.sqlite-contract.js";
import { summarizeBenchmarkTimings } from "../lib/benchmark-harness.mts";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";
import { registerPerfOwnerReplacement } from "../lib/perf-owner-replacement.ts";

if (isMainThread) {
  const { runPerfSqliteWorker } = await import("../lib/perf-sqlite-worker.ts");
  await runPerfSqliteWorker(new URL(import.meta.url), process.argv.slice(2));
  process.exit(process.exitCode ?? 0);
}

const { values } = parseArgs({
  options: {
    output: { type: "string" },
    "owner-file": { type: "string" },
    "navigation-file": { type: "string" },
    reader: { type: "string", default: "model" },
    mode: { type: "string", default: "timing" },
    iterations: { type: "string", default: "2000" },
    sessions: { type: "string", default: "16" },
    turns: { type: "string", default: "64" },
    "compacted-prefix-turns": { type: "string", default: "0" },
    "result-bytes": { type: "string" },
    warmups: { type: "string", default: "32" },
    "vfs-probe": { type: "string" },
    "outbox-writes": { type: "boolean", default: false },
    "prompt-notes": { type: "boolean", default: false },
  },
});
assert(values.output, "--output is required and must be a new directory");
assert(values.mode === "timing" || values.mode === "allocation", "Invalid --mode");
const { reader } = values;
assert(reader === "model" || reader === "messages" || reader === "seed", "Invalid --reader");
const iterations = Number(values.iterations);
const sessions = Number(values.sessions);
const turns = Number(values.turns);
const prefixTurns = Number(values["compacted-prefix-turns"]);
if (reader !== "model" && prefixTurns > 0) {
  assert.equal(
    Boolean(values["owner-file"]),
    Boolean(values["navigation-file"]),
    "Compacted message and seed benchmarks require --owner-file and --navigation-file together",
  );
}
const warmups = Number(values.warmups);
const resultBytes =
  values["result-bytes"] === undefined ? undefined : Number(values["result-bytes"]);
assert(Number.isSafeInteger(prefixTurns) && prefixTurns >= 0);
assert(Number.isSafeInteger(warmups) && warmups >= 0);
assert(resultBytes === undefined || (Number.isSafeInteger(resultBytes) && resultBytes > 0));
for (const count of [iterations, sessions, turns]) {
  assert(Number.isSafeInteger(count) && count > 0, "Counts must be positive safe integers");
}
const output = path.resolve(values.output);
mkdirSync(path.dirname(output), { recursive: true });
mkdirSync(output);
const env = {
  PATH: process.env.PATH,
  HOME: path.join(output, "home"),
  OPENCLAW_HOME: path.join(output, "home"),
  OPENCLAW_STATE_DIR: path.join(output, "state"),
  TMPDIR: path.join(output, "tmp"),
  OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
};
for (const directory of [env.HOME, env.OPENCLAW_STATE_DIR, env.TMPDIR]) {
  mkdirSync(directory, { recursive: true });
}
Object.assign(process.env, env);
const ownerUrl = new URL(
  "../../src/config/sessions/session-accessor.sqlite-model-context.ts",
  import.meta.url,
);
const sourceUrl = values["owner-file"]
  ? pathToFileURL(path.resolve(values["owner-file"]))
  : ownerUrl;
const wasOwnerReplaced = registerPerfOwnerReplacement(ownerUrl.href, values["owner-file"]);
const navigationUrl = new URL("./session-accessor.sqlite-model-context-navigation.ts", ownerUrl);
const navigationFile = values["navigation-file"];
const wasNavigationReplaced = registerPerfOwnerReplacement(navigationUrl.href, navigationFile);
const {
  readSessionTranscriptModelContext,
  readSessionTranscriptContextMessages,
  readSessionTranscriptContextSeed,
} = await import("../../src/config/sessions/session-accessor.sqlite-model-context.js");
assert(!values["owner-file"] || wasOwnerReplaced(), "Baseline owner substitution was not loaded");
assert(
  !navigationFile || wasNavigationReplaced(),
  "Baseline navigation substitution was not loaded",
);
const { importSqliteSessionRowsBatch } =
  await import("../../src/config/sessions/session-accessor.sqlite-import.js");
const {
  resolveOpenClawAgentSqlitePath,
  closeOpenClawAgentDatabasesAsync,
  runOpenClawAgentWriteTransaction,
} = await import("../../src/state/openclaw-agent-db.js");
const { closeOpenClawStateDatabaseAsync } = await import("../../src/state/openclaw-state-db.js");
const { withOpenClawAgentDatabaseReadOnly } =
  await import("../../src/state/openclaw-agent-db-readonly.js");
const { drainGlobalSingletonLifecycleState } = await import("../../src/shared/global-singleton.js");
const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env });
const scopes = Array.from({ length: sessions }, (_, index) => ({
  agentId: "main",
  sessionId: `synthetic-context-${index}`,
  sessionKey: `agent:main:synthetic-context-${index}`,
  storePath,
  env,
}));
const outbox = values["outbox-writes"]
  ? await import("../../src/agents/harness/context-engine-turn-outbox.kernel.worker.js")
  : undefined;
const promptNotes = values["prompt-notes"]
  ? await import("../../src/config/sessions/session-accessor.sqlite-transcript-rewrite.js")
  : undefined;
const { resolveSqliteTranscriptScope, toDatabaseOptions } =
  await import("../../src/config/sessions/session-accessor.sqlite-scope.js");
const notedEventJson = new Map<string, string>();

function writeOutbox(scope: (typeof scopes)[number]) {
  assert(outbox);
  const input = {
    engineId: "synthetic",
    admission: {
      agentId: scope.agentId,
      sessionKey: scope.sessionKey,
      sessionId: scope.sessionId,
      storePath,
      generation: "synthetic",
      entryId: "entry-1",
      effectiveParentId: null,
      activeMessagePosition: 0,
      rawSeq: 1,
      logicalTurnId: `intent-${scope.sessionId}`,
      role: "user" as const,
    },
  };
  const options = { agentId: scope.agentId, path: scope.storePath, env };
  runOpenClawAgentWriteTransaction(
    (database) => outbox.enqueueContextEngineTurnIntent({ database, ...input }),
    options,
  );
  const removed = runOpenClawAgentWriteTransaction(
    ({ db }) => outbox.executeContextEngineTurnOutboxCommand(db, { type: "discardIntent", input }),
    options,
  );
  assert.equal(removed, true);
}

const promptNoteSeq = (turns + prefixTurns - 1) * 4 + 1 + (prefixTurns > 0 ? 1 : 0);
function writePromptNote(scope: (typeof scopes)[number]) {
  assert(promptNotes);
  const seq = promptNoteSeq;
  const beforeJson =
    notedEventJson.get(scope.sessionId) ?? JSON.stringify(events(scope.sessionId)[seq]);
  const before: unknown = JSON.parse(beforeJson);
  assert(
    typeof before === "object" &&
      before !== null &&
      "message" in before &&
      typeof before.message === "object" &&
      before.message !== null,
    "The prompt-note row must be a user message event",
  );
  const current = beforeJson.includes('"native-turn:a"') ? "a" : "b";
  const event = {
    ...before,
    message: {
      ...before.message,
      __openclaw: { mirrorIdentity: `native-turn:${current === "a" ? "b" : "a"}` },
    },
  };
  const resolved = resolveSqliteTranscriptScope(scope);
  runOpenClawAgentWriteTransaction(
    (database) =>
      promptNotes.rewriteSqliteTranscriptEventRowsInTransaction(database, resolved, [
        { seq, expectedEventJson: beforeJson, event },
      ]),
    toDatabaseOptions(resolved),
  );
  notedEventJson.set(scope.sessionId, JSON.stringify(event));
}

const timestamp = "2026-10-25T00:00:00.000Z";
const text = 'synthetic 🦞 "file"\\path\n'.repeat(16);
function events(sessionId: string): TranscriptEvent[] {
  const result: TranscriptEvent[] = [
    { type: "session", version: 3, id: sessionId, cwd: "/synthetic", timestamp },
  ];
  let parentId: string | null = null;
  for (let turn = 0; turn < turns + prefixTurns; turn++) {
    const firstTurnId = `entry-${result.length}`;
    const messages = [
      {
        role: "user",
        content: `Question ${turn}: ${text}`,
        timestamp: turn,
        ...(reader === "seed" ? { idempotencyKey: `send-${turn}` } : {}),
      },
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: `call-${turn}`, name: "read", arguments: { path: "synthetic" } },
        ],
        api: "openai-responses",
        provider: "openai",
        model: "synthetic",
        stopReason: "toolUse",
        timestamp: turn,
      },
      {
        role: "toolResult",
        toolCallId: `call-${turn}`,
        toolName: "read",
        content: [
          { type: "text", text: resultBytes === undefined ? text : "x".repeat(resultBytes) + "\0" },
        ],
        isError: false,
        timestamp: turn,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: `Answer ${turn}: ${text}` }],
        api: "openai-responses",
        provider: "openai",
        model: "synthetic",
        stopReason: "stop",
        timestamp: turn,
      },
    ];
    for (const message of messages) {
      const id = `entry-${result.length}`;
      result.push({ type: "message", id, parentId, timestamp, message });
      parentId = id;
    }
    if (turn + 1 === prefixTurns) {
      const id = `entry-${result.length}`;
      result.push({
        type: "compaction",
        id,
        parentId,
        timestamp,
        summary: "Synthetic compaction",
        firstKeptEntryId: firstTurnId,
        tokensBefore: 100000,
      });
      parentId = id;
    }
  }
  return result;
}
const limits = { maxBytes: 1024 * 1024, maxEvents: 128 };
const seed = {
  maxBytes: limits.maxBytes,
  tokenBudget: 32000,
  admittedKey: `send-${turns + prefixTurns - 1}`,
  beforeAdmittedUser: true,
};
function read(scope: (typeof scopes)[number]) {
  if (reader === "messages") {
    return readSessionTranscriptContextMessages(scope, (messages) => [...messages]);
  }
  if (reader === "seed") {
    return readSessionTranscriptContextSeed(scope, seed).messages;
  }
  return readSessionTranscriptModelContext(scope, undefined, limits).events;
}
const inspector = new Session();
let probe: DatabaseSync | undefined;
let admissionPort: MessagePort | undefined;
let measuring = false;
let statementCount = 0;
let navigationQueries = 0;
const statements = channel("openclaw.database.statement");
const observeStatement = (event: unknown) => {
  if (measuring) {
    statementCount += 1;
    if (
      (outbox || promptNotes) &&
      event &&
      typeof event === "object" &&
      "sql" in event &&
      typeof event.sql === "string" &&
      event.sql.includes("model_bytes")
    ) {
      navigationQueries++;
    }
  }
};
const pauses: number[] = [];
const observer = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    pauses.push(entry.duration);
  }
});
try {
  await importSqliteSessionRowsBatch(
    scopes.map((scope) => ({
      ...scope,
      entry: { sessionId: scope.sessionId, updatedAt: 1 },
      transcriptMtimeMs: 1,
      readTranscriptEvents: (append) => {
        for (const event of events(scope.sessionId)) {
          append(event);
        }
      },
    })),
  );
  await closeOpenClawAgentDatabasesAsync();
  const admission = new Promise<MessagePort>((resolve) => {
    parentPort!.once("message", resolve);
  });
  parentPort!.postMessage(storePath, []);
  const port = await admission;
  admissionPort = port;
  const { withSqliteDatabaseAdmissionExchange } =
    await import("../../src/infra/sqlite-database-admission-context.js");
  const { exchangeSqliteDatabaseAdmissions } =
    await import("../../src/infra/sqlite-worker-database-admission-relay.js");
  await withSqliteDatabaseAdmissionExchange(
    (records, location, create, observed) =>
      exchangeSqliteDatabaseAdmissions(port, records, location, create, observed),
    async () => {
      if (values["vfs-probe"]) {
        probe = new DatabaseSync(":memory:", { allowExtension: true });
        probe.loadExtension(path.resolve(values["vfs-probe"]), "sqlite3_bufprobe_init");
        probe.prepare("SELECT buf696_target(?, 1)").get(storePath);
      }
      if (promptNotes) {
        writePromptNote(scopes[0]!);
      }
      const firstStart = performance.now();
      let latest = read(scopes[0]!);
      const firstReadMs = performance.now() - firstStart;
      const golden = JSON.stringify(latest);
      for (let index = 0; index < warmups; index++) {
        const scope = scopes[index % sessions]!;
        if (outbox) {
          writeOutbox(scope);
        }
        if (promptNotes) {
          writePromptNote(scope);
        }
        read(scope);
      }
      await setImmediate();
      observer.observe({ entryTypes: ["gc"] });
      if (values.mode === "allocation") {
        await startCollectedHeapSampling(inspector, 32768);
      }
      const loadBefore = os.loadavg();
      const latencies: number[] | undefined = values.mode === "timing" ? [] : undefined;
      statements.subscribe(observeStatement);
      const beforeCpu = process.threadCpuUsage();
      const started = performance.now();
      const sqliteReadSamples: unknown[] = [];
      let eventCount = 0;
      for (let index = 0; index < iterations; index++) {
        const scope = scopes[index % sessions]!;
        if (outbox) {
          writeOutbox(scope);
        }
        if (promptNotes) {
          writePromptNote(scope);
        }
        if (probe) {
          withOpenClawAgentDatabaseReadOnly(
            ({ db }) => {
              db.exec("PRAGMA mmap_size=0; PRAGMA cache_size=-2048; PRAGMA shrink_memory");
            },
            { agentId: "main", path: storePath, env },
          );
        }
        probe?.prepare("SELECT buf696_reset()").get();
        measuring = true;
        const readStart = latencies ? performance.now() : 0;
        latest = read(scope);
        latencies?.push(performance.now() - readStart);
        measuring = false;
        if (probe) {
          sqliteReadSamples.push(
            JSON.parse(String(probe.prepare("SELECT buf696_io() AS io").get()!.io)),
          );
        }
        eventCount += latest.length;
      }
      const wallMs = performance.now() - started;
      const cpu = process.threadCpuUsage(beforeCpu);
      const sampled =
        values.mode === "allocation"
          ? await inspector.post("HeapProfiler.stopSampling")
          : undefined;
      await setImmediate();
      await setImmediate();
      observer.disconnect();
      if (promptNotes && !notedEventJson.get(scopes[0]!.sessionId)?.includes('"native-turn:a"')) {
        writePromptNote(scopes[0]!);
      }
      assert.equal(JSON.stringify(read(scopes[0]!)), golden);
      const allocatedBytes = sampled ? sumSampledHeapBytes(sampled.profile.head) : undefined;
      const result = {
        mode: values.mode,
        reader,
        node: process.version,
        iterations,
        sessions,
        turns,
        prefixTurns,
        resultBytes,
        sqliteReadSamples: probe ? sqliteReadSamples : undefined,
        limits: reader === "model" ? limits : reader === "seed" ? seed : undefined,
        ownerSha256: hash("sha256", readFileSync(sourceUrl)),
        navigationSha256: hash("sha256", readFileSync(navigationFile ?? navigationUrl)),
        eventCount,
        statementCount,
        outboxWrites: outbox ? { turns: iterations, navigationQueries } : undefined,
        promptNotes: promptNotes ? { notes: iterations, navigationQueries } : undefined,
        eventsPerRead: latest.length,
        firstSessionEventBytes: Buffer.byteLength(golden),
        firstSessionEventSha256: hash("sha256", golden),
        firstReadMs: latencies ? firstReadMs : undefined,
        readMs: latencies ? summarizeBenchmarkTimings(latencies) : undefined,
        wallMs: values.mode === "timing" ? wallMs : undefined,
        cpuMs: values.mode === "timing" ? (cpu.user + cpu.system) / 1000 : undefined,
        [outbox ? "cpuUsPerIteration" : "cpuUsPerRead"]:
          values.mode === "timing" ? (cpu.user + cpu.system) / iterations : undefined,
        allocatedBytes,
        [outbox ? "allocatedBytesPerIteration" : "allocatedBytesPerRead"]:
          allocatedBytes === undefined ? undefined : allocatedBytes / iterations,
        gcMs: values.mode === "timing" ? pauses.reduce((sum, pause) => sum + pause, 0) : undefined,
        gcCount: values.mode === "timing" ? pauses.length : undefined,
        gcMaxMs: values.mode === "timing" ? Math.max(0, ...pauses) : undefined,
        memory: process.memoryUsage(),
        loadBefore,
        loadAfter: os.loadavg(),
      };
      writeFileSync(path.join(output, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
      if (sampled) {
        writeFileSync(path.join(output, "allocation.heapprofile"), JSON.stringify(sampled.profile));
      }
      console.log(JSON.stringify(result));
    },
  );
} finally {
  statements.unsubscribe(observeStatement);
  probe?.prepare("SELECT buf696_restore()").get();
  probe?.close();
  observer.disconnect();
  inspector.disconnect();
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  await drainGlobalSingletonLifecycleState();
  admissionPort?.close();
  parentPort?.close();
}
