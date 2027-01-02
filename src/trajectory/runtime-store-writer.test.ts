import assert from "node:assert/strict";
import { hash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { cleanupEmbeddedAttemptSessionPhase } from "../agents/embedded-agent-runner/run/attempt-session-settle.js";
import { flushEmbeddedAttemptTrajectoryRecorder } from "../agents/embedded-agent-runner/run/attempt-trajectory-flush.js";
import { createEmbeddedAttemptDeferredLifecycleOwner } from "../agents/embedded-agent-runner/run/deferred-lifecycle-owner.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { formatSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import {
  deleteSessionEntryLifecycle,
  loadSessionEntry,
  patchSessionEntryCore,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import { sessionSharingTestContext } from "../gateway/server-methods/sessions-sharing.test-support.js";
import { trajectoryArchiveHandlers } from "../gateway/server-methods/sessions-trajectory-archive.js";
import type { RespondFn } from "../gateway/server-methods/types.js";
import { collectAgentCleanupMetrics } from "../infra/agent-cleanup-metrics.js";
import * as databaseEngine from "../infra/database-engine/context.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import {
  readSqliteDatabaseScopedWriteToken,
  sqliteSessionIdWriteScope,
} from "../infra/sqlite-database-admission.js";
import { createDiagnosticEmbeddedRunOwner } from "../logging/diagnostic-run-activity.js";
import { fileLogTransport } from "../logging/logger-file-transport.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  closeOpenClawAgentDatabasesAsync,
  getOpenClawAgentDatabaseIfOpen,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import * as execution from "../state/openclaw-agent-execution.js";
import { runOpenClawAgentWriteAdmission } from "../state/openclaw-agent-write-admission.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { appendTrajectoryLog, maintainTrajectoryLogs } from "./runtime-log-store.js";
import * as logs from "./runtime-log.js";
import { createSqliteTrajectoryRuntimeSink } from "./runtime-store-writer.js";
import {
  loadSqliteTrajectoryRuntimeEvents,
  loadSqliteTrajectoryRuntimeEventRowsSync,
} from "./runtime-store.sqlite.js";
import {
  appendSqliteTrajectoryRuntimeEvents,
  createTrajectoryEvent,
  trajectoryEventBytes,
} from "./runtime-store.test-support.js";
import { createTrajectoryRuntimeRecorder } from "./runtime.js";

const retention = vi.hoisted(() => ({ accepted: undefined as Promise<void> | undefined }));
vi.mock("./runtime-retention.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./runtime-retention.js")>();
  return {
    ...actual,
    scheduleSqliteTrajectoryRuntimeRetention: (
      ...args: Parameters<typeof actual.scheduleSqliteTrajectoryRuntimeRetention>
    ) => {
      const pending = actual.scheduleSqliteTrajectoryRuntimeRetention(...args);
      retention.accepted = pending;
      return pending;
    },
  };
});

afterEach(() => {
  retention.accepted = undefined;
  vi.restoreAllMocks();
});

type Target = { agentId: string; sessionId: string; sessionKey: string; storePath: string };

function withTrajectoryState(
  sessionId: string,
  run: (fixture: { state: OpenClawTestState; target: Target }) => Promise<void>,
  initial: { activeWriterRunId?: string } = {},
) {
  return withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const target = {
      agentId: "main",
      sessionId,
      sessionKey: `agent:main:${sessionId}`,
      storePath: state.statePath("agents", "main", "agent", "openclaw-agent.sqlite"),
    };
    await replaceSessionEntry(target, { sessionId, updatedAt: 1, ...initial });
    return run({ state, target });
  });
}

async function createRecorder(
  target: Target,
  options: Pick<
    Parameters<typeof createTrajectoryRuntimeRecorder>[0],
    "maxRuntimeFileBytes" | "assertCommitAllowed" | "runId"
  > = {},
) {
  const recorder = await createTrajectoryRuntimeRecorder({
    sessionId: target.sessionId,
    sessionKey: target.sessionKey,
    sessionTarget: target,
    ...options,
  });
  assert(recorder);
  return recorder;
}

async function createSink(
  state: OpenClawTestState,
  target: Target,
  maxRuntimeFileBytes = 1024 * 1024,
) {
  const sink = await createSqliteTrajectoryRuntimeSink({
    env: state.env,
    sessionId: target.sessionId,
    sessionTarget: target,
    maxRuntimeFileBytes,
  });
  assert(sink);
  return sink;
}

async function eventTypes(target: Target) {
  return (await loadSqliteTrajectoryRuntimeEvents(target)).map((event) => event.type);
}

it("preserves legacy text and compressed events across two recorders and retires the old rows without invalidating transcript receipts", async () => {
  await withTrajectoryState("upgrade", async ({ target }) => {
    const events = [0, 1].map((seq) =>
      createTrajectoryEvent({ type: "old", seq, sessionId: target.sessionId }),
    );
    events[1]!.data = {
      text: Array.from({ length: 900 }, (_, i) => hash("sha256", String(i))).join("🦞"),
    };
    appendSqliteTrajectoryRuntimeEvents(target, events);
    const database = openOpenClawAgentDatabase({ agentId: target.agentId, path: target.storePath });
    const stored = database.db
      .prepare("SELECT sum(length(event_payload)) AS bytes FROM trajectory_runtime_events")
      .get()?.bytes;
    assert(typeof stored === "number" && stored > 0);
    const pageSize = Number(database.db.prepare("PRAGMA page_size").get()?.page_size);
    const scopes = [target.sessionKey, sqliteSessionIdWriteScope(target.sessionId)];
    const receipt = readSqliteDatabaseScopedWriteToken(database.db, scopes);
    expect(receipt).toBeTypeOf("string");
    const recorder = await createRecorder(target);
    recorder.recordEvent("new");
    await recorder.flush();
    await retention.accepted;
    expect(readSqliteDatabaseScopedWriteToken(database.db, scopes)).toBe(receipt);
    expect(loadSqliteTrajectoryRuntimeEventRowsSync({ ...target, afterSeq: 0 })).toEqual([
      { seq: 1, event: events[1] },
      { seq: 2, event: expect.objectContaining({ type: "new" }) },
    ]);
    expect(
      database.db.prepare("SELECT count(*) AS rows FROM trajectory_runtime_events").get()?.rows,
    ).toBe(0);
    expect((await loadSqliteTrajectoryRuntimeEvents(target)).slice(0, 2)).toEqual(events);
    const file = fs.statSync(logs.trajectoryLogPath(target.storePath, target.sessionId));
    expect(file.size).toBeLessThanOrEqual(stored + pageSize);
    let nextTarget = target;
    if (process.platform !== "win32") {
      expect(file.mode & 0o077).toBe(0);
      nextTarget = { ...target, storePath: target.storePath + ".alias.sqlite" };
      fs.symlinkSync(target.storePath, nextTarget.storePath);
      expect(
        loadSqliteTrajectoryRuntimeEventRowsSync(nextTarget).map((row) => row.event.type),
      ).toEqual(["old", "old", "new"]);
    }
    const next = await createRecorder(nextTarget);
    next.recordEvent("again");
    await next.flush();
    expect(await eventTypes(target)).toEqual(["old", "old", "new", "again"]);
    if (nextTarget !== target) {
      const marked = await createTrajectoryRuntimeRecorder({
        sessionId: target.sessionId,
        sessionKey: target.sessionKey,
        sessionFile: formatSqliteSessionFileMarker(nextTarget),
      });
      assert(marked);
      marked.recordEvent("marker");
      await marked.flush();
      expect(await eventTypes(target)).toEqual(["old", "old", "new", "again", "marker"]);
      expect(await eventTypes(nextTarget)).toEqual(await eventTypes(target));
    }
  });
});

it("applies the global budget even when migration takes multiple batches", async () => {
  await withTrajectoryState("active", async ({ target }) => {
    const db = openOpenClawAgentDatabase({ agentId: target.agentId, path: target.storePath }).db;
    db.exec(`
      WITH RECURSIVE ids(id) AS (VALUES (1) UNION ALL SELECT id+1 FROM ids WHERE id<129)
      INSERT INTO session_windows(session_id,session_key,created_at,updated_at)
      SELECT 'past-'||id,'agent:main:active',1,1 FROM ids;
      INSERT INTO trajectory_runtime_events(session_id,seq,run_id,created_at,event_json)
      SELECT session_id,0,'past',unixepoch()*1000,'{"type":"session.ended"}' FROM session_windows WHERE session_id LIKE 'past-%';
    `);
    setRuntimeConfigSnapshot({ session: { maintenance: { trajectoryMaxBytes: "1kb" } } });
    const recorder = await createRecorder(target);
    recorder.recordEvent("current", { text: "x".repeat(1200) });
    await recorder.flush();
    await retention.accepted;
    expect(db.prepare("SELECT count(*) AS n FROM trajectory_runtime_events").get()?.n).toBe(0);
    expect(await logs.trajectoryLogFiles(target.storePath)).toEqual([
      logs.trajectoryLogPath(target.storePath, target.sessionId),
    ]);
  });
});

it("keeps the native global budget when migrating a UTF-16 session", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = state.statePath("utf16.sqlite");
    {
      using seed = new DatabaseSync(storePath);
      seed.exec("PRAGMA encoding = 'UTF-16le'; CREATE TABLE seed(id); DROP TABLE seed;");
    }
    const target = {
      agentId: "main",
      sessionId: "current",
      sessionKey: "agent:main:current",
      storePath,
    };
    const history = { ...target, sessionId: "history", sessionKey: "agent:main:history" };
    for (const entry of [history, target]) {
      await replaceSessionEntry(entry, { sessionId: entry.sessionId, updatedAt: 1 });
    }
    const event = createTrajectoryEvent({ ...history, type: "old", ts: new Date().toISOString() });
    appendSqliteTrajectoryRuntimeEvents(history, [{ ...event, data: { text: "日".repeat(4400) } }]);
    setRuntimeConfigSnapshot({ session: { maintenance: { trajectoryMaxBytes: "12kb" } } });
    const recorder = await createRecorder(target);
    recorder.recordEvent("current");
    await recorder.flush();
    await retention.accepted;
    expect(await eventTypes(history)).toEqual(["old"]);
    expect(logs.hasTrajectoryLog(storePath, history.sessionId)).toBe(true);
  });
});

it("counts a concurrent flush that puts an otherwise idle sweep over budget", async () => {
  await withTrajectoryState("current", async ({ target }) => {
    const history = { ...target, sessionId: "history", sessionKey: "agent:main:history" };
    await replaceSessionEntry(history, { sessionId: history.sessionId, updatedAt: 1 });
    const recent = createTrajectoryEvent({
      ...history,
      type: "recent",
      ts: new Date().toISOString(),
    });
    appendSqliteTrajectoryRuntimeEvents(history, [recent]);
    setRuntimeConfigSnapshot({ session: { maintenance: { trajectoryMaxBytes: "2kb" } } });
    const recorder = await createRecorder(target);
    const other = { ...target, sessionId: "other", sessionKey: "agent:main:other" };
    await replaceSessionEntry(other, { sessionId: other.sessionId, updatedAt: 1 });
    const concurrent = await createRecorder(other);
    const file = logs.trajectoryLogPath(target.storePath, target.sessionId);
    const visit = logs.visitTrajectoryLog;
    let appended = false;
    vi.spyOn(logs, "visitTrajectoryLog").mockImplementation(async (path, onRecord) => {
      const log = await visit(path, onRecord);
      if (path === file && !appended) {
        appended = true;
        recorder.recordEvent("growth", { text: "x".repeat(2200) });
        await recorder.flush();
        concurrent.recordEvent("first");
        await concurrent.flush();
      }
      return log;
    });
    recorder.recordEvent("trigger");
    await recorder.flush();
    await retention.accepted;
    expect(await eventTypes(target)).toEqual(["trigger", "growth"]);
    expect(await eventTypes(history)).toEqual([]);
    expect(await eventTypes(other)).toEqual([]);
  });
});

it.each(["grows", "rolls out"])("retries a budget sweep when a selected run %s", async (change) => {
  await withTrajectoryState("current", async ({ target }) => {
    const sessionId = "growing";
    await replaceSessionEntry(
      { ...target, sessionKey: "agent:main:growing" },
      { sessionId, updatedAt: 1 },
    );
    const file = logs.trajectoryLogPath(target.storePath, sessionId);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const event = createTrajectoryEvent({
      sessionId,
      type: "tool.call",
      ts: new Date(now).toISOString(),
      payloadSize: 2048,
    });
    const record = await logs.encodeLogRecord({ ...event, line: JSON.stringify(event) }, 0, now);
    await logs.publishTrajectoryLog(file, { sessionId, records: [record] }, () => {});
    const read = logs.readTrajectoryLog;
    let changed = false;
    const visit = logs.visitTrajectoryLog;
    vi.spyOn(logs, "visitTrajectoryLog").mockImplementation(async (path, onRecord) => {
      const log = await visit(path, onRecord);
      if (path === file && !changed) {
        changed = true;
        const next = { ...event, runId: change === "grows" ? event.runId : "next" };
        await appendTrajectoryLog(
          { agentId: target.agentId, path: target.storePath },
          {
            sessionId,
            maxRuntimeBytes: change === "grows" ? 2 * record.bytes : record.bytes,
            events: [{ ...next, line: JSON.stringify(next) }],
          },
          () => ({}),
          () => {},
        );
      }
      return log;
    });
    setRuntimeConfigSnapshot({ session: { maintenance: { trajectoryMaxBytes: "1kb" } } });
    const recorder = await createRecorder(target);
    const append = async () => {
      recorder.recordEvent("current");
      await recorder.flush();
      await retention.accepted;
    };
    await append();
    expect((await read(file))?.records.map((row) => row.seq)).toEqual(
      change === "grows" ? [0, 1] : [1],
    );
    clock.mockReturnValue(now + 60001);
    await append();
    expect(await read(file)).toBeUndefined();
  });
});

it.each([10, 200])(
  "records into a held archive log without rereading its %i rows",
  async (count) => {
    await withTrajectoryState("held", async ({ target }) => {
      const { sessionId } = target;
      const history = await Promise.all(
        Array.from({ length: count }, (_, seq) => {
          const row = createTrajectoryEvent({
            sessionId,
            runId: "old",
            seq,
            type: "tool.result",
            payloadSize: 8192,
          });
          return logs.encodeLogRecord({ ...row, line: JSON.stringify(row) }, seq, Date.now());
        }),
      );
      const file = logs.trajectoryLogPath(target.storePath, sessionId);
      await logs.publishTrajectoryLog(file, { sessionId, records: history }, () => {});
      setRuntimeConfigSnapshot({ session: { maintenance: { trajectoryArchiveGuard: true } } });
      const recorder = await createRecorder(target, {
        runId: "active",
        maxRuntimeFileBytes: 65536,
      });
      recorder.recordEvent("first");
      await recorder.flush();
      await retention.accepted;
      const read = vi.spyOn(logs, "readTrajectoryLog");
      for (const type of ["second", "third"]) {
        recorder.recordEvent(type);
        await recorder.flush();
      }
      expect(read).not.toHaveBeenCalled();
      expect((await logs.readTrajectoryLog(file))?.records.map((row) => row.seq)).toEqual(
        Array.from({ length: count + 3 }, (_, seq) => seq),
      );
    });
  },
);

it
  .skipIf(process.platform === "win32")
  .each([
    "clone",
    "ENOTSUP",
    "EPERM",
    "EDQUOT",
    "symlink",
    "cancelled",
    "earlier removal",
  ] as const)("keeps a guarded run intact while rolling the next run (%s)", async (scenario) => {
  await withTrajectoryState("guarded-roll", async ({ target }) => {
    const { sessionId, storePath, agentId } = target;
    const file = logs.trajectoryLogPath(storePath, sessionId);
    const event = (runId: string, seq: number, type = "tool.result") => {
      const row = createTrajectoryEvent({ sessionId, runId, seq, type });
      return { ...row, line: JSON.stringify(row) };
    };
    const history = await Promise.all(
      [0, 1, 2].map((index) => logs.encodeLogRecord(event("previous", index), index, 1)),
    );
    const displaced = scenario === "earlier removal";
    if (displaced) {
      history[0]!.runId = null;
    }
    await logs.publishTrajectoryLog(file, { sessionId, records: history }, () => {});
    const prefix = fs.readFileSync(file);
    const active = await logs.encodeLogRecord(event("active", 3, "session.ended"), 3, 1);
    await logs.appendLogBatch(file, [active], () => {});
    const before = fs.readFileSync(file);
    const linked = scenario === "symlink";
    const original = file + ".original";
    if (linked) {
      fs.renameSync(file, original);
      fs.symlinkSync(original, file);
    }
    const copy = fs.promises.copyFile;
    // Exercise the real truncate, append and rename even on hosts without reflinks.
    using clone = vi.spyOn(fs.promises, "copyFile").mockImplementationOnce(async (from, to) => {
      if (scenario === "ENOTSUP" || scenario === "EPERM" || scenario === "EDQUOT") {
        throw Object.assign(new Error("Reflinks unavailable"), { code: scenario });
      }
      await copy(from, to, fs.constants.COPYFILE_EXCL);
    });
    const next = event("active", 4);
    const append = appendTrajectoryLog(
      { agentId, path: storePath },
      { sessionId, maxRuntimeBytes: Buffer.byteLength(next.line) + 1, events: [next] },
      () => ({ trajectoryArchiveGuard: true }),
      () => {
        if (scenario === "cancelled") {
          throw new Error("Session retired");
        }
      },
    );
    if (scenario === "cancelled") {
      await expect(append).rejects.toThrow("Session retired");
      expect(fs.readFileSync(file)).toEqual(before);
    } else {
      expect((await append).nextSeq).toBe(5);
      const after = await logs.readTrajectoryLog(file);
      expect(after?.records.slice(0, -1)).toEqual(displaced ? history.slice(1) : history);
      expect(after?.records.at(-1)).toMatchObject({
        seq: 4,
        runId: "active",
        completedAtMs: active.at,
        payload: next.line,
      });
      if (scenario === "clone") {
        expect(fs.readFileSync(file).subarray(0, prefix.length)).toEqual(prefix);
      }
    }
    expect(fs.existsSync(file + ".tmp")).toBe(false);
    if (linked) {
      expect(fs.lstatSync(file).isFile()).toBe(true);
      expect(fs.readFileSync(original)).toEqual(before);
    }
    if (displaced || linked) {
      expect(clone).not.toHaveBeenCalled();
    } else {
      expect(clone).toHaveBeenCalledExactlyOnceWith(
        file,
        file + ".tmp",
        fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE_FORCE,
      );
    }
  });
});

it("trims only acknowledged log runs on the next write", async () => {
  await withTrajectoryState("current", async ({ target, state }) => {
    const history = { ...target, sessionId: "history", sessionKey: "agent:main:history" };
    await replaceSessionEntry(history, { sessionId: history.sessionId, updatedAt: 1 });
    const config = {
      agents: { entries: { main: {} } },
      session: { store: target.storePath, maintenance: { trajectoryArchiveGuard: true } },
    };
    setRuntimeConfigSnapshot(config);
    const now = Date.parse("2026-12-01T00:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(now);
    const database = openOpenClawAgentDatabase({
      agentId: target.agentId,
      path: target.storePath,
      env: state.env,
    });
    const seed = database.db.prepare(`
      INSERT INTO trajectory_runtime_events(session_id, seq, run_id, event_json, created_at)
      VALUES ('history', ?, ?, ?, ?)
    `);
    const ts = "2026-11-01T00:00:00Z";
    for (const [index, type] of ["session.ended", "context.compiled"].entries()) {
      const event = createTrajectoryEvent({ ...history, runId: `run-${index}`, type, ts });
      seed.run(index, event.runId ?? null, JSON.stringify(event), Date.parse(ts));
    }
    const recorder = await createRecorder(target);
    const append = async () => {
      recorder.recordEvent("current");
      await recorder.flush();
      await retention.accepted;
    };
    const acknowledge = async () => {
      const method = "sessions.trajectoryArchive.ack";
      const params = { agentId: target.agentId, cursor: 1 };
      const respond = vi.fn<RespondFn>();
      await trajectoryArchiveHandlers[method]!({
        req: { type: "req", id: "ack", method, params },
        params,
        client: null,
        context: sessionSharingTestContext(vi.fn(), config),
        respond,
        isWebchatConnect: () => false,
      });
      expect(respond.mock.calls[0]).toEqual([
        true,
        expect.objectContaining({ acknowledgedThrough: 1 }),
      ]);
    };
    await append();
    expect(await eventTypes(history)).toEqual(["session.ended", "context.compiled"]);
    await acknowledge();
    await append();
    expect(await eventTypes(history)).toEqual(["context.compiled"]);
    await acknowledge();
    await append();
  });
});

it("persists repeated events and retains the worker owner without a main-thread database", async () => {
  await withTrajectoryState("trajectory-duplicates", async ({ target, state }) => {
    const databaseOptions = { agentId: target.agentId, path: target.storePath, env: state.env };
    expect(getOpenClawAgentDatabaseIfOpen(databaseOptions)).toBeUndefined();
    await closeOpenClawAgentDatabasesAsync(state.stateDir);
    const scans = vi.spyOn(logs, "trajectoryLogFiles");
    const publications = vi.spyOn(logs, "publishTrajectoryLog");
    const sink = await createSink(state, target);
    const event = createTrajectoryEvent({ type: "repeated", sessionId: target.sessionId });
    const line = JSON.stringify(event);
    sink.write(event, line);
    sink.write({ ...event }, line);
    expect(sink.describeFlushState()).toBe(
      `pendingRows=2 queuedBytes=${2 * (Buffer.byteLength(line, "utf8") + 1)} activeOperation=log-append`,
    );
    let syncCalls = 0;
    const previousStackLimit = Error.stackTraceLimit;
    Error.stackTraceLimit = 50;
    const count = () => {
      const stack = new Error().stack ?? "";
      if (/\/trajectory\/runtime-(?:store-writer|retention)\.ts:/.test(stack)) {
        syncCalls += 1;
      }
    };
    const stat = fs.statSync;
    const realpath = fs.realpathSync.native;
    const statSpy = vi.spyOn(fs, "statSync").mockImplementation((...args) => {
      count();
      return Reflect.apply(stat, fs, args);
    });
    const realpathSpy = vi.spyOn(fs.realpathSync, "native").mockImplementation((...args) => {
      count();
      return Reflect.apply(realpath, fs.realpathSync, args);
    });
    syncBuiltinESMExports();
    try {
      await sink.flush();
      await retention.accepted;
    } finally {
      statSpy.mockRestore();
      realpathSpy.mockRestore();
      syncBuiltinESMExports();
      Error.stackTraceLimit = previousStackLimit;
    }
    expect(syncCalls).toBe(0);
    expect(sink.describeFlushState()).toBeUndefined();
    expect(await loadSqliteTrajectoryRuntimeEvents(target)).toEqual([event, event]);
    expect(getOpenClawAgentDatabaseIfOpen(databaseOptions)).toBeUndefined();
    const write = fileLogTransport.writeBatch;
    vi.spyOn(fileLogTransport, "writeBatch").mockImplementationOnce(async (batch) => {
      await write(batch);
      throw new Error("Lost file writer response");
    });
    sink.write({ ...event }, line);
    await sink.flush();
    await retention.accepted;
    expect(await loadSqliteTrajectoryRuntimeEvents(target)).toEqual([event, event, event]);
    expect([scans.mock.calls.length, publications.mock.calls.length]).toEqual([1, 1]);
    expect(getOpenClawAgentDatabaseIfOpen(databaseOptions)).toBeUndefined();
  });
});

it("reports which trajectory flush is queued and commits both attempts after cleanup times out", async () => {
  await withTrajectoryState("trajectory-flush-steps", async ({ target }) => {
    const runId = "trajectory-run";
    const first = await createRecorder(target, { runId });
    const next = await createRecorder(target, { runId });
    first.recordEvent("first");
    next.recordEvent("next");

    const capture = execution.captureOpenClawAgentDatabaseExecutionAsync;
    const resume = createDeferredCore();
    let releasing: string | undefined;
    vi.spyOn(execution, "captureOpenClawAgentDatabaseExecutionAsync").mockImplementationOnce(
      async (...args) => {
        await resume.promise;
        const owner = await capture(...args);
        return {
          ...owner,
          release: () => {
            releasing = first.describeFlushState();
            return owner.release();
          },
        };
      },
    );

    const scope = new AsyncWorkScope();
    const metrics = collectAgentCleanupMetrics();
    const counts = () =>
      metrics.read()?.steps.find(({ step }) => step === "openclaw-trajectory-flush");
    const warnings: string[] = [];
    const log = { warn: (message: string) => warnings.push(message) };
    const cleanup = (trajectoryRecorder: typeof first) =>
      flushEmbeddedAttemptTrajectoryRecorder({
        runId,
        sessionId: target.sessionId,
        trajectoryRecorder,
        log,
      });

    try {
      vi.stubEnv("OPENCLAW_TRAJECTORY_FLUSH_TIMEOUT_MS", "5");
      vi.useFakeTimers();
      try {
        const result = scope.run(() =>
          Promise.all([cleanup(first), cleanup(first), cleanup(next)]),
        );
        await vi.advanceTimersByTimeAsync(5);
        await result;
        expect(counts()).toMatchObject({ pending: 3, timeouts: 3, success: 0 });
        expect(warnings.filter((line) => line.includes("flushStage=capture"))).toHaveLength(2);
        expect(warnings.filter((line) => line.includes("flushStage=queue"))).toHaveLength(1);
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        resume.resolve();
        await scope.drain();
      }
      expect(counts()).toMatchObject({ pending: 0, timeouts: 3, success: 3, rejection: 0 });
    } finally {
      metrics.stop();
    }
    expect(releasing).toContain("pendingRows=0 queuedBytes=0");
    expect(releasing).toContain("flushStage=release");
    expect(first.describeFlushState()).toBeUndefined();
    expect(next.describeFlushState()).toBeUndefined();
    expect(await eventTypes(target)).toEqual(["first", "next"]);
  });
});

it("keeps a large eight-event turn in one append across writer yields", async () => {
  await withTrajectoryState("trajectory-large-turn", async ({ target, state }) => {
    const sink = await createSink(state, target);
    const events = Array.from({ length: 8 }, (_, index) =>
      createTrajectoryEvent({
        type: index === 7 ? "session.ended" : "context.compiled",
        sessionId: target.sessionId,
        seq: index,
        payloadSize: 54_000,
      }),
    );
    const lines = events.map((event) => JSON.stringify(event));
    for (const [index, event] of events.entries()) {
      sink.write(event, lines[index]!);
      if (index === 5) {
        await runOpenClawAgentWriteAdmission(
          { agentId: target.agentId, path: target.storePath, env: state.env },
          () => {},
        );
      }
    }
    await sink.flush();
    expect(
      (await loadSqliteTrajectoryRuntimeEvents(target)).map((event) => JSON.stringify(event)),
    ).toEqual(lines);
    expect(sink.describeFlushState()).toBeUndefined();
  });
});

it("reuses committed trajectory facts across metadata writes and clears them after lifecycle deletion", async () => {
  await withTrajectoryState("trajectory-window", async ({ target, state }) => {
    const events = ["first", "later", "final"].map((type) =>
      createTrajectoryEvent({ type, sessionId: target.sessionId }),
    );
    const maxRuntimeFileBytes = trajectoryEventBytes(events.slice(0, 2));
    const sink = await createSink(state, target, maxRuntimeFileBytes);
    const flush = async (event: (typeof events)[number]) => {
      sink.write(event, JSON.stringify(event));
      await sink.flush();
      await retention.accepted;
    };
    await flush(events[0]!);
    await flush(events[1]!);
    await patchSessionEntryCore(target, () => ({ updatedAt: 2 }));
    const fullRead = vi.spyOn(logs, "readTrajectoryLog");
    await flush(events[2]!);
    expect(fullRead).not.toHaveBeenCalled();
    expect(await loadSqliteTrajectoryRuntimeEvents(target)).toEqual(events.slice(1));
    const file = logs.trajectoryLogPath(target.storePath, target.sessionId);
    fs.copyFileSync(file, file + ".tmp");
    const publish = logs.publishTrajectoryLog;
    vi.spyOn(logs, "publishTrajectoryLog").mockImplementationOnce(async (...args) => {
      await deleteSessionEntryLifecycle({
        ...target,
        target: { canonicalKey: target.sessionKey, storeKeys: [target.sessionKey] },
        archiveTranscript: false,
        deleteTranscriptWithoutArchive: true,
      });
      expect(fs.existsSync(file + ".tmp")).toBe(false);
      await replaceSessionEntry(target, { sessionId: target.sessionId, updatedAt: 3 });
      return publish(...args);
    });
    await expect(flush(events[0]!)).rejects.toThrow(
      "Trajectory session deleted before publication",
    );
    const replacement = await createSink(state, target, maxRuntimeFileBytes);
    replacement.write(events[0]!, JSON.stringify(events[0]));
    await replacement.flush();
    await retention.accepted;
    expect(loadSqliteTrajectoryRuntimeEventRowsSync(target)).toEqual([
      { event: events[0], seq: 0 },
    ]);
  });
});

it("rereads a chat's trajectory log only after its own lifecycle change", async () => {
  await withTrajectoryState("trajectory-siblings", async ({ target, state }) => {
    const sibling = { ...target, sessionId: "sibling", sessionKey: "agent:main:sibling" };
    const remove = ({ sessionKey }: Target) =>
      deleteSessionEntryLifecycle({
        ...target,
        target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
        archiveTranscript: false,
        deleteTranscriptWithoutArchive: true,
      });
    const events = ["first", "created", "deleted", "recreated"].map((type) =>
      createTrajectoryEvent({ type, sessionId: target.sessionId }),
    );
    const append = async (index: number) => {
      const sink = await createSink(state, target);
      sink.write(events[index]!, JSON.stringify(events[index]));
      await sink.flush();
      await retention.accepted;
    };
    await append(0);
    const fullRead = vi.spyOn(logs, "readTrajectoryLog");
    await replaceSessionEntry(sibling, { sessionId: sibling.sessionId, updatedAt: 2 });
    await append(1);
    await remove(sibling);
    await append(2);
    expect(fullRead).not.toHaveBeenCalled();
    expect(await loadSqliteTrajectoryRuntimeEvents(target)).toEqual(events.slice(0, 3));

    await remove(target);
    await replaceSessionEntry(target, { sessionId: target.sessionId, updatedAt: 3 });
    await append(3);
    expect(loadSqliteTrajectoryRuntimeEventRowsSync(target)).toEqual([
      { event: events[3], seq: 0 },
    ]);
  });
});

function rollingFixture({ sessionId, storePath, agentId }: Target, guard: boolean) {
  const event = (seq: number, runId = "active", ts = "2026-07-03T00:00:00.000Z") => {
    const row = createTrajectoryEvent({ sessionId, runId, seq, ts, type: "tool.result" });
    return { ...row, line: JSON.stringify(row) };
  };
  const active = Array.from({ length: 32 }, (_, i) => event(10 + i));
  if (!guard) {
    active[0] = event(10, "former", "2026-06-01T00:00:00.000Z");
  }
  const maxRuntimeBytes = active.reduce((sum, row) => sum + Buffer.byteLength(row.line) + 1, 0);
  const append = (
    events: typeof active,
    windowFacts?: Awaited<ReturnType<typeof appendTrajectoryLog>>,
  ) =>
    appendTrajectoryLog(
      { agentId, path: storePath },
      { sessionId, maxRuntimeBytes, events, windowFacts },
      () => ({ trajectoryArchiveGuard: guard }),
      () => {},
    );
  return {
    active,
    append,
    event,
    file: logs.trajectoryLogPath(storePath, sessionId),
    maxRuntimeBytes,
  };
}

it("appends only to an unchanged, complete guarded log after losing window facts", async () => {
  await withTrajectoryState("cold-append", async ({ target }) => {
    const { active, append, event, file } = rollingFixture(target, true);
    const facts = await append(active);
    const extra = event(42);
    expect((await append([extra], facts)).expired).toBeDefined();
    const expected = [...active.slice(1), extra].map((row) => row.line);

    // Drop the facts and change runs. Appending after an expiry marker would
    // make the first event visible again, and a torn batch must be discarded.
    for (const [index, tail] of ["expired", "partial", "complete"].entries()) {
      if (tail === "partial") {
        fs.appendFileSync(file, '{"seq":99}\t{}\x1e{"seq":100');
      }
      const before = fs.statSync(file);
      const next = event(43 + index, "new");
      const committed = await append([next]);
      expect(fs.statSync(file).ino === before.ino, tail).toBe(
        tail === "complete" && process.platform !== "win32",
      );
      expect(committed.expired).toBeUndefined();
      expected.push(next.line);
      const rows = (await logs.readTrajectoryLog(file))?.records;
      expect(rows?.map(logs.readLogRecord)).toEqual(expected);
      expect(rows?.map((row) => row.seq)).toEqual(expected.map((_, i) => i + 1));
      expect(
        logs
          .readTrajectoryLogSync(target.storePath, target.sessionId)
          ?.records.map(logs.readLogRecord),
      ).toEqual(expected);
    }

    if (process.platform !== "win32") {
      const original = fs.readFileSync(file);
      const write = fileLogTransport.writeBatch;
      vi.spyOn(fileLogTransport, "writeBatch").mockImplementationOnce((batch) => {
        fs.copyFileSync(file, file + ".tmp");
        fs.renameSync(file + ".tmp", file);
        return write(batch);
      });
      await expect(append([event(46, "new")])).rejects.toThrow("File log changed before append");
      expect(fs.readFileSync(file)).toEqual(original);

      const linked = file + ".original";
      fs.renameSync(file, linked);
      fs.symlinkSync(linked, file);
      const next = event(46, "new");
      await append([next]);
      expect(fs.lstatSync(file).isFile()).toBe(true);
      expect(fs.readFileSync(linked)).toEqual(original);
      expect((await logs.readTrajectoryLog(file))?.records.map(logs.readLogRecord)).toEqual([
        ...expected,
        next.line,
      ]);
    }
  });
});

it.each([false, true])("appends on roll and hides expired events (guard %s)", async (guard) => {
  await withTrajectoryState("rolling", async ({ target }) => {
    const { sessionId, storePath, agentId } = target;
    const { active, append, event, file, maxRuntimeBytes } = rollingFixture(target, guard);
    const prior = guard ? Array.from({ length: 32 }, (_, i) => event(i, "prior")) : [];
    let facts = await append(active, guard ? await append(prior) : undefined);
    const before = fs.statSync(file);
    for (const seq of [42, 43]) {
      const next = event(seq);
      facts = await append([next], facts);
      expect(fs.statSync(file).ino).toBe(before.ino);
      active.shift();
      active.push(next);
    }
    expect(fs.statSync(file).size - before.size).toBeLessThanOrEqual(maxRuntimeBytes / 8);
    fs.appendFileSync(file, '{"seq":99}\t{}\x1e{"seq":100');
    const expected = [...prior, ...active].map((row) => row.line);
    expect((await logs.readTrajectoryLog(file))?.records.map(logs.readLogRecord)).toEqual(expected);
    const sync = logs.readTrajectoryLogSync(storePath, sessionId);
    expect(sync?.records.map(logs.readLogRecord)).toEqual(expected);
    if (!guard) {
      expect(fs.readFileSync(file, "utf8")).toContain("former");
      const invalidate = vi.fn();
      await maintainTrajectoryLogs(
        { agentId, path: storePath },
        async () => {
          throw new Error("Unexpected archive write");
        },
        () => {},
        Date.parse("2026-07-04T00:00:00Z"),
        {},
        { sessionId: "other", invalidate },
      );
      expect(invalidate).not.toHaveBeenCalled();
      expect(fs.readFileSync(file, "utf8")).not.toContain("former");
    } else if (process.platform !== "win32") {
      using clone = vi.spyOn(fs.promises, "copyFile");
      const next = event(44);
      await append([next]);
      expect(clone).toHaveBeenCalledOnce();
      expected.splice(prior.length, 1);
      expected.push(next.line);
    }
    expect((await logs.readTrajectoryLog(file))?.records.map(logs.readLogRecord)).toEqual(expected);
  });
});

it("reads only the end of a guarded log for tail and stops at the export budget", async () => {
  await withTrajectoryState("guarded-read", async ({ target }) => {
    const file = logs.trajectoryLogPath(target.storePath, target.sessionId);
    const event = createTrajectoryEvent({
      sessionId: target.sessionId,
      type: "tool.result",
      payloadSize: 8192,
    });
    const payload = JSON.stringify(event);
    const bytes = Buffer.byteLength(payload) + 1;
    const records = Array.from({ length: 128 }, (_, seq) => ({
      seq,
      at: 1,
      observed: 1,
      runId: "run",
      bytes,
      payload,
    }));
    await logs.publishTrajectoryLog(file, { sessionId: target.sessionId, records }, () => {});
    expect((await logs.readTrajectoryLog(file))?.records).toEqual(records);
    const full = vi.spyOn(fs, "readFileSync");
    const read = vi.spyOn(fs, "readSync");
    syncBuiltinESMExports();
    try {
      expect(logs.readTrajectoryLogRows(target.storePath, { ...target, tailEvents: 1 })).toEqual([
        { event, seq: 127 },
      ]);
      expect(() =>
        logs.readTrajectoryLogRows(target.storePath, { ...target, maxEventBytes: bytes }),
      ).toThrow("too large to export");
      expect(full.mock.calls.some(([name]) => name === file)).toBe(false);
      expect(read.mock.results.reduce((sum, item) => sum + Number(item.value), 0)).toBeLessThan(
        fs.statSync(file).size,
      );
    } finally {
      full.mockRestore();
      read.mockRestore();
      syncBuiltinESMExports();
    }
  });
});

it("keeps interleaved session logs independent", async () => {
  await withTrajectoryState("trajectory-interleaved-a", async ({ target, state }) => {
    const other = {
      ...target,
      sessionId: "trajectory-interleaved-b",
      sessionKey: "agent:main:trajectory-interleaved-b",
    };
    await replaceSessionEntry(other, { sessionId: other.sessionId, updatedAt: 1 });
    const targets = [target, other];
    const sinks = await Promise.all(targets.map((entry) => createSink(state, entry)));
    for (let round = 0; round < 4; round++) {
      for (const [index, entry] of targets.entries()) {
        const event = createTrajectoryEvent({ type: `round-${round}`, sessionId: entry.sessionId });
        sinks[index]!.write(event, JSON.stringify(event));
        await sinks[index]!.flush();
        await retention.accepted;
      }
    }
    for (const entry of targets) {
      expect(await eventTypes(entry)).toEqual(["round-0", "round-1", "round-2", "round-3"]);
    }
  });
});

it("rolls back the successful attempt's diagnostic prefix with its terminal event and retries once", async () => {
  await withTrajectoryState(
    "trajectory-terminal-batch",
    async ({ target }) => {
      const original = {
        sessionId: target.sessionId,
        updatedAt: 1,
        activeWriterRunId: "trajectory-run",
      };
      const recorder = await createRecorder(target);
      const owner = createEmbeddedAttemptDeferredLifecycleOwner({
        runId: "trajectory-run",
        sessionId: target.sessionId,
        diagnosticOwner: createDiagnosticEmbeddedRunOwner({
          runId: "trajectory-run",
          sessionId: target.sessionId,
        }),
        isCurrent: () => true,
        onRetryWaitCompleted: () => {},
        trajectoryRecorder: recorder,
        clearActiveRun: () => {},
      });
      recorder.recordEvent("model.completed");
      recorder.recordEvent("trace.artifacts");
      owner.recordSessionEnd({ status: "success" });
      await cleanupEmbeddedAttemptSessionPhase({
        attempt: { sessionId: target.sessionId, runId: "trajectory-run" },
        trajectoryRecorder: recorder,
        trajectoryEndRecorded: true,
        deferredLifecycleOwner: owner,
        buildAbortSettlePromise: () => null,
        state: { terminal: { kind: "ok" }, beforeAgentRunBlockedBy: undefined },
        transcriptLifecycle: { beginCleanup: async () => {}, dispose: async () => {} },
      });
      vi.spyOn(fileLogTransport, "writeBatch").mockRejectedValueOnce(
        new Error("synthetic trajectory commit refusal"),
      );
      await owner.complete();
      expect(await loadSqliteTrajectoryRuntimeEvents(target)).toEqual([]);
      expect(loadSessionEntry(target)).toMatchObject(original);
      expect(recorder.describeFlushState()).toContain("pendingRows=3");
      await recorder.flush();
      expect(await eventTypes(target)).toEqual([
        "model.completed",
        "trace.artifacts",
        "session.ended",
      ]);
      expect(recorder.describeFlushState()).toBeUndefined();
    },
    { activeWriterRunId: "trajectory-run" },
  );
});

it("uses a reloaded trajectory byte budget for an existing recorder’s durable sweep", async () => {
  await withTrajectoryState("trajectory-budget", async ({ target }) => {
    const history = { ...target, sessionId: "history", sessionKey: "agent:main:history" };
    await replaceSessionEntry(history, { sessionId: history.sessionId, updatedAt: 1 });
    appendSqliteTrajectoryRuntimeEvents(history, [
      createTrajectoryEvent({
        type: "historical",
        sessionId: history.sessionId,
        ts: new Date().toISOString(),
        payloadSize: 2048,
      }),
    ]);
    expect(await eventTypes(history)).toEqual(["historical"]);

    const recorder = await createRecorder(target);
    recorder.recordEvent("before-reload");
    await recorder.flush();
    assert(retention.accepted);
    await retention.accepted;
    expect(await eventTypes(history)).toEqual(["historical"]);

    const cfg = {
      session: {
        maintenance: { trajectoryMaxBytes: "1kb" },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    recorder.recordEvent("current");
    await recorder.flush();
    assert(retention.accepted);
    await retention.accepted;
    expect(await eventTypes(history)).toEqual([]);
    expect(await eventTypes(target)).toEqual(["before-reload", "current"]);
  });
});

it("protects old runs from rolling and global trim after enabling the guard on an existing recorder", async () => {
  await withTrajectoryState("trajectory-reload-guard", async ({ target }) => {
    const old = createTrajectoryEvent({
      type: "session.ended",
      runId: "older-run",
      sessionId: target.sessionId,
      ts: new Date(Date.now() - 16 * 86_400_000).toISOString(),
      payloadSize: 800,
    });
    const cap = trajectoryEventBytes([old]) + 16;
    const recorder = await createRecorder(target, { maxRuntimeFileBytes: cap, runId: "new-run" });
    const database = openOpenClawAgentDatabase({ agentId: target.agentId, path: target.storePath });
    database.db
      .prepare(
        "INSERT INTO trajectory_runtime_events(session_id, seq, run_id, event_json, created_at) VALUES (?, 0, ?, ?, ?)",
      )
      .run(target.sessionId, old.runId ?? null, JSON.stringify(old), Date.parse(old.ts));
    setRuntimeConfigSnapshot({ session: { maintenance: { trajectoryArchiveGuard: true } } });
    recorder.recordEvent("current", { text: "x".repeat(440) });
    await recorder.flush();
    expect(await eventTypes(target)).toEqual(["session.ended", "current"]);
    assert(retention.accepted);
    await retention.accepted;
    expect(await eventTypes(target)).toEqual(["session.ended", "current"]);
    const file = logs.trajectoryLogPath(target.storePath, target.sessionId);
    const original = fs.statSync(file, { bigint: true });
    const next = await createRecorder(target, { maxRuntimeFileBytes: cap, runId: "another-run" });
    next.recordEvent("session.ended");
    await next.flush();
    expect(await eventTypes(target)).toEqual(["session.ended", "current", "session.ended"]);
    expect(fs.statSync(file, { bigint: true }).ino).toBe(original.ino);
  });
});

it("preserves a run if the archive guard is enabled during cleanup", async () => {
  await withTrajectoryState("guard-reload", async ({ target }) => {
    const history = { ...target, sessionId: "history", sessionKey: "agent:main:history" };
    await replaceSessionEntry(history, { sessionId: history.sessionId, updatedAt: 1 });
    appendSqliteTrajectoryRuntimeEvents(history, [
      createTrajectoryEvent({ type: "session.ended", sessionId: history.sessionId }),
    ]);
    const original = logs.trajectoryLogFiles;
    vi.spyOn(logs, "trajectoryLogFiles").mockImplementationOnce(async (path) => {
      setRuntimeConfigSnapshot({ session: { maintenance: { trajectoryArchiveGuard: true } } });
      return original(path);
    });
    const recorder = await createRecorder(target);
    recorder.recordEvent("current");
    await recorder.flush();
    await retention.accepted;
    expect(await eventTypes(history)).toEqual(["session.ended"]);
  });
});

it.each(["committed", "unknown"] as const)(
  "does not replay a SQL trajectory batch after a lost append response (%s)",
  async (outcome) => {
    await withTrajectoryState("trajectory-settlement", async ({ target }) => {
      const selection = vi.spyOn(databaseEngine, "getDatabaseEngineSelection").mockReturnValue({
        effectiveEngines: resolveDatabaseFamilyEngines({
          database: { families: { agent: { engine: "postgres" } } },
        }),
      });
      const recorder = await createRecorder(target).finally(() => selection.mockRestore());
      const lost = new Error("Lost append response");
      const capture = execution.captureOpenClawAgentDatabaseExecutionAsync;
      vi.spyOn(execution, "captureOpenClawAgentDatabaseExecutionAsync").mockImplementationOnce(
        async (...args) => {
          const owner = await capture(...args);
          return {
            ...owner,
            runExisting: (source, operation, options) =>
              owner.runExisting(
                {
                  ...source,
                  createAdmission(binding) {
                    const create = source.createAdmission(binding);
                    return (retained) => {
                      if (outcome === "committed") {
                        return create(retained);
                      }
                      const admission = create({
                        settled: retained.settled.then(() => ({ kind: "unknown", error: lost })),
                      });
                      vi.spyOn(admission.admission, "committed", "get").mockReturnValue(undefined);
                      return admission;
                    };
                  },
                },
                (worker) =>
                  operation({
                    execute: async (command, opts) => {
                      await worker.execute(command, opts);
                      throw lost;
                    },
                  }),
                options,
              ),
          };
        },
      );
      if (outcome === "committed") {
        recorder.recordEvent("first");
        await expect(recorder.flush()).rejects.toBe(lost);
        recorder.recordEvent("later");
        await recorder.flush();
        expect(await eventTypes(target)).toEqual(["first", "later"]);
      } else {
        const batch = Array.from({ length: 32 }, (_, i) => `event-${i}`);
        for (const event of batch) {
          recorder.recordEvent(event);
        }
        await expect(recorder.flush()).rejects.toMatchObject({ code: "outcome-unknown" });
        recorder.recordEvent("later");
        await expect(recorder.flush()).rejects.toMatchObject({ code: "outcome-unknown" });
        expect(await eventTypes(target)).toEqual(batch);
      }
    });
  },
);

it("bounds 2,000 queued events while a background append awaits settlement", async () => {
  await withTrajectoryState("trajectory-long-run", async ({ target }) => {
    const maxRuntimeFileBytes = 64 * 1024;
    const recorder = await createRecorder(target, {
      maxRuntimeFileBytes,
    });
    const committed = createDeferredCore();
    const release = createDeferredCore();
    const publish = logs.publishTrajectoryLog;
    vi.spyOn(logs, "publishTrajectoryLog").mockImplementationOnce(async (...args) => {
      committed.resolve();
      await release.promise;
      await publish(...args);
    });
    const recordCalls = (start: number, end: number) => {
      for (let index = start; index < end; index++) {
        recorder.recordEvent("tool.result", { index, text: "synthetic result ".repeat(64) });
      }
      const bytes = Number(recorder.describeFlushState()?.match(/queuedBytes=(\d+)/)?.[1]);
      expect(bytes).toBeLessThanOrEqual(maxRuntimeFileBytes * (start === 0 ? 1 : 2));
    };
    try {
      recordCalls(0, 32);
      await committed.promise;
      recordCalls(32, 1_000);
      expect(recorder.describeFlushState()).toContain("flushStage=append");
      recordCalls(1_000, 2_000);
    } finally {
      release.resolve();
      await recorder.flush();
    }
    expect(recorder.describeFlushState()).toBeUndefined();
    const events = await loadSqliteTrajectoryRuntimeEvents(target);
    expect(events.length).toBeGreaterThan(0);
    expect(events.length).toBeLessThan(64);
    expect(events.map((event) => event.data?.index)).toEqual(
      Array.from({ length: events.length }, (_, index) => 2_000 - events.length + index),
    );
    expect(
      Buffer.byteLength(events.map((event) => JSON.stringify(event)).join("\n")) + 1,
    ).toBeLessThanOrEqual(maxRuntimeFileBytes);
    recorder.recordEvent("oversized", {
      values: Array.from({ length: 10 }, () => "x".repeat(8_000)),
    });
    await recorder.flush();
    expect(await loadSqliteTrajectoryRuntimeEvents(target)).toEqual([]);
  });
});

it.each([3_000, 6_000])(
  "expires durable rows when a %i-character queued prefix is evicted before append",
  async (chars) => {
    await withTrajectoryState("trajectory-evicted-prefix", async ({ target }) => {
      await replaceSessionEntry(target, { sessionId: target.sessionId, updatedAt: 1 });
      let allowCommit = true;
      const recorder = await createRecorder(target, {
        maxRuntimeFileBytes: 4_096,
        assertCommitAllowed: () => {
          if (!allowCommit) {
            throw new Error("synthetic trajectory refusal");
          }
        },
      });
      recorder.recordEvent("durable-prefix", { text: "a".repeat(1_000) });
      await recorder.flush();
      const durableSeq = loadSqliteTrajectoryRuntimeEventRowsSync(target).at(-1)!.seq;
      recorder.recordEvent("queued-prefix", { text: "b".repeat(chars) });
      recorder.recordEvent("newest", { text: "c".repeat(1_500) });
      allowCommit = false;
      await expect(recorder.flush()).rejects.toThrow("synthetic trajectory refusal");
      expect(await eventTypes(target)).toEqual(["durable-prefix"]);
      allowCommit = true;
      await recorder.flush();
      expect(await eventTypes(target)).toEqual(["newest"]);
      expect(
        loadSqliteTrajectoryRuntimeEventRowsSync({ ...target, afterSeq: durableSeq }).map(
          ({ event }) => event.type,
        ),
      ).toEqual(["newest"]);
    });
  },
);

it.each(["committed", "refused"] as const)(
  "keeps the newest two rows when C arrives during an A/B append (%s)",
  async (outcome) => {
    await withTrajectoryState("trajectory-abc", async ({ target }) => {
      const recorder = await createRecorder(target, { maxRuntimeFileBytes: 4_096 });
      recorder.recordEvent("A", { text: "a".repeat(1_500) });
      recorder.recordEvent("B", { text: "b".repeat(1_500) });
      const admitted = createDeferredCore();
      const release = createDeferredCore();
      const failure = new Error("synthetic pre-publication refusal");
      const publish = logs.publishTrajectoryLog;
      vi.spyOn(logs, "publishTrajectoryLog").mockImplementationOnce(async (...args) => {
        admitted.resolve();
        await release.promise;
        if (outcome === "refused") {
          throw failure;
        }
        await publish(...args);
      });
      const first = recorder.flush().then(
        () => undefined,
        (error: unknown) => error,
      );
      try {
        await admitted.promise;
        recorder.recordEvent("C", { text: "c".repeat(1_500) });
      } finally {
        release.resolve();
      }
      expect(await first).toBe(outcome === "committed" ? undefined : failure);
      await recorder.flush();
      expect(await eventTypes(target)).toEqual(["B", "C"]);
    });
  },
);
