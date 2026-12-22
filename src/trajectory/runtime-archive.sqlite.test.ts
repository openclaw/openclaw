import { mkdir, readFile, writeFile, truncate, stat } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdDecompressSync } from "node:zlib";
import { afterAll, assert, expect, it, vi } from "vitest";
import { exportTrajectoriesCommand } from "../commands/export-trajectories.js";
import {
  deleteSessionEntryLifecycle,
  patchSessionEntryCore,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import { sessionSharingTestContext } from "../gateway/server-methods/sessions-sharing.test-support.js";
import { trajectoryArchiveHandlers } from "../gateway/server-methods/sessions-trajectory-archive.js";
import type { RespondFn } from "../gateway/server-methods/types.js";
import * as durability from "../infra/directory-durability.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { agentDatabaseWriteAdmissionState } from "../state/openclaw-agent-write-admission-state.js";
import { runOpenClawAgentWriteAdmission } from "../state/openclaw-agent-write-admission.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { listTrajectoryArchiveRuns, readTrajectoryArchiveRun } from "./runtime-archive-read.js";
import {
  acknowledgeTrajectoryArchive,
  advanceTrajectoryArchive,
} from "./runtime-archive.sqlite.js";
import { readTrajectoryLogSource, retireTrajectoryLogSource } from "./runtime-log-source.worker.js";
import { appendTrajectoryLog, maintainTrajectoryLogs } from "./runtime-log-store.js";
import * as logs from "./runtime-log.js";
import { createSqliteTrajectoryRuntimeSink } from "./runtime-store-writer.js";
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

it.each(["age", "bytes"])(
  "protects completed runs in logs from rolling and %s eviction until acknowledgment",
  async (pressure) => {
    const { options, storePath, db } = await setup();
    const { call } = archiveGateway(storePath);
    using clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const policy = {
      trajectoryArchiveGuard: true,
      maxGlobalRuntimeBytes: pressure === "bytes" ? 1 : undefined,
    };
    const firstAt = now - (pressure === "age" ? 30 * 86_400_000 : 1000);
    const first = [
      event("a", "old", "session.started", firstAt, 4096),
      event("a", "old", "session.ended", firstAt),
    ];
    const second = [event("a", "new", "session.started"), event("a", "new", "session.ended")];
    const load = () =>
      loadSqliteTrajectoryRuntimeEventRowsSync({ storePath, sessionId: "a" }).map(
        (row) => row.event,
      );
    for (const batch of [first, second]) {
      await appendTrajectoryLog(
        options,
        {
          sessionId: "a",
          maxRuntimeBytes: trajectoryEventBytes(first),
          events: batch.map((item) => ({
            ts: item.ts,
            runId: item.runId,
            type: item.type,
            line: JSON.stringify(item),
          })),
        },
        () => policy,
        () => {},
      );
    }
    expect(db.prepare("SELECT count(*) AS n FROM trajectory_runtime_events").get()?.n).toBe(0);
    expect(load()).toEqual([...first, ...second]);
    const sweep = () =>
      maintainTrajectoryLogs(
        options,
        async () => {
          throw new Error("Unexpected database mutation during file cleanup");
        },
        () => {},
        Date.now(),
        policy,
        { sessionId: "b", invalidate() {} },
      );
    clock.mockReturnValue(now + delay - 1);
    expect((await call("status", { agentId: "main" }))?.[0]).toBe(true);
    expect((await listTrajectoryArchiveRuns(options)).runs).toEqual([]);
    clock.mockReturnValue(now + delay);
    expect((await call("status", { agentId: "main" }))?.[0]).toBe(true);
    expect((await listTrajectoryArchiveRuns(options)).runs.map((row) => row.runId)).toEqual([
      "old",
      "new",
    ]);
    expect((await sweep()).deleted).toBe(0);
    expect(load()).toEqual([...first, ...second]);
    expect((await readTrajectoryArchiveRun({ ...options, cursor: 1 }))?.lines).toEqual(
      first.map((item) => JSON.stringify(item)),
    );
    expect((await call("ack", { agentId: "main", cursor: 1 }))?.[0]).toBe(true);
    expect((await sweep()).deleted).toBe(1);
    expect(load()).toEqual(second);
    expect((await listTrajectoryArchiveRuns(options)).runs.map((row) => row.runId)).toEqual([
      "new",
    ]);
  },
);

const limit = 3000;

function guardedLog(options: Parameters<typeof appendTrajectoryLog>[0]) {
  let windowFacts: Awaited<ReturnType<typeof appendTrajectoryLog>> | undefined;
  return {
    append: async (
      items: ReturnType<typeof event>[],
      maxRuntimeBytes = limit,
      guard = () => true,
    ) => {
      windowFacts = await appendTrajectoryLog(
        options,
        {
          sessionId: "a",
          maxRuntimeBytes,
          windowFacts,
          events: items.map((item) => ({ ...item, line: JSON.stringify(item) })),
        },
        () => ({ trajectoryArchiveGuard: guard() }),
        () => {},
      );
    },
    forget: () => {
      windowFacts = undefined;
    },
  };
}

it.each([
  "nothing",
  "acknowledgment",
  "guard",
  "limit",
  "restart",
  "run without an id",
  "active run over the limit",
])("rereads a guarded log over its limit only when rows can be freed (%s)", async (change) => {
  const { options, storePath } = await setup();
  const { call } = archiveGateway(storePath);
  using clock = vi.spyOn(Date, "now").mockReturnValue(now);
  using read = vi.spyOn(logs, "readTrajectoryLog");
  const { append, forget } = guardedLog(options);
  const stored = () =>
    loadSqliteTrajectoryRuntimeEventRowsSync({ storePath, sessionId: "a" }).map((row) => row.event);
  const old = [event("a", "old", "session.started", now, 4096), event("a", "old", "session.ended")];
  const tool = (runId: string, payloadSize?: number) =>
    event("a", runId, "tool.result", now, payloadSize);
  // Written under a higher limit, so the old run is over the limit without being the active one.
  await append(old, 10_000);
  const small = tool("active");
  await append([tool("other")]);
  read.mockClear();
  await append([small]);
  expect(read).not.toHaveBeenCalled();
  const kept = [...old, tool("other"), small];
  expect(stored()).toEqual(kept);

  let next = tool("active");
  let expected = [...kept, next];
  if (change === "acknowledgment") {
    clock.mockReturnValue(now + delay);
    expect((await call("status", { agentId: "main" }))?.[0]).toBe(true);
    expect((await call("ack", { agentId: "main", cursor: 1 }))?.[0]).toBe(true);
    expected = [tool("other"), small, next];
  } else if (change === "guard") {
    await append([tool("third", 2500)], limit, () => false);
    expected = [tool("third", 2500), next];
    expect(stored()).toEqual(expected.slice(0, 1));
  } else if (change === "restart") {
    forget();
  } else if (change === "run without an id") {
    next = { ...next, runId: undefined };
    // Rows without a run are never archived, so they are the first to go.
    expected = kept;
  } else if (change === "active run over the limit") {
    next = tool("active", 2400);
    expected = [...old, tool("other"), next];
  }
  read.mockClear();
  await append([next], change === "limit" ? limit - 1 : limit);
  expect(read.mock.calls.length > 0).toBe(change !== "nothing");
  expect(stored()).toEqual(expected);
});

it("trims a guarded active run by its UTF-16 size", async () => {
  const { options, storePath } = await setup("UTF-16le");
  const { append } = guardedLog(options);
  const old = event("a", "old", "session.started", now, 4096);
  // Two of these fit the limit as UTF-8 but not as UTF-16.
  const [first, second] = ["first", "second"].map((type) => event("a", "active", type, now, 700));
  await append([old], 10_000);
  await append([first!]);
  await append([second!]);
  expect(
    loadSqliteTrajectoryRuntimeEventRowsSync({ storePath, sessionId: "a" }).map((row) => row.event),
  ).toEqual([old, second]);
});

it("refuses a held append when the guard turns off during it", async () => {
  const { options, storePath } = await setup();
  const { append } = guardedLog(options);
  const old = event("a", "old", "session.started", now, 4096);
  const kept = event("a", "active", "kept");
  await append([old], 10_000);
  await append([kept]);
  using read = vi.spyOn(logs, "readTrajectoryLog");
  const guard = vi.fn(() => false).mockReturnValueOnce(true);
  await expect(append([event("a", "active", "refused")], limit, guard)).rejects.toThrow(
    "Trajectory archive policy changed during append",
  );
  expect(read).not.toHaveBeenCalled();
  expect(
    loadSqliteTrajectoryRuntimeEventRowsSync({ storePath, sessionId: "a" }).map((row) => row.event),
  ).toEqual([old, kept]);
});

it("resumes archive registration after the per-pass limit", async () => {
  const { storePath, options } = await setup();
  const { call } = archiveGateway(storePath);
  using clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const events = Array.from({ length: 16_385 }, (_, index) => {
    const item = event("a", String(index), "session.ended", now + index, 0);
    return { ...item, line: JSON.stringify(item) };
  });
  await appendTrajectoryLog(
    options,
    { sessionId: "a", maxRuntimeBytes: 10 * 1024 * 1024, events },
    () => ({ trajectoryArchiveGuard: true }),
    () => {},
  );
  clock.mockReturnValue(now + delay + events.length);
  expect((await call("status", { agentId: "main" }))?.[1]).toMatchObject({
    registeredThrough: 16_384,
    more: true,
  });
  expect((await call("status", { agentId: "main" }))?.[1]).toMatchObject({
    registeredThrough: 16_385,
    more: false,
  });
  using files = vi.spyOn(logs, "trajectoryLogFiles");
  const page = await listTrajectoryArchiveRuns({ ...options, after: 16_384 });
  expect(page.runs.map((run) => run.runId)).toEqual(["16384"]);
  expect(files).toHaveBeenCalled();
  files.mockClear();
  expect(await listTrajectoryArchiveRuns({ ...options, after: page.registeredThrough })).toEqual({
    ...page,
    runs: [],
  });
  expect(files).not.toHaveBeenCalled();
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
    appendSqliteTrajectoryRuntimeEvents({ ...scope, sessionId: "a" }, [
      event("a", "same", "session.started"),
      event("a", "same", "session.ended"),
    ]);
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

it.each(["same", "other"])(
  "allows a held writer to append to the %s run while archive acknowledgment waits",
  async (run) => {
    const root = dirs.make();
    const storePath = path.join(root, "agents", "main", "sessions", "sessions.json");
    const options = {
      agentId: "main",
      path: path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite"),
    };
    const entry = { sessionId: "a", updatedAt: 10 };
    await patchSessionEntryCore({ sessionKey: "agent:main:a", storePath }, () => entry, {
      fallbackEntry: entry,
      replaceEntry: true,
      skipMaintenance: true,
    });
    const { call } = archiveGateway(storePath);
    using clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const first = event("a", "same", "session.ended");
    await appendTrajectoryLog(
      options,
      {
        sessionId: "a",
        maxRuntimeBytes: 65536,
        events: [{ ...first, line: JSON.stringify(first) }],
      },
      () => ({ trajectoryArchiveGuard: true }),
      () => {},
    );
    clock.mockReturnValue(now + delay);
    expect((await call("status", { agentId: "main" }))?.[0]).toBe(true);
    expect((await listTrajectoryArchiveRuns(options)).runs.map((row) => row.cursor)).toEqual([1]);
    const sink = await createSqliteTrajectoryRuntimeSink({
      env: process.env,
      sessionId: "a",
      sessionTarget: {
        agentId: "main",
        storePath: options.path,
        sessionKey: "agent:main:a",
        sessionId: "a",
      },
      maxRuntimeFileBytes: 65536,
      readRetentionPolicy: () => ({ trajectoryArchiveGuard: true }),
    });
    assert(sink);
    const entered = createDeferredCore();
    const flushNow = createDeferredCore();
    const release = createDeferredCore();
    let flushed = false;
    let nested: Promise<void> | undefined;
    const held = runOpenClawAgentWriteAdmission(options, async () => {
      entered.resolve();
      await flushNow.promise;
      const next = event("a", run, "tool.result", now + delay);
      sink.write(next, JSON.stringify(next));
      nested = sink.flush().then(() => {
        flushed = true;
      });
      void nested.catch(() => {});
      await release.promise;
    });
    await entered.promise;
    const ack = call("ack", { agentId: "main", cursor: 1 });
    try {
      await expect
        .poll(() => agentDatabaseWriteAdmissionState.queues.get(options.path)?.pending.length)
        .toBe(1);
      flushNow.resolve();
      await expect.poll(() => flushed, { timeout: 3000 }).toBe(true);
    } finally {
      flushNow.resolve();
      release.resolve();
      await held;
      await Promise.allSettled([ack, nested]);
    }
    await nested;
    expect((await ack)?.[0]).toBe(run === "other");
    expect((await listTrajectoryArchiveRuns(options)).acknowledgedThrough).toBe(
      run === "other" ? 1 : 0,
    );
    expect(
      loadSqliteTrajectoryRuntimeEventRowsSync({ storePath, sessionId: "a" }).at(-1)?.event.type,
    ).toBe("tool.result");
  },
);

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

it("falls back when a registered successor reopens and rejects its stale cursor", async () => {
  const { options, storePath } = await setup();
  const { call } = archiveGateway(storePath);
  const at = Date.now() - delay - 10_000;
  appendSqliteTrajectoryRuntimeEvents({ storePath, sessionId: "a" }, [
    event("a", "first", "session.ended", at),
    event("a", "third", "session.ended", at + 2_000),
  ]);
  appendSqliteTrajectoryRuntimeEvents({ storePath, sessionId: "b" }, [
    event("b", "second", "session.ended", at + 1_000),
  ]);
  const agentId = "main";
  expect(await call("status", { agentId })).toMatchObject([true, { registeredThrough: 3 }]);
  const late = event("b", "second", "session.started", Date.now());
  const append = logs.trajectoryLogQueue.enqueue(logs.trajectoryLogPath(options.path, "b"), () =>
    appendTrajectoryLog(
      options,
      {
        sessionId: "b",
        maxRuntimeBytes: 65_536,
        events: [{ ...late, line: JSON.stringify(late) }],
      },
      () => ({ trajectoryArchiveGuard: true }),
      () => {},
    ),
  );
  const stale = call("ack", { agentId, cursor: 2 });
  await append;
  expect((await stale)?.[0]).toBe(false);
  const current = Date.now();
  using clock = vi.spyOn(Date, "now");
  clock.mockReturnValue(current);
  expect(await call("ack", { agentId, cursor: 1 })).toMatchObject([
    true,
    { acknowledgedThrough: 1, oldestUnacknowledgedAgeMs: current - (at + 2_000) },
  ]);
  expect(await call("ack", { agentId, cursor: 3 })).toMatchObject([
    true,
    { acknowledgedThrough: 3, oldestUnacknowledgedAgeMs: null },
  ]);
  expect(await call("ack", { agentId, cursor: 1 })).toMatchObject([
    true,
    { acknowledgedThrough: 3, oldestUnacknowledgedAgeMs: null },
  ]);
});

it("rechecks the oldest pending run on a replay behind the watermark", async () => {
  const { storePath } = await setup();
  const { call } = archiveGateway(storePath);
  const at = Date.now();
  using clock = vi.spyOn(Date, "now");
  clock.mockReturnValue(at);
  appendSqliteTrajectoryRuntimeEvents({ storePath, sessionId: "a" }, [
    event("a", "one", "session.ended", at - delay - 3_000),
    event("a", "two", "session.ended", at - delay - 2_000),
  ]);
  appendSqliteTrajectoryRuntimeEvents({ storePath, sessionId: "b" }, [
    event("b", "three", "session.ended", at - delay - 1_000),
  ]);
  const agentId = "main";
  expect(await call("status", { agentId })).toMatchObject([true, { registeredThrough: 3 }]);
  using visits = vi.spyOn(logs, "visitTrajectoryLog");
  expect(await call("ack", { agentId, cursor: 1 })).toMatchObject([
    true,
    { acknowledgedThrough: 1, oldestUnacknowledgedAgeMs: delay + 2_000 },
  ]);
  expect(visits).toHaveBeenCalledTimes(1);
  for (const cursor of [2, 1]) {
    expect(await call("ack", { agentId, cursor })).toMatchObject([
      true,
      { acknowledgedThrough: 2, oldestUnacknowledgedAgeMs: delay + 1_000 },
    ]);
  }
});

it("rechecks the imported digest without encoding a second copy of the trajectory", async () => {
  const { storePath, db, write } = await setup();
  const scope = { storePath, sessionId: "a" };
  appendSqliteTrajectoryRuntimeEvents(scope, [event("a", "import", "session.started", now, 4096)]);
  using encode = vi.spyOn(logs, "encodeLogBrotli");
  const readDigest = () => {
    const source = readTrajectoryLogSource(db, scope.sessionId);
    assert(source.kind === "session" && source.log.importedDigest);
    expect(source.log.records[0]?.compressed).toBe("br");
    return source.log.importedDigest;
  };
  const retire = (digest: string) =>
    write(() => retireTrajectoryLogSource(db, scope.sessionId, digest));
  const original = readDigest();
  expect(encode).toHaveBeenCalledTimes(1);
  appendSqliteTrajectoryRuntimeEvents(scope, [event("a", "import", "session.ended", now + 1)]);
  expect(() => retire(original)).toThrow("does not match the imported events");
  expect(loadSqliteTrajectoryRuntimeEventRowsSync(scope)).toHaveLength(2);
  const current = readDigest();
  expect(current).not.toBe(original);
  retire(current);
  expect(loadSqliteTrajectoryRuntimeEventRowsSync(scope)).toHaveLength(0);
  expect(encode).toHaveBeenCalledTimes(2);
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
  {
    const sync = logs.syncTrajectoryLog;
    using failedSync = vi.spyOn(logs, "syncTrajectoryLog");
    failedSync.mockImplementation(async (file) => {
      if (file === logs.trajectoryLogPath(options.path, "a")) {
        throw new Error("Archive file sync failed");
      }
      await sync(file);
    });
    expect(await call("status", { agentId: "main" })).toMatchObject([
      false,
      undefined,
      { message: expect.stringContaining("Archive file sync failed") },
    ]);
    expect((await listTrajectoryArchiveRuns(options)).runs).toEqual([]);
  }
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
    const listing = vi.fn();
    await exportTrajectoriesCommand(
      { agent: "main", raw: true, list: true, limitRuns: "1", json: true },
      { log: listing, error: vi.fn(), exit: vi.fn() },
    );
    const listed = listing.mock.calls[0];
    assert(listed);
    expect(JSON.parse(listed[0])).toEqual({
      agentId: "main",
      acknowledgedThrough: 0,
      registeredThrough: 1,
      runs: [{ cursor: 1, sessionId: "a", runId: "worker-run", lastSeq: loaded?.run.lastSeq }],
    });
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
  using files = vi.spyOn(logs, "trajectoryLogFiles");
  expect(await listTrajectoryArchiveRuns(options)).toMatchObject({
    acknowledgedThrough: 1,
    registeredThrough: 1,
    runs: [],
  });
  expect(files).not.toHaveBeenCalled();
});
