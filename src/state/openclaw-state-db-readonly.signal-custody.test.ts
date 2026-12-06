import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { cleanupSnapshotOperations } from "../infra/sqlite-readonly-location-cleanup.js";
import { readDatabasePathIdentitySync } from "../infra/sqlite-worker-identity.js";
import { AsyncWorkScope, getAsyncWorkSignal, trackAsyncWork } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import type { OpenClawStateDatabaseAsyncResource } from "./openclaw-state-db-async-lifecycle.js";
import { isStateDatabaseReadAdmissionInvalidatedError } from "./openclaw-state-db-async-lifecycle.js";
import {
  executeExistingOpenClawStateRead as executeRead,
  withArtifactPreservingStateReads as preservingArtifacts,
  withOpenClawStateDatabaseReadSnapshot as withSnapshot,
} from "./openclaw-state-db-readonly.js";
import type {
  OpenClawStateReadAuthority,
  OpenClawStateReadLocation,
  OpenClawStateReadOutcome,
} from "./openclaw-state-read.types.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const readResult: OpenClawStateReadOutcome = {
  value: { ok: true, type: "backup.runs", sourceAdmitted: true, runs: [] },
};

const mocks = vi.hoisted(() => ({
  source: "",
  sourceIdentity: { key: "", canonicalPath: "" },
  resources: new Set<OpenClawStateDatabaseAsyncResource>(),
  events: [] as string[],
  close: vi.fn<() => Promise<void>>(),
  read: vi.fn<Read>(),
  admission: (databasePath: string): OpenClawStateWorkerContext["admission"] => ({
    coordinationKey: databasePath,
    databasePath,
    identity: mocks.sourceIdentity,
    isCurrent: () => true,
    assertCurrent() {},
  }),
  forbidden: vi.fn(() => {
    throw new Error("This controlled custody test must not open SQLite or start a worker");
  }),
}));
type Read = (
  source: OpenClawStateReadLocation,
  authority: OpenClawStateReadAuthority,
) => Promise<OpenClawStateReadOutcome>;

// mock-isolation: admit only the synthetic source without opening the real SQLite cache.
vi.mock("./openclaw-state-db-cache.js", () => ({
  captureOpenClawStateDatabaseReadAdmission: mocks.admission,
  registerOpenClawStateDatabaseAsyncResource: (resource: OpenClawStateDatabaseAsyncResource) => {
    mocks.resources.add(resource);
    return () => mocks.resources.delete(resource);
  },
  borrowOpenClawStateDatabaseForAsyncRead: () => undefined,
  retainOpenClawStateDatabaseForIndependentRead: () => undefined,
  openClawStateDatabaseCache: {
    getCachedOpenClawStateDatabase: () => undefined,
    assertOpenClawStateDatabaseOpenAllowed() {},
    assertOpenClawStateDatabaseFreshOpenAllowedAtPath() {},
  },
}));
// mock-isolation: supply synthetic worker authority without acquiring real database state.
vi.mock("./openclaw-state-worker-context.js", () => ({
  captureOpenClawStateReadWorkerContext: ({
    path,
  }: {
    path: string;
  }): OpenClawStateWorkerContext => ({
    admission: mocks.admission(path),
    environment: { OPENCLAW_STATE_DIR: "/synthetic/state" },
  }),
}));

vi.mock("../infra/sqlite-snapshot-source.js", () => ({
  prepareSqliteReadOnlyLocation: mocks.forbidden,
  startSqliteReadOnlyLocationAsync: mocks.forbidden,
}));
vi.mock("../infra/sqlite-readonly-location.js", () => ({
  prepareSqliteReadOnlyLocationFromOwnedDatabase: mocks.forbidden,
}));
vi.mock("../infra/node-sqlite.js", () => ({
  openNodeSqliteDatabase: mocks.forbidden,
  requireNodeSqlite: mocks.forbidden,
}));
vi.mock("./openclaw-state-db-read-connection.js", () => ({
  openOpenClawStateReadOnlyLocation: mocks.forbidden,
  withOpenClawStateReadOnlyLocation: mocks.forbidden,
}));
// mock-isolation: Synchronous schema admission or reads must fail in async signal-custody tests.
vi.mock("./openclaw-state-db-schema-version.js", () => ({
  admitStateSchemaFacts: mocks.forbidden,
  assertSupportedStateSchemaVersion: mocks.forbidden,
}));
vi.mock("./openclaw-state-read-worker.js", async () => {
  const { createReadWorkerFixture } = await import("./openclaw-state-db-readonly.test-support.js");
  return createReadWorkerFixture(mocks.read, mocks.close);
});

afterAll(async () => {
  await cleanupSnapshotOperations();
  expect(mocks.resources.size).toBe(0);
});

beforeEach(() => {
  mocks.source = join(tempDirs.make("openclaw-signal-custody-source-"), "source.sqlite");
  fs.writeFileSync(mocks.source, "Controlled source identity; this fixture never opens SQLite.");
  mocks.sourceIdentity = readDatabasePathIdentitySync(mocks.source);
  mocks.events.length = 0;
  mocks.forbidden.mockClear();
  mocks.close.mockReset().mockResolvedValue();
  mocks.read.mockReset().mockResolvedValue(readResult);
});

afterEach(async () => {
  mocks.close.mockResolvedValue();
  await closeResources();
  await cleanupSnapshotOperations();
  expect(mocks.resources.size).toBe(0);
  expect(mocks.forbidden).not.toHaveBeenCalled();
});

const runDirectRead = () => preservingArtifacts(read);
const read = () => executeRead({ path: mocks.source }, { type: "backup.runs" });
const snapshot = <T>(callback: () => Promise<T>) => withSnapshot(callback, { path: mocks.source });

function stage<T>(value: T, event?: string) {
  const entered = createDeferredCore();
  const finish = createDeferredCore();
  const run = async () => {
    entered.resolve();
    await finish.promise;
    if (event) {
      mocks.events.push(event);
    }
    return value;
  };
  return { run, entered: entered.promise, release: finish.resolve };
}

function hold<TResult>(
  mock: { mockImplementation(implementation: () => Promise<TResult>): unknown },
  result: TResult,
  event?: string,
) {
  const held = stage(result, event);
  mock.mockImplementation(held.run);
  return held;
}

async function closeResources() {
  for (const resource of mocks.resources) {
    await resource.close();
  }
}

async function expectEntered(entered: Promise<unknown>, operation: Promise<unknown>) {
  expect(await Promise.race([entered.then(() => "entered"), operation])).toBe("entered");
}

function expectCallerPending(caller: AsyncWorkScope, drained = false) {
  expect([caller.hasPendingWork, drained]).toEqual([true, false]);
}

function captureOutcome(operation: Promise<unknown>) {
  return operation.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

async function duringCleanup(
  operation: Promise<unknown>,
  held: { release: () => void }[],
  check: () => void | Promise<void>,
) {
  const cleanup = cleanupSnapshotOperations();
  try {
    await check();
  } finally {
    for (const gate of held) {
      gate.release();
    }
    await operation;
    await cleanup;
  }
}

it("joins the direct reader and its transport close during shutdown", async () => {
  const reading = hold(mocks.read, readResult, "read-settled");
  const closing = hold(mocks.close, undefined, "close-settled");
  const operation = captureOutcome(runDirectRead());
  await reading.entered;
  await duringCleanup(operation, [reading, closing], async () => {
    reading.release();
    await closing.entered;
  });
  expect(mocks.events).toEqual(["read-settled", "close-settled"]);
});

it("retains an enclosing snapshot callback while cleanup closes new read admission", async () => {
  const callback = stage(undefined, "callback-settled");
  let escaped!: ReturnType<typeof AsyncLocalStorage.snapshot>;
  const operation = captureOutcome(
    snapshot(async () => {
      escaped = AsyncLocalStorage.snapshot();
      await callback.run();
    }),
  );
  await callback.entered;
  await duringCleanup(operation, [callback], async () => {
    const rejected = await escaped(() => captureOutcome(Promise.resolve().then(read)));
    expect(
      "error" in rejected && isStateDatabaseReadAdmissionInvalidatedError(rejected.error),
    ).toBe(true);
    expect(mocks.read).not.toHaveBeenCalled();
  });
  expect(mocks.events).toEqual(["callback-settled"]);
});

it("retains failed-close custody through both cleanup paths until the same reader closes", async () => {
  const failure = new Error("Controlled transport close rejection");
  mocks.close.mockRejectedValue(failure);
  const operation = await captureOutcome(runDirectRead());
  expect(operation).toEqual({ error: failure });
  expect(mocks.resources.size).toBe(1);
  const [resource] = mocks.resources;
  try {
    await cleanupSnapshotOperations();
  } finally {
    mocks.close.mockResolvedValue();
    await resource?.close();
    await cleanupSnapshotOperations();
  }
  expect(mocks.resources.size).toBe(0);
});

it.each(["query", "cleanup"] as const)(
  "forwards caller cancellation during %s while retaining descendants and transport close",
  async (phase) => {
    const caller = new AsyncWorkScope();
    const reason = new Error("Controlled caller cancellation");
    const callback = stage(undefined);
    const reading = hold(mocks.read, readResult);
    const closing = hold(mocks.close, undefined, "close-settled");
    const child = stage(undefined, "descendant-settled");
    let observedSignal: AbortSignal | undefined;
    let abortListenerSignal: AbortSignal | undefined;
    let descendant: Promise<void> | undefined;
    let reader: ReturnType<typeof captureOutcome> | undefined;
    let draining: Promise<void> | undefined;
    let callerDrained = false;
    const operation = captureOutcome(
      caller.track(() =>
        snapshot(async () => {
          observedSignal = getAsyncWorkSignal();
          observedSignal?.addEventListener(
            "abort",
            () => {
              abortListenerSignal = getAsyncWorkSignal();
            },
            { once: true },
          );
          descendant = trackAsyncWork(child.run);
          reader = captureOutcome(read());
          await callback.run();
        }),
      ),
    );
    try {
      await expectEntered(callback.entered, operation);
      await expectEntered(reading.entered, reader ?? operation);
      if (phase === "cleanup") {
        reading.release();
        await expectEntered(closing.entered, reader ?? operation);
      }
      caller.beginClose(reason);
      draining = caller.drain().then(() => {
        callerDrained = true;
        mocks.events.push("caller-drained");
      });
      expect(observedSignal?.aborted).toBe(true);
      expect(observedSignal?.reason).toBe(reason);
      expect(abortListenerSignal).toBe(observedSignal);
      callback.release();
      reading.release();
      await expectEntered(closing.entered, reader ?? operation);
      expectCallerPending(caller, callerDrained);
      closing.release();
      expect(await reader).toEqual({ error: reason });
      expectCallerPending(caller, callerDrained);
    } finally {
      callback.release();
      child.release();
      reading.release();
      closing.release();
      await descendant;
      await reader;
      await operation;
      await (draining ?? caller.drain());
    }
    expect(mocks.events).toEqual(["close-settled", "descendant-settled", "caller-drained"]);
  },
);

it("retains tracked abort-listener cleanup when a snapshot callback completes normally", async () => {
  const listener = stage(undefined, "listener-tail-settled");
  let callbackSignal: AbortSignal | undefined;
  let listenerSignal: AbortSignal | undefined;
  let tail: Promise<void> | undefined;
  let operationSettled = false;
  const operation = captureOutcome(
    snapshot(async () => {
      callbackSignal = getAsyncWorkSignal();
      callbackSignal?.addEventListener(
        "abort",
        () => {
          listenerSignal = getAsyncWorkSignal();
          tail = trackAsyncWork(listener.run);
        },
        { once: true },
      );
      return "complete";
    }),
  ).then((outcome) => {
    operationSettled = true;
    mocks.events.push("operation-settled");
    return outcome;
  });
  try {
    await expectEntered(listener.entered, operation);
    // Let the fake close/removal promise chain settle while the listener tail stays held.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(operationSettled).toBe(false);
    expect(listenerSignal).toBe(callbackSignal);
  } finally {
    listener.release();
    await tail;
    await operation;
  }
  expect(await operation).toEqual({ value: "complete" });
  expect(mocks.events).toEqual(["listener-tail-settled", "operation-settled"]);
});
