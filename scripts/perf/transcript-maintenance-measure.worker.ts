import assert from "node:assert/strict";
import { createCipheriv, hash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { Session } from "node:inspector/promises";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import type { StatementSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { serialize } from "node:v8";
import {
  MessageChannel,
  parentPort,
  receiveMessageOnPort,
  Worker,
  workerData,
  type MessagePort,
} from "node:worker_threads";
import zlib from "node:zlib";
import type { CodeModeStoreWrites } from "../../src/agents/code-mode-session-store-replay.js";
import type {
  SessionTranscriptMaintenanceCheckpoint,
  SessionTranscriptMaintenanceFacts,
  SessionTranscriptMaintenanceRead,
} from "../../src/config/sessions/session-transcript-hydration.types.js";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";

type Options = {
  variant: "baseline" | "candidate";
  history: "all-matching" | "mixed" | "mixed-pairs" | "messages";
  payload: "random" | "compressed";
  iterations: number;
  sessions: number;
  events: number;
  eventBytes: number;
  backgroundMiB: number;
  allocations: boolean;
  owner?: string;
  profileDir?: string;
  fixtureRoot?: string;
  phase: string;
};
type Command =
  | { kind: "read"; request: SessionTranscriptMaintenanceRead; trace?: boolean }
  | { kind: "begin"; phase: string }
  | { kind: "end"; phase: string }
  | { kind: "append" }
  | { kind: "close" };
type Reply = {
  error?: string;
  fixture?: Record<string, unknown>;
  expectedStoreDigest?: string;
  workerMs?: number;
  workerCpuMs?: number;
  sendMs?: number;
  sendCpuMs?: number;
  physicalReadBytes?: number;
  replyBytes?: number;
  sqlTextBytes?: number;
  sqlBlobBytes?: number;
  sqlRows?: number;
  bodyReads?: number;
  replayBodyReads?: number;
  replayBodyStatements?: number;
  zstdDecodes?: number;
  zstdDecodedBytes?: number;
  allocatedBytes?: number;
};
type Projection = Map<string, { json: string; networkContent: boolean }>;
const cpuMs = (value: NodeJS.CpuUsage) => (value.user + value.system) / 1000;
const storeDigest = (projection: Projection) =>
  hash("sha256", JSON.stringify([...projection]), "hex");
const ownerUrl = new URL(
  "../../src/config/sessions/session-transcript-maintenance-read.ts",
  import.meta.url,
);
const fixtureDatabaseName = "agent.sqlite";

function summarize(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b);
  return {
    min: sorted[0],
    p50: sorted[Math.floor(sorted.length * 0.5)],
    p95: sorted[Math.floor(sorted.length * 0.95)],
    max: sorted.at(-1),
    samples: sorted.length,
  };
}

export async function measureCodeModeMaintenance(options: Options) {
  assert(options.events > 1 && options.eventBytes >= 512);
  await mkdir(path.resolve(".local"), { recursive: true });
  const root = options.fixtureRoot
    ? path.resolve(options.fixtureRoot)
    : await mkdtemp(path.resolve(".local/maintenance-store-"));
  const manifestPath = path.join(root, "maintenance-fixture.json");
  const manifest = {
    format: "openclaw-transcript-maintenance-v3",
    history: options.history,
    payload: options.payload,
    events: options.events,
    eventBytes: options.eventBytes,
    sessions: options.sessions,
    backgroundMiB: options.backgroundMiB,
  };
  let reuse = false;
  if (options.fixtureRoot) {
    try {
      await mkdir(root);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
        throw error;
      }
      assert.deepEqual(
        JSON.parse(await readFile(manifestPath, "utf8")),
        manifest,
        "Fixture root does not match these inputs. Use a fresh --fixture-root.",
      );
      assert(
        (await stat(path.join(root, fixtureDatabaseName))).isFile(),
        "Fixture root is missing its SQLite database",
      );
      reuse = true;
    }
  }
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { options, root, port: port2, reuse },
    transferList: [port2],
  });
  const call = async (command?: Command): Promise<Reply> => {
    const pending = once(worker, "message");
    if (command) {
      worker.postMessage(command, []);
    }
    const [reply]: [Reply] = (await pending) as [Reply];
    assert.equal(reply.error, undefined);
    return reply;
  };
  const ready = call();
  const { collectCodeModeStoreWrites } =
    await import("../../src/agents/code-mode-session-store-replay.js");
  const { stringifyCodeModeJsonSafe } = await import("../../src/agents/code-mode-json.js");
  const { createMainThreadStallMonitor, runWithMainThreadTask } =
    await import("../../src/infra/main-thread-stall.js");
  const monitor = createMainThreadStallMonitor();
  const apply = (facts: SessionTranscriptMaintenanceFacts, initial: Projection): Projection => {
    const writes: CodeModeStoreWrites =
      facts.store?.writes ?? collectCodeModeStoreWrites(facts.events ?? []);
    const result = new Map(facts.store?.incremental ? initial : undefined);
    for (const [key, write] of writes.get(null) ?? []) {
      if (write) {
        result.set(key, {
          json: stringifyCodeModeJsonSafe(write.value),
          networkContent: write.networkContent,
        });
      } else {
        result.delete(key);
      }
    }
    return result;
  };
  const receive = (initial: Projection) =>
    runWithMainThreadTask(
      "sessions.transcript-maintenance.measure",
      () => {
        const cpu = process.threadCpuUsage();
        const started = performance.now();
        const message = receiveMessageOnPort(port1);
        assert(message, "Worker signaled before enqueueing its reply");
        const received = performance.now();
        const facts: SessionTranscriptMaintenanceFacts = message.message;
        const projection = apply(facts, initial);
        return {
          facts,
          projection,
          receiveMs: received - started,
          applyMs: performance.now() - received,
          mainMs: performance.now() - started,
          mainCpuMs: cpuMs(process.threadCpuUsage(cpu)),
        };
      },
      "receive-and-apply",
    );
  try {
    const { fixture, expectedStoreDigest } = await ready;
    assert(fixture && typeof fixture.matchingEntries === "number", "Missing fixture entry count");
    assert(expectedStoreDigest, "Missing fixture store digest");
    let expectedDigest = expectedStoreDigest;
    if (options.fixtureRoot && !reuse) {
      await writeFile(manifestPath, JSON.stringify(manifest));
    }
    const leaf = `event-${options.events - 2}`;
    const request = (
      leafEntryId: string,
      checkpoint?: SessionTranscriptMaintenanceCheckpoint,
    ): SessionTranscriptMaintenanceRead =>
      options.variant === "baseline"
        ? { operation: "custom-branch", customType: "openclaw.code-mode-store", leafEntryId }
        : { operation: "code-mode-store", leafEntryId, checkpoint };
    await call({ kind: "read", request: request(leaf) });
    const {
      projection: initialProjection,
      facts: { version },
    } = receive(new Map());
    assert.equal(storeDigest(initialProjection), expectedDigest);
    assert(version?.generation && version.rawSeq !== null);
    const checkpoint = {
      generation: version.generation,
      rawSeq: version.rawSeq,
      leafEntryId: leaf,
    };
    const phases: Record<string, unknown> = {};
    for (const phase of ["cold-replay", "unchanged", "append"] as const) {
      if (options.phase !== "all" && phase !== options.phase) {
        continue;
      }
      if (phase === "append") {
        const appended = await call({ kind: "append" });
        assert(appended.expectedStoreDigest, "Missing appended store digest");
        expectedDigest = appended.expectedStoreDigest;
      }
      const selected = request(
        phase === "append" ? "appended-store" : leaf,
        phase === "cold-replay" ? undefined : checkpoint,
      );
      const trace = await call({ kind: "read", request: selected, trace: true });
      const { projection: censusProjection } = receive(initialProjection);
      assert.equal(storeDigest(censusProjection), expectedDigest);
      if (phase === "cold-replay") {
        assert(
          trace.bodyReads !== undefined && trace.bodyReads >= fixture.matchingEntries,
          "Full replay trace missed matching transcript bodies",
        );
        if (!options.owner) {
          assert(
            trace.replayBodyReads !== undefined && trace.replayBodyReads >= fixture.matchingEntries,
            "Full replay trace missed selected body rows",
          );
          assert(
            trace.replayBodyStatements !== undefined &&
              trace.replayBodyStatements > 0 &&
              trace.replayBodyStatements <= trace.replayBodyReads,
            "Full replay trace missed body statement starts",
          );
        }
        if (options.payload === "compressed") {
          assert(
            (trace.zstdDecodedBytes ?? 0) > 0,
            "Compressed full replay did not decode any Zstd payload bytes",
          );
        }
      }
      globalThis.gc?.();
      await setImmediate();
      const inspector = new Session();
      if (options.allocations) {
        await startCollectedHeapSampling(inspector, 4096);
      }
      if (options.profileDir) {
        if (!options.allocations) {
          inspector.connect();
        }
        await inspector.post("Profiler.enable");
        await inspector.post("Profiler.start");
      }
      await call({ kind: "begin", phase });
      const samples: Array<Record<string, number>> = [];
      const started = performance.now();
      const mainCpu = process.threadCpuUsage();
      for (let i = 0; i < options.iterations; i++) {
        const replayStarted = performance.now();
        const reply = await call({ kind: "read", request: selected });
        const { projection, receiveMs, applyMs, mainMs, mainCpuMs } = receive(initialProjection);
        const replayMs = performance.now() - replayStarted;
        assert.equal(storeDigest(projection), expectedDigest);
        samples.push({
          replayMs,
          receiveMs,
          applyMs,
          mainMs,
          mainCpuMs,
          workerMs: reply.workerMs!,
          workerCpuMs: reply.workerCpuMs!,
          sendMs: reply.sendMs!,
          sendCpuMs: reply.sendCpuMs!,
        });
      }
      const elapsedMs = performance.now() - started;
      const mainThreadCpuMs = cpuMs(process.threadCpuUsage(mainCpu));
      const workerMetrics = await call({ kind: "end", phase });
      const allocatedBytes = options.allocations
        ? sumSampledHeapBytes((await inspector.post("HeapProfiler.stopSampling")).profile.head)
        : undefined;
      if (options.profileDir) {
        const { profile } = await inspector.post("Profiler.stop");
        await mkdir(options.profileDir, { recursive: true });
        await writeFile(
          path.join(options.profileDir, `${options.variant}-${phase}-main.cpuprofile`),
          JSON.stringify(profile),
        );
      }
      if (options.allocations || options.profileDir) {
        inspector.disconnect();
      }
      phases[phase] = {
        trace,
        resultDigest: expectedDigest,
        resultKeys: censusProjection.size,
        verifiedSamples: samples.length,
        elapsedMs,
        mainThreadCpuMs,
        allocatedBytes,
        workerAllocatedBytes: workerMetrics.allocatedBytes,
        ...Object.fromEntries(
          Object.keys(samples[0]!).map((key) => [
            key,
            summarize(samples.map((sample) => sample[key]!)),
          ]),
        ),
        memory: process.memoryUsage(),
        stalls: monitor.drain(),
      };
    }
    console.log(
      JSON.stringify({
        workload: "code-mode-store",
        options,
        fixture,
        hostLoad: loadavg(),
        sourceSha256: hash("sha256", await readFile(options.owner ?? ownerUrl), "hex"),
        phases,
      }),
    );
    await call({ kind: "close" });
  } finally {
    monitor.stop();
    port1.close();
    await worker.terminate();
    if (!options.fixtureRoot) {
      await rm(root, { recursive: true, force: true });
    }
  }
}

async function runWorker() {
  const { options, root, port, reuse } = workerData as {
    options: Options;
    root: string;
    port: MessagePort;
    reuse: boolean;
  };
  assert(parentPort);
  if (options.owner) {
    const source = await readFile(options.owner, "utf8");
    registerHooks({
      load(url, context, nextLoad) {
        return url === ownerUrl.href
          ? { format: "module-typescript", source, shortCircuit: true }
          : nextLoad(url, context);
      },
    });
  }
  const env = { ...process.env, OPENCLAW_STATE_DIR: root, OPENCLAW_HOME: root };
  Object.assign(process.env, { OPENCLAW_STATE_DIR: root, OPENCLAW_HOME: root });
  const { setRuntimeConfigSnapshot } = await import("../../src/config/runtime-snapshot.js");
  setRuntimeConfigSnapshot({
    logging: { level: "silent", consoleLevel: "silent", file: path.join(root, "run.log") },
  });
  const agent = await import("../../src/state/openclaw-agent-db.js");
  const { runWithSqliteWorkerStateContext } =
    await import("../../src/infra/sqlite-worker-state-context.js");
  const { replaceSessionEntryInDatabase } =
    await import("../../src/config/sessions/session-accessor.sqlite-entry-mutation.js");
  const { replaceSqliteTranscriptEventsInTransaction, appendTranscriptEventsInTransaction } =
    await import("../../src/config/sessions/session-accessor.sqlite-transcript-store.js");
  const { readSessionTranscriptMaintenance } =
    await import("../../src/config/sessions/session-transcript-maintenance-read.js");
  const { readThreadDiskReadBytes } = await import("../../src/infra/thread-disk-io.js");
  const { requireNodeSqlite } = await import("../../src/infra/node-sqlite.js");
  await runWithSqliteWorkerStateContext({ environment: env }, async () => {
    const location = { agentId: "main", env, path: path.join(root, fixtureDatabaseName) };
    const database = agent.openOpenClawAgentDatabase(location);
    const target = {
      ...location,
      storePath: database.path,
      sessionId: "synthetic-maintenance",
      sessionKey: "agent:main:synthetic-maintenance",
    };
    const timestamp = "2026-01-01T00:00:00.000Z";
    const cipher = createCipheriv(
      "aes-256-ctr",
      Buffer.from(hash("sha256", "maintenance-synthetic", "hex"), "hex"),
      Buffer.alloc(16),
    );
    const randomBody = (bytes: number) =>
      cipher
        .update(Buffer.alloc(Math.ceil(bytes * 0.75)))
        .toString("base64")
        .slice(0, bytes);
    const structuredBody = (bytes: number) => {
      let text = "";
      for (let index = 0; text.length < bytes; index++) {
        const status = index % 5 === 0 ? "deferred" : "complete";
        text += `resource=workspace step=collect item=${index} status=${status} source=cache reference=${randomBody(24)} | `;
      }
      return text.slice(0, bytes);
    };
    const storeBody = options.payload === "compressed" ? structuredBody : randomBody;
    const header = (id: string) => ({
      type: "session",
      id,
      version: 3,
      timestamp,
      cwd: "/synthetic",
    });
    const storeType = "openclaw.code-mode-store";
    const storeEvent = (
      step: number,
      id: string,
      parentId: string | null,
      customType = storeType,
    ) => {
      const event = {
        type: "custom",
        id,
        parentId,
        timestamp,
        customType,
        data: { set: { key: { step, text: "" } }, delete: [], networkContent: { key: false } },
      };
      event.data.set.key.text = storeBody(
        Math.max(0, options.eventBytes - Buffer.byteLength(JSON.stringify(event))),
      );
      return event;
    };
    const expectedDigestFor = (event: ReturnType<typeof storeEvent>) =>
      storeDigest(
        new Map([
          [
            "key",
            {
              json: JSON.stringify(event.data.set.key),
              networkContent: event.data.networkContent.key,
            },
          ],
        ]),
      );
    const matchesPerPeriod = options.history === "mixed-pairs" ? 2 : 1;
    const period = matchesPerPeriod * 7;
    const history = Array.from({ length: options.events - 1 }, (_, i) => {
      const id = `event-${i}`;
      const parentId = i ? `event-${i - 1}` : null;
      const matches = options.history === "all-matching" || i % period >= period - matchesPerPeriod;
      if (!matches && options.history === "messages") {
        const event = {
          type: "message",
          id,
          parentId,
          timestamp,
          message: { role: "user", content: "", timestamp: i },
        };
        event.message.content = storeBody(
          Math.max(0, options.eventBytes - Buffer.byteLength(JSON.stringify(event))),
        );
        return event;
      }
      return storeEvent(i, id, parentId, matches ? storeType : "synthetic.replay-fixture");
    });
    const isStoreEntry = (
      event: (typeof history)[number] | undefined,
    ): event is ReturnType<typeof storeEvent> =>
      event !== undefined && "customType" in event && event.customType === storeType;
    const matchingEntries = history.filter(isStoreEntry);
    assert.equal(matchingEntries.length, options.history === "all-matching" ? history.length : 720);
    const matchingRuns = history.reduce(
      (runs, event, index) =>
        isStoreEntry(event) && !isStoreEntry(history[index - 1]) ? runs + 1 : runs,
      0,
    );
    assert.equal(matchingRuns, options.history === "all-matching" ? 1 : 720 / matchesPerPeriod);
    const expectedStore = matchingEntries.at(-1);
    assert(expectedStore);
    const entries = [header(target.sessionId), ...history];
    agent.runOpenClawAgentWriteTransaction(() => {
      replaceSessionEntryInDatabase(database, target.sessionKey, {
        sessionId: target.sessionId,
        updatedAt: 1,
      });
      replaceSqliteTranscriptEventsInTransaction(database, target, entries, {
        rebuildProjectionSynchronously: true,
        scheduleProjectionReconcile: false,
      });
    }, location);
    const compressedEntries =
      options.payload === "compressed"
        ? database.db
            .prepare(
              `SELECT count(*) AS compressed_entries FROM transcript_events
               WHERE session_id = ? AND event_json IS NULL AND length(event_zstd) > 0
                 AND navigation_json IS NOT NULL`,
            )
            .get(target.sessionId)?.compressed_entries
        : undefined;
    if (options.payload === "compressed") {
      assert.equal(
        compressedEntries,
        history.length,
        "Compressed fixture must store every entry as Zstd with navigation metadata",
      );
    }
    const eventJsonBytes = entries.reduce(
      (sum, event) => sum + Buffer.byteLength(JSON.stringify(event)),
      0,
    );
    const perSessionBytes = Math.ceil(
      (options.backgroundMiB * 1024 ** 2) / Math.max(1, options.sessions - 1),
    );
    for (let index = reuse ? options.sessions : 1; index < options.sessions; index++) {
      const sessionId = `background-${index}`;
      const scope = { ...target, sessionId, sessionKey: `agent:main:${sessionId}` };
      const background = [
        header(sessionId),
        ...Array.from({ length: Math.ceil(perSessionBytes / 32768) }, (_, i) => ({
          type: "custom",
          id: `background-event-${i}`,
          parentId: i ? `background-event-${i - 1}` : null,
          timestamp,
          customType: "synthetic.background",
          data: { payload: randomBody(32768) },
        })),
      ];
      agent.runOpenClawAgentWriteTransaction(() => {
        replaceSessionEntryInDatabase(database, scope.sessionKey, { sessionId, updatedAt: 1 });
        replaceSqliteTranscriptEventsInTransaction(database, scope, background, {
          rebuildProjectionSynchronously: true,
          scheduleProjectionReconcile: false,
        });
      }, location);
      if (index % 25 === 0) {
        database.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      }
      if (index % 250 === 0) {
        console.error(
          `Synthetic maintenance fixture: ${index}/${options.sessions - 1} background sessions`,
        );
      }
    }
    database.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    parentPort!.postMessage(
      {
        fixture: {
          events: options.events,
          customEntries: options.history === "messages" ? matchingEntries.length : history.length,
          matchingEntries: matchingEntries.length,
          matchingRuns,
          compressedEntries,
          eventJsonBytes,
          sessions: options.sessions,
          backgroundMiB: options.backgroundMiB,
          databaseBytes: (await stat(database.path)).size,
        },
        expectedStoreDigest: expectedDigestFor(expectedStore),
      },
      [],
    );
    const inspector = new Session();
    let done = false;
    while (!done) {
      const [command] = (await once(parentPort!, "message")) as [Command];
      try {
        if (command.kind === "close") {
          await agent.closeOpenClawAgentDatabasesAsync(root);
          const { closeOpenClawStateDatabaseAsync } =
            await import("../../src/state/openclaw-state-db.js");
          await closeOpenClawStateDatabaseAsync();
          done = true;
        } else if (command.kind === "append") {
          const appended = storeEvent(options.events, "appended-store", "cron-turn");
          agent.runOpenClawAgentWriteTransaction(
            () =>
              appendTranscriptEventsInTransaction(
                database,
                target,
                [
                  {
                    type: "message",
                    id: "cron-turn",
                    parentId: `event-${options.events - 2}`,
                    timestamp,
                    message: { role: "user", content: "Synthetic scheduled dashboard update" },
                  },
                  appended,
                ],
                { scheduleProjectionReconcile: false },
              ),
            location,
          );
          parentPort!.postMessage({ expectedStoreDigest: expectedDigestFor(appended) }, []);
          continue;
        } else if (command.kind === "begin") {
          globalThis.gc?.();
          if (options.allocations) {
            await startCollectedHeapSampling(inspector, 4096);
          }
          if (options.profileDir) {
            if (!options.allocations) {
              inspector.connect();
            }
            await inspector.post("Profiler.enable");
            await inspector.post("Profiler.start");
          }
        } else if (command.kind === "end") {
          const allocatedBytes = options.allocations
            ? sumSampledHeapBytes((await inspector.post("HeapProfiler.stopSampling")).profile.head)
            : undefined;
          if (options.profileDir) {
            const { profile } = await inspector.post("Profiler.stop");
            await mkdir(options.profileDir, { recursive: true });
            await writeFile(
              path.join(
                options.profileDir,
                `${options.variant}-${command.phase}-worker.cpuprofile`,
              ),
              JSON.stringify(profile),
            );
          }
          if (options.allocations || options.profileDir) {
            inspector.disconnect();
          }
          parentPort!.postMessage({ allocatedBytes }, []);
          continue;
        } else {
          const metrics = {
            sqlTextBytes: 0,
            sqlBlobBytes: 0,
            sqlRows: 0,
            bodyReads: 0,
            replayBodyReads: 0,
            replayBodyStatements: 0,
            zstdDecodes: 0,
            zstdDecodedBytes: 0,
          };
          const startReplayBodyRead = (statement: StatementSync) => {
            const sql = statement.sourceSQL;
            const readsReplayBody =
              sql.includes("openclaw_transcript_payload_decode") &&
              /\bfrom "transcript_events" where "session_id" = \? and (?:"seq" = \?|"seq" >= \? and "seq" <= \? order by "seq" asc)$/u.test(
                sql,
              );
            if (readsReplayBody) {
              metrics.replayBodyStatements++;
            }
            return readsReplayBody;
          };
          const observe = (row: Record<string, unknown> | undefined, replayBodyRead: boolean) => {
            if (!row) {
              return;
            }
            metrics.sqlRows++;
            if (typeof row.event_json === "string") {
              metrics.bodyReads++;
              if (replayBodyRead) {
                metrics.replayBodyReads++;
              }
            }
            for (const value of Object.values(row)) {
              if (typeof value === "string") {
                metrics.sqlTextBytes += Buffer.byteLength(value);
              } else if (ArrayBuffer.isView(value)) {
                metrics.sqlBlobBytes += value.byteLength;
              }
            }
          };
          const prototype = requireNodeSqlite().StatementSync.prototype;
          // oxlint-disable-next-line typescript/unbound-method -- Reflect.apply below preserves each native statement receiver.
          const originals = { get: prototype.get, all: prototype.all, iterate: prototype.iterate };
          const decompress = zlib.zstdDecompressSync;
          if (command.trace) {
            zlib.zstdDecompressSync = new Proxy(decompress, {
              apply(fn, receiver, args) {
                const decoded: unknown = Reflect.apply(fn, receiver, args);
                assert(Buffer.isBuffer(decoded), "Expected a Zstd output buffer");
                metrics.zstdDecodes++;
                metrics.zstdDecodedBytes += decoded.byteLength;
                return decoded;
              },
            });
            prototype.get = new Proxy(originals.get, {
              apply(fn, receiver, args) {
                const replayBodyRead = startReplayBodyRead(receiver);
                const row = Reflect.apply(fn, receiver, args);
                observe(row, replayBodyRead);
                return row;
              },
            });
            prototype.all = new Proxy(originals.all, {
              apply(fn, receiver, args) {
                const replayBodyRead = startReplayBodyRead(receiver);
                const rows = Reflect.apply(fn, receiver, args);
                rows.forEach((row: Record<string, unknown>) => observe(row, replayBodyRead));
                return rows;
              },
            });
            prototype.iterate = new Proxy(originals.iterate, {
              apply(fn, receiver, args) {
                const replayBodyRead = startReplayBodyRead(receiver);
                const rows: ReturnType<StatementSync["iterate"]> = Reflect.apply(
                  fn,
                  receiver,
                  args,
                );
                return (function* () {
                  for (const row of rows) {
                    observe(row, replayBodyRead);
                    yield row;
                  }
                })();
              },
            });
          }
          const beforeBytes = readThreadDiskReadBytes();
          const started = performance.now();
          const cpu = process.threadCpuUsage();
          let facts: SessionTranscriptMaintenanceFacts;
          try {
            facts = readSessionTranscriptMaintenance(database, target, command.request);
          } finally {
            if (command.trace) {
              Object.assign(prototype, originals);
              zlib.zstdDecompressSync = decompress;
            }
          }
          const workerCpuMs = cpuMs(process.threadCpuUsage(cpu));
          const workerMs = performance.now() - started;
          const afterBytes = readThreadDiskReadBytes();
          const replyBytes = command.trace ? serialize(facts).byteLength : undefined;
          const send = performance.now();
          const sendCpu = process.threadCpuUsage();
          port.postMessage(facts);
          parentPort!.postMessage(
            {
              workerMs,
              workerCpuMs,
              sendMs: performance.now() - send,
              sendCpuMs: cpuMs(process.threadCpuUsage(sendCpu)),
              replyBytes,
              physicalReadBytes:
                beforeBytes === undefined || afterBytes === undefined
                  ? undefined
                  : afterBytes - beforeBytes,
              ...(command.trace ? metrics : {}),
            },
            [],
          );
          continue;
        }
        parentPort!.postMessage({}, []);
      } catch (error) {
        parentPort!.postMessage(
          { error: error instanceof Error ? error.stack : String(error) },
          [],
        );
      }
    }
  });
}

if (workerData) {
  await runWorker();
}
