import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createDeferredCore } from "../shared/deferred.js";
import { makeReadSource, settle } from "./openclaw-state-db-fixtures.test-support.js";
import { createReadWorkerFixture } from "./openclaw-state-db-readonly.test-support.js";
import type { OpenClawStateReadOutcome } from "./openclaw-state-read.types.js";

vi.hoisted(() => {
  // Shared setup can preload the real reader; bind this fixture to its transport mocks.
  vi.resetModules();
});

const mock = vi.hoisted(() => ({
  close: vi.fn<() => Promise<void>>(),
  read: vi.fn<Parameters<typeof createReadWorkerFixture>[0]>(),
  independent: vi.fn(),
  constructTransport: vi.fn<() => void>(),
}));

vi.mock("./openclaw-state-db-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./openclaw-state-db-cache.js")>()),
  retainOpenClawStateDatabaseForIndependentRead: mock.independent,
}));
let finishProducer: (() => void) | undefined;
// mock-isolation: Exercise read cleanup with a controlled transport instead of native workers.
vi.mock("./openclaw-state-read-worker.js", () => {
  const fixture = createReadWorkerFixture(mock.read, mock.close);
  return {
    captureOpenClawStateReadSource() {
      const capturedSource = fixture.captureOpenClawStateReadSource();
      return {
        ...capturedSource,
        createTransport() {
          mock.constructTransport();
          return capturedSource.createTransport();
        },
      };
    },
  };
});
vi.mock("./openclaw-state-db-readonly-reuse.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./openclaw-state-db-readonly-reuse.js")>()),
  // The fake independent handles have no native file identity.
  canReadWarmNativeSourceIndependently: () => true,
}));

import { createOpenClawDatabaseMaintenanceScope as createMaintenance } from "./openclaw-state-db-async-lifecycle.js";
import {
  captureOpenClawStateDatabaseReadAdmission as captureReadAdmission,
  closeOpenClawStateDatabaseByPathAsync as closePath,
} from "./openclaw-state-db-cache.js";
import {
  executeExistingOpenClawStateRead as readExisting,
  withArtifactPreservingStateReads as preserveArtifacts,
  withOpenClawStateDatabaseReadSnapshot as withSnapshot,
} from "./openclaw-state-db-readonly.js";
import {
  closeOpenClawStateDatabaseAsync as closeState,
  closeOpenClawStateDatabaseForTest as resetState,
} from "./openclaw-state-db.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    finishProducer?.();
    finishProducer = undefined;
    mock.close.mockReset().mockResolvedValue();
    await closeState();
    resetState();
    cleanup();
  }),
);

let options: ReturnType<typeof makeReadSource>;
beforeEach(() => {
  options = makeReadSource(tempDirs, "openclaw-read-cleanup-owner-");
  mock.constructTransport.mockReset();
  mock.independent.mockReset();
  mock.close.mockReset().mockResolvedValue();
  mock.read.mockReset().mockResolvedValue({
    value: { ok: true, type: "backup.runs", sourceAdmitted: true, runs: [] },
  });
});

function read() {
  return readExisting(options, { type: "backup.runs" });
}

function startPendingRead() {
  const started = createDeferredCore();
  const result = createDeferredCore<OpenClawStateReadOutcome>();
  const finish = () =>
    result.resolve({ value: { ok: true, type: "backup.runs", sourceAdmitted: true, runs: [] } });
  finishProducer = finish;
  mock.read.mockImplementation(() => {
    started.resolve();
    return result.promise;
  });
  return { started, finish };
}

it("releases read ownership when transport construction fails", async () => {
  const failure = new Error("transport construction failed");
  mock.constructTransport.mockImplementation(() => {
    throw failure;
  });
  await expect(withSnapshot(read, options)).rejects.toBe(failure);
  await closePath(options.path);
});

it.each(["failure", "success"] as const)(
  "preserves read errors and checks successful reads before returning data (%s)",
  async (outcome) => {
    const readFailure = new Error("worker query failed");
    const observationFailure = new Error("native read owner retired");
    const release = vi.fn();
    mock.independent.mockReturnValue({
      database: { db: {} },
      assertCurrent() {},
      observe() {
        throw observationFailure;
      },
      release,
    });
    if (outcome === "failure") {
      mock.read.mockResolvedValue({ error: readFailure, sourceAdmitted: true });
    }
    await expect(read()).rejects.toBe(outcome === "failure" ? readFailure : observationFailure);
    expect(release).toHaveBeenCalledOnce();
  },
);

it("retains ordered cleanup for canonical retry after a read failure", async () => {
  const readFailure = new Error("read failed");
  const stopFailure = new Error("transport stop not acknowledged");
  mock.read.mockRejectedValue(readFailure);
  mock.close.mockRejectedValueOnce(stopFailure);

  await expect(preserveArtifacts(read)).rejects.toMatchObject({
    cause: readFailure,
    errors: [readFailure, stopFailure],
  });
  // Failed drainage leaves the database live, so reads resume until the retry seals again.
  captureReadAdmission(options.path).assertCurrent();
  await expect(closePath(options.path)).resolves.toBe(false);
  expect(mock.close).toHaveBeenCalledTimes(2);
  expect(() => captureReadAdmission(options.path).assertCurrent()).not.toThrow();
});

it("retains an outer snapshot until its child transport acknowledges cleanup", async () => {
  const failure = new Error("child stop not acknowledged");
  mock.close.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure).mockResolvedValue();
  await expect(withSnapshot(read, options)).rejects.toMatchObject({
    cause: failure,
  });
  await expect(closePath(options.path)).resolves.toBe(false);
  expect(mock.close).toHaveBeenCalledTimes(3);
});

it("keeps a composite snapshot alive when its callback closes the live writer", async () => {
  await withSnapshot(async () => {
    await closePath(options.path);
    expect(await read()).toEqual({
      ok: true,
      type: "backup.runs",
      sourceAdmitted: true,
      runs: [],
    });
  }, options);
});

it("retries transport stop and settles the already-selected query", async () => {
  const { started, finish } = startPendingRead();
  const failure = new Error("first stop not acknowledged");
  mock.close.mockRejectedValueOnce(failure).mockImplementation(async () => finish());
  const observed = settle(preserveArtifacts(read));
  await started.promise;
  await expect(closePath(options.path)).rejects.toBe(failure);
  await expect(closePath(options.path)).resolves.toBe(false);
  expect(mock.close).toHaveBeenCalledTimes(2);
  expect(await observed).toEqual({
    value: { ok: true, type: "backup.runs", sourceAdmitted: true, runs: [] },
  });
});

it("joins maintenance reads and retries their transport before closing scoped handles", async () => {
  const scope = createMaintenance();
  const { started, finish } = startPendingRead();
  const events: string[] = [];
  const failure = new Error("transport stop not acknowledged");
  mock.close
    .mockRejectedValueOnce(failure)
    .mockRejectedValueOnce(failure)
    .mockImplementation(async () => {
      events.push("transport stopped");
    });
  scope.own({}, "shared-handles", () => {
    events.push("handle closed");
  });
  const operation = scope.run(read);
  const assertion = expect(operation).rejects.toBe(failure);
  await started.promise;
  const closing = scope.close();
  const closeAssertion = expect(closing).rejects.toBe(failure);
  expect(events).toEqual([]);
  finish();
  await assertion;
  await closeAssertion;
  expect(events).toEqual([]);
  await scope.close();
  expect(events).toEqual(["transport stopped", "handle closed"]);
});
