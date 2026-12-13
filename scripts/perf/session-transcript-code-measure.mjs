// Synthetic worker proof: node --import ./scripts/tsx.mjs scripts/perf/session-transcript-code-measure.mjs --output <new-directory> --baseline-ref <commit> --samples 5 --snapshots
// Alternate baseline/candidate order; each task kind gets a fresh isolate in each prewarm mode.
// Timings finish before forced GC. Snapshots use the committed aggregate-only code analyzer.
// Warm allocation/CPU proof (Node 26.12+): add --messages 1024 --payload-bytes 2048
// --iterations 2000 --warmup 20 --prewarm false --task-kind transcript-hydration.
// Add --sessions 16 to rotate long transcripts; repeat --task-kind for compaction-context,
// recent-active-events, model-context, history-page, history-range, export-snapshot,
// transcript-search, cold-metadata or cold-storage-inventory (hot-fixture lookups, not restore).
// V8 allocation counters and natural GC reclamation are measured inside the real worker;
// first/last replies are compared across arms outside measured work. No Gateway claims.
// Accept reduced allocation/CPU with byte/order-identical replies and no material adverse
// matched timing/GC result; run --control before treating noisy tails as regressions.
// Separate GC diagnosis: add --gc-details to save per-collection heap-space snapshots;
// launch Node with --trace-gc --trace-incremental-marking to record collection reasons.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { MessageChannel, Worker } from "node:worker_threads";

const { values } = parseArgs({
  options: {
    output: { type: "string" },
    "baseline-ref": { type: "string" },
    "baseline-dir": { type: "string" },
    "baseline-file": { type: "string", multiple: true },
    "task-kind": { type: "string", multiple: true },
    prewarm: { type: "string", default: "both" },
    samples: { type: "string", default: "5" },
    control: { type: "boolean", default: false },
    snapshots: { type: "boolean", default: false },
    "gc-details": { type: "boolean", default: false },
    messages: { type: "string", default: "2" },
    sessions: { type: "string", default: "1" },
    "payload-bytes": { type: "string", default: "0" },
    iterations: { type: "string", default: "0" },
    warmup: { type: "string", default: "20" },
  },
});
assert(values.output, "--output is required");
assert(
  !(values["baseline-ref"] && values["baseline-dir"]),
  "Choose --baseline-ref or --baseline-dir",
);
assert(
  !values.control || values["baseline-ref"] || values["baseline-dir"],
  "--control requires a baseline",
);
assert(["both", "true", "false"].includes(values.prewarm), "--prewarm must be both, true or false");
const output = path.resolve(values.output);
const root = fileURLToPath(new URL("../../", import.meta.url));
const samples = Number(values.samples);
assert(Number.isSafeInteger(samples) && samples > 0);
const messageCount = Number(values.messages);
const sessionCount = Number(values.sessions);
assert(Number.isSafeInteger(sessionCount) && sessionCount > 0, "--sessions must be positive");
const payloadBytes = Number(values["payload-bytes"]);
const iterations = Number(values.iterations);
const warmup = Number(values.warmup);
for (const count of [messageCount, payloadBytes, iterations, warmup]) {
  assert(Number.isSafeInteger(count) && count >= 0, "Counts must be nonnegative integers");
}
assert(messageCount >= 2, "--messages must be at least two");
await fs.mkdir(output);
for (const directory of ["home", "state", "tmp"]) {
  await fs.mkdir(path.join(output, directory));
}
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const candidateHead = git("rev-parse", "HEAD").trim();
const diff = git("diff", values["baseline-ref"] ?? "HEAD", "--", "src", "packages");
const removedSources = new Set(
  git(
    "diff",
    "--no-renames",
    "--name-only",
    "--diff-filter=D",
    values["baseline-ref"] ?? "HEAD",
    "--",
    "src",
    "packages",
  )
    .trim()
    .split("\n"),
);
const changedSources = new Set(
  [
    git("diff", "--name-only", values["baseline-ref"] ?? "HEAD", "--", "src", "packages"),
    git("ls-files", "--others", "--exclude-standard", "--", "src", "packages"),
  ].flatMap((files) => files.trim().split("\n").filter(Boolean)),
);
const candidateSources = Object.fromEntries(
  await Promise.all(
    [...changedSources].map(async (file) => {
      if (removedSources.has(file)) {
        return [file, null];
      }
      const bytes = await fs.readFile(path.join(root, file));
      return [file, createHash("sha256").update(bytes).digest("hex")];
    }),
  ),
);
let baselineDir = values["baseline-dir"] ? path.resolve(values["baseline-dir"]) : undefined;
let baselineFiles = values["baseline-file"] ?? [];
let baselineRef;
if (values["baseline-ref"]) {
  baselineRef = git("rev-parse", "--verify", `${values["baseline-ref"]}^{commit}`).trim();
  baselineDir = path.join(output, "baseline-source");
  baselineFiles = git("diff", "--name-only", baselineRef, "--", "src", "packages")
    .trim()
    .split("\n")
    .filter(Boolean);
  // New candidate modules have no baseline bytes and are unreachable from the old import edges.
  const baselinePaths = new Set(
    git("ls-tree", "-r", "--name-only", baselineRef, "--", ...baselineFiles)
      .trim()
      .split("\n"),
  );
  const captured = [];
  for (const file of baselineFiles) {
    if (!baselinePaths.has(file)) {
      continue;
    }
    const source = git("show", `${baselineRef}:${file}`);
    await fs.mkdir(path.dirname(path.join(baselineDir, file)), { recursive: true });
    await fs.writeFile(path.join(baselineDir, file), source);
    captured.push(file);
  }
  baselineFiles = captured;
}
assert(
  !baselineDir || baselineFiles.length,
  "Baseline needs changed files or --baseline-file selections",
);
const transformedFiles = { baseline: [], candidate: [] };
let compiler;
async function prepareSources(sourceRoot, side, files) {
  const directory = path.join(output, `prepared-${side}-source`);
  for (const file of files) {
    const input = await fs.readFile(path.join(sourceRoot, file), "utf8");
    let source = input;
    try {
      stripTypeScriptTypes(input);
    } catch (error) {
      if (error.code !== "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") {
        throw error;
      }
      // Parameter properties need the repository's compiler. Keep it outside measured isolates.
      compiler ??= await import("esbuild");
      source = compiler.transformSync(input, {
        loader: "ts",
        format: "esm",
        target: "esnext",
        sourcefile: path.join(root, file),
        tsconfigRaw: JSON.parse(await fs.readFile(path.join(root, "tsconfig.json"), "utf8")),
      }).code;
      transformedFiles[side].push(file);
    }
    await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await fs.writeFile(path.join(directory, file), source);
  }
  return directory;
}
const candidateFiles = baselineFiles.filter((file) => !removedSources.has(file));
const preparedBaselineDir = baselineDir
  ? await prepareSources(baselineDir, "baseline", baselineFiles)
  : undefined;
const preparedCandidateDir = candidateFiles.length
  ? await prepareSources(root, "candidate", candidateFiles)
  : undefined;
const env = {
  PATH: process.env.PATH,
  HOME: path.join(output, "home"),
  OPENCLAW_HOME: path.join(output, "home"),
  OPENCLAW_STATE_DIR: path.join(output, "state"),
  TMPDIR: path.join(output, "tmp"),
  OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
};
Object.assign(process.env, env);
// Setup uses the writable production owners, outside all worker timing/retention windows.
const { runOpenClawAgentWriteTransaction, closeOpenClawAgentDatabasesAsync } =
  await import("../../src/state/openclaw-agent-db.js");
const { writeSessionEntry } =
  await import("../../src/config/sessions/session-accessor.sqlite-entry-store.js");
const { appendTranscriptEventsInTransaction } =
  await import("../../src/config/sessions/session-accessor.sqlite-transcript-store.js");
const { waitForSessionTranscriptProjection } =
  await import("../../src/config/sessions/session-transcript-reconcile.js");
const { CURRENT_SESSION_VERSION } = await import("../../src/agents/sessions/session-manager.js");
const scopes = Array.from({ length: sessionCount }, (_, index) => ({
  agentId: "main",
  databaseAgentId: "main",
  env,
  sessionId: `synthetic-borrower-session-${index}`,
  sessionKey: `agent:main:synthetic-borrower-session-${index}`,
}));
const timestamp = "2026-01-01T00:00:00.000Z";
const createEvents = (scope) => [
  {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id: scope.sessionId,
    cwd: "/synthetic",
    timestamp,
  },
  ...Array.from({ length: messageCount }, (_, index) => {
    const text = `Synthetic ${index}: ` + "x".repeat(payloadBytes);
    const turn = Math.floor(index / 4);
    const messages = [
      { role: "user", content: text, timestamp: index },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: `call-${turn}`, name: "read", arguments: { text } }],
        provider: "synthetic",
        model: "synthetic",
        api: "synthetic",
        stopReason: "toolUse",
        timestamp: index,
      },
      {
        role: "toolResult",
        toolCallId: `call-${turn}`,
        toolName: "read",
        content: [{ type: "text", text }],
        isError: false,
        timestamp: index,
      },
      {
        role: "assistant",
        content: [{ type: "text", text }],
        provider: "synthetic",
        model: "synthetic",
        api: "synthetic",
        stopReason: "stop",
        timestamp: index,
      },
    ];
    return {
      type: "message",
      id: `synthetic-${index}`,
      parentId: index ? `synthetic-${index - 1}` : null,
      timestamp,
      message: messages[index % 4],
    };
  }),
];
let database;
let compressedRows = 0;
const fixtureHash = createHash("sha256");
try {
  for (const scope of scopes) {
    const events = createEvents(scope);
    fixtureHash.update(JSON.stringify(events));
    runOpenClawAgentWriteTransaction((opened) => {
      database = { agentId: opened.agentId, path: opened.path };
      writeSessionEntry(opened, scope.sessionKey, { sessionId: scope.sessionId, updatedAt: 1 });
      appendTranscriptEventsInTransaction(opened, scope, events);
      const count = opened.db
        .prepare(
          "SELECT count(*) AS count FROM transcript_events WHERE session_id = ? AND event_zstd IS NOT NULL",
        )
        .get(scope.sessionId).count;
      assert(typeof count === "number");
      compressedRows += count;
    }, scope);
    await waitForSessionTranscriptProjection(scope);
  }
  if (payloadBytes >= 1024) {
    assert.equal(
      compressedRows,
      messageCount * sessionCount,
      "Synthetic message payloads must be compressed",
    );
  }
} finally {
  await closeOpenClawAgentDatabasesAsync(env.OPENCLAW_STATE_DIR);
}
const { formatSqliteSessionFileMarker } =
  await import("../../src/config/sessions/legacy-sqlite-marker.js");
const { resolveSqliteTranscriptReadScope } =
  await import("../../src/config/sessions/session-accessor.sqlite-scope.js");
const limits = { maxEvents: 128, maxBytes: 1024 * 1024 };
const requests = scopes.map((scope) => {
  const target = {
    ...scope,
    storePath: database.path,
    sessionFile: formatSqliteSessionFileMarker({ ...scope, storePath: database.path }),
  };
  const resolvedScope = resolveSqliteTranscriptReadScope(target);
  return {
    prewarm: { kind: "prewarm", env, database },
    "transcript-hydration": {
      kind: "transcript-hydration",
      database,
      target,
      resolvedScope,
      limits,
    },
    "compaction-context": {
      kind: "transcript-hydration",
      database,
      target,
      resolvedScope,
      limits: { compaction: true },
    },
    "recent-active-events": {
      kind: "recent-active-events",
      database,
      target,
      resolvedScope,
      maxEvents: 128,
    },
    "model-context": { kind: "model-context", target, limits },
    "session-entry-read": { kind: "session-entry-read", database, scope: target },
    "session-entry-list": {
      kind: "session-entry-list",
      database,
      scope: { agentId: scope.agentId, storePath: database.path, env, projection: "list" },
    },
    "history-page": {
      kind: "history-page",
      database,
      target: { transcript: target },
      request: {
        kind: "recent-page",
        params: { target, options: { maxMessages: 128, maxBytes: 1024 * 1024 } },
      },
    },
    "history-range": {
      kind: "history-page",
      database,
      target: { transcript: target },
      request: {
        kind: "history-event-page",
        params: { target, options: { offset: 0, maxMessages: 128, maxBytes: 1024 * 1024 } },
      },
    },
    "export-snapshot": {
      kind: "session-entry",
      mode: "snapshot",
      includeOriginalMessages: true,
      absPath: target.sessionFile,
      options: target,
    },
    "cold-metadata": { kind: "cold-metadata", database, env, sessionId: scope.sessionId },
    "cold-storage-inventory": { kind: "cold-storage-inventory", database, env },
    "transcript-search": {
      kind: "transcript-search",
      database,
      params: { ...target, query: "Synthetic", limit: 128, order: "recent" },
    },
  };
});
const kinds = values["task-kind"] ?? [
  "prewarm",
  "session-entry-read",
  "session-entry-list",
  "history-page",
];
for (const kind of kinds) {
  assert(Object.hasOwn(requests[0], kind), `Unknown --task-kind ${kind}`);
}
const modes = values.prewarm === "both" ? [false, true] : [values.prewarm === "true"];
const report = {
  node: process.version,
  candidateHead,
  candidateSources,
  baselineRef,
  baselineDir,
  baselineFiles,
  preparedSources: {
    baseline: preparedBaselineDir,
    candidate: preparedCandidateDir,
    transformedFiles,
    ...(compiler ? { compiler: `esbuild ${compiler.version}` } : {}),
  },
  diffSha256: createHash("sha256").update(diff).digest("hex"),
  fixture: {
    sessions: sessionCount,
    messages: messageCount,
    payloadBytes,
    compressedRows,
    sha256: fixtureHash.digest("hex"),
  },
  limitations: [
    "Synthetic production worker boundary; Gateway concurrency is separate proof",
    "Forced-GC retention is not allocation churn or natural-GC latency",
    "Code analyzer retained rows overlap; use its total union, never sum rows",
  ],
  iterations,
  warmup,
  results: [],
};
const digests = new Map();
function digest(value) {
  const bytes = JSON.stringify(value, (_key, item) => (item instanceof Map ? [...item] : item));
  return createHash("sha256").update(bytes).digest("hex");
}
for (let sample = 0; sample < samples; sample++) {
  for (const prewarmHistory of modes) {
    for (const kind of kinds) {
      const sides = baselineDir
        ? sample % 2
          ? ["candidate", "baseline"]
          : ["baseline", "candidate"]
        : ["candidate"];
      for (const side of sides) {
        const diagnostics = new MessageChannel();
        const tasks = new MessageChannel();
        const ready = Promise.withResolvers();
        const taskReady = Promise.withResolvers();
        const pending = new Map();
        let sequence = 0;
        void taskReady.promise.catch(() => {});
        const hostLoad = { loadavg: os.loadavg(), freeMemory: os.freemem() };
        const started = performance.now();
        const worker = new Worker(new URL("./worker-module-graphs-worker.mjs", import.meta.url), {
          workerData: {
            name: "session-transcript",
            entry: new URL(
              "../../src/config/sessions/session-transcript.worker.ts",
              import.meta.url,
            ).href,
            prewarmHistory,
            captureGc: iterations > 0,
            gcDetails: values["gc-details"]
              ? path.join(output, `${sample}-${prewarmHistory}-${kind}-${side}-gc.json`)
              : undefined,
            diagnostics: diagnostics.port2,
            baselineDir:
              values.control || side === "baseline" ? preparedBaselineDir : preparedCandidateDir,
            baselineFiles: values.control || side === "baseline" ? baselineFiles : candidateFiles,
          },
          transferList: [diagnostics.port2],
          env,
        });
        const fail = (error) => {
          ready.reject(error);
          taskReady.reject(error);
          for (const promise of pending.values()) {
            promise.reject(error);
          }
        };
        worker.on("error", fail);
        const timeout = setTimeout(() => fail(new Error("Worker measurement timed out")), 900000);
        diagnostics.port1.on("message", (message) => {
          if (message.ready) {
            ready.resolve();
          } else {
            const promise = pending.get(message.id);
            pending.delete(message.id);
            if (message.error) {
              promise?.reject(new Error(message.error));
            } else {
              promise?.resolve(message.value);
            }
          }
        });
        tasks.port1.on("message", (message) => {
          if (message.status === "ready") {
            taskReady.resolve();
          } else if (message.status === "request") {
            assert.equal(message.value, "transcript-index-status");
            // Fixture projection settled before worker startup; no writer runs during measurement.
            tasks.port1.postMessage({
              taskId: message.taskId,
              responseId: message.id,
              input: false,
            });
          } else if (message.status !== "consumed" && message.status !== "notification") {
            const promise = pending.get(message.taskId);
            pending.delete(message.taskId);
            if (message.status === "ok") {
              promise?.resolve(message.value);
            } else {
              promise?.reject(new Error(message.error));
            }
          }
        });
        try {
          await ready.promise;
          worker.postMessage({ type: "openclaw.worker-task-port", port: tasks.port2 }, [
            tasks.port2,
          ]);
          await taskReady.promise;
          const coldReadyMs = performance.now() - started;
          const requestPage = async (input) => {
            const id = ++sequence;
            const task = Promise.withResolvers();
            pending.set(id, task);
            tasks.port1.postMessage({
              taskId: id,
              input,
              interactive: true,
              nativeSections: new SharedArrayBuffer(4),
              taskContext: { deletedAgentDatabaseFences: [] },
            });
            const reply = await task.promise;
            if (!reply.ok) {
              throw new Error(JSON.stringify(reply));
            }
            return reply.value;
          };
          const requestTask = async (sessionIndex) => {
            const input = requests[sessionIndex][kind];
            const first = await requestPage(input);
            if (kind !== "session-entry-list") {
              return first;
            }
            const entries = first.entries;
            let afterSessionKey = first.nextSessionKey;
            while (afterSessionKey !== undefined) {
              const page = await requestPage({
                ...input,
                scope: { ...input.scope, afterSessionKey },
              });
              entries.push(...page.entries);
              afterSessionKey = page.nextSessionKey;
            }
            return { kind, entries };
          };
          const diagnostic = (operation) => {
            const id = ++sequence;
            const reply = Promise.withResolvers();
            pending.set(id, reply);
            diagnostics.port1.postMessage({ id, operation });
            return reply.promise;
          };
          const verifyReply = (reply, sessionIndex) => {
            const scope = scopes[sessionIndex];
            if (kind === "session-entry-read") {
              assert.equal(reply.entry?.sessionId, scope.sessionId);
            } else if (kind === "session-entry-list") {
              assert.equal(reply.entries.length, sessionCount);
            } else if (kind === "history-page") {
              assert.equal(reply.result.messages.length, Math.min(messageCount, 128));
            } else if (kind === "history-range") {
              assert.equal(reply.result.events.length, Math.min(messageCount, 128));
            } else if (kind === "export-snapshot") {
              assert.equal(reply.snapshot.events.length, messageCount + 1);
              assert.equal(reply.snapshot.events[0].id, scope.sessionId);
              assert.equal(reply.snapshot.events.at(-1).id, `synthetic-${messageCount - 1}`);
            } else if (kind === "cold-metadata") {
              assert.deepEqual(reply, { kind, archive: undefined });
            } else if (kind === "cold-storage-inventory") {
              assert.equal(reply.hotTranscripts, sessionCount);
              assert.equal(reply.coldTranscripts, 0);
            } else if (kind === "transcript-search") {
              assert(reply.result.hits.length > 0, "Search fixture must produce indexed hits");
              assert(reply.result.hits.every((hit) => hit.sessionId === scope.sessionId));
            } else if (kind === "prewarm") {
              assert.deepEqual(reply, { kind: "prewarm" });
            } else if (kind === "transcript-hydration" || kind === "compaction-context") {
              assert.equal(reply.kind, "bounded");
              const selected =
                kind === "compaction-context" ? messageCount : Math.min(messageCount, 128);
              assert.equal(reply.snapshot.events.length, selected + 1);
              assert.equal(reply.snapshot.events[0].id, scope.sessionId);
              assert.equal(reply.snapshot.events[1].id, `synthetic-${messageCount - selected}`);
              assert.equal(reply.snapshot.events.at(-1).id, `synthetic-${messageCount - 1}`);
            } else if (kind === "recent-active-events") {
              const selected = Math.min(messageCount, 128);
              assert.equal(reply.events.length, selected);
              assert.equal(reply.events[0].id, `synthetic-${messageCount - selected}`);
              assert.equal(reply.events.at(-1).id, `synthetic-${messageCount - 1}`);
            } else {
              assert(reply.events.length > 0);
              assert.equal(reply.events.at(-1).id, `synthetic-${messageCount - 1}`);
            }
            const key = `${kind}:${sessionIndex}`;
            const actualDigest = digest(reply);
            const expectedDigest = digests.get(key) ?? actualDigest;
            digests.set(key, expectedDigest);
            assert.equal(actualDigest, expectedDigest, `${key} result changed`);
          };
          const taskStarted = performance.now();
          const firstReply = await requestTask(0);
          const firstTaskMs = performance.now() - taskStarted;
          verifyReply(firstReply, 0);
          // Establish each session's byte/order contract before measuring round-robin work.
          for (let sessionIndex = 1; sessionIndex < sessionCount; sessionIndex++) {
            verifyReply(await requestTask(sessionIndex), sessionIndex);
          }
          let measured;
          if (iterations) {
            for (let index = 0; index < warmup; index++) {
              await requestTask(index % sessionCount);
            }
            const before = await diagnostic("begin");
            const lastReplies = new Map();
            const measuredStarted = performance.now();
            for (let index = 0; index < iterations; index++) {
              const sessionIndex = index % sessionCount;
              lastReplies.set(sessionIndex, await requestTask(sessionIndex));
            }
            const elapsedMs = performance.now() - measuredStarted;
            measured = await diagnostic("end");
            for (const [sessionIndex, reply] of lastReplies) {
              verifyReply(reply, sessionIndex);
            }
            measured = {
              ...measured,
              elapsedMs,
              iterations,
              cpuUsPerTask: (measured.cpuMs * 1000) / iterations,
              allocatedBytesPerTask: measured.allocatedBytes / iterations,
              reclaimedBytes: measured.gcReclaimedBytes,
              beforeMemory: before.memory,
            };
            measured.reclaimedBytesPerTask = measured.reclaimedBytes / iterations;
          }
          const label = `${sample}-${prewarmHistory ? "prewarmed" : "cold"}-${kind}-${side}`;
          const inspect = Promise.withResolvers();
          pending.set(++sequence, inspect);
          diagnostics.port1.postMessage({
            id: sequence,
            operation: "inspect",
            ...(values.snapshots ? { snapshot: path.join(output, `${label}.heapsnapshot`) } : {}),
          });
          const retained = await inspect.promise;
          await worker.terminate();
          let codeAnalysis;
          if (retained.snapshot) {
            // No snapshot-derived names are approved for output; aggregate labels stay redacted.
            codeAnalysis = JSON.parse(
              execFileSync(
                process.execPath,
                [
                  path.join(root, "scripts/heap-snapshot-diff.mjs"),
                  "--code-by-script",
                  retained.snapshot,
                  "--top",
                  "10",
                ],
                { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
              ),
            );
            await fs.writeFile(
              path.join(output, `${label}.code.json`),
              JSON.stringify(codeAnalysis, null, 2),
            );
          }
          const result = {
            sample,
            side,
            kind,
            prewarmHistory,
            hostLoad,
            coldReadyMs,
            firstTaskMs,
            coldTaskMs: coldReadyMs + firstTaskMs,
            ...retained,
            resultDigests: scopes.map((_, sessionIndex) => digests.get(`${kind}:${sessionIndex}`)),
            measured,
            hostLoadAfter: { loadavg: os.loadavg(), freeMemory: os.freemem() },
            ...(codeAnalysis ? { codeAnalysis } : {}),
          };
          report.results.push(result);
          await fs.writeFile(path.join(output, "results.json"), JSON.stringify(report, null, 2));
          console.log(
            JSON.stringify({
              sample,
              side,
              kind,
              prewarmHistory,
              coldReadyMs,
              firstTaskMs,
              measured,
              heapBytes: retained.heap.used_heap_size,
              code: retained.code,
              scripts: retained.scriptCount,
            }),
          );
        } finally {
          clearTimeout(timeout);
          await worker.terminate();
          diagnostics.port1.close();
          tasks.port1.close();
        }
      }
    }
  }
}
