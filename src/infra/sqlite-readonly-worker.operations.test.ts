import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, beforeAll, expect, it, vi, type MockInstance } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { prepareAgentSessionStoreDeletionSafety } from "../agents/agent-delete-session-store-safety.targets.js";
import { runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { createSpawnBrokerHost } from "../process/spawn-broker/host.js";
import { GRACEFUL_CANCEL_TIMEOUT_MS } from "../process/supervisor/cancellation-policy.js";
import { createDeferredCore } from "../shared/deferred.js";
import { isPidDefinitelyDead } from "../shared/pid-alive.js";
import { createCurrentOpenClawAgentDatabaseFixtures } from "../state/openclaw-agent-db.test-support.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import * as sqliteRuntime from "./bun-sqlite-library.js";
import { onInternalDiagnosticEvent, waitForDiagnosticEventsDrained } from "./diagnostic-events.js";
import type { DiagnosticWorkerRequestFields } from "./diagnostic-process-types.js";
import { acquireGatewayLock } from "./gateway-lock.js";
import * as hostMemory from "./host-memory.js";
import { cleanupSnapshotOperations } from "./sqlite-readonly-location-cleanup.js";
import type { SqliteReadOnlyOperationCommand } from "./sqlite-readonly-operation-types.js";
import { createSqliteReadOnlyWorkerPool } from "./sqlite-readonly-worker-pool.js";
import {
  captureSqliteReadOnlyWorkerLaunch,
  closeSqliteReadOnlyWorkersForBroker,
  createScopedSqliteReadOnlyWorker,
  createSqliteReadOnlyWorkerScope,
  runSqliteReadOnlyOperation,
} from "./sqlite-readonly-worker.js";
import { observeSettlement } from "./sqlite-readonly.test-support.js";
import { readDatabasePathIdentitySync } from "./sqlite-worker-identity.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const mocked = { ...actual, spawn: vi.fn(actual.spawn) };
  return { ...mocked, default: mocked };
});

const scope = createSqliteReadOnlyWorkerScope();
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterAll(async () => {
    await scope.close();
    await cleanupSnapshotOperations();
    vi.restoreAllMocks();
    cleanup();
  }),
);
let source: string;
let expectedIdentity: string;
let env: NodeJS.ProcessEnv;
let child: ChildProcess;
let sourceDigest: string;
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const spawns = vi.mocked(spawn);
const blocker = { blocker: "survivor" };
const lastChild = (): ChildProcess => spawns.mock.results.at(-1)?.value;

function readCommand(pathname = source) {
  return {
    type: "agentRetirement.sessionStoreBlocker" as const,
    input: prepareAgentSessionStoreDeletionSafety(
      { agents: { entries: { survivor: {} } }, session: { store: pathname } },
      "main",
      env,
    ),
  };
}

const readOptions = () => ({ source: "canonical" as const, expectedIdentity, env });
const runRead = (options: Parameters<typeof runSqliteReadOnlyOperation>[2] = readOptions()) =>
  runSqliteReadOnlyOperation(source, readCommand(), options);
const read = (signal?: AbortSignal) => scope.run(() => runRead({ ...readOptions(), signal }));
const beginCommand = () => ({
  type: "pageCache.begin" as const,
  input: { kind: "agent" as const, maxBytes: 1024, now: Date.now() },
});
const begin = (request: ReturnType<typeof createSqliteReadOnlyWorkerScope>) =>
  request.run(() => runSqliteReadOnlyOperation(source, beginCommand(), readOptions()));

function pauseTransfer(processChild: ChildProcess) {
  const emit = processChild.emit.bind(processChild);
  let paused = createDeferredCore<() => boolean>();
  let pause = true;
  const receiving = vi.spyOn(processChild, "emit").mockImplementation((event, ...args) => {
    const message: unknown = args[0];
    if (
      event === "message" &&
      pause &&
      isRecord(message) &&
      isRecord(message.result) &&
      message.result.type === "start"
    ) {
      pause = false;
      paused.resolve(() => emit(event, ...args));
      return true;
    }
    return emit(event, ...args);
  });
  return {
    receiving,
    get ready() {
      return paused.promise;
    },
    reset() {
      paused = createDeferredCore<() => boolean>();
      pause = true;
    },
  };
}

function failingClosePool() {
  const sessions: Array<ReturnType<typeof createScopedSqliteReadOnlyWorker>> = [];
  const closeMocks: Array<MockInstance<() => Promise<void>>> = [];
  const failure = new Error("fixture native cleanup is unconfirmed");
  const pool = createSqliteReadOnlyWorkerPool((launch) => {
    const session = createScopedSqliteReadOnlyWorker(launch);
    sessions.push(session);
    closeMocks.push(vi.spyOn(session, "close").mockRejectedValue(failure));
    return session;
  });
  const launch = captureSqliteReadOnlyWorkerLaunch(env, "canonical");
  return {
    run: (command: SqliteReadOnlyOperationCommand = readCommand(), requested = launch) =>
      pool.run(source, { ...readOptions(), mode: "operation", command }, requested),
    async close() {
      for (const close of closeMocks) {
        close.mockRestore();
      }
      await Promise.all(sessions.map((session) => session.close()));
    },
  };
}

beforeAll(async () => {
  const root = tempDirs.make("openclaw-readonly-operations-");
  source = path.join(root, "openclaw-agent.sqlite");
  env = { ...process.env, OPENCLAW_STATE_DIR: root };
  createCurrentOpenClawAgentDatabaseFixtures(path.join(root, "template.sqlite"), [
    { path: source, agentId: "main" },
  ]);
  expectedIdentity = readDatabasePathIdentitySync(source).key;
  sourceDigest = digest(readFileSync(source));
  await read();
  child = lastChild();
});

it("rejects a read cancelled while its completed worker retires", async ({ signal }) => {
  const capabilities = vi.spyOn(sqliteRuntime, "getSqliteRuntimeCapabilities").mockReturnValue({
    ...sqliteRuntime.getSqliteRuntimeCapabilities(),
    explicitSqliteCloseReleasesNativeResources: false,
  });
  const retiring = createDeferredCore();
  const release = createDeferredCore();
  const sessions: Array<ReturnType<typeof createScopedSqliteReadOnlyWorker>> = [];
  const closeMocks: Array<MockInstance<() => Promise<void>>> = [];
  const pool = createSqliteReadOnlyWorkerPool((launch) => {
    const session = createScopedSqliteReadOnlyWorker(launch);
    sessions.push(session);
    const close = session.close.bind(session);
    closeMocks.push(
      vi.spyOn(session, "close").mockImplementation(async () => {
        retiring.resolve();
        await release.promise;
        await close();
      }),
    );
    return session;
  });
  const controller = new AbortController();
  const reading = pool.run(
    source,
    { ...readOptions(), mode: "operation", command: readCommand(), signal: controller.signal },
    captureSqliteReadOnlyWorkerLaunch(env, "canonical"),
  );
  try {
    await withinTest(
      awaitGateBeforeSettlement(retiring.promise, reading, "read settled before retirement"),
      signal,
    );
    const failure = new Error("inspection cancelled during retirement");
    controller.abort(failure);
    release.resolve();
    await expect(reading).rejects.toBe(failure);
    await Promise.all(sessions.map((session) => session.closed));
  } finally {
    release.resolve();
    await Promise.allSettled([reading]);
    for (const close of closeMocks) {
      close.mockRestore();
    }
    await Promise.all(sessions.map((session) => session.close()));
    capabilities.mockRestore();
  }
});

it("preserves off-thread reads, queued inputs, and cancellation ownership", async ({ signal }) => {
  {
    using exec = vi.spyOn(DatabaseSync.prototype, "exec");
    using prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    using close = vi.spyOn(DatabaseSync.prototype, "close");
    using all = vi.spyOn(StatementSync.prototype, "all");
    using get = vi.spyOn(StatementSync.prototype, "get");
    using run = vi.spyOn(StatementSync.prototype, "run");
    using iterate = vi.spyOn(StatementSync.prototype, "iterate");
    await expect(read()).resolves.toEqual(blocker);
    expect(digest(readFileSync(source))).toBe(sourceDigest);
    for (const operation of [exec, prepare, close, all, get, run, iterate]) {
      expect(operation).not.toHaveBeenCalled();
    }
  }
  await waitForDiagnosticEventsDrained();
  const events: DiagnosticWorkerRequestFields[] = [];
  const stop = onInternalDiagnosticEvent(
    (event) => {
      if (event.type === "worker.request" && event.kind === "sqlite_read") {
        events.push(event);
      }
    },
    { include: ["worker.request"] },
  );
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const memoryPressure = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(true);
  const transfer = pauseTransfer(child);
  const queuedAbort = new AbortController();
  const activeAbort = new AbortController();
  const pending: Promise<unknown>[] = [];
  try {
    const first = read();
    pending.push(first);
    const release = await withinTest(
      awaitGateBeforeSettlement(transfer.ready, first, "Read settled before its transfer started"),
      signal,
    );
    channel("openclaw.memory.critical").publish(true);
    now = 10;
    const command = readCommand();
    const captured = scope.run(() => runSqliteReadOnlyOperation(source, command, readOptions()));
    pending.push(captured);
    command.input.agentId = "other";
    delete command.input.config.agents?.entries?.survivor;
    const queuedFailure = new Error("queued ownership read cancelled");
    const queued = read(queuedAbort.signal);
    pending.push(queued);
    const rejectedQueued = expect(queued).rejects.toBe(queuedFailure);
    queuedAbort.abort(queuedFailure);
    await waitForDiagnosticEventsDrained();
    expect(events.at(-1)).toMatchObject({ phase: "completed", queueDepth: 1 });
    now = 25;
    release();
    await expect(first).resolves.toEqual(blocker);
    await expect(captured).resolves.toEqual(blocker);
    await rejectedQueued;

    transfer.reset();
    const active = read(activeAbort.signal);
    pending.push(active);
    const activeFailure = new Error("active ownership read cancelled");
    const rejectedActive = expect(active).rejects.toBe(activeFailure);
    await withinTest(
      awaitGateBeforeSettlement(transfer.ready, active, "Read settled before cancellation"),
      signal,
    );
    now = 35;
    activeAbort.abort(activeFailure);
    await rejectedActive;
    expect(child).toMatchObject({ signalCode: "SIGKILL", connected: false });
    expect(digest(readFileSync(source))).toBe(sourceDigest);
    await waitForDiagnosticEventsDrained();
    expect(events.filter((event) => event.phase === "queued")).toHaveLength(4);
    expect(events.filter((event) => event.phase === "started")).toHaveLength(3);
    expect(events.filter((event) => event.phase === "completed")).toHaveLength(4);
    expect(Math.max(...events.map((event) => event.queueDepth))).toBe(2);
    expect(events.at(-1)?.queueDepth).toBe(0);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ phase: "started", queueWaitMs: 15 }),
        expect.objectContaining({ phase: "completed", durationMs: 25 }),
        expect.objectContaining({ phase: "completed", durationMs: 10 }),
      ]),
    );
  } finally {
    stop();
    clock.mockRestore();
    memoryPressure.mockRestore();
    queuedAbort.abort();
    activeAbort.abort();
    transfer.receiving.mockRestore();
    await scope.close();
    await Promise.allSettled(pending);
  }
});

it("reuses workers across closed scopes without carrying database or inspection state", async () => {
  const root = tempDirs.make("openclaw-readonly-second-");
  const other = path.join(root, "openclaw-agent.sqlite");
  createCurrentOpenClawAgentDatabaseFixtures(path.join(root, "template.sqlite"), [
    { path: other, agentId: "other" },
  ]);
  const start = spawns.mock.calls.length;
  const query = async (pathname: string, artifactPreserving?: true) => {
    const request = createSqliteReadOnlyWorkerScope();
    try {
      return await request.run(() =>
        runSqliteReadOnlyOperation(pathname, readCommand(pathname), {
          source: "snapshot",
          expectedIdentity: readDatabasePathIdentitySync(pathname).key,
          env,
          artifactPreserving,
        }),
      );
    } finally {
      await request.close();
    }
  };
  await expect(query(source, true)).resolves.toEqual(blocker);
  await expect(query(other)).resolves.toEqual({ blocker: undefined });
  await expect(runRead()).resolves.toEqual(blocker);
  expect(spawns.mock.calls.length - start).toBe(1);
  const reusedChild = lastChild();
  expect(reusedChild.exitCode).toBeNull();
  reusedChild.kill("SIGKILL");
  await new Promise<void>((resolve) => {
    reusedChild.once("close", resolve);
  });
  await expect(query(other)).resolves.toEqual({ blocker: undefined });
  expect(spawns.mock.calls.length - start).toBe(2);
});

it("closes a queued scope without waiting for an unrelated active transfer", async ({ signal }) => {
  await runRead();
  const activeChild = lastChild();
  const transfer = pauseTransfer(activeChild);
  const firstScope = createSqliteReadOnlyWorkerScope();
  const secondScope = createSqliteReadOnlyWorkerScope();
  const active = firstScope.run(() => runRead());
  const release = await withinTest(
    awaitGateBeforeSettlement(transfer.ready, active, "Active read did not reach transfer"),
    signal,
  );
  const queued = begin(secondScope);
  const rejected = expect(queued).rejects.toThrow("scope closed");
  const closing = secondScope.close();
  const observation = observeSettlement(closing);
  try {
    await nextTurn();
    expect(observation.settled).toBe(true);
    await rejected;
    expect(activeChild.exitCode).toBeNull();
  } finally {
    release();
    transfer.receiving.mockRestore();
    await Promise.allSettled([active, queued, closing]);
    await firstScope.close();
  }
  await expect(active).resolves.toEqual(blocker);
});

it("runs a compatible read on free capacity instead of queueing behind an active read", async ({
  signal,
}) => {
  await cleanupSnapshotOperations();
  const memoryPressure = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
  await runRead();
  const activeChild = lastChild();
  const transfer = pauseTransfer(activeChild);
  const active = runRead();
  const concurrent = runRead();
  const release = await withinTest(
    awaitGateBeforeSettlement(transfer.ready, active, "Active read did not reach transfer"),
    signal,
  );
  try {
    const blocked = new Promise<"blocked">((resolve) => {
      setTimeout(resolve, 5_000, "blocked").unref();
    });
    await expect(Promise.race([concurrent, blocked])).resolves.toEqual(blocker);
    expect(lastChild()).not.toBe(activeChild);
  } finally {
    release();
    transfer.receiving.mockRestore();
    memoryPressure.mockRestore();
    await Promise.allSettled([active, concurrent]);
  }
  await expect(active).resolves.toEqual(blocker);
});

it("prefers a live idle compatible reader over one whose idle retirement is closing", async ({
  signal,
}) => {
  using pressure = vi.spyOn(hostMemory, "isMemoryPressureHigh");
  pressure.mockReturnValue(false);
  const sessions: Array<ReturnType<typeof createScopedSqliteReadOnlyWorker>> = [];
  const children: ChildProcess[] = [];
  const pool = createSqliteReadOnlyWorkerPool((launch) => {
    const session = createScopedSqliteReadOnlyWorker(launch);
    sessions.push(session);
    children.push(lastChild());
    return session;
  });
  const launch = captureSqliteReadOnlyWorkerLaunch(env, "canonical");
  const readFromPool = () =>
    pool.run(source, { ...readOptions(), mode: "operation", command: readCommand() }, launch);
  const expected = { operation: "agentRetirement.sessionStoreBlocker", value: blocker };
  let releaseClose = () => {};
  try {
    await expect(Promise.all([readFromPool(), readFromPool()])).resolves.toEqual([
      expected,
      expected,
    ]);
    expect(sessions).toHaveLength(2);
    const firstTransfer = pauseTransfer(children[0]!);
    const onFirst = readFromPool();
    const releaseFirst = await withinTest(
      awaitGateBeforeSettlement(firstTransfer.ready, onFirst, "First reader did not start"),
      signal,
    );
    const secondTransfer = pauseTransfer(children[1]!);
    const onSecond = readFromPool();
    const releaseSecond = await withinTest(
      awaitGateBeforeSettlement(secondTransfer.ready, onSecond, "Second reader did not start"),
      signal,
    );
    releaseFirst();
    await expect(onFirst).resolves.toEqual(expected);
    firstTransfer.receiving.mockRestore();
    const close = sessions[0]!.close.bind(sessions[0]);
    const held = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    using closing = vi.spyOn(sessions[0]!, "close").mockImplementation(async () => {
      await held;
      await close();
    });
    channel("openclaw.memory.critical").publish(true);
    await expect.poll(() => closing.mock.calls.length).toBe(1);
    releaseSecond();
    await expect(onSecond).resolves.toEqual(expected);
    secondTransfer.receiving.mockRestore();
    const blocked = new Promise<"blocked">((resolve) => {
      setTimeout(resolve, 5_000, "blocked").unref();
    });
    await expect(Promise.race([readFromPool(), blocked])).resolves.toEqual(expected);
    expect(sessions).toHaveLength(2);
  } finally {
    releaseClose();
    await Promise.all(sessions.map((session) => session.close()));
  }
});

it("queues on a busy live compatible reader under pressure instead of replacing a closing one", async ({
  signal,
}) => {
  using pressure = vi.spyOn(hostMemory, "isMemoryPressureHigh");
  pressure.mockReturnValue(false);
  const sessions: Array<ReturnType<typeof createScopedSqliteReadOnlyWorker>> = [];
  const children: ChildProcess[] = [];
  const pool = createSqliteReadOnlyWorkerPool((launch) => {
    const session = createScopedSqliteReadOnlyWorker(launch);
    sessions.push(session);
    children.push(lastChild());
    return session;
  });
  const launch = captureSqliteReadOnlyWorkerLaunch(env, "canonical");
  const readFromPool = () =>
    pool.run(source, { ...readOptions(), mode: "operation", command: readCommand() }, launch);
  const expected = { operation: "agentRetirement.sessionStoreBlocker", value: blocker };
  let releaseClose = () => {};
  try {
    await expect(Promise.all([readFromPool(), readFromPool()])).resolves.toEqual([
      expected,
      expected,
    ]);
    expect(sessions).toHaveLength(2);
    const firstTransfer = pauseTransfer(children[0]!);
    const onFirst = readFromPool();
    const releaseFirst = await withinTest(
      awaitGateBeforeSettlement(firstTransfer.ready, onFirst, "First reader did not start"),
      signal,
    );
    const close = sessions[1]!.close.bind(sessions[1]);
    const held = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    using closing = vi.spyOn(sessions[1]!, "close").mockImplementation(async () => {
      await held;
      await close();
    });
    channel("openclaw.memory.critical").publish(true);
    await expect.poll(() => closing.mock.calls.length).toBe(1);
    pressure.mockReturnValue(true);
    const queued = readFromPool();
    releaseFirst();
    await expect(onFirst).resolves.toEqual(expected);
    firstTransfer.receiving.mockRestore();
    const blocked = new Promise<"blocked">((resolve) => {
      setTimeout(resolve, 5_000, "blocked").unref();
    });
    await expect(Promise.race([queued, blocked])).resolves.toEqual(expected);
    expect(sessions).toHaveLength(2);
  } finally {
    releaseClose();
    await Promise.all(sessions.map((session) => session.close()));
  }
});

it("shares one replacement for compatible reads after pressure retires every reader", async () => {
  using pressure = vi.spyOn(hostMemory, "isMemoryPressureHigh");
  pressure.mockReturnValue(false);
  const sessions: Array<ReturnType<typeof createScopedSqliteReadOnlyWorker>> = [];
  const pool = createSqliteReadOnlyWorkerPool((launch) => {
    const session = createScopedSqliteReadOnlyWorker(launch);
    sessions.push(session);
    return session;
  });
  const launch = captureSqliteReadOnlyWorkerLaunch(env, "canonical");
  const readFromPool = () =>
    pool.run(source, { ...readOptions(), mode: "operation", command: readCommand() }, launch);
  const expected = { operation: "agentRetirement.sessionStoreBlocker", value: blocker };
  let releaseClose = () => {};
  try {
    await expect(Promise.all([readFromPool(), readFromPool()])).resolves.toEqual([
      expected,
      expected,
    ]);
    expect(sessions).toHaveLength(2);
    const held = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const closings = sessions.map((session) => {
      const close = session.close.bind(session);
      return vi.spyOn(session, "close").mockImplementation(async () => {
        await held;
        await close();
      });
    });
    channel("openclaw.memory.critical").publish(true);
    await expect
      .poll(() => closings.every((closing) => closing.mock.calls.length === 1))
      .toBe(true);
    pressure.mockReturnValue(true);
    const reads = Promise.all([readFromPool(), readFromPool()]);
    releaseClose();
    await expect(reads).resolves.toEqual([expected, expected]);
    expect(sessions).toHaveLength(3);
  } finally {
    releaseClose();
    await Promise.all(sessions.map((session) => session.close()));
  }
});

it("takes a released slot instead of waiting for a compatible reader still closing", async () => {
  using pressure = vi.spyOn(hostMemory, "isMemoryPressureHigh");
  pressure.mockReturnValue(false);
  const sessions: Array<ReturnType<typeof createScopedSqliteReadOnlyWorker>> = [];
  const pool = createSqliteReadOnlyWorkerPool((launch) => {
    const session = createScopedSqliteReadOnlyWorker(launch);
    sessions.push(session);
    return session;
  });
  const launch = captureSqliteReadOnlyWorkerLaunch(env, "canonical");
  const readFromPool = () =>
    pool.run(source, { ...readOptions(), mode: "operation", command: readCommand() }, launch);
  const expected = { operation: "agentRetirement.sessionStoreBlocker", value: blocker };
  let releaseClose = () => {};
  try {
    await expect(Promise.all([readFromPool(), readFromPool()])).resolves.toEqual([
      expected,
      expected,
    ]);
    expect(sessions).toHaveLength(2);
    const close = sessions[0]!.close.bind(sessions[0]);
    const held = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    using closing = vi.spyOn(sessions[0]!, "close").mockImplementation(async () => {
      const closed = close();
      await held;
      await closed;
    });
    const secondClosed = vi.spyOn(sessions[1]!, "close");
    channel("openclaw.memory.critical").publish(true);
    await expect.poll(() => closing.mock.calls.length).toBe(1);
    expect(sessions[0]!.isRetired()).toBe(true);
    await expect.poll(() => secondClosed.mock.calls.length).toBe(1);
    await secondClosed.mock.results[0]!.value;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    const blocked = new Promise<"blocked">((resolve) => {
      setTimeout(resolve, 5_000, "blocked").unref();
    });
    await expect(Promise.race([readFromPool(), blocked])).resolves.toEqual(expected);
    expect(sessions).toHaveLength(3);
  } finally {
    releaseClose();
    await Promise.all(sessions.map((session) => session.close()));
  }
});

it("bounds concurrent incompatible launches to four live reader processes", async () => {
  await cleanupSnapshotOperations();
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  let live = 0;
  let peak = 0;
  spawns.mockImplementation((...args) => {
    const processChild = actual.spawn(...args);
    peak = Math.max(peak, ++live);
    processChild.once("close", () => {
      live--;
    });
    return processChild;
  });
  try {
    const rows = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        runRead({
          ...readOptions(),
          env: { ...env, OPENCLAW_POOL_FIXTURE: String(index) },
        }),
      ),
    );
    expect(rows).toEqual(Array.from({ length: 8 }, () => blocker));
    expect(peak).toBeLessThanOrEqual(4);
  } finally {
    await cleanupSnapshotOperations();
    spawns.mockImplementation(actual.spawn);
  }
});

it("quarantines failed cleanup without poisoning healthy capacity or launching a fifth child", async () => {
  await cleanupSnapshotOperations();
  const qualified = sqliteRuntime.getSqliteRuntimeCapabilities();
  const unqualified = { ...qualified, explicitSqliteCloseReleasesNativeResources: false };
  const capabilities = vi
    .spyOn(sqliteRuntime, "getSqliteRuntimeCapabilities")
    .mockReturnValue(unqualified);
  const pool = failingClosePool();
  const start = spawns.mock.calls.length;
  try {
    for (let index = 0; index < 4; index++) {
      await expect(pool.run()).rejects.toThrow("SQLite read and child cleanup failed");
      expect(spawns.mock.calls.length - start).toBe(index + 1);
      if (index < 3) {
        capabilities.mockReturnValue(qualified);
        await expect(pool.run()).resolves.toEqual({
          operation: "agentRetirement.sessionStoreBlocker",
          value: blocker,
        });
        capabilities.mockReturnValue(unqualified);
      }
    }
    await expect(pool.run()).rejects.toThrow("capacity is held by unconfirmed cleanup");
    expect(spawns.mock.calls.length - start).toBe(4);
  } finally {
    capabilities.mockRestore();
    await pool.close();
  }
});

it("admits an incompatible waiter on healthy capacity after a pressure retirement fails", async () => {
  const pressure = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(true);
  const pool = failingClosePool();
  const requested = captureSqliteReadOnlyWorkerLaunch(
    { ...env, OPENCLAW_POOL_FIXTURE: "new" },
    "canonical",
  );
  try {
    const expected = await pool.run();
    const replacement = expect(pool.run(readCommand(), requested)).rejects.toThrow(
      "fixture native cleanup is unconfirmed",
    );
    const waiting = expect(pool.run()).resolves.toEqual(expected);
    await Promise.all([replacement, waiting]);
  } finally {
    pressure.mockRestore();
    await pool.close();
  }
});

it.skipIf(process.platform !== "linux")(
  "wakes capacity waiters when leased native cleanup fails",
  async () => {
    const pool = failingClosePool();
    const warmers = Array.from({ length: 4 }, () => createSqliteReadOnlyWorkerScope());
    const start = spawns.mock.calls.length;
    try {
      for (const request of warmers) {
        await request.run(() => pool.run(beginCommand()));
      }
      const waiting = pool.run();
      const rejected = expect(waiting).rejects.toThrow("capacity is held by unconfirmed cleanup");
      for (const request of warmers) {
        await expect(request.close()).rejects.toThrow("scope cleanup failed");
      }
      await rejected;
      expect(spawns.mock.calls.length - start).toBe(4);
    } finally {
      await pool.close();
      await Promise.allSettled(warmers.map((request) => request.close()));
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "keeps paced page-cache passes isolated from other scopes and launch eviction",
  async () => {
    await cleanupSnapshotOperations();
    const first = createSqliteReadOnlyWorkerScope();
    const second = createSqliteReadOnlyWorkerScope();
    try {
      expect((await begin(first)).complete).toBe(false);
      const firstChild = lastChild();
      expect((await begin(second)).complete).toBe(false);
      const secondChild = lastChild();
      expect(secondChild).not.toBe(firstChild);
      for (let index = 0; index < 5; index++) {
        await runRead({
          ...readOptions(),
          env: { ...env, OPENCLAW_POOL_FIXTURE: `paced-${index}` },
        });
      }
      const progress = await first.run(() =>
        runSqliteReadOnlyOperation(source, { type: "pageCache.step", input: null }, readOptions()),
      );
      expect(typeof progress.complete).toBe("boolean");
      expect(firstChild.exitCode).toBeNull();
      await second.close();
      expect(secondChild.connected).toBe(false);
      expect(secondChild.exitCode !== null || secondChild.signalCode !== null).toBe(true);
      expect(firstChild.exitCode).toBeNull();
      await first.close();
      expect(firstChild.connected).toBe(false);
      expect(firstChild.exitCode !== null || firstChild.signalCode !== null).toBe(true);
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "waits for leased capacity and cancels a waiting scope without disturbing warm passes",
  async ({ signal }) => {
    await cleanupSnapshotOperations();
    const warmers = Array.from({ length: 4 }, () => createSqliteReadOnlyWorkerScope());
    const waiting = createSqliteReadOnlyWorkerScope();
    const aborting = createSqliteReadOnlyWorkerScope();
    const start = spawns.mock.calls.length;
    try {
      await Promise.all(warmers.map(begin));
      channel("openclaw.memory.critical").publish(true);
      const queued = waiting.run(() => runRead());
      const observation = observeSettlement(queued);
      const cancelled = aborting.run(() => runRead());
      const rejected = expect(cancelled).rejects.toThrow("scope closed");
      await aborting.close();
      await rejected;
      await nextTurn();
      expect(observation.settled).toBe(false);
      expect(spawns.mock.calls.length - start).toBe(4);
      await warmers[0]!.close();
      await expect(withinTest(queued, signal)).resolves.toEqual(blocker);
    } finally {
      await Promise.all([...warmers, waiting, aborting].map((request) => request.close()));
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "retires idle readers through IPC without waiting for broker termination grace",
  async () => {
    const first = createSpawnBrokerHost();
    const second = createSpawnBrokerHost();
    const readerScope = createSqliteReadOnlyWorkerScope();
    const readOwner = () => readerScope.run(() => runRead());
    const firstSpawn = vi.spyOn(first, "spawn");
    const secondSpawn = vi.spyOn(second, "spawn");
    try {
      await Promise.all([first.ready(), second.ready()]);
      await runWithSpawnBroker(second, readOwner);
      await runWithSpawnBroker(first, readOwner);
      const firstChild = firstSpawn.mock.results[0]!.value;
      const secondChild = secondSpawn.mock.results[0]!.value;
      expect(firstChild.exitCode).toBeNull();
      expect(secondChild.exitCode).toBeNull();

      const started = performance.now();
      await closeSqliteReadOnlyWorkersForBroker(first);
      await first.close();
      expect(performance.now() - started).toBeLessThan(GRACEFUL_CANCEL_TIMEOUT_MS);
      expect(firstChild).toMatchObject({ exitCode: 0, connected: false });
      expect(secondChild.exitCode).toBeNull();
      await expect(runWithSpawnBroker(second, readOwner)).resolves.toEqual(blocker);
      expect(secondSpawn).toHaveBeenCalledTimes(1);
      await expect(runWithSpawnBroker(first, readOwner)).rejects.toThrow("broker is closing");
    } finally {
      try {
        await readerScope.close();
        await Promise.all([
          closeSqliteReadOnlyWorkersForBroker(first),
          closeSqliteReadOnlyWorkersForBroker(second),
        ]);
      } finally {
        await Promise.all([first.close(), second.close()]);
        firstSpawn.mockRestore();
        secondSpawn.mockRestore();
      }
    }
  },
);

it.each([false, true])(
  "reclaims an idle incompatible reader before growth only under pressure (%s)",
  async (pressured) => {
    const pressure = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(pressured);
    const sessions: Array<ReturnType<typeof createScopedSqliteReadOnlyWorker>> = [];
    const events: string[] = [];
    const readers = new Map<string | undefined, ChildProcess>();
    const pool = createSqliteReadOnlyWorkerPool((launch) => {
      const session = createScopedSqliteReadOnlyWorker(launch);
      sessions.push(session);
      events.push("spawn");
      const readerProcess = lastChild();
      const key = launch.env.OPENCLAW_POOL_FIXTURE;
      if (!readers.has(key)) {
        readers.set(key, readerProcess);
      }
      readerProcess.once("close", () => {
        events.push("close");
        if (readers.get(key) === readerProcess) {
          readers.delete(key);
        }
      });
      return session;
    });
    const readWith = (environment: NodeJS.ProcessEnv, signal?: AbortSignal) =>
      pool.run(
        source,
        { ...readOptions(), mode: "operation", command: readCommand(), signal },
        captureSqliteReadOnlyWorkerLaunch(environment, "canonical"),
      );
    const fullEnv = { ...env, OPENCLAW_POOL_FIXTURE: "caller-only" };
    try {
      await readWith(fullEnv);
      await readWith(fullEnv);
      expect(events).toEqual(["spawn"]);
      expect(spawns.mock.calls.at(-1)?.at(-1)).toHaveProperty(
        "env.OPENCLAW_POOL_FIXTURE",
        "caller-only",
      );
      expect(pressure).not.toHaveBeenCalled();
      const expected = { operation: "agentRetirement.sessionStoreBlocker", value: blocker };
      await expect(Promise.all([readWith(env), readWith(env)])).resolves.toEqual([
        expected,
        expected,
      ]);
      expect(events).toEqual(pressured ? ["spawn", "close", "spawn"] : ["spawn", "spawn", "spawn"]);
      expect(spawns.mock.calls.at(-1)?.at(-1)).not.toHaveProperty("env.OPENCLAW_POOL_FIXTURE");

      events.length = 0;
      const crossing = Promise.all([readWith(fullEnv), readWith(env)]);
      const controller = new AbortController();
      const cancelled = readWith({ ...env, OPENCLAW_POOL_FIXTURE: "cancelled" }, controller.signal);
      controller.abort(new Error("read cancelled during retirement"));
      await expect(cancelled).rejects.toThrow("read cancelled during retirement");
      await expect(crossing).resolves.toEqual([expected, expected]);
      expect(events).toEqual(pressured ? ["close", "spawn", "spawn"] : []);

      const reader = readers.get(undefined)!;
      const transfer = pauseTransfer(reader);
      const activeRead = readWith(env);
      const resume = await transfer.ready;
      try {
        await expect(readWith({ ...env, OPENCLAW_POOL_FIXTURE: "concurrent" })).resolves.toEqual(
          expected,
        );
        expect(reader.exitCode).toBeNull();
      } finally {
        resume();
        transfer.receiving.mockRestore();
        await activeRead;
      }
    } finally {
      pressure.mockRestore();
      await Promise.all(sessions.map((session) => session.close()));
    }
  },
);

it("retires idle readers under memory pressure and reopens for later reads", async () => {
  using pressure = vi.spyOn(hostMemory, "isMemoryPressureHigh");
  pressure.mockReturnValue(true);
  const sessions: Array<ReturnType<typeof createScopedSqliteReadOnlyWorker>> = [];
  const pool = createSqliteReadOnlyWorkerPool((launch) => {
    const session = createScopedSqliteReadOnlyWorker(launch);
    sessions.push(session);
    return session;
  });
  const launch = captureSqliteReadOnlyWorkerLaunch(env, "canonical");
  const readFromPool = () =>
    pool.run(source, { ...readOptions(), mode: "operation", command: readCommand() }, launch);
  const expected = { operation: "agentRetirement.sessionStoreBlocker", value: blocker };
  try {
    await expect(readFromPool()).resolves.toEqual(expected);
    const first = lastChild();
    expect(first.exitCode).toBeNull();
    channel("openclaw.memory.critical").publish(true);
    const successors = Promise.all([readFromPool(), readFromPool()]);
    await expect.poll(() => first.exitCode, { timeout: 5_000 }).toBe(0);
    await sessions[0]!.closed;
    await expect(successors).resolves.toEqual([expected, expected]);
    await readFromPool();
    expect(sessions).toHaveLength(2);
    expect(lastChild()).not.toBe(first);
  } finally {
    await Promise.all(sessions.map((session) => session.close()));
  }
});

it.each([false, true])(
  "admits a new reader when the first of two same-host pressure retirements finishes (cancel reservation: %s)",
  async (cancelReservation) => {
    using pressure = vi.spyOn(hostMemory, "isMemoryPressureHigh");
    pressure.mockReturnValue(false);
    const sessions: Array<ReturnType<typeof createScopedSqliteReadOnlyWorker>> = [];
    const pool = createSqliteReadOnlyWorkerPool((launch) => {
      const session = createScopedSqliteReadOnlyWorker(launch);
      sessions.push(session);
      return session;
    });
    const readFor = (name: string, signal?: AbortSignal) =>
      pool.run(
        source,
        { ...readOptions(), mode: "operation", command: readCommand(), signal },
        captureSqliteReadOnlyWorkerLaunch({ ...env, OPENCLAW_POOL_FIXTURE: name }, "canonical"),
      );
    const release = createDeferredCore();
    let admitted: ReturnType<typeof readFor> | undefined;
    try {
      const expected = await readFor("slow");
      const slow = lastChild();
      await readFor("fast");
      const first = sessions[0]!;
      const close = first.close.bind(first);
      using held = vi.spyOn(first, "close");
      held.mockImplementation(async () => {
        await release.promise;
        await close();
      });
      channel("openclaw.memory.critical").publish(true);
      if (cancelReservation) {
        await sessions[1]!.closed;
        await nextTurn();
        const controller = new AbortController();
        const cancelled = readFor("cancelled", controller.signal);
        admitted = readFor("new");
        controller.abort(new Error("released slot reservation cancelled"));
        await expect(cancelled).rejects.toThrow("released slot reservation cancelled");
      } else {
        admitted = readFor("new");
        await sessions[1]!.closed;
      }
      await nextTurn();
      expect(slow.exitCode).toBeNull();
      expect(sessions).toHaveLength(3);
      await expect(admitted).resolves.toEqual(expected);
      const previous = lastChild();
      const transfer = pauseTransfer(previous);
      const active = readFor("new");
      const resume = await transfer.ready;
      try {
        pressure.mockReturnValue(true);
        admitted = readFor("next");
        await nextTurn();
        expect(previous.exitCode).toBeNull();
        expect(sessions).toHaveLength(3);
      } finally {
        resume();
        transfer.receiving.mockRestore();
        await active;
      }
      await nextTurn();
      expect(sessions[2]!.isRetired()).toBe(true);
      await expect(admitted).resolves.toEqual(expected);
      expect(previous.exitCode).toBe(0);
      expect(slow.exitCode).toBeNull();
    } finally {
      release.resolve();
      await Promise.allSettled([admitted]);
      await Promise.all(sessions.map((session) => session.close()));
    }
  },
);

it("declines an ownerless startup metadata read without blocking Gateway admission", async () => {
  const root = tempDirs.make("openclaw-startup-metadata-owner-");
  const stateEnv = {
    ...process.env,
    OPENCLAW_STATE_DIR: root,
    OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
  };
  writeFileSync(stateEnv.OPENCLAW_CONFIG_PATH, "{}", "utf8");
  const databasePath = path.join(root, "state", "openclaw.sqlite");
  openOpenClawStateDatabase({ env: stateEnv });
  closeOpenClawStateDatabaseForTest();
  const broker = createSpawnBrokerHost();
  const brokerSpawn = vi.spyOn(broker, "spawn");
  try {
    await broker.ready();
    await expect(
      runWithSpawnBroker(broker, () =>
        runSqliteReadOnlyOperation(
          databasePath,
          {
            type: "startupMetadata.readCurrent",
            input: { type: "config.health.read", input: undefined },
          },
          {
            source: "canonical",
            expectedIdentity: readDatabasePathIdentitySync(databasePath).key,
            env: stateEnv,
          },
        ),
      ),
    ).resolves.toBeUndefined();

    expect(brokerSpawn).toHaveBeenCalledTimes(1);
    const reader = brokerSpawn.mock.results[0]?.value;
    expect(reader?.pid).toBeTypeOf("number");
    expect(isPidDefinitelyDead(reader!.pid!)).toBe(true);

    const gateway = await acquireGatewayLock({
      env: stateEnv,
      allowInTests: true,
      timeoutMs: 0,
      lockDir: path.join(root, "__locks"),
    });
    expect(gateway).not.toBeNull();
    await gateway?.release();
  } finally {
    closeOpenClawStateDatabaseForTest();
    await closeSqliteReadOnlyWorkersForBroker(broker);
    await broker.close();
  }
});
