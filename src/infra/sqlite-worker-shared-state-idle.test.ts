import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { linkSync, unlinkSync } from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { settleSandboxRegistryWrite } from "../agents/sandbox/registry-lifecycle.js";
import { createDeferredCore } from "../shared/deferred.js";
import { readConfigMachineStateAsync as readMachineState } from "../state/config-machine-state-async.js";
import { createOpenClawDatabaseMaintenanceScope as createMaintenance } from "../state/openclaw-state-db-async-lifecycle.js";
import {
  closeOpenClawStateDatabaseAsync as closeAll,
  closeOpenClawStateDatabaseByPathAsync as closePath,
} from "../state/openclaw-state-db-cache.js";
import { captureOpenClawStateWorkerContext as captureContext } from "../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext as Context } from "../state/openclaw-state-worker-context.types.js";
import { getOpenClawStateWorkerOwner } from "../state/openclaw-state-worker-owner.js";
import {
  createOpenClawStateWorkerLease,
  executeOpenClawStateWorker as execute,
  openOpenClawStateWorkerCleanupStore as openCleanupStore,
  runOpenClawStateWorkerOperation as runOperation,
} from "../state/openclaw-state-worker-store.js";
import { initializeSqliteRuntimeCapabilities } from "./bun-sqlite-library.js";
import * as sqliteWorkers from "./sqlite-worker-store.js";
import {
  getSqliteWorkerActorIdentity as actorOf,
  openSqliteWorkerStore,
  type SqliteWorkerStore,
} from "./sqlite-worker-store.js";
import type { FixtureOperations } from "./sqlite-worker-store.test-support.js";

vi.mock("node:diagnostics_channel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:diagnostics_channel")>();
  const pressure = actual.channel(Symbol("shared-state-worker-idle"));
  return {
    ...actual,
    channel: (name: string | symbol) =>
      name === "openclaw.memory.critical" ? pressure : actual.channel(name),
  };
});

const pending: Promise<unknown>[] = [];
const releases: (() => void)[] = [];
const closers: (() => unknown)[] = [];
function track<T>(promise: Promise<T>): Promise<T> {
  pending.push(promise);
  return promise;
}
function maintenanceScope() {
  const scope = createMaintenance();
  closers.push(() => scope.close());
  return scope;
}
const dirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    releases.splice(0).forEach((release) => release());
    await Promise.allSettled(pending.splice(0));
    await Promise.allSettled(closers.splice(0).map((close) => Promise.resolve().then(close)));
    await Promise.allSettled(pending.splice(0));
    vi.restoreAllMocks();
    await closeAll();
    cleanup();
  }),
);
const minute = 60_000;
const contextFor = () =>
  captureContext({ env: { OPENCLAW_STATE_DIR: dirs.make("shared-worker-idle-") } });
const openCleanup = (context: Context) =>
  openCleanupStore(
    context.admission.databasePath,
    context,
    context.admission.assertCurrent,
    context.admission.identity,
  );

function pause() {
  const { entered, release: resume, wait } = createEnteredGate();
  releases.push(resume);
  return { entered, resume, wait };
}

async function maintenancePair() {
  const env = { OPENCLAW_STATE_DIR: dirs.make("shared-worker-maintenance-") };
  const firstScope = maintenanceScope();
  const peerScope = maintenanceScope();
  const firstContext = firstScope.run(() => captureContext({ env }));
  const peerContext = peerScope.run(() => captureContext({ env }));
  const first = await openClient(firstContext);
  const peer = await openClient(peerContext);
  expect(peer.actor).toBe(first.actor);
  return { firstScope, firstContext, peerContext, first, peer, worker: first.worker };
}

const readContext = (context: Context) => runOperation(context, (scope) => scope.execute(read));

async function fixture() {
  const timers = vi.spyOn(globalThis, "setTimeout");
  const first = await openClient(contextFor());
  const scheduled = (delay: number) => {
    const index = timers.mock.calls.findLastIndex(
      (call) => typeof call[1] === "number" && call[1] <= delay && call[1] > delay - 1_000,
    );
    const callback = timers.mock.calls[index]?.[0];
    if (typeof callback !== "function") {
      throw new Error(`Expected idle callback after ${delay} ms`);
    }
    return () => {
      const timer = timers.mock.results[index];
      if (timer?.type === "return") {
        clearTimeout(timer.value);
      }
      callback();
    };
  };
  return { ...first, open: openClient, scheduled };
}

it("retains pressure retirement across path close and releases its subscription after drainage", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const pressure = channel("openclaw.memory.critical");
  const context = contextFor();
  await expect(openCleanup(context)).resolves.toBeUndefined();
  expect(pressure.hasSubscribers).toBe(false);
  await expect(
    runOperation(context, (scope) => scope.execute(read), {
      existingOnly: true,
    }),
  ).resolves.toBeUndefined();
  expect(pressure.hasSubscribers).toBe(false);

  const first = await fixture();
  const second = await first.open(context);
  expect(pressure.hasSubscribers).toBe(true);
  await closePath(first.context.admission.databasePath);
  expect(pressure.hasSubscribers).toBe(true);
  expect(second.worker.threadId).not.toBe(-1);
  pressure.publish({});
  await nextTurn();
  expect(second.worker.threadId).not.toBe(-1);
  expect(await second.read()).toBeUndefined();
  clock.mockReturnValue(500);
  const secondExited = once(second.worker, "exit");
  pressure.publish(true);
  await secondExited;
  await closeAll();
  expect(pressure.hasSubscribers).toBe(false);

  const reopened = await first.open(captureContext({ env: context.environment }));
  expect(pressure.hasSubscribers).toBe(true);
  clock.mockReturnValue(2_000);
  const reopenedExited = once(reopened.worker, "exit");
  pressure.publish({});
  await reopenedExited;
  await closeAll();
  expect(pressure.hasSubscribers).toBe(false);
});

it("reuses the original worker until its 30-minute idle deadline, resetting it on real work", async () => {
  const f = await fixture();
  const originalExpiry = f.scheduled(30 * minute);
  expect(await f.read()).toBeUndefined();
  originalExpiry();
  expect(f.worker.threadId).not.toBe(-1);
  const exited = once(f.worker, "exit");
  f.scheduled(30 * minute)();
  await exited;
  expect(await f.read()).toBeUndefined();
});

const { explicitSqliteCloseReleasesNativeResources } = await initializeSqliteRuntimeCapabilities();
const poolIt = explicitSqliteCloseReleasesNativeResources ? it : it.skip;
const read = {
  type: "nativeHookRelay.read",
  input: { relayId: "idle-fixture:idle-custody" },
} as const;

async function openClient(context: Context) {
  const operations = vi.spyOn(sqliteWorkers, "runSqliteWorkerStoreOperation");
  const messages = vi.spyOn(Worker.prototype, "postMessage");
  const readRelay = () => execute(context, read);
  try {
    expect(await readRelay()).toBeUndefined();
    const store = operations.mock.calls.at(-1)?.[0];
    const worker = messages.mock.contexts[0];
    if (!store || !(worker instanceof Worker)) {
      throw new Error("Expected the canonical shared-state client and native worker");
    }
    return { context, store, worker, read: readRelay, actor: actorOf(store) };
  } finally {
    operations.mockRestore();
    messages.mockRestore();
  }
}

function expireReusingCaller(context: Context) {
  const pathname = context.admission.databasePath;
  const staleAlias = path.join(path.dirname(pathname), "stale-lease-alias.sqlite");
  const freshAlias = path.join(path.dirname(pathname), "fresh-lease-alias.sqlite");
  linkSync(pathname, staleAlias);
  const captureCaller = () => captureContext({ path: staleAlias, env: context.environment });
  const caller = context.maintenanceScope?.run(captureCaller) ?? captureCaller();
  const failed = getOpenClawStateWorkerOwner()
    .open(caller)
    .catch((error: unknown) => error);
  unlinkSync(staleAlias);
  linkSync(pathname, freshAlias);
  captureContext({ path: freshAlias, env: context.environment });
  expect(caller.admission.isCurrent()).toBe(false);
  context.admission.assertCurrent();
  return failed;
}

poolIt("keeps a leased actor serving when a reusing caller loses its alias", async () => {
  const first = await openClient(contextFor());
  const owner = getOpenClawStateWorkerOwner();
  const lease = createOpenClawStateWorkerLease(first.context);
  await lease.ready;
  const failed = expireReusingCaller(first.context);
  try {
    await nextTurn();
    expect(await owner.open(first.context)).toBe(first.store);
    expect(await failed).toMatchObject({ code: "STATE_DATABASE_READ_ADMISSION_INVALIDATED" });
    await expect(lease.execute(read)).resolves.toBeUndefined();
    expect(first.worker.threadId).not.toBe(-1);
  } finally {
    await lease.release();
    await failed;
  }
});

poolIt("seals a retained lease before explicit close and reopens its persisted write", async () => {
  const first = await openClient(contextFor());
  const lease = createOpenClawStateWorkerLease(first.context);
  const key = "idle-fixture:retained-writer";
  const value = { source: "retained lease" };
  let closing: Promise<void> | undefined;
  try {
    await lease.ready;
    await lease.execute({ type: "machineState.write", input: { key, value } });
    closing = getOpenClawStateWorkerOwner().close(first.context.admission.identity);
    await expect(lease.execute(read)).rejects.toThrow("Shared-state worker lease is closed");
    await closing;
    expect(first.worker.threadId).toBe(-1);
    const reopened = await openClient(captureContext({ env: first.context.environment }));
    expect(reopened.actor).not.toBe(first.actor);
    await expect(readMachineState(key, { env: first.context.environment })).resolves.toEqual(value);
  } finally {
    await lease.release();
    await closing;
  }
});

poolIt("lets a sibling callback await lease release before retiring a failed actor", async () => {
  const { firstContext, first, peerContext, worker } = await maintenancePair();
  const owner = getOpenClawStateWorkerOwner();
  const lease = createOpenClawStateWorkerLease(firstContext);
  await lease.ready;
  const peerGate = pause();
  const actorRetirement = createDeferredCore();
  const retireActor = sqliteWorkers.retireSqliteWorkerActor;
  vi.spyOn(sqliteWorkers, "retireSqliteWorkerActor").mockImplementation((actor) => {
    actorRetirement.resolve();
    return retireActor(actor);
  });
  const peer = track(
    runOperation(peerContext, async () => {
      await peerGate.wait();
      return Promise.race([
        lease.release().then(() => "lease released"),
        actorRetirement.promise.then(() => "actor retirement began inside the peer callback"),
      ]);
    }),
  );
  await peerGate.entered;
  const failed = expireReusingCaller(firstContext);
  try {
    await nextTurn();
    expect(await owner.open(firstContext)).toBe(first.store);
    expect(await failed).toMatchObject({ code: "STATE_DATABASE_READ_ADMISSION_INVALIDATED" });
    await worker.terminate();
    peerGate.resume();
    await expect(peer).resolves.toBe("lease released");
    await actorRetirement.promise;
    expect(worker.threadId).toBe(-1);
  } finally {
    peerGate.resume();
    await Promise.allSettled([peer, lease.release(), failed]);
  }
});

poolIt(
  "reclaims only an idle shared-state client at 64 and reopens its persisted state",
  async () => {
    const context = contextFor();
    const first = await openClient(context);
    const key = "idle-fixture:capacity-reopen";
    const record = { value: "synthetic-capacity-value" };
    await execute(context, {
      type: "machineState.write",
      input: { key, value: record },
    });
    const maintenance = maintenanceScope();
    const peerContext = maintenance.run(() => captureContext({ env: context.environment }));
    const peer = await openClient(peerContext);
    expect(peer.actor).toBe(first.actor);

    const fillerPath = path.join(dirs.make("openclaw-worker-capacity-fill-"), "store.sqlite");
    const fillers: SqliteWorkerStore<FixtureOperations>[] = [];
    const gate = pause();
    closers.push(() => Promise.allSettled(fillers.map((store) => store.close())));
    for (let index = 0; index < 62; index += 1) {
      fillers.push(
        await openSqliteWorkerStore<FixtureOperations>({
          moduleUrl: new URL("./sqlite-worker-store.test-support.ts", import.meta.url),
          databasePath: fillerPath,
          input: undefined,
        }),
      );
    }
    const next = contextFor();
    const active = track(
      runOperation(peerContext, async (scope) => {
        await gate.wait();
        return scope.execute(read);
      }),
    );
    await gate.entered;
    await expect(execute(next, read)).rejects.toMatchObject({
      code: "overloaded",
    });
    expect(actorOf(first.store)).toBe(first.actor);
    expect(actorOf(peer.store)).toBe(first.actor);

    gate.resume();
    await expect(active).resolves.toBeUndefined();
    await expect(execute(next, read)).resolves.toBeUndefined();
    await expect(first.store.execute(read)).rejects.toMatchObject({ code: "closed" });
    expect(actorOf(peer.store)).toBe(first.actor);
    await expect(execute(peerContext, read)).resolves.toBeUndefined();

    await expect(readMachineState(key, { env: context.environment })).resolves.toEqual(record);
    const reopened = await openClient(context);
    expect(reopened.store).not.toBe(first.store);
    expect(reopened.actor).toBe(first.actor);
  },
);

poolIt("joins expiring idle-client maintenance without retiring a healthy co-user", async () => {
  const f = await fixture();
  const context = f.context;
  const env = context.environment;
  const first = await openClient(context);
  const expire = f.scheduled(30 * minute);
  const maintenance = maintenanceScope();
  const gate = pause();
  const peerContext = maintenance.run(() => captureContext({ env }));
  const peer = await openClient(peerContext);
  expect(peer.actor).toBe(first.actor);
  const accepted = track(
    sqliteWorkers.runSqliteWorkerStoreOperation(
      first.store,
      async (scope) => {
        await gate.wait();
        return scope.execute(read);
      },
      context,
    ),
  );
  await Promise.race([gate.entered, accepted]);

  expire();
  await expect(first.store.execute(read)).rejects.toMatchObject({ code: "closed" });
  expect(actorOf(peer.store)).toBe(first.actor);
  const idleClosed = vi.fn();
  const idleClosing = track(first.store.close().then(idleClosed));
  await expect(readContext(peerContext)).resolves.toBeUndefined();
  expect(idleClosed).not.toHaveBeenCalled();
  expect(f.worker.threadId).not.toBe(-1);

  gate.resume();
  await expect(accepted).resolves.toBeUndefined();
  await idleClosing;
  expect(actorOf(peer.store)).toBe(first.actor);
  await expect(readContext(peerContext)).resolves.toBeUndefined();

  expect(f.worker.threadId).not.toBe(-1);
  await maintenance.close();
  expect(f.worker.threadId).toBe(-1);
});

poolIt.each([undefined, "agent-resources", "shared-handles"] as const)(
  "joins a tracked maintenance callback before retiring its failed actor and idle co-user (during resource cleanup: %s)",
  async (duringCleanup) => {
    const { firstScope, firstContext, first, peer, worker } = await maintenancePair();
    const gate = pause();
    let accepted: Promise<string> | undefined;
    const startAccepted = async () => {
      accepted = track(
        runOperation(firstContext, async () => {
          await gate.wait();
          return "accepted callback completed";
        }),
      );
      await Promise.race([gate.entered, accepted]);
    };
    if (duringCleanup) {
      firstScope.own({}, duringCleanup, startAccepted);
    } else {
      await startAccepted();
    }
    const closed = vi.fn();
    const closing = track(firstScope.close().then(closed, closed));
    await Promise.race([
      gate.entered,
      closing.then(() => {
        throw new Error("Maintenance closed before its tracked callback entered");
      }),
    ]);
    await nextTurn();
    expect(closed).not.toHaveBeenCalled();
    expect(actorOf(peer.store)).toBe(first.actor);

    await track(worker.terminate());
    expect(closed).not.toHaveBeenCalled();
    await expect(peer.store.execute(read)).rejects.toMatchObject({ code: "unavailable" });
    gate.resume();
    await expect(accepted).resolves.toBe("accepted callback completed");
    await closing;
    await expect(peer.store.execute(read)).rejects.toMatchObject({ code: "closed" });
  },
);

poolIt.each(["ordinary", "cleanup"] as const)(
  "reopens an idle failed actor through %s without waiting for its other maintenance client to close",
  async (entrypoint) => {
    const { firstContext, first, peer, worker } = await maintenancePair();
    await track(worker.terminate());
    await expect(peer.store.execute(read)).rejects.toMatchObject({ code: "unavailable" });

    const reopened =
      entrypoint === "ordinary"
        ? (await openClient(firstContext)).store
        : await openCleanup(firstContext);
    if (!reopened) {
      throw new Error("Expected cleanup to retain the existing shared database");
    }
    if (entrypoint === "cleanup") {
      closers.push(() => reopened.close());
    }
    expect(actorOf(reopened)).not.toBe(first.actor);
    await expect(peer.store.execute(read)).rejects.toMatchObject({ code: "closed" });
    if (entrypoint === "cleanup") {
      await reopened.close();
    }
    await expect(readContext(firstContext)).resolves.toBeUndefined();
  },
);

poolIt("lets cleanup await accepted operations before replacing a failed actor", async () => {
  const { firstContext, peerContext, worker } = await maintenancePair();
  const { admission } = firstContext;
  const input = { containerName: "reserved-runtime", owner: "original-holder" };
  const acquire = (owner: string) =>
    runOperation(
      firstContext,
      (scope) => scope.execute({ type: "sandboxRegistry.acquireLock", input: { ...input, owner } }),
      {
        createAdmission: sqliteWorkers.createSqliteWorkerWriteAdmission(admission.assertCurrent, [
          admission.databasePath,
        ]),
      },
    );
  await expect(acquire(input.owner)).resolves.toBe(true);
  const gate = pause();
  const accepted = track(runOperation(peerContext, () => gate.wait()));
  await gate.entered;
  await worker.terminate();
  await expect(openCleanup(firstContext)).rejects.toMatchObject({ code: "unavailable" });

  const recovered = track(
    settleSandboxRegistryWrite(firstContext, admission.identity, {
      type: "sandboxRegistry.releaseLock",
      input,
    }),
  );
  const waiting = Symbol("cleanup still waiting");
  expect(await Promise.race([recovered, nextTurn(waiting)])).toBe(waiting);
  gate.resume();
  await accepted;
  await recovered;
  await expect(acquire("next-holder")).resolves.toBe(true);
});

function holdWorkerExit(worker: Worker) {
  const gate = pause();
  const exited = createDeferredCore();
  worker.once("exit", () => exited.resolve());
  const terminate = worker.terminate.bind(worker);
  let termination: Promise<number> | undefined;
  vi.spyOn(worker, "terminate").mockImplementation(
    () => (termination ??= track(gate.wait().then(terminate))),
  );
  return { ...gate, exited: exited.promise, finished: () => termination };
}

poolIt("joins adopted actor custody instead of its earlier per-client failure", async () => {
  const { firstScope, firstContext, peerContext, first, peer, worker } = await maintenancePair();
  const gate = pause();
  const exit = holdWorkerExit(worker);
  const accepted = track(
    runOperation(peerContext, async () => {
      await gate.wait();
      return "accepted callback completed";
    }),
  );
  await Promise.race([gate.entered, accepted]);

  const original = new Error("Synthetic actor failure before native exit");
  worker.emit("error", original);
  await exit.entered;
  await expect(peer.store.execute(read)).rejects.toMatchObject({
    code: "unavailable",
    message: original.message,
  });
  expect(worker.threadId).not.toBe(-1);

  const firstClosing = track(firstScope.close());
  const firstOutcome = Promise.allSettled([firstClosing]);
  await expect(first.store.execute(read)).rejects.toMatchObject({ code: "closed" });
  await nextTurn();

  gate.resume();
  await expect(accepted).resolves.toBe("accepted callback completed");
  await expect(peer.store.execute(read)).rejects.toMatchObject({ code: "closed" });
  const canonicalClosing = track(closePath(firstContext.admission.databasePath));
  const canonicalSettled = vi.fn();
  const canonicalOutcome = canonicalClosing.then(canonicalSettled, canonicalSettled);
  await nextTurn();
  expect(canonicalSettled).not.toHaveBeenCalled();
  expect(worker.threadId).not.toBe(-1);

  exit.resume();
  await exit.finished();
  await exit.exited;
  await firstOutcome;
  await canonicalOutcome;
  expect(worker.threadId).toBe(-1);
  await expect(canonicalClosing).resolves.toBeTypeOf("boolean");
});
