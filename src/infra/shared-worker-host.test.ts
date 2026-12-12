import { once } from "node:events";
import { mkdirSync, readdirSync, readlinkSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MessageChannel, type MessagePort, Worker } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { findSourceImportBackedges } from "../../test/helpers/source-import-closure.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { initializeGatewayResourceProfile } from "./gateway-resource-profile.js";
import { resolveRuntimeProcessEntrypointUrl } from "./runtime-process-url.js";
import { resolveRuntimeWorkerThreadExecArgv } from "./runtime-worker-url.js";
import {
  claimsSharedHostSlot,
  createHostedWorker,
  isHostedWorkerEndpoint,
  type HostedWorkerEndpoint,
} from "./shared-worker-host.js";
import { sharedHostSqliteKeys } from "./shared-worker-host.types.js";
import { getTrackedWorkerPoolSnapshot } from "./worker-cpu.js";
import {
  createWorkerPoolMemoryBudget,
  getWorkerMemoryBudgetSnapshot,
  initializeWorkerMemoryBudget,
} from "./worker-memory-budget.js";
import {
  captureRetainedNativeWorkerSource,
  closeDefaultRetainedNativeWorkerSource,
} from "./worker-native-lifecycle.js";
import { createWorkerTaskHost } from "./worker-task-host.js";
import { createOwnedWorkerTaskPool } from "./worker-task-pool.js";

const sqliteStore = resolveRuntimeProcessEntrypointUrl("sqliteStore");
const live = new Set<HostedWorkerEndpoint>();

function carrier(key: string) {
  const endpoint = createHostedWorker(sqliteStore, {}, { key, ready: false });
  live.add(endpoint);
  const exited = new Promise<{ code: number; error?: Error }>((resolve) => {
    let error: Error | undefined;
    endpoint.on("error", (failure) => {
      error = failure;
    });
    endpoint.once("exit", (code) => resolve({ code, error }));
  });
  const started = new Promise<void>((resolve) => {
    endpoint.once("started", resolve);
  });
  return { endpoint, started, exited };
}

afterEach(async () => {
  for (const endpoint of live) {
    endpoint.retiring("cancelled");
    await endpoint.terminate();
  }
  live.clear();
  initializeWorkerMemoryBudget(
    initializeGatewayResourceProfile({ profile: "standard" }),
    undefined,
  );
});

it("keeps console capture out of the shared host until an endpoint needs it", () => {
  expect(
    findSourceImportBackedges("src/infra/shared-worker-host.worker.ts", ["src/logging/console.ts"]),
  ).toEqual([]);
});

it("hosts nothing outside the lean profile", () => {
  initializeGatewayResourceProfile({ profile: "standard" });
  expect(claimsSharedHostSlot(sqliteStore, "sqlite-store:agent")).toBe(false);
});

it("routes diagnostics before loading the SQLite endpoint's file logger", async ({ signal }) => {
  const host = resolveRuntimeProcessEntrypointUrl("sharedWorkerHost");
  const probe = `
    import { workerData } from "node:worker_threads";
    const fileLoggerLoaded = () => Object.hasOwn(globalThis, Symbol.for("openclaw.fileLogTransport"));
    await import(workerData.host);
    const routed = globalThis[Symbol.for("openclaw.loggingState")].forceConsoleToStderr;
    const cold = fileLoggerLoaded();
    await import(workerData.sqlite);
    workerData.control.postMessage([routed, cold, fileLoggerLoaded()]);
  `;
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(probe)}`), {
    execArgv: resolveRuntimeWorkerThreadExecArgv(host),
    workerData: {
      sharedWorkerHost: true,
      control: port2,
      host: host.href,
      sqlite: sqliteStore.href,
    },
    transferList: [port2],
  });
  worker.once("message", ({ port }: { port: MessagePort }) => port.close());
  try {
    const [states] = await withinTest(
      Promise.race([once(port1, "message"), once(worker, "exit")]),
      signal,
    );
    expect(states).toEqual([true, false, true]);
  } finally {
    port1.close();
    await worker.terminate();
  }
});

it("replaces the whole host when one endpoint needs physical termination", async () => {
  initializeGatewayResourceProfile({ profile: "lean" });
  const agent = carrier("sqlite-store:agent");
  const shared = carrier("sqlite-store:shared-state");
  await Promise.all([agent.started, shared.started]);
  // Two logical endpoints, one physical isolate; a key admits one live endpoint.
  expect(agent.endpoint.threadId).toBe(shared.endpoint.threadId);
  expect(claimsSharedHostSlot(sqliteStore, "sqlite-store:agent")).toBe(false);
  const census = getTrackedWorkerPoolSnapshot().workerCensus;
  expect(census.find((row) => row.kind === "shared-worker-host.worker.js")).toMatchObject({
    count: 1,
    hostedEndpoints: 2,
  });

  const firstThread = agent.endpoint.threadId;
  agent.endpoint.retiring("cancelled");
  await agent.endpoint.terminate();
  const sibling = await shared.exited;
  // The uninvolved endpoint fails explicitly instead of silently losing its isolate.
  expect(sibling.code).not.toBe(0);
  expect(sibling.error?.message).toMatch(/^Shared worker host failed: sqlite-store endpoint/);
  expect(shared.endpoint.terminalFailure).toBe(sibling.error);
  expect(shared.endpoint.stoppedByCoTenant).toBe(true);
  expect(agent.endpoint.stoppedByCoTenant).toBe(false);

  expect(claimsSharedHostSlot(sqliteStore, "sqlite-store:agent")).toBe(true);
  const replacement = carrier("sqlite-store:agent");
  await replacement.started;
  expect(replacement.endpoint.threadId).not.toBe(firstThread);
});

it("hosts every lane of a lean pool and fails them together when one needs termination", async () => {
  initializeGatewayResourceProfile({ profile: "lean" });
  const url = resolveRuntimeProcessEntrypointUrl("sessionTranscript");
  const host = createWorkerTaskHost();
  const lane = () => {
    const { worker } = host.createWorker(url, {});
    if (!isHostedWorkerEndpoint(worker)) {
      throw new Error("Expected a hosted endpoint in the qualified lean runtime");
    }
    live.add(worker);
    const exited = new Promise<{ code: number; error?: Error }>((resolve) => {
      let error: Error | undefined;
      worker.on("error", (failure) => {
        error = failure;
      });
      worker.once("exit", (code) => resolve({ code, error }));
    });
    return { worker, exited, started: once(worker, "started") };
  };
  const first = lane();
  const second = lane();
  await Promise.all([first.started, second.started]);
  expect(second.worker.threadId).toBe(first.worker.threadId);

  first.worker.retiring("cancelled");
  await first.worker.terminate();
  // The sibling lane's in-flight work fails explicitly; nothing is left on a dead isolate.
  const sibling = await second.exited;
  expect(sibling.code).not.toBe(0);
  expect(sibling.error?.message).toMatch(/^Shared worker host failed: session-transcript endpoint/);

  const replacement = lane();
  await replacement.started;
  expect(replacement.worker.threadId).not.toBe(first.worker.threadId);
});

it("detaches an idle endpoint logically and releases the host after the last one", async () => {
  initializeGatewayResourceProfile({ profile: "lean" });
  const agent = carrier("sqlite-store:agent");
  const shared = carrier("sqlite-store:shared-state");
  await Promise.all([agent.started, shared.started]);

  agent.endpoint.retiring("idle_timeout");
  await agent.endpoint.terminate();
  expect(await agent.exited).toEqual({ code: 0, error: undefined });
  expect(shared.endpoint.executionStopped).toBe(false);
  expect(claimsSharedHostSlot(sqliteStore, "sqlite-store:agent")).toBe(true);

  shared.endpoint.retiring("idle_timeout");
  await shared.endpoint.terminate();
  expect(await shared.exited).toEqual({ code: 0, error: undefined });
  // The last endpoint's retirement joins the physical host, so the native source can close.
  expect(claimsSharedHostSlot(sqliteStore, "sqlite-store:agent")).toBe(true);
  await closeDefaultRetainedNativeWorkerSource();
  expect(
    getTrackedWorkerPoolSnapshot().workerCensus.some(
      (row) => row.kind === "shared-worker-host.worker.js",
    ),
  ).toBe(false);
});

it("joins the host at terminal native close when an endpoint's owner never stops it", async () => {
  initializeGatewayResourceProfile({ profile: "lean" });
  // Stands in for an endpoint of a plain task pool (the plugin catalog reader), whose owner
  // has no native close and is still live when terminal cleanup closes the native source.
  const reader = carrier("sqlite-store:agent");
  await reader.started;

  const source = captureRetainedNativeWorkerSource({ runtimeGeneration: undefined });
  const owner = {};
  source.retain(owner, async () => {
    throw new Error("reader cleanup refused");
  });
  await expect(closeDefaultRetainedNativeWorkerSource()).rejects.toThrow(
    "Native worker execution owner cleanup failed",
  );
  expect(reader.endpoint.executionStopped).toBe(false);

  source.retain(owner, async () => {});
  await closeDefaultRetainedNativeWorkerSource();
  expect(await reader.exited).toEqual({ code: 0, error: undefined });
  expect(
    getTrackedWorkerPoolSnapshot().workerCensus.some(
      (row) => row.kind === "shared-worker-host.worker.js",
    ),
  ).toBe(false);
});

it("lets a synchronous caller observe physical host termination", async () => {
  initializeGatewayResourceProfile({ profile: "lean" });
  const agent = carrier("sqlite-store:agent");
  await agent.started;
  agent.endpoint.retiring("cancelled");
  const stop = agent.endpoint.stop();
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const deadline = performance.now() + 10_000;
  // Retained consumers drive stops without returning to the event loop.
  while (stop.read().status === "pending" && performance.now() < deadline) {
    stop.service();
    Atomics.wait(pause, 0, 0, 2);
  }
  expect(stop.read().status).toBe("fulfilled");
  expect(agent.endpoint.executionStopped).toBe(true);
  expect(agent.endpoint.terminalFailure?.message).toMatch(/^Shared worker host failed:/);
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.runIf(process.platform === "linux")(
  "releases a hosted reader's native handles on a logical stop while the host stays up",
  async () => {
    initializeGatewayResourceProfile({ profile: "lean" });
    const root = tempDirs.make("openclaw-shared-host-reader-");
    mkdirSync(root, { recursive: true });
    const file = path.join(root, "state.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(
      "CREATE TABLE config_machine_state(state_key TEXT PRIMARY KEY, value_json TEXT, updated_at_ms INTEGER); INSERT INTO config_machine_state VALUES ('nodeHost.config', '1', 1)",
    );
    seed.close();
    const handles = () =>
      readdirSync("/proc/self/fd").filter((fd) => {
        try {
          return readlinkSync(`/proc/self/fd/${fd}`) === file;
        } catch {
          return false;
        }
      });
    // A sibling keeps the physical host alive across the reader's logical stop.
    const sibling = carrier("sqlite-store:agent");
    await sibling.started;
    const pool = createOwnedWorkerTaskPool(
      { workerUrl: resolveRuntimeProcessEntrypointUrl("stateRead"), maxWorkers: 1 },
      { databaseAccess: "read-only" },
    );
    try {
      await pool.run(
        {
          databasePath: file,
          location: file,
          context: { environment: { OPENCLAW_STATE_DIR: root } },
          command: { type: "nodeHost.config" },
          checkFreshAdmission: false,
        },
        {},
      );
      // One descriptor is the hosted reader's; the main thread's admission record holds another.
      const opened = handles().length;
      expect(opened).toBeGreaterThanOrEqual(2);
      await pool.rotate();
      expect(sibling.endpoint.executionStopped).toBe(false);
      expect(handles()).toHaveLength(opened - 1);
    } finally {
      await pool.close();
    }
  },
);

it("starts a new host for a reader that was still starting when a sibling replaced the host", async () => {
  initializeGatewayResourceProfile({ profile: "lean" });
  const root = tempDirs.make("openclaw-shared-host-starting-reader-");
  mkdirSync(root, { recursive: true });
  const file = path.join(root, "state.sqlite");
  const seed = new DatabaseSync(file);
  seed.exec(
    "CREATE TABLE config_machine_state(state_key TEXT PRIMARY KEY, value_json TEXT, updated_at_ms INTEGER); INSERT INTO config_machine_state VALUES ('nodeHost.config', '1', 1)",
  );
  seed.close();
  const sibling = carrier("sqlite-store:agent");
  await sibling.started;
  const pool = createOwnedWorkerTaskPool(
    { workerUrl: resolveRuntimeProcessEntrypointUrl("stateRead"), maxWorkers: 1 },
    {
      retainedTransport: true,
      nativeSource: captureRetainedNativeWorkerSource({ runtimeGeneration: undefined }),
      databaseAccess: "read-only",
    },
  );
  const read = () =>
    pool.run(
      {
        databasePath: file,
        location: file,
        context: { environment: { OPENCLAW_STATE_DIR: root } },
        command: { type: "nodeHost.config" },
        checkFreshAdmission: false,
      },
      {},
    );
  try {
    const interrupted = read();
    // The reader's endpoint is attached, but it cannot report ready before this synchronous stop.
    sibling.endpoint.retiring("cancelled");
    await sibling.endpoint.terminate();
    await expect(interrupted).rejects.toThrow(
      /Shared worker host failed: sqlite-store endpoint required physical termination .*stage=startup\]$/,
    );
    await expect(read()).resolves.toMatchObject({ ok: true });
  } finally {
    await pool.close();
  }
});

it("fails endpoints and frees the slot when the host constructor is refused", async () => {
  initializeGatewayResourceProfile({ profile: "lean" });
  const previous = process.env.NODE_OPTIONS;
  // Node refuses a Worker whose inherited NODE_OPTIONS are invalid; no native Worker exists.
  process.env.NODE_OPTIONS = "--openclaw-invalid-shared-host-option";
  let agent: ReturnType<typeof carrier>;
  try {
    agent = carrier("sqlite-store:agent");
  } finally {
    if (previous === undefined) {
      delete process.env.NODE_OPTIONS;
    } else {
      process.env.NODE_OPTIONS = previous;
    }
  }
  const outcome = await agent.exited;
  expect(outcome.code).not.toBe(0);
  expect(outcome.error?.message).toMatch(/^Shared worker host failed:/);
  expect(claimsSharedHostSlot(sqliteStore, "sqlite-store:agent")).toBe(true);
});

it("charges the host once for every hosted endpoint and lane", async () => {
  initializeWorkerMemoryBudget(initializeGatewayResourceProfile({ profile: "lean" }), {
    memoryBudgetMiB: 8192,
  });
  const host = createWorkerTaskHost();
  const owners = [{}, {}];
  const budgets = [];
  const urls = ["sessionTranscript", "pluginModelCatalogRead"] as const;
  for (const [index, name] of urls.entries()) {
    const url = resolveRuntimeProcessEntrypointUrl(name);
    const owner = owners[index]!;
    const budget = createWorkerPoolMemoryBudget(owner, url, 2)!;
    budgets.push(budget);
    const pending = getWorkerMemoryBudgetSnapshot()!;
    expect(pending.floorBytes - pending.baselineBytes).toBeGreaterThanOrEqual(90 * 1024 ** 2);
    const { worker } = host.createWorker(url, {});
    if (!isHostedWorkerEndpoint(worker)) {
      throw new Error("Expected a hosted endpoint in the qualified lean runtime");
    }
    live.add(worker);
    host.workerStarted(worker, owner, 2, {}, {});
    await new Promise<void>((resolve) => {
      worker.once("started", resolve);
    });
    expect(budget.floor).toBe(1);
  }
  const agent = carrier(sharedHostSqliteKeys.agent);
  const shared = carrier(sharedHostSqliteKeys["shared-state"]);
  await Promise.all([agent.started, shared.started]);
  const snapshot = getWorkerMemoryBudgetSnapshot()!;
  // Four logical endpoints share 90 MiB; the native lifecycle supervisor adds 10 MiB.
  expect(snapshot.floorBytes - snapshot.baselineBytes).toBe((90 + 10) * 1024 ** 2);
  expect(snapshot).toMatchObject({ pendingBytes: 0, growthAdmissions: 0 });
  expect(getTrackedWorkerPoolSnapshot()).toMatchObject({
    workerCount: 2,
    workerCensus: expect.arrayContaining([
      expect.objectContaining({
        kind: "shared-worker-host.worker.js",
        count: 1,
        hostedEndpoints: 4,
      }),
      expect.objectContaining({ kind: "worker-native-lifecycle.worker.js", count: 1 }),
    ]),
  });
  // Every lane of a hosted kind is an endpoint: another pool and extra lanes add no isolate.
  const sibling = {};
  const siblingBudget = createWorkerPoolMemoryBudget(
    sibling,
    resolveRuntimeProcessEntrypointUrl("sessionTranscript"),
    2,
  )!;
  expect(siblingBudget.admitGrowth()).toBe(true);
  expect(budgets[0]!.admitGrowth()).toBe(true);
  const lanes = getWorkerMemoryBudgetSnapshot()!;
  expect(lanes.floorBytes - lanes.baselineBytes).toBe((90 + 10) * 1024 ** 2);
  expect(lanes).toMatchObject({ pendingBytes: 0, growthAdmissions: 2 });

  // A failing host stays physically reserved through join and replacement.
  agent.endpoint.retiring("cancelled");
  const stopped = agent.endpoint.terminate();
  // New lanes get dedicated workers until the host joins, so pools are charged their floors again.
  const exiting = getWorkerMemoryBudgetSnapshot()!;
  expect(exiting.floorBytes - exiting.baselineBytes).toBeGreaterThan((90 + 10 + 38) * 1024 ** 2);
  await stopped;
  const replacement = carrier(sharedHostSqliteKeys.agent);
  await replacement.started;
  expect(owners).toHaveLength(2);
  expect(sibling).toEqual({});
  const replaced = getWorkerMemoryBudgetSnapshot()!;
  expect(replaced.floorBytes - replaced.baselineBytes).toBe((90 + 10) * 1024 ** 2);
  expect(getTrackedWorkerPoolSnapshot().workerCensus).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "shared-worker-host.worker.js",
        count: 1,
        hostedEndpoints: 1,
      }),
    ]),
  );
});

it("releases a rejected stop's deadline and accepts a retry after the host joins", async () => {
  initializeGatewayResourceProfile({ profile: "lean" });
  const agent = carrier("sqlite-store:agent");
  await agent.started;
  // The supervisor could not confirm exit, then the physical join arrived later.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    agent.endpoint.retiring("shutdown");
    const first = agent.endpoint.stop();
    agent.endpoint.rejectStop(new Error("synthetic supervisor loss"));
    expect(first.read().status).toBe("rejected");
    expect(vi.getTimerCount()).toBe(0);
    expect(agent.endpoint.stopDeadlineAt).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
  await agent.exited;
  expect(agent.endpoint.stop().read().status).toBe("fulfilled");
});

async function waitForActiveHostWork(endpoint: HostedWorkerEndpoint): Promise<void> {
  const activeWork = (endpoint as unknown as { host: { activeWork: Int32Array } }).host.activeWork;
  await vi.waitFor(
    () => {
      expect(Atomics.load(activeWork, 0)).toBeGreaterThan(0);
    },
    { timeout: 5_000, interval: 5 },
  );
}

it.runIf(process.platform === "linux").each(["healthy", "timer", "service", "late-start"] as const)(
  "bounds a graceful sibling stop during synchronous SQLite work (%s)",
  async (mode) => {
    initializeGatewayResourceProfile({ profile: "lean" });
    const root = tempDirs.make("openclaw-shared-host-busy-stop-");
    mkdirSync(root, { recursive: true });
    const warmFile = path.join(root, "warm.sqlite");
    const busyFile = path.join(root, "busy.sqlite");
    for (const file of [warmFile, busyFile]) {
      const seed = new DatabaseSync(file);
      seed.exec(
        "PRAGMA journal_mode = DELETE; CREATE TABLE config_machine_state(state_key TEXT PRIMARY KEY, value_json TEXT, updated_at_ms INTEGER); INSERT INTO config_machine_state VALUES ('nodeHost.config', '1', 1)",
      );
      seed.close();
    }

    const sibling = carrier("sqlite-store:agent");
    await sibling.started;
    const pool = createOwnedWorkerTaskPool(
      { workerUrl: resolveRuntimeProcessEntrypointUrl("stateRead"), maxWorkers: 1 },
      { databaseAccess: "read-only" },
    );
    const lockDb = new DatabaseSync(busyFile);
    try {
      // Warm state-read so both endpoints share one physical shared-worker-host.worker.js isolate.
      await pool.run(
        {
          databasePath: warmFile,
          location: warmFile,
          context: { environment: { OPENCLAW_STATE_DIR: root } },
          command: { type: "nodeHost.config" },
          checkFreshAdmission: false,
        },
        {},
      );
      const hostThreadId = sibling.endpoint.threadId;

      // Hold a real SQLite exclusive lock so state-read blocks synchronously inside sqlite3_step.
      lockDb.exec("BEGIN EXCLUSIVE");
      let releaseReadStart: (() => void) | undefined;
      const readStart =
        mode === "late-start"
          ? new Promise<void>((resolve) => {
              releaseReadStart = resolve;
            })
          : undefined;
      const readInput = {
        databasePath: busyFile,
        location: busyFile,
        context: { environment: { OPENCLAW_STATE_DIR: root } },
        command: { type: "nodeHost.config" },
        checkFreshAdmission: false,
      };
      const activeRead = pool.run(
        mode === "late-start"
          ? async () => {
              await readStart;
              return readInput;
            }
          : readInput,
        {},
      );
      const readSettled = activeRead.then(
        (value) => ({ status: "fulfilled" as const, value }),
        (error: unknown) => ({ status: "rejected" as const, error }),
      );
      if (mode !== "late-start") {
        await waitForActiveHostWork(sibling.endpoint);
      }
      const host = (
        sibling.endpoint as unknown as {
          host: { send: (request: { type: "stop"; id: number }) => void };
        }
      ).host;
      const originalSend = host.send.bind(host);
      let queuedStop: { type: "stop"; id: number } | undefined;
      const sendSpy =
        mode === "late-start"
          ? vi.spyOn(host, "send").mockImplementation((request) => {
              queuedStop = request;
            })
          : undefined;

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      let stopOp: ReturnType<HostedWorkerEndpoint["stop"]>;
      try {
        sibling.endpoint.retiring("memory_pressure");
        stopOp = sibling.endpoint.stop();
        if (mode === "late-start") {
          expect(sibling.endpoint.stopRequestWork?.active).toBe(false);
          expect(queuedStop).toEqual({ type: "stop", id: sibling.endpoint.id });
          // Preparation releases queued work before the separate control port delivers stop.
          releaseReadStart!();
          await waitForActiveHostWork(sibling.endpoint);
          sendSpy!.mockRestore();
          originalSend(queuedStop!);
        }
        // Cross the 10s deadline on the timer-driven path while state-read is synchronously busy.
        vi.advanceTimersByTime(10_500);
        expect(sibling.endpoint.executionStopped).toBe(false);
        expect(sibling.endpoint.terminalFailure).toBeUndefined();

        // Also cross stopDeadlineAt on the synchronous service() path while still busy.
        const overdue = (sibling.endpoint.stopDeadlineAt ?? performance.now()) + 100;
        const nowSpy = vi.spyOn(performance, "now").mockReturnValue(overdue);
        try {
          stopOp.service();
        } finally {
          nowSpy.mockRestore();
        }
        expect(sibling.endpoint.executionStopped).toBe(false);
        expect(sibling.endpoint.terminalFailure).toBeUndefined();
        expect(claimsSharedHostSlot(sqliteStore, "sqlite-store:shared-state")).toBe(true);

        if (mode === "timer") {
          vi.advanceTimersByTime(300_000 - 10_500 - 1);
          expect(sibling.endpoint.stopDeadlineAt).toBeDefined();
          vi.advanceTimersByTime(1);
        } else if (mode === "service") {
          const deadlineClock = vi.spyOn(performance, "now").mockReturnValue(299_999);
          try {
            stopOp.service();
            expect(sibling.endpoint.stopDeadlineAt).toBeDefined();
            deadlineClock.mockReturnValue(300_000);
            stopOp.service();
          } finally {
            deadlineClock.mockRestore();
          }
        }
        if (mode === "timer" || mode === "service") {
          expect(sibling.endpoint.stopDeadlineAt).toBeUndefined();
          expect(claimsSharedHostSlot(sqliteStore, "sqlite-store:shared-state")).toBe(false);
        }
      } finally {
        sendSpy?.mockRestore();
        releaseReadStart?.();
        vi.useRealTimers();
      }

      // Release the lock so native exit can join even when the stop deadline expires.
      lockDb.exec("ROLLBACK");
      const [readReply, siblingOutcome] = await Promise.all([
        readSettled,
        stopOp.result.then(() => sibling.exited),
      ]);
      if (mode === "healthy" || mode === "late-start") {
        expect(readReply).toMatchObject({ status: "fulfilled", value: { ok: true } });
        expect(siblingOutcome).toEqual({ code: 0, error: undefined });
      } else {
        // Unlocking can let a read or logical stop complete before native termination wins.
        // Both callers must settle, and the failed host must join before replacement.
        await pool.close();
        await closeDefaultRetainedNativeWorkerSource();
      }

      // Healthy retirement retains the isolate; expired retirement joins it before replacement.
      const replacement = carrier("sqlite-store:agent");
      await replacement.started;
      if (mode === "healthy" || mode === "late-start") {
        expect(replacement.endpoint.threadId).toBe(hostThreadId);
      } else {
        expect(replacement.endpoint.threadId).not.toBe(hostThreadId);
      }
    } finally {
      try {
        lockDb.exec("ROLLBACK");
      } catch {
        // Already rolled back.
      }
      lockDb.close();
      await pool.close();
    }
  },
);

it("still fails a graceful stop at the deadline when sibling endpoints are idle", async () => {
  initializeGatewayResourceProfile({ profile: "lean" });
  const agent = carrier("sqlite-store:agent");
  const shared = carrier("sqlite-store:shared-state");
  await Promise.all([agent.started, shared.started]);

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    agent.endpoint.retiring("memory_pressure");
    agent.endpoint.stop();
    // Advance past the 10s deadline while the sibling is idle: must not defer and must fail the host.
    vi.advanceTimersByTime(10_000);
    expect(agent.endpoint.stopDeadlineAt).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
  const [, sharedOutcome] = await Promise.all([agent.exited, shared.exited]);
  expect(sharedOutcome.code).not.toBe(0);
  expect(sharedOutcome.error?.message).toMatch(
    /^Shared worker host failed: sqlite-store endpoint did not stop/,
  );
});

it.runIf(process.platform === "linux")(
  "still enforces the stop deadline for terminal shutdown even while a sibling is busy",
  async () => {
    initializeGatewayResourceProfile({ profile: "lean" });
    const root = tempDirs.make("openclaw-shared-host-shutdown-busy-");
    mkdirSync(root, { recursive: true });
    const warmFile = path.join(root, "warm.sqlite");
    const busyFile = path.join(root, "busy.sqlite");
    for (const file of [warmFile, busyFile]) {
      const seed = new DatabaseSync(file);
      seed.exec(
        "PRAGMA journal_mode = DELETE; CREATE TABLE config_machine_state(state_key TEXT PRIMARY KEY, value_json TEXT, updated_at_ms INTEGER); INSERT INTO config_machine_state VALUES ('nodeHost.config', '1', 1)",
      );
      seed.close();
    }

    const sibling = carrier("sqlite-store:agent");
    await sibling.started;
    const pool = createOwnedWorkerTaskPool(
      { workerUrl: resolveRuntimeProcessEntrypointUrl("stateRead"), maxWorkers: 1 },
      { databaseAccess: "read-only" },
    );
    const lockDb = new DatabaseSync(busyFile);
    try {
      await pool.run(
        {
          databasePath: warmFile,
          location: warmFile,
          context: { environment: { OPENCLAW_STATE_DIR: root } },
          command: { type: "nodeHost.config" },
          checkFreshAdmission: false,
        },
        {},
      );
      lockDb.exec("BEGIN EXCLUSIVE");
      const activeRead = pool
        .run(
          {
            databasePath: busyFile,
            location: busyFile,
            context: { environment: { OPENCLAW_STATE_DIR: root } },
            command: { type: "nodeHost.config" },
            checkFreshAdmission: false,
          },
          {},
        )
        .catch((error: unknown) => ({ rejected: error }));
      await waitForActiveHostWork(sibling.endpoint);

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        sibling.endpoint.retiring("shutdown");
        sibling.endpoint.stop();
        vi.advanceTimersByTime(10_000);
      } finally {
        vi.useRealTimers();
      }

      const [outcome, readSettled] = await Promise.all([sibling.exited, activeRead]);
      expect(outcome.code).not.toBe(0);
      expect(outcome.error?.message).toMatch(
        /^Shared worker host failed: sqlite-store endpoint did not stop/,
      );
      expect(readSettled).toHaveProperty("rejected");
    } finally {
      try {
        lockDb.exec("ROLLBACK");
      } catch {
        // Already rolled back.
      }
      lockDb.close();
      await pool.close();
    }
  },
);

it("still fails a graceful stop at the deadline when sibling tasks keep completing", async () => {
  initializeGatewayResourceProfile({ profile: "lean" });
  const stuck = carrier("sqlite-store:agent");
  const sibling = carrier("sqlite-store:shared-state");
  await Promise.all([stuck.started, sibling.started]);

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  let failedAfterMs: number | undefined;
  try {
    stuck.endpoint.retiring("idle_timeout");
    void stuck.endpoint.stop();
    const activeWork = (stuck.endpoint as unknown as { host: { activeWork: Int32Array } }).host
      .activeWork;
    for (let elapsed = 0; elapsed < 300_000 && failedAfterMs === undefined; elapsed += 5_000) {
      // Simulate short sibling tasks starting and finishing (each bumps generation by 2).
      Atomics.add(activeWork, 1, 2);
      vi.advanceTimersByTime(5_000);
      if (!claimsSharedHostSlot(sqliteStore, "sqlite-store:other")) {
        failedAfterMs = elapsed + 5_000;
      }
    }
  } finally {
    vi.useRealTimers();
  }
  expect(failedAfterMs).toBe(10_000);
});

it.runIf(process.platform === "linux")(
  "enforces the 10s cleanup deadline after real stop delivery while an async sibling stays active",
  async () => {
    initializeGatewayResourceProfile({ profile: "lean" });
    const root = tempDirs.make("openclaw-shared-host-stop-receipt-");
    mkdirSync(root, { recursive: true });
    const storePath = path.join(root, "sessions.json");

    const retiring = carrier("sqlite-store:agent");
    await retiring.started;
    const pool = createOwnedWorkerTaskPool(
      { workerUrl: resolveRuntimeProcessEntrypointUrl("sessionTranscript"), maxWorkers: 1 },
      { databaseAccess: "read-only" },
    );
    let replacementPool: ReturnType<typeof createOwnedWorkerTaskPool> | undefined;
    try {
      // Warm session-transcript so both endpoints share one physical shared-worker-host isolate.
      const warmReply = await pool.run({ kind: "sqlite-target", storePath }, {});
      expect(warmReply).toMatchObject({ ok: true });
      const hostThreadId = retiring.endpoint.threadId;

      // Hold a real async session-transcript task open awaiting a host channel response.
      let markSiblingWaiting!: () => void;
      const siblingWaiting = new Promise<void>((resolve) => {
        markSiblingWaiting = resolve;
      });
      const activeTaskSettled = pool
        .run(
          {
            kind: "cli-process-history",
            request: {
              kind: "rpc-message",
              params: {
                sessionAgentId: "main",
                sessionId: "session-1",
                canonicalKey: "agent:main:main",
                storePath,
                messageId: "msg-1",
              },
            },
          },
          {
            onRequest: async () => {
              markSiblingWaiting();
              return await new Promise<never>(() => {});
            },
          },
        )
        .then(
          (value) => ({ status: "fulfilled" as const, value }),
          (error: unknown) => ({ status: "rejected" as const, error }),
        );
      await siblingWaiting;
      await waitForActiveHostWork(retiring.endpoint);

      // Observe the real shared-host control transport: deliver `stopping`, withhold only `stopped`.
      const host = (
        retiring.endpoint as unknown as {
          host: {
            activeWork: Int32Array;
            receive: (reply: { type: string; id: number }) => void;
          };
        }
      ).host;
      const observedControlReplies: Array<{ type: string; id: number }> = [];
      let markStoppedWithheld!: () => void;
      const stoppedWithheld = new Promise<void>((resolve) => {
        markStoppedWithheld = resolve;
      });
      const originalReceive = host.receive.bind(host);
      const receiveSpy = vi.spyOn(host, "receive").mockImplementation((reply) => {
        observedControlReplies.push({ type: reply.type, id: reply.id });
        if (reply.type === "stopped" && reply.id === retiring.endpoint.id) {
          markStoppedWithheld();
          return;
        }
        originalReceive(reply);
      });

      let stopOp: ReturnType<HostedWorkerEndpoint["stop"]>;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        retiring.endpoint.retiring("idle_timeout");
        stopOp = retiring.endpoint.stop();
        await stoppedWithheld;
        expect(observedControlReplies).toEqual(
          expect.arrayContaining([
            { type: "stopping", id: retiring.endpoint.id },
            { type: "stopped", id: retiring.endpoint.id },
          ]),
        );
        expect(Atomics.load(host.activeWork, 0)).toBeGreaterThan(0);

        vi.advanceTimersByTime(9_999);
        expect(retiring.endpoint.stopDeadlineAt).toBeDefined();
        vi.advanceTimersByTime(1);
        expect(retiring.endpoint.stopDeadlineAt).toBeUndefined();
        expect(claimsSharedHostSlot(sqliteStore, "sqlite-store:other")).toBe(false);
      } finally {
        receiveSpy.mockRestore();
        vi.useRealTimers();
      }

      const [taskOutcome] = await Promise.all([
        activeTaskSettled,
        stopOp.result.then(() => retiring.exited),
      ]);
      expect(taskOutcome.status).toBe("rejected");

      await pool.close();
      await closeDefaultRetainedNativeWorkerSource();

      // Confirm the replacement host starts on a new thread and accepts subsequent work.
      const replacement = carrier("sqlite-store:agent");
      await replacement.started;
      expect(replacement.endpoint.threadId).not.toBe(hostThreadId);
      replacementPool = createOwnedWorkerTaskPool(
        { workerUrl: resolveRuntimeProcessEntrypointUrl("sessionTranscript"), maxWorkers: 1 },
        { databaseAccess: "read-only" },
      );
      const followUpReply = await replacementPool.run({ kind: "sqlite-target", storePath }, {});
      expect(followUpReply).toMatchObject({ ok: true });
    } finally {
      await replacementPool?.close();
      await pool.close();
    }
  },
);

it.runIf(process.platform === "linux").each(["timer", "service"] as const)(
  "preserves the original 10s shutdown deadline after a delayed stop receipt (%s)",
  async (mode) => {
    initializeGatewayResourceProfile({ profile: "lean" });
    const retiring = carrier("sqlite-store:agent");
    const sibling = carrier("sqlite-store:shared-state");
    await Promise.all([retiring.started, sibling.started]);

    const host = (
      retiring.endpoint as unknown as {
        host: {
          receive: (reply: { type: string; id: number }) => void;
        };
      }
    ).host;
    let delayedStoppingReply: { type: string; id: number } | undefined;
    let markStoppedWithheld!: () => void;
    const stoppedWithheld = new Promise<void>((resolve) => {
      markStoppedWithheld = resolve;
    });
    const originalReceive = host.receive.bind(host);
    const receiveSpy = vi.spyOn(host, "receive").mockImplementation((reply) => {
      if (reply.type === "stopping" && reply.id === retiring.endpoint.id) {
        delayedStoppingReply = reply;
        return;
      }
      if (reply.type === "stopped" && reply.id === retiring.endpoint.id) {
        markStoppedWithheld();
        return;
      }
      originalReceive(reply);
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      retiring.endpoint.retiring("shutdown");
      const stopOp = retiring.endpoint.stop();
      const initialDeadlineAt = retiring.endpoint.stopDeadlineAt;
      expect(initialDeadlineAt).toBeDefined();

      await stoppedWithheld;
      expect(delayedStoppingReply).toEqual({ type: "stopping", id: retiring.endpoint.id });

      // Consume the stopping receipt at 9s: terminal shutdown must keep its original 10s deadline.
      vi.advanceTimersByTime(9_000);
      originalReceive(delayedStoppingReply!);
      expect(retiring.endpoint.stopDeadlineAt).toBe(initialDeadlineAt);

      if (mode === "timer") {
        vi.advanceTimersByTime(999);
        expect(retiring.endpoint.stopDeadlineAt).toBe(initialDeadlineAt);
        vi.advanceTimersByTime(1);
      } else {
        const deadlineClock = vi.spyOn(performance, "now").mockReturnValue(initialDeadlineAt! - 1);
        try {
          stopOp.service();
          expect(retiring.endpoint.stopDeadlineAt).toBe(initialDeadlineAt);
          deadlineClock.mockReturnValue(initialDeadlineAt!);
          stopOp.service();
        } finally {
          deadlineClock.mockRestore();
        }
      }
      expect(retiring.endpoint.stopDeadlineAt).toBeUndefined();
      expect(claimsSharedHostSlot(sqliteStore, "sqlite-store:other")).toBe(false);
    } finally {
      receiveSpy.mockRestore();
      vi.useRealTimers();
    }

    const [, siblingOutcome] = await Promise.all([retiring.exited, sibling.exited]);
    expect(siblingOutcome.code).not.toBe(0);
    expect(siblingOutcome.error?.message).toMatch(
      /^Shared worker host failed: sqlite-store endpoint did not stop/,
    );
  },
);
