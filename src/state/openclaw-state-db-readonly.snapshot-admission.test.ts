import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  StateDatabaseAdmissionPendingError,
  StateDatabaseOfflineMaintenanceError,
} from "../infra/gateway-state-owner-record.js";
import { cleanupSnapshotOperations } from "../infra/sqlite-readonly-location-cleanup.js";
import { AsyncWorkScope, getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { expectCalls, makeReadSource, settle } from "./openclaw-state-db-fixtures.test-support.js";
import { createReadWorkerFixture } from "./openclaw-state-db-readonly.test-support.js";
import type { OpenClawStateReadOutcome } from "./openclaw-state-read.types.js";

const mocks = vi.hoisted(() => ({
  warn: vi.fn(),
  info: vi.fn(),
  capture: vi.fn(),
  assertFresh: vi.fn<() => void>(),
  prepare: vi.fn(),
  cleanup: vi.fn<() => Promise<boolean>>(),
  read: vi.fn<Parameters<typeof createReadWorkerFixture>[0]>(),
  forbiddenNative: vi.fn(() => {
    throw new Error("Native reads must not be reached by rejected admission");
  }),
}));
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "state/db" ? { ...logger, warn: mocks.warn, info: mocks.info } : logger;
    },
  };
});
vi.mock("./openclaw-state-db-cache.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./openclaw-state-db-cache.js")>();
  return {
    ...actual,
    captureOpenClawStateDatabaseReadAdmission: mocks.capture,
    registerOpenClawStateDatabaseAsyncResource: () => () => {},
    borrowOpenClawStateDatabaseForAsyncRead: () => undefined,
    retainOpenClawStateDatabaseForIndependentRead: () => undefined,
    openClawStateDatabaseCache: {
      ...actual.openClawStateDatabaseCache,
      getCachedOpenClawStateDatabase: () => undefined,
      assertOpenClawStateDatabaseOpenAllowed() {},
      assertOpenClawStateDatabaseFreshOpenAllowedAtPath: mocks.assertFresh,
    },
  };
});
vi.mock("../infra/sqlite-snapshot-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/sqlite-snapshot-source.js")>()),
  prepareSqliteReadOnlyLocation: mocks.prepare,
}));
vi.mock("../infra/sqlite-readonly-location-cleanup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/sqlite-readonly-location-cleanup.js")>()),
  // Preparation is mocked; this fixture has no private directory to retain.
  retainSnapshotTempDirectory: () => () => {},
}));

vi.mock("./openclaw-state-db-read-connection.js", () => ({
  openOpenClawStateReadOnlyLocation: mocks.forbiddenNative,
  withOpenClawStateReadOnlyLocation: mocks.forbiddenNative,
}));

vi.mock("./openclaw-state-read-worker.js", () =>
  createReadWorkerFixture(mocks.read, async () => {}),
);

import { isStateDatabaseReadAdmissionInvalidatedError as isInvalidated } from "./openclaw-state-db-async-lifecycle.js";
import {
  executeExistingOpenClawStateRead as readExisting,
  forkActiveOpenClawStateDatabaseReadSnapshot as forkSnapshot,
  getActiveOpenClawStateDatabaseReadSnapshot as activeSnapshot,
  hasActiveOpenClawStateDatabaseReadSnapshot as hasSnapshot,
  withDisposableOpenClawStateReads,
  withExistingOpenClawStateDatabaseCurrentReadOnly as readCurrent,
  withExistingOpenClawStateDatabaseReadOnly as readOnly,
  withOpenClawStateDatabaseReadSnapshot as withSnapshot,
  withSynchronousArtifactPreservingStateSnapshot as withSyncSnapshot,
} from "./openclaw-state-db-readonly.js";
import {
  getExistingOpenClawStateSchemaPath as existingSchemaPath,
  withExistingOpenClawStateSchema as withExistingSchema,
} from "./openclaw-state-db-schema-policy.js";
import { captureOpenClawStateWorkerContext as captureContext } from "./openclaw-state-worker-context.js";

const directories = useAutoCleanupTempDirTracker(afterEach);
const emptyRead = () =>
  ({
    value: { ok: true, type: "backup.runs", sourceAdmitted: true, runs: [] },
  }) satisfies OpenClawStateReadOutcome;
const throwError = (error: Error) => () => {
  throw error;
};
let source: string;
let options: { path: string };

beforeEach(() => {
  mocks.warn.mockClear();
  mocks.info.mockClear();
  source = makeReadSource(directories, "state-snapshot-admission-").path;
  options = { path: source };
  mocks.forbiddenNative.mockClear();
  mocks.read.mockReset().mockResolvedValue(emptyRead());
  mocks.assertFresh.mockReset();
  mocks.cleanup.mockReset().mockResolvedValue(true);
  mocks.capture.mockReset().mockImplementation((databasePath: string) => ({
    databasePath,
    identity: {},
    assertCurrent() {},
  }));
  mocks.prepare.mockReset().mockResolvedValue({
    location: "/fixture/private.sqlite",
    cleanupAsync: mocks.cleanup,
  });
});

function readRows(readOptions?: Parameters<typeof readExisting>[2]) {
  return readExisting(options, { type: "backup.runs" }, readOptions);
}

it("closes an unused lazy scope without source admission, including escaped readers", async () => {
  let escaped!: ReturnType<typeof AsyncLocalStorage.snapshot>;
  await withSnapshot(
    async () => {
      escaped = AsyncLocalStorage.snapshot();
      expect(hasSnapshot(options)).toBe(true);
      expect(await forkSnapshot(options)).toBeUndefined();
    },
    { ...options, lazy: true },
  );
  await escaped(expectRetiredAdmission);
  expect(hasSnapshot(options)).toBe(false);
  expectCalls(0, mocks.capture, mocks.prepare, mocks.cleanup, mocks.forbiddenNative);
});

it("drains a cancelled fork before releasing the report source", async () => {
  const entered = createDeferredCore();
  const finish = createDeferredCore();
  const caller = new AsyncWorkScope();
  const cancelled = new Error("caller cancelled private fork");
  mocks.prepare.mockImplementation(async (_path, { signal }: { signal: AbortSignal }) => {
    entered.resolve();
    await finish.promise;
    signal.throwIfAborted();
  });
  const operation = settle(
    caller.track(() =>
      withSnapshot(async () => {
        await forkSnapshot(options);
      }, options),
    ),
  );
  await entered.promise;
  caller.beginClose(cancelled);
  expect(mocks.cleanup).not.toHaveBeenCalled();
  finish.resolve();
  expect(await operation).toEqual({ error: cancelled });
  await caller.drain();
  expect(mocks.cleanup).not.toHaveBeenCalled();
});

it("keeps current and live reads outside the lazy report source", async () => {
  await withSnapshot(
    async () => {
      await readRows({ current: true });
      await readRows({ live: true });
      await readRows();
      await readRows({ current: true });
      expect(mocks.read.mock.calls.map(([location]) => location.location)).toEqual([
        source,
        source,
        source,
        source,
      ]);
    },
    { ...options, lazy: true },
  );
  expect(mocks.prepare).not.toHaveBeenCalled();
});

it("does not query a canceled read while allowing the scope's other reads", async () => {
  const caller = new AbortController();
  const cancelled = new Error("only this read was cancelled");
  await withSnapshot(
    async () => {
      const reading = settle(readRows({ signal: caller.signal }));
      caller.abort(cancelled);
      expect(await reading).toEqual({ error: cancelled });
      expect(mocks.read).not.toHaveBeenCalled();
      await expect(readRows()).resolves.toMatchObject({
        runs: [],
      });
    },
    { ...options, lazy: true },
  );
  expectCalls(1, mocks.read);
});

it.each(["schema", "offline"] as const)(
  "waits for %s custody before admitting one discovery snapshot",
  async (kind) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const Refusal =
        kind === "schema"
          ? StateDatabaseAdmissionPendingError
          : StateDatabaseOfflineMaintenanceError;
      mocks.assertFresh.mockImplementation(() => {
        if (performance.now() < 65_000) {
          const pid = performance.now() < 30_000 ? 1234 : 5678;
          throw new Refusal(
            source,
            `Offline maintenance by sqlite-maintenance process ${pid}; retry when it finishes.`,
          );
        }
      });
      const operation = vi.fn(async () => "admitted");
      const read = withSnapshot(operation, {
        path: source,
        admissionTimeoutMs: 300_000,
      });
      const outcome = settle(read);
      expectCalls(0, mocks.capture, mocks.prepare, operation);
      await vi.advanceTimersByTimeAsync(65_000);
      expect(await outcome).toEqual({ value: "admitted" });
      expectCalls(1, mocks.capture, operation);
      expect(mocks.warn.mock.calls).toEqual([
        [expect.stringMatching(/300 s remaining.*process 1234/)],
        [expect.stringMatching(/270 s remaining.*process 5678/)],
        [expect.stringMatching(/240 s remaining.*process 5678/)],
      ]);
      expect(mocks.info).toHaveBeenCalledWith(expect.stringContaining("admission acquired"));
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([
  "unclassified",
  "other database",
  "default",
  "exhausted",
  "cancelled",
  "shutdown",
] as const)("refuses %s before preparing discovery bytes", async (kind) => {
  const refusal =
    kind === "unclassified"
      ? new Error("unclassified ownership refusal")
      : new StateDatabaseOfflineMaintenanceError(
          kind === "other database" ? path.join(path.dirname(source), "other") : source,
          "Offline maintenance by sqlite-maintenance process 1234; retry when it finishes.",
        );
  const caller = new AsyncWorkScope();
  const cancelled = new Error("caller closed while waiting for schema custody");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    mocks.assertFresh.mockImplementation(throwError(refusal));
    const operation = vi.fn(async () => "must not enter");
    const read = caller.track(() =>
      withSnapshot(operation, {
        path: source,
        admissionTimeoutMs: kind === "default" ? undefined : 300_000,
      }),
    );
    let settled = false;
    const outcome = settle(read).then((result) => {
      settled = true;
      return result;
    });
    if (kind === "exhausted") {
      await vi.advanceTimersByTimeAsync(299_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
    } else if (kind === "cancelled") {
      caller.beginClose(cancelled);
    } else if (kind === "shutdown") {
      await cleanupSnapshotOperations();
    }
    const cause =
      kind === "cancelled"
        ? { name: "AbortError", cause: cancelled }
        : kind === "shutdown"
          ? { name: "AbortError" }
          : refusal;
    expect(await outcome).toMatchObject({ error: { cause } });
    if (kind === "exhausted") {
      expect(mocks.warn).toHaveBeenLastCalledWith(
        expect.stringMatching(/wait ended.*process 1234/),
      );
    }
    expectCalls(0, mocks.capture, mocks.prepare, operation, mocks.cleanup);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    caller.beginClose(cancelled);
    await caller.drain();
    vi.useRealTimers();
  }
});

it("preserves discovery capture failure without preparing bytes", async () => {
  const failure = new Error("synthetic admission refusal");
  mocks.capture.mockImplementation(throwError(failure));
  const operation = vi.fn(async () => 1);
  await expect(withSnapshot(operation, options)).rejects.toMatchObject({
    message: expect.stringContaining("Cannot read shared state for discovery: " + source),
    cause: failure,
  });
  expectCalls(0, mocks.prepare, operation);
});

// Escaped continuations retain ALS, but admission ends when the scope drains.
async function expectRetiredAdmission() {
  const attempts = {
    fork: () => forkSnapshot(options),
    getter: () => activeSnapshot(options),
    native: () => readOnly(() => "read", options),
    currentRows: () => readCurrent(() => "read", options),
    currentSnapshot: () => withSyncSnapshot(() => "read", { current: options }),
    nestedSnapshot: () => withSnapshot(async () => "nested", options),
    nestedDisposable: () => withDisposableOpenClawStateReads(source, async () => "nested"),
    worker: () => readRows(),
  };
  await Promise.all(
    Object.entries(attempts).map(async ([name, run]) => {
      const result = await settle(Promise.resolve().then<unknown>(() => run()));
      expect("error" in result && isInvalidated(result.error), name).toBe(true);
    }),
  );
}

it.each(["snapshot", "lazy", "disposable"] as const)(
  "drains an admitted %s reader while rejecting escaped new reads, then rejects the closed scope",
  async (kind) => {
    const started = createDeferredCore();
    const finishRead = createDeferredCore();
    const startedClosing = createDeferredCore();
    mocks.read.mockImplementation(async (_source, authority) => {
      const scopeSignal = getAsyncWorkSignal();
      if (!scopeSignal) {
        throw new Error("Read must be owned by its retained scope");
      }
      scopeSignal.addEventListener("abort", () => startedClosing.resolve(), { once: true });
      started.resolve();
      await finishRead.promise;
      authority.assertCurrent();
      return emptyRead();
    });
    let escape!: ReturnType<typeof AsyncLocalStorage.snapshot>;
    let read!: ReturnType<typeof readExisting>;
    const callback = async () => {
      escape = AsyncLocalStorage.snapshot();
      read = readRows();
      await started.promise;
    };
    const closing =
      kind !== "disposable"
        ? withSnapshot(callback, { ...options, lazy: kind === "lazy" })
        : withDisposableOpenClawStateReads(source, callback);
    await startedClosing.promise;
    try {
      expect(mocks.cleanup).not.toHaveBeenCalled();
      await escape(expectRetiredAdmission);
      expect(mocks.read).toHaveBeenCalledOnce();
    } finally {
      finishRead.resolve();
      await read;
      await closing;
    }
    expect(await read).toEqual(emptyRead().value);
    await escape(expectRetiredAdmission);
    expect(mocks.forbiddenNative).not.toHaveBeenCalled();
    expect(mocks.cleanup).not.toHaveBeenCalled();
  },
);

it("keeps captured schema authority while selecting current rows", async () => {
  await withExistingSchema(options, () =>
    withSnapshot(async () => {
      const context = captureContext(options);
      mocks.read.mockImplementation(async (location) => {
        expect(location.context).toBe(context);
        expect([existingSchemaPath(), location.location]).toEqual([source, source]);
        return emptyRead();
      });
      await expect(readRows({ current: true, context })).resolves.toMatchObject({
        ok: true,
        runs: [],
      });
      expect(mocks.read).toHaveBeenCalledOnce();
    }, options),
  );
  expect(mocks.forbiddenNative).not.toHaveBeenCalled();
  expect(mocks.cleanup).not.toHaveBeenCalled();
});
