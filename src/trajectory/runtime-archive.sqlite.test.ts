import { mkdir, readFile, writeFile, truncate, stat } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdDecompressSync } from "node:zlib";
import { afterAll, assert, expect, it, vi } from "vitest";
import { exportTrajectoriesCommand } from "../commands/export-trajectories.js";
import {
  deleteSessionEntryLifecycle,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import { sessionSharingTestContext } from "../gateway/server-methods/sessions-sharing.test-support.js";
import { trajectoryArchiveHandlers } from "../gateway/server-methods/sessions-trajectory-archive.js";
import type { RespondFn } from "../gateway/server-methods/types.js";
import * as durability from "../infra/directory-durability.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { listTrajectoryArchiveRuns, readTrajectoryArchiveRun } from "./runtime-archive-read.js";
import {
  acknowledgeTrajectoryArchive,
  advanceTrajectoryArchive,
} from "./runtime-archive.sqlite.js";
import { appendTrajectoryLog } from "./runtime-log-store.js";
import * as logs from "./runtime-log.js";
import {
  beginTrajectoryRuntimeRetention,
  deleteTrajectoryRuntimeRetention,
  prepareTrajectoryRuntimeRetention,
  selectTrajectoryRuntimeRetentionBatch,
} from "./runtime-retention.sqlite.js";
import { loadSqliteTrajectoryRuntimeEventRowsSync } from "./runtime-store.sqlite.js";
import {
  appendSqliteTrajectoryRuntimeEvents,
  createTrajectoryEvent,
  trajectoryEventBytes,
} from "./runtime-store.test-support.js";

const dirs = useSessionStoreTempDirs(afterAll, "openclaw-trajectory-archive-");
const now = Date.parse("2026-07-26T00:00:00Z");
const delay = 2 * 60 * 60 * 1000;

async function setup(encoding = "UTF-8") {
  const root = dirs.make();
  const storePath = path.join(root, "agents", "main", "sessions", "sessions.json");
  const options = {
    agentId: "main",
    path: path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite"),
  };
  if (encoding === "UTF-16le") {
    await mkdir(path.dirname(options.path), { recursive: true });
    using seed = new DatabaseSync(options.path);
    seed.exec("PRAGMA encoding = 'UTF-16le'; CREATE TABLE seed(id); DROP TABLE seed;");
  }
  for (const sessionId of ["a", "b"]) {
    await replaceSessionEntry(
      { sessionKey: "agent:main:" + sessionId, storePath },
      { sessionId, updatedAt: 10 },
    );
  }
  const database = openOpenClawAgentDatabase(options);
  return {
    options,
    storePath,
    database,
    db: database.db,
    write: <T>(operation: () => T) => runOpenClawAgentWriteTransaction(operation, options),
  };
}

function event(sessionId: string, runId: string, type: string, at = now, payloadSize = 120) {
  return createTrajectoryEvent({
    sessionId,
    runId,
    type,
    ts: new Date(at).toISOString(),
    payloadSize,
  });
}

it("keeps rolling prefixes and globally expired runs until the archived cursor is acknowledged", async () => {
  const { database, options, storePath, db, write } = await setup();
  const older = [
    event("a", "old", "session.started", now - 30 * 86_400_000),
    event("a", "old", "session.ended", now - 30 * 86_400_000),
  ];
  const latest = [event("a", "new", "session.started"), event("a", "new", "session.ended")];
  const maxRuntimeBytes = Math.max(trajectoryEventBytes(older), trajectoryEventBytes(latest));
  const scope = {
    storePath,
    trajectoryArchiveGuard: true,
    maxRuntimeBytes,
    maxGlobalRuntimeBytes: maxRuntimeBytes,
  };
  const load = () =>
    loadSqliteTrajectoryRuntimeEventRowsSync({ ...scope, sessionId: "a" }).map((row) => row.event);
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    appendSqliteTrajectoryRuntimeEvents({ ...scope, sessionId: "a" }, older);
    appendSqliteTrajectoryRuntimeEvents({ ...scope, sessionId: "a" }, latest);
    expect(load()).toEqual([...older, ...latest]);
    clock.mockReturnValue(now + 60 * 60 * 1000);
    appendSqliteTrajectoryRuntimeEvents({ ...scope, sessionId: "b" }, [
      event("b", "other", "session.started"),
    ]);
    expect(load()).toEqual([...older, ...latest]);
    write(() => advanceTrajectoryArchive(db, now + delay - 1));
    expect((await listTrajectoryArchiveRuns(options)).runs).toEqual([]);
    write(() => advanceTrajectoryArchive(db, now + delay));
    const page = await listTrajectoryArchiveRuns({ ...options, limit: 1 });
    expect(page.runs).toMatchObject([
      {
        runId: "old",
        cursor: 1,
        firstSeq: 0,
        lastSeq: 1,
        logicalBytes: trajectoryEventBytes(older),
      },
    ]);
    await expect(readTrajectoryArchiveRun({ ...options, cursor: 1 })).resolves.toMatchObject({
      lines: older.map((ev) => JSON.stringify(ev)),
    });
    expect(write(() => acknowledgeTrajectoryArchive(db, 1, now + delay)).acknowledgedThrough).toBe(
      1,
    );
    clock.mockReturnValue(now + delay);
    const lease = new Int32Array(new SharedArrayBuffer(4));
    Atomics.store(lease, 0, 1);
    const sweepId = beginTrajectoryRuntimeRetention(db, lease);
    const snapshot = prepareTrajectoryRuntimeRetention(
      db,
      { ...scope, sessionId: "b" },
      now + delay,
    );
    expect(snapshot).toMatchObject({
      archiveAcknowledgedThrough: 1,
      runs: expect.arrayContaining([expect.objectContaining({ runId: "old", archiveCursor: 1 })]),
    });
    const batch = selectTrajectoryRuntimeRetentionBatch(db, { sweepId, snapshot });
    expect(batch).not.toHaveProperty("refresh");
    expect(batch.runs.map((run) => run.runId)).toEqual(["old"]);
    expect(write(() => deleteTrajectoryRuntimeRetention(database, batch))).toMatchObject({
      deleted: 1,
    });
    expect(load()).toEqual(latest);
    expect(write(() => acknowledgeTrajectoryArchive(db, 1, now + delay)).acknowledgedThrough).toBe(
      1,
    );
  } finally {
    clock.mockRestore();
  }
});

it("resumes bounded SQLite keyset backfill, breaks ties by session, and re-registers reopened runs ahead of the cursor", async () => {
  const { options, storePath, db, write } = await setup();
  const scope = { storePath };
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    for (const sessionId of ["b", "a"]) {
      const legacy = Array.from({ length: 34 }, () => event(sessionId, "same", "tool.call"));
      appendSqliteTrajectoryRuntimeEvents({ ...scope, sessionId }, [
        ...legacy,
        event(sessionId, "same", "session.ended"),
      ]);
    }
    expect(write(() => advanceTrajectoryArchive(db, now + delay))).toEqual({
      backfillComplete: false,
      more: true,
    });
    expect((await listTrajectoryArchiveRuns(options)).runs).toEqual([]);
    expect(write(() => advanceTrajectoryArchive(db, now + delay))).toEqual({
      backfillComplete: false,
      more: true,
    });
    expect(write(() => advanceTrajectoryArchive(db, now + delay))).toEqual({
      backfillComplete: true,
      more: false,
    });
    expect(
      (await listTrajectoryArchiveRuns(options)).runs.map((run) => [run.cursor, run.sessionId]),
    ).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
    clock.mockReturnValue(now + delay);
    appendSqliteTrajectoryRuntimeEvents(
      { ...scope, sessionId: "a", trajectoryArchiveGuard: false },
      [event("a", "same", "session.started"), event("a", "same", "session.ended")],
    );
    await expect(readTrajectoryArchiveRun({ ...options, cursor: 1 })).resolves.toBeNull();
    expect(() => write(() => acknowledgeTrajectoryArchive(db, 1, now + delay))).toThrow(
      "cursor is not current",
    );
    expect(write(() => acknowledgeTrajectoryArchive(db, 2, now + delay)).acknowledgedThrough).toBe(
      2,
    );
    write(() => advanceTrajectoryArchive(db, now + delay * 2));
    expect(
      (await listTrajectoryArchiveRuns(options)).runs.map((run) => [run.cursor, run.sessionId]),
    ).toEqual([[3, "a"]]);
    write(() => {
      db.prepare("DELETE FROM trajectory_runtime_events WHERE session_id = ?").run("a");
    });
    await expect(readTrajectoryArchiveRun({ ...options, cursor: 3 })).resolves.toBeNull();
  } finally {
    clock.mockRestore();
  }
});

function archiveGateway(storePath: string) {
  const config = {
    agents: { entries: { main: {} } },
    session: { store: storePath, maintenance: { trajectoryArchiveGuard: true } },
  };
  const context = sessionSharingTestContext(vi.fn(), config);
  const call = async (
    suffix: "status" | "ack",
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => {
    const method = "sessions.trajectoryArchive." + suffix;
    const respond = vi.fn<RespondFn>();
    await trajectoryArchiveHandlers[method]!({
      req: { type: "req", id: "archive", method, params },
      params,
      client: null,
      context,
      respond,
      signal,
      isWebchatConnect: () => false,
    });
    return respond.mock.calls[0];
  };
  return { config, call };
}

it("keeps UTF-16 archive bytes and guarded run trimming across migration", async () => {
  const { options, storePath, db, write } = await setup("UTF-16le");
  const { call } = archiveGateway(storePath);
  const scope = { storePath, sessionId: "a" };
  const ended = {
    ...event("a", "guarded", "session.ended", Date.now() - delay - 1000),
    data: { text: "日".repeat(1200) },
  };
  const line = JSON.stringify(ended);
  appendSqliteTrajectoryRuntimeEvents(scope, [ended]);
  write(() => advanceTrajectoryArchive(db, Date.now()));
  const before = (await listTrajectoryArchiveRuns(options)).runs[0];
  assert(before);
  expect(before.logicalBytes).toBe(line.length * 2 + 1);
  expect((await call("status", { agentId: "main" }))?.[0]).toBe(true);
  expect
    .soft((await listTrajectoryArchiveRuns(options)).runs[0]?.logicalBytes)
    .toBe(before.logicalBytes);
  expect
    .soft((await readTrajectoryArchiveRun({ ...options, cursor: 1 }))?.run.logicalBytes)
    .toBe(before.logicalBytes);
  await appendTrajectoryLog(
    options,
    { sessionId: "a", maxRuntimeBytes: 2 * before.logicalBytes, events: [{ ...ended, line }] },
    () => ({ trajectoryArchiveGuard: true }),
    () => {},
  );
  expect(loadSqliteTrajectoryRuntimeEventRowsSync(scope)).toHaveLength(2);
});

it("archives a completed run after a later event rolls its terminal marker out", async () => {
  const { options, storePath } = await setup();
  const { call } = archiveGateway(storePath);
  const at = Date.now();
  using clock = vi.spyOn(Date, "now").mockReturnValue(at);
  const ended = event("a", "late", "session.ended", at);
  const late = event("a", "late", "tool.result", at + 1, 4096);
  for (const item of [ended, late]) {
    await appendTrajectoryLog(
      options,
      {
        sessionId: "a",
        maxRuntimeBytes: trajectoryEventBytes([late]),
        events: [{ ...item, line: JSON.stringify(item) }],
      },
      () => ({ trajectoryArchiveGuard: true }),
      () => {},
    );
  }
  clock.mockReturnValue(at + delay + 1);
  expect((await call("status", { agentId: "main" }))?.[0]).toBe(true);
  expect(await readTrajectoryArchiveRun({ ...options, cursor: 1 })).toMatchObject({
    run: { completedAtMs: at },
    lines: [JSON.stringify(late)],
  });
});

it("rejects a reopened run's SQL cursor before the first log has retired the old rows", async () => {
  const { options, storePath, write, db } = await setup();
  const { call } = archiveGateway(storePath);
  const ended = event("a", "reopened", "session.ended", Date.now() - delay - 1000);
  appendSqliteTrajectoryRuntimeEvents({ storePath, sessionId: "a" }, [ended]);
  write(() => advanceTrajectoryArchive(db, Date.now()));
  expect((await listTrajectoryArchiveRuns(options)).runs).toHaveLength(1);
  const late = event("a", "reopened", "tool.result", Date.now());
  await appendTrajectoryLog(
    options,
    { sessionId: "a", maxRuntimeBytes: 65536, events: [{ ...late, line: JSON.stringify(late) }] },
    () => ({ trajectoryArchiveGuard: true }),
    () => {},
  );
  expect.soft((await listTrajectoryArchiveRuns(options)).runs).toEqual([]);
  expect.soft(await readTrajectoryArchiveRun({ ...options, cursor: 1 })).toBeNull();
  expect((await call("ack", { agentId: "main", cursor: 1 }))?.[0]).toBe(false);
});

it("does not republish a deleted session during archive migration", async () => {
  const { storePath, options } = await setup();
  const { call } = archiveGateway(storePath);
  appendSqliteTrajectoryRuntimeEvents({ storePath, sessionId: "a" }, [
    event("a", "import", "session.ended"),
  ]);
  const publish = logs.publishTrajectoryLog;
  const interrupted = vi
    .spyOn(logs, "publishTrajectoryLog")
    .mockImplementationOnce(async (...args) => {
      const sessionKey = "agent:main:a";
      const result = await deleteSessionEntryLifecycle({
        storePath,
        agentId: "main",
        target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
        archiveTranscript: false,
        deleteTranscriptWithoutArchive: true,
      });
      expect(result.deleted).toBe(true);
      await replaceSessionEntry({ storePath, sessionKey }, { sessionId: "a", updatedAt: 20 });
      return publish(...args);
    });
  try {
    const response = await call("status", { agentId: "main" });
    expect(logs.hasTrajectoryLog(options.path, "a")).toBe(false);
    expect(response).toMatchObject([
      false,
      undefined,
      { message: expect.stringContaining("Trajectory session deleted before publication") },
    ]);
    expect(loadSqliteTrajectoryRuntimeEventRowsSync({ storePath, sessionId: "a" })).toEqual([]);
  } finally {
    interrupted.mockRestore();
  }
});

it("retains the source rows if a restored log lost the end of its first batch", async () => {
  const { storePath, db } = await setup();
  const { call } = archiveGateway(storePath);
  appendSqliteTrajectoryRuntimeEvents({ storePath, sessionId: "a" }, [
    event("a", "import", "session.ended"),
  ]);
  const publish = logs.publishTrajectoryLog;
  const interrupted = vi
    .spyOn(logs, "publishTrajectoryLog")
    .mockImplementationOnce(async (...args) => {
      await publish(...args);
      await truncate(args[0], (await stat(args[0])).size - 2);
      throw new Error("interrupted import");
    });
  try {
    expect((await call("status", { agentId: "main" }))?.[0]).toBe(false);
  } finally {
    interrupted.mockRestore();
  }
  await call("status", { agentId: "main" });
  expect(db.prepare("SELECT count(*) AS n FROM trajectory_runtime_events").get()?.n).toBe(1);
});

it("hides partially published archive cursors and resumes without reusing a cursor", async () => {
  const { storePath, options, db, write } = await setup();
  const { call } = archiveGateway(storePath);
  const at = Date.now() - delay - 1000;
  appendSqliteTrajectoryRuntimeEvents({ storePath, sessionId: "a" }, [
    event("a", "first", "session.ended", at),
    event("a", "third", "session.ended", at + 2),
  ]);
  appendSqliteTrajectoryRuntimeEvents({ storePath, sessionId: "b" }, [
    event("b", "second", "session.ended", at + 1),
  ]);
  const publish = logs.publishTrajectoryLog;
  const failure = vi
    .spyOn(logs, "publishTrajectoryLog")
    .mockImplementation(async (file, log, check) => {
      if (log.sessionId === "b" && log.records.some((row) => row.cursor !== undefined)) {
        throw new Error("interrupted archive registration");
      }
      return publish(file, log, check);
    });
  try {
    expect(await call("status", { agentId: "main" })).toMatchObject([
      false,
      undefined,
      { message: expect.stringContaining("interrupted archive registration") },
    ]);
  } finally {
    failure.mockRestore();
  }
  expect((await listTrajectoryArchiveRuns(options)).runs).toEqual([]);
  expect(await readTrajectoryArchiveRun({ ...options, sessionId: "a", cursor: 3 })).toBeNull();
  expect((await call("status", { agentId: "main" }))?.[0]).toBe(true);
  const page = await listTrajectoryArchiveRuns(options);
  expect(page.runs.map((run) => run.runId).toSorted()).toEqual(["first", "second", "third"]);
  expect(new Set(page.runs.map((run) => run.cursor)).size).toBe(3);
  expect(await call("ack", { agentId: "main", cursor: 1 })).toMatchObject([
    true,
    { oldestUnacknowledgedAgeMs: expect.any(Number) },
  ]);
  write(() =>
    db
      .prepare("UPDATE session_windows SET session_key = ? WHERE session_id = ?")
      .run("agent:main:b", "a"),
  );
  expect((await readTrajectoryArchiveRun({ ...options, cursor: 3 }))?.run.sessionKey).toBe(
    "agent:main:b",
  );
  write(() => db.prepare("DELETE FROM session_windows WHERE session_id = ?").run("a"));
  expect((await listTrajectoryArchiveRuns(options)).runs.map((run) => run.runId)).toEqual([
    "second",
  ]);
  const replacement = JSON.stringify(event("b", "different", "session.ended", at));
  write(() =>
    db
      .prepare(
        "INSERT INTO trajectory_runtime_events(session_id,seq,run_id,created_at,event_json) VALUES ('b',0,'different',?,?)",
      )
      .run(at, replacement),
  );
  expect((await call("status", { agentId: "main" }))?.[0]).toBe(false);
  expect(
    db.prepare("SELECT event_json FROM trajectory_runtime_events WHERE session_id='b'").get()
      ?.event_json,
  ).toBe(replacement);
});

it("registers and acknowledges through the Gateway's admitted worker at the configured store", async () => {
  const { options, storePath } = await setup();
  const completed = event("a", "worker-run", "session.ended", Date.now() - delay - 1000);
  appendSqliteTrajectoryRuntimeEvents({ storePath, sessionId: "a" }, [completed]);
  const { config, call } = archiveGateway(storePath);
  {
    const sync = durability.syncDirectory;
    using failure = vi.spyOn(durability, "syncDirectory").mockImplementation(async (directory) => {
      if (directory === path.dirname(options.path)) {
        throw new Error("Failed to sync log parent");
      }
      return sync(directory);
    });
    expect(await call("status", { agentId: "main" })).toMatchObject([
      false,
      undefined,
      { message: expect.stringContaining("Failed to sync log parent") },
    ]);
    expect(failure).toHaveBeenCalledWith(options.path + ".trajectories");
    expect(
      openOpenClawAgentDatabase(options)
        .db.prepare("SELECT COUNT(*) AS n FROM trajectory_runtime_events")
        .get()?.n,
    ).toBe(1);
  }
  expect(await call("status", { agentId: "main" })).toEqual([
    true,
    expect.objectContaining({
      agentId: "main",
      backfillComplete: true,
      registeredThrough: 1,
      acknowledgedThrough: 0,
    }),
  ]);
  const loaded = await readTrajectoryArchiveRun({ ...options, cursor: 1 });
  expect(loaded?.lines).toEqual([JSON.stringify(completed)]);
  const archiveDir = dirs.make();
  const configPath = path.join(archiveDir, "openclaw.json");
  await writeFile(configPath, JSON.stringify(config));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
  const log = vi.fn();
  try {
    await exportTrajectoriesCommand(
      { agent: "main", outputDir: path.join(archiveDir, "archives"), raw: true, json: true },
      { log, error: vi.fn(), exit: vi.fn() },
    );
  } finally {
    vi.unstubAllEnvs();
  }
  const logged = log.mock.calls[0];
  assert(logged);
  const exported = JSON.parse(logged[0]);
  expect(exported).toMatchObject({ nextCursor: 1, exportedRuns: 1 });
  expect(zstdDecompressSync(await readFile(exported.artifacts[0].dataPath)).toString()).toBe(
    JSON.stringify(completed) + "\n",
  );
  expect(await call("ack", { agentId: "main", cursor: 1 }, AbortSignal.abort())).toEqual([
    false,
    undefined,
    expect.objectContaining({ message: expect.stringMatching(/abort/iu) }),
  ]);
  expect((await listTrajectoryArchiveRuns(options)).acknowledgedThrough).toBe(0);
  expect(await call("ack", { agentId: "main", cursor: 1 })).toEqual([
    true,
    expect.objectContaining({ acknowledgedThrough: 1 }),
  ]);
  await expect(readTrajectoryArchiveRun({ ...options, cursor: 1 })).resolves.toBeNull();
});
