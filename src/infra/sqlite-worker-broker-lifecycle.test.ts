import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { serialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { expect, it, vi, onTestFinished } from "vitest";
import { nextEventLoopTurn, withinTest } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { flushLogger, setLoggerOverride } from "../logging/logger.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  captureSqliteDatabaseAdmissions,
  installSqliteDatabaseAdmissions,
} from "./sqlite-database-admission.js";
import { SQLITE_DATABASE_GENERATION_LENGTH } from "./sqlite-database-generation.js";
import { captureSqliteWorkerOpen } from "./sqlite-worker-broker-admission.js";
import { createSqliteWorkerLifecycle } from "./sqlite-worker-broker-lifecycle.js";
import { receiveSqliteWorkerReply, settleSqliteWorkerJob } from "./sqlite-worker-broker-reply.js";
import type { Actor, Job, Slot } from "./sqlite-worker-broker.types.js";
import { createSqliteWorkerClientActor } from "./sqlite-worker-client.test-support.js";
import { createSqliteAdmissionDescriptors } from "./sqlite-worker-identity.js";
import {
  requestSqliteWorkerOperationAdmission,
  withSqliteWorkerOperationAdmission,
} from "./sqlite-worker-operation-admission.js";
import type { SqliteWorkerOperationSettlement } from "./sqlite-worker-operation-settlement.js";
import { readSqliteWorkerRequestCustody } from "./sqlite-worker-request-custody.js";
import {
  getTrackedWorkerLifecycleSnapshot,
  trackNativeWorkerForCpu,
  type WorkerRetirementReason,
} from "./worker-cpu.js";

const createCpuTrackedWorker = vi.hoisted(() => vi.fn());
// mock-isolation: Substitute SQLite carriers while preserving retirement counters and the file log worker.
vi.mock("./worker-cpu.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./worker-cpu.js")>();
  return {
    ...actual,
    createCpuTrackedWorker: (...args: Parameters<typeof actual.createCpuTrackedWorker>) => {
      return String(args[0]).includes("sqlite-store.worker.")
        ? createCpuTrackedWorker(...args)
        : actual.createCpuTrackedWorker(...args);
    },
  };
});
const sharedHost = vi.hoisted(() => ({
  claims: false,
  endpoints: new Set<object>(),
  hints: new WeakMap<object, CarrierOptions["workerData"]>(),
}));
type CarrierOptions = {
  workerData?: { sqliteWalCheckpointStart?: BigInt64Array; sqliteWalCheckpointSlot?: number };
};
// mock-isolation: A synthetic endpoint stands in for the lean profile's shared host isolate.
vi.mock("./shared-worker-host.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared-worker-host.js")>()),
  claimsSharedHostSlot: () => sharedHost.claims,
  createHostedWorker: (_url: URL, options: CarrierOptions) => {
    const endpoint = makeWorker();
    sharedHost.hints.set(endpoint, options.workerData);
    sharedHost.endpoints.add(endpoint);
    return endpoint;
  },
  isHostedWorkerEndpoint: (worker: object) => sharedHost.endpoints.has(worker),
}));
// mock-isolation: Use synthetic workers without selecting a native SQLite library.
vi.mock("./bun-sqlite-library.js", () => ({ ensureSqliteLibrarySelected() {} }));

function makeWorker() {
  return Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(),
    unref: vi.fn(),
    terminate: vi.fn(async () => 0),
  });
}

function runtimeFixture(
  overrides: Partial<Parameters<typeof createSqliteWorkerLifecycle>[0]> = {},
) {
  createCpuTrackedWorker.mockReset();
  const workers: ReturnType<typeof makeWorker>[] = [];
  createCpuTrackedWorker.mockImplementation((_url: URL, options: CarrierOptions) => {
    const worker = makeWorker();
    sharedHost.hints.set(worker, options.workerData);
    workers.push(worker);
    return worker;
  });
  const slots = new Set<Slot>();
  const lifecycle = createSqliteWorkerLifecycle({
    explicitSqliteCloseReleasesNativeResources: true,
    actors: new Map(),
    slots,
    stores: new Map(),
    enqueueClose: vi.fn(),
    fail: (slot, reason) => {
      slot.failed = reason instanceof Error ? reason : new Error(String(reason));
    },
    ...overrides,
  });
  const options = captureSqliteWorkerOpen({
    moduleUrl: new URL("file:///openclaw/dist/backend.js"),
    databasePath: "/state/openclaw.sqlite",
    input: undefined,
  });
  const replyOwner = () => ({ fail: vi.fn(), finish: vi.fn(), dispatch: vi.fn() });
  const createSlot = (opening: Parameters<typeof lifecycle.createSlot>[0] = options) =>
    lifecycle.createSlot(opening, false, replyOwner);
  return { lifecycle, slots, workers, options, replyOwner, createSlot };
}

function activeJob(slot: Slot, id = 1) {
  const completion = createDeferredCore<unknown>();
  const custody = slot.custody.createRequest();
  custody.activate();
  custody.accept();
  const job: Job = {
    custody,
    observation: { started() {}, completed() {} },
    request: { type: "execute", id, actor: 1, input: new Uint8Array() },
    bytes: 0,
    result: completion.promise,
    resolve: completion.resolve,
    reject: completion.reject,
    detach() {},
  };
  return { job, completion };
}

const STORE_WORKER_URL = new URL("./sqlite-store.worker.ts", import.meta.url);

function retirementCount(reason: WorkerRetirementReason): number {
  const entry = getTrackedWorkerLifecycleSnapshot().workerLifecycle.find(
    (worker) => worker.script === "sqlite-store.worker.js",
  );
  return entry?.retired.find((retired) => retired.reason === reason)?.count ?? 0;
}

function captureDepartureWarnings() {
  const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
    onTestFinished(async () => {
      await flushLogger();
      setLoggerOverride(null);
      cleanup();
    });
  });
  const file = path.join(tempDirs.make("openclaw-sqlite-worker-departure-"), "departure.log");
  setLoggerOverride({ level: "warn", consoleLevel: "silent", file });
  return async () => {
    await flushLogger();
    const log = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    return log.split("\n").filter((line) => line.includes("left without a retirement request"));
  };
}

function trackedCarrier(source: string) {
  const { lifecycle, createSlot } = runtimeFixture();
  const worker = new Worker(source, { eval: true, execArgv: [] });
  onTestFinished(async () => {
    await worker.terminate();
  });
  trackNativeWorkerForCpu(worker, STORE_WORKER_URL);
  createCpuTrackedWorker.mockReturnValueOnce(worker);
  return { lifecycle, slot: createSlot() };
}

it("attributes a requested SQLite worker retirement without a departure warning", async () => {
  const warnings = captureDepartureWarnings();
  const closedBefore = retirementCount("closed");
  const exitBefore = retirementCount("exit");
  const { lifecycle, slot } = trackedCarrier(
    'require("node:worker_threads").parentPort.on("message", () => {});',
  );
  const refusal = new Error("admission refused");
  await expect(lifecycle.rejectSlotAdmission(slot, refusal)).rejects.toBe(refusal);
  expect(retirementCount("closed")).toBe(closedBefore + 1);
  expect(retirementCount("exit")).toBe(exitBefore);
  expect(await warnings()).toEqual([]);
});

it("reports a worker heap failure once without logging exception contents", async () => {
  const warnings = captureDepartureWarnings();
  const failureBefore = retirementCount("failure");
  const exitBefore = retirementCount("exit");
  const { slot } = trackedCarrier(
    'throw Object.assign(new Error("private exception"), {code: "ERR_WORKER_OUT_OF_MEMORY"});',
  );
  slot.current = activeJob(slot).job;
  slot.current.observation.requestClass = "execute";
  await slot.exit;
  expect(retirementCount("failure")).toBe(failureBefore + 1);
  expect(retirementCount("exit")).toBe(exitBefore);
  const lines = await warnings();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("ERR_WORKER_OUT_OF_MEMORY");
  expect(lines[0]).toContain("execute");
  expect(lines[0]).not.toContain("private exception");
});

it.each(["messageerror", "exit"] as const)(
  "reports a bare %s once and keeps unknown request labels private",
  async (event) => {
    const warnings = captureDepartureWarnings();
    const { createSlot, workers } = runtimeFixture();
    const slot = createSlot();
    slot.current = activeJob(slot).job;
    slot.current.observation.requestClass = "private request";
    const worker = workers[0]!;
    if (event === "messageerror") {
      worker.emit("messageerror", new Error("private exception"));
    }
    worker.emit("exit", 7);
    await slot.exit;
    const lines = await warnings();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(event === "exit" ? '"exitCode":7' : "messageerror");
    expect(lines[0]).toContain("other");
    expect(lines[0]).not.toContain("private request");
    expect(lines[0]).not.toContain("private exception");
  },
);

it("shares the checkpoint hint only across the broker's internal workers", () => {
  const { createSlot, options } = runtimeFixture();
  const agent = createSlot({ ...options, carrierClass: "agent" });
  const external = createSlot({ ...options, carrierClass: "external" });
  const hint = sharedHost.hints.get(agent.worker);
  const activity = hint?.sqliteWalCheckpointStart;
  expect(activity).toBeInstanceOf(BigInt64Array);
  assert(activity instanceof BigInt64Array && activity.length > 1);
  expect(sharedHost.hints.get(external.worker)?.sqliteWalCheckpointStart).toBeUndefined();
  expect(sharedHost.hints.get(external.worker)?.sqliteWalCheckpointSlot).toBeUndefined();
  sharedHost.claims = true;
  try {
    const { worker } = createSlot({ ...options, carrierClass: "shared-state" });
    expect(sharedHost.endpoints.has(worker)).toBe(true);
    const otherHint = sharedHost.hints.get(worker);
    expect(otherHint?.sqliteWalCheckpointStart).toBe(activity);
    expect(otherHint?.sqliteWalCheckpointSlot).not.toBe(hint?.sqliteWalCheckpointSlot);
  } finally {
    sharedHost.claims = false;
    sharedHost.endpoints.clear();
  }
  const other = runtimeFixture().createSlot({ ...options, carrierClass: "agent" });
  expect(sharedHost.hints.get(other.worker)?.sqliteWalCheckpointStart).not.toBe(activity);
});

it("clears a checkpoint only when its carrier exits and reuses that slot", () => {
  const { createSlot, workers } = runtimeFixture();
  const first = createSlot();
  const second = createSlot();
  const hint = sharedHost.hints.get(first.worker);
  const peer = sharedHost.hints.get(second.worker);
  const activity = hint?.sqliteWalCheckpointStart;
  const own = hint?.sqliteWalCheckpointSlot;
  const other = peer?.sqliteWalCheckpointSlot;
  assert(activity && own !== undefined && other !== undefined && own !== other);
  Atomics.store(activity, own, 1n);
  Atomics.store(activity, other, 2n);
  first.custody.retire();
  expect(Atomics.load(activity, own)).toBe(1n);
  workers[0]!.emit("exit", 1);
  expect(Atomics.load(activity, own)).toBe(0n);
  expect(Atomics.load(activity, other)).toBe(2n);
  const replacement = createSlot();
  expect(sharedHost.hints.get(replacement.worker)?.sqliteWalCheckpointSlot).toBe(own);
});

function hostedSlot(stopping: boolean, executionExitCode?: number) {
  sharedHost.claims = true;
  onTestFinished(() => {
    sharedHost.claims = false;
    sharedHost.endpoints.clear();
  });
  const slot = runtimeFixture().createSlot();
  expect(sharedHost.endpoints.has(slot.worker)).toBe(true);
  const endpoint: EventEmitter = slot.worker;
  Object.assign(endpoint, { isStopping: () => stopping, executionExitCode });
  return { endpoint, exit: slot.exit };
}

it.each([
  { code: 1, oom: true, reason: "ERR_WORKER_OUT_OF_MEMORY" },
  { code: 23, oom: false, reason: "error" },
])("reports the shared host's $reason and exit code $code once", async ({ code, oom, reason }) => {
  const warnings = captureDepartureWarnings();
  const { endpoint, exit } = hostedSlot(false, code);
  const cause = Object.assign(new Error("private exception"), {
    code: oom ? "ERR_WORKER_OUT_OF_MEMORY" : "private code",
  });
  endpoint.emit("error", new Error("private wrapper", { cause }));
  endpoint.emit("exit", code);
  await exit;
  const lines = await warnings();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain(`"reason":"${reason}"`);
  expect(lines[0]).toContain(`"exitCode":${code}`);
  expect(lines[0]).not.toContain("private");
});

it("does not warn when the shared host requests endpoint shutdown", async () => {
  const warnings = captureDepartureWarnings();
  const { endpoint, exit } = hostedSlot(true);
  endpoint.emit("exit", 0);
  await exit;
  expect(await warnings()).toEqual([]);
});

it("reports a rejected close and retains the carrier until a retry joins exit", async ({
  signal,
}) => {
  const actors = new Map<string, Actor>();
  const { lifecycle, slots, workers, options, replyOwner, createSlot } = runtimeFixture({ actors });
  const slot = createSlot();
  slot.pendingOpens = 0;
  const actor = Object.defineProperty(createSqliteWorkerClientActor(), "slot", { value: slot });
  actor.references = 0;
  actors.set(actor.key, actor);
  slot.actors.add(actor);
  const custody = slot.custody.createRequest();
  custody.activate();
  custody.accept();
  const worker = workers[0]!;
  const failure = new Error("worker termination refused");
  worker.terminate.mockRejectedValueOnce(failure);

  await expect(Promise.race([lifecycle.closeActor(actor), nextEventLoopTurn()])).rejects.toBe(
    failure,
  );
  expect(actors.get(actor.key)).toBe(actor);
  expect(readSqliteWorkerRequestCustody(custody.descriptor)).toBe(false);
  expect(custody.dispatched).toBe(true);
  const cancel = new AbortController();
  const waiting = lifecycle.acquireSlot(
    { ...options, signal: cancel.signal },
    { maxWorkers: 1, maxStores: 1 },
    replyOwner,
  );
  const reason = new Error("opening deadline expired while previous worker retires");
  const rejected = expect(waiting).rejects.toBe(reason);
  cancel.abort(reason);
  await withinTest(rejected, signal);

  const retired = vi.fn();
  const retry = lifecycle.closeActor(actor).then(retired);
  await nextEventLoopTurn();
  expect(retired).not.toHaveBeenCalled();
  expect(worker.terminate).toHaveBeenCalledTimes(2);
  worker.emit("exit", 0);
  await retry;
  expect(actors.has(actor.key)).toBe(false);
  expect(slots.size).toBe(0);
});

it("joins actual exit before settling failed work when termination rejects", async () => {
  const { lifecycle, createSlot, workers } = runtimeFixture();
  const slot = createSlot();
  const failure = new Error("worker termination refused");
  workers[0]!.terminate.mockRejectedValueOnce(failure);

  const retirement = lifecycle.retireFailedSlot(slot);
  await expect(Promise.race([retirement, nextEventLoopTurn()])).resolves.toBeUndefined();
  workers[0]!.emit("exit", 1);
  await expect(retirement).rejects.toBe(failure);
});

it("joins the first completing carrier's FIFO without canceling accepted work", async ({
  signal,
}) => {
  const { lifecycle, workers, options, replyOwner, createSlot } = runtimeFixture();
  const busy = [createSlot(), createSlot()].map((slot) => {
    slot.pendingOpens = 0;
    slot.actors.add(
      Object.defineProperty(createSqliteWorkerClientActor(), "slot", { value: slot }),
    );
    const { job, completion } = activeJob(slot);
    slot.current = job;
    return { slot, job, completion };
  });
  const slow = busy[0]!;
  const fast = busy[1]!;
  const { job: nextJob, completion: nextCompletion } = activeJob(fast.slot, 2);
  const limits = { maxWorkers: 2, maxStores: 2 };
  const opening = lifecycle.acquireSlot(options, limits, replyOwner);
  const cancel = new AbortController();
  const cancelled = lifecycle.acquireSlot(
    { ...options, signal: cancel.signal },
    limits,
    replyOwner,
  );
  const reason = new Error("Caller stopped waiting for a free carrier");
  const rejected = expect(cancelled).rejects.toBe(reason);
  cancel.abort(reason);
  try {
    await withinTest(rejected, signal);
    for (const { slot, job } of busy) {
      expect(slot.current).toBe(job);
      expect(readSqliteWorkerRequestCustody(job.custody.descriptor)).toBe(true);
    }
    receiveSqliteWorkerReply(
      fast.slot,
      { id: fast.job.request.id, ok: true, value: serialize(undefined) },
      {
        finish: settleSqliteWorkerJob,
        fail: (error) => {
          throw error;
        },
        dispatch: () => {
          fast.slot.current = nextJob;
        },
      },
    );
    expect(await withinTest(opening, signal)).toBe(fast.slot);
    expect(fast.slot.current).toBe(nextJob);
    expect(readSqliteWorkerRequestCustody(nextJob.custody.descriptor)).toBe(true);
    expect(slow.slot.current).toBe(slow.job);
    expect(readSqliteWorkerRequestCustody(slow.job.custody.descriptor)).toBe(true);
    expect(workers).toHaveLength(2);
    expect(workers.every((worker) => worker.terminate.mock.calls.length === 0)).toBe(true);
  } finally {
    nextCompletion.resolve(undefined);
    for (const { slot, completion } of busy) {
      slot.current = undefined;
      completion.resolve(undefined);
    }
    await Promise.allSettled([opening, cancelled]);
    for (const worker of workers) {
      worker.emit("exit", 0);
    }
  }
});

it.each([
  { owned: false, revoked: false },
  { owned: false, revoked: true },
  { owned: true, revoked: false },
  { owned: true, revoked: true },
])(
  "retains live opener authority outside its caller scope (owned: $owned, revoked: $revoked)",
  ({ owned, revoked }) => {
    const caller = new AsyncLocalStorage<{ current: boolean }>();
    const owner = { current: true };
    const refusal = new Error("Opening owner was revoked");
    const assertCurrent = () => {
      if (caller.getStore() !== owner) {
        throw new Error("Opening lost its caller authority context");
      }
      if (!owner.current) {
        throw refusal;
      }
    };
    const opening = caller.run(owner, () =>
      captureSqliteWorkerOpen(
        {
          moduleUrl: new URL("file:///openclaw/dist/device-auth-store.sqlite.js"),
          databasePath: "/state/openclaw.sqlite",
          input: undefined,
          ...(owned
            ? { existingOnly: true, admission: { identity: "file:opening", assertCurrent } }
            : {}),
        },
        undefined,
        assertCurrent,
      ),
    );
    const { createSlot } = runtimeFixture();
    owner.current = !revoked;
    const dispatch = () => createSlot(opening);
    if (revoked) {
      expect(dispatch).toThrow(refusal);
      expect(createCpuTrackedWorker).not.toHaveBeenCalled();
    } else {
      expect(dispatch).not.toThrow();
    }
    if (owned) {
      assert(opening.createOpenAdmission);
      const settlement = createDeferredCore<SqliteWorkerOperationSettlement>();
      const { admission } = opening.createOpenAdmission({ settled: settlement.promise });
      const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => {
        admission.service();
        return "ok";
      });
      const admit = () =>
        withSqliteWorkerOperationAdmission({ port: admission.port }, () =>
          requestSqliteWorkerOperationAdmission({ stage: "open", facts: undefined }),
        );
      try {
        if (revoked) {
          expect(admit).toThrow("admission was refused");
          expect(admission.failure).toBe(refusal);
        } else {
          expect(admit).not.toThrow();
        }
      } finally {
        wait.mockRestore();
        const finishing = admission.finish();
        onTestFinished(() => finishing);
      }
    }
    expect(caller.getStore()).toBeUndefined();
  },
);

it.each([
  { capable: true, closeFails: false },
  { capable: false, closeFails: false },
  { capable: true, closeFails: true },
  { capable: false, closeFails: true },
])(
  "settles native custody after close or required exit (capable: $capable, failed: $closeFails)",
  async ({ capable, closeFails }) => {
    const terminating = createDeferredCore();
    const actors = new Map<string, Actor>();
    const error = new Error("native close failed");
    const { lifecycle, workers, createSlot } = runtimeFixture({
      explicitSqliteCloseReleasesNativeResources: capable,
      actors,
      enqueueClose: closeFails
        ? vi.fn().mockRejectedValue(error)
        : vi.fn().mockResolvedValue(undefined),
      fail: () => terminating.resolve(),
    });
    const slot = createSlot();
    const worker = workers[0]!;
    worker.terminate.mockImplementation(() => {
      terminating.resolve();
      return Promise.resolve(0);
    });
    const markNativeStopped = vi.fn();
    const actor = Object.defineProperty(createSqliteWorkerClientActor(), "slot", { value: slot });
    Object.assign(actor, { references: 0, markNativeStopped });
    actors.set(actor.key, actor);
    slot.actors.add(actor);
    const settled = vi.fn();
    const closing = lifecycle.closeActor(actor).finally(settled);
    const outcome = Promise.allSettled([closing]);
    if (!capable || closeFails) {
      await terminating.promise;
      expect(settled).not.toHaveBeenCalled();
      expect(markNativeStopped).not.toHaveBeenCalled();
      worker.emit("exit", 0);
    } else {
      await closing;
      expect(worker.terminate).not.toHaveBeenCalled();
    }
    expect(await outcome).toEqual([
      closeFails
        ? { status: "rejected", reason: error }
        : { status: "fulfilled", value: undefined },
    ]);
    expect(markNativeStopped).toHaveBeenCalledOnce();
    expect(actors.size).toBe(0);
  },
);

it.each([
  { hosted: false, delivered: [] },
  { hosted: true, delivered: ["published-scope"] },
])(
  "delivers earlier write scopes only to a carrier that missed them (hosted: $hosted)",
  ({ hosted, delivered }) => {
    const identity = `lifecycle-cursor-${String(hosted)}`;
    const scope = {
      identity: "published-scope",
      state: new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT)),
    };
    const borrower = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
    borrower[0] = 1;
    installSqliteDatabaseAdmissions([
      {
        identity,
        physicalIdentity: { key: `file:${identity}`, birthtime: "0" },
        location: `/state/${identity}.sqlite`,
        ...createSqliteAdmissionDescriptors(-1),
        descriptorOwner: 0,
        generationId: identity,
        generation: new SharedArrayBuffer(
          SQLITE_DATABASE_GENERATION_LENGTH * Int32Array.BYTES_PER_ELEMENT,
        ),
        writerDiagnostic: new Int32Array(new SharedArrayBuffer(125 * Int32Array.BYTES_PER_ELEMENT)),
        facts: new Map(),
        writeScopes: [new Map([['["key","agent:main:requester"]', scope]])],
        writeScopeRevision: 0,
        references: new Map([[1, borrower.buffer]]),
      },
    ]);
    sharedHost.claims = hosted;
    try {
      const { createSlot } = runtimeFixture();
      const slot = createSlot();
      expect(sharedHost.endpoints.has(slot.worker)).toBe(hosted);
      const reply = captureSqliteDatabaseAdmissions(slot.databaseAdmissionCursor).find(
        (record) => record.identity === identity,
      );
      expect(
        (reply?.writeScopes ?? []).flatMap((bucket) =>
          [...bucket.values()].map((cell) => cell.identity),
        ),
      ).toEqual(delivered);
    } finally {
      sharedHost.claims = false;
    }
  },
);
