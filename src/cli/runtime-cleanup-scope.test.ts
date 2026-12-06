import "../test-utils/prepare-compiled-subprocesses.js";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { PREPARED_MODEL_RUNTIME_LIFETIMES_KEY } from "../agents/prepared-model-runtime.types.js";
import * as postgres from "../infra/postgres-sync/pool-state.js";
import {
  captureRuntimeWorkerSource,
  withRuntimeWorkerGeneration,
} from "../infra/runtime-worker-generation.js";
import * as workers from "../infra/worker-native-lifecycle.js";
import { NATIVE_WORKER_LIFETIMES_KEY } from "../infra/worker-native-lifecycle.types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import * as singletons from "../shared/global-singleton.js";
import * as database from "../state/openclaw-state-db-cache.js";
import { STATE_DATABASE_LIFECYCLE_KEY } from "../state/openclaw-state-db-contract.js";
import * as lifecycle from "./gateway-cli/run-loop.test-support.js";
import {
  retainCliRegistryHarnesses,
  withCliCommandCleanup,
  withCliProcessScope,
} from "./runtime-cleanup-scope.js";
import {
  closeCliResources,
  runCliDisposer,
  waitForPendingCliDisposers,
} from "./runtime-cleanup.js";

const { resolveGlobalSingleton } = singletons;
const resetDatabase = database.closeOpenClawStateDatabaseAsync;
const resetWorkers = workers.closeDefaultRetainedNativeWorkerSource;
const closeDatabase = vi.spyOn(database, "closeOpenClawStateDatabaseAsync");
const closeWorkers = vi.spyOn(workers, "closeDefaultRetainedNativeWorkerSource");
const closePostgres = vi.spyOn(postgres, "closePostgresPool");
const events: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  events.length = 0;
  closeDatabase.mockReset().mockImplementation(async () => void events.push("database"));
  closeWorkers.mockReset().mockImplementation(async () => void events.push("workers"));
  closePostgres.mockReset().mockImplementation(async () => void events.push("postgres"));
  resolveGlobalSingleton(
    STATE_DATABASE_LIFECYCLE_KEY,
    () => ({}),
    () => closeDatabase(),
    "shared-state",
  );
  resolveGlobalSingleton(
    NATIVE_WORKER_LIFETIMES_KEY,
    () => ({}),
    () => closeWorkers(),
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(console.error).mockRestore();
});
afterAll(() => {
  vi.restoreAllMocks();
  resolveGlobalSingleton(STATE_DATABASE_LIFECYCLE_KEY, () => ({}), resetDatabase, "shared-state");
  resolveGlobalSingleton(NATIVE_WORKER_LIFETIMES_KEY, () => ({}), resetWorkers);
});

const runCommand = <T>(run: () => T | Promise<T>) =>
  withCliProcessScope(() =>
    withCliCommandCleanup(false, async (cleanup) => {
      await cleanup?.pluginResources?.release();
      return run();
    }),
  );

it("keeps PostgreSQL services through generation settlement and native backend close", async () => {
  const settlement = lifecycle.createLifecycleGate();
  const backendClose = lifecycle.createLifecycleGate();
  const closing = runCommand(() =>
    withRuntimeWorkerGeneration(
      async (bind) => {
        bind(() => new URL("file:///synthetic/retained/worker.js"));
        const { runtimeGeneration } = captureRuntimeWorkerSource(
          new URL("file:///synthetic/original/worker.js"),
        );
        if (!runtimeGeneration) {
          throw new Error("Synthetic worker generation was not bound");
        }
        runtimeGeneration.retain({}, async () => {
          await settlement.wait();
          events.push("settled");
          return async () => {
            await backendClose.wait();
            events.push("backend-close");
          };
        });
      },
      async () => void events.push("released"),
    ),
  );
  try {
    await settlement.entered;
    expect(closePostgres).not.toHaveBeenCalled();
    settlement.release();
    await backendClose.entered;
    expect(closePostgres).not.toHaveBeenCalled();
    backendClose.release();
    await closing;
    expect(events).toEqual([
      "settled",
      "backend-close",
      "released",
      "database",
      "workers",
      "postgres",
    ]);
  } finally {
    settlement.release();
    backendClose.release();
    await closing;
  }
});

it("releases prepared model custody before retiring the CLI root plugin registry", async () => {
  const reset = singletons.resetGlobalSingletonLifecycleState;
  using resetModel = vi.spyOn(singletons, "resetGlobalSingletonLifecycleState");
  resetModel.mockImplementation(async (key) => {
    if (key === PREPARED_MODEL_RUNTIME_LIFETIMES_KEY) {
      events.push("models");
      return;
    }
    await reset(key);
  });

  await withCliProcessScope(() =>
    withCliCommandCleanup(false, async (cleanup) => {
      if (!cleanup) {
        throw new Error("Executable CLI cleanup scope missing");
      }
      const registry = createEmptyPluginRegistry();
      registry.agentHarnesses.push({
        pluginId: "test",
        source: "runtime",
        harness: {
          id: "test",
          label: "Test",
          supports: () => ({ supported: true }),
          runAttempt: async () => {
            throw new Error("cleanup-order fixture");
          },
        },
      });
      retainCliRegistryHarnesses(
        registry,
        async () => void events.push("harness"),
        () => () => void events.push("claim"),
      );
      cleanup.closeRootPluginRegistry = async () => void events.push("registry");
      await closeCliResources(cleanup);
      await cleanup.pluginResources?.release();
    }),
  );

  expect(events).toEqual([
    "harness",
    "claim",
    "models",
    "registry",
    "database",
    "workers",
    "postgres",
  ]);
});

it("closes shared resources in order after an overdue prepared model fails to close", async () => {
  const model = lifecycle.createLifecycleGate();
  const reset = singletons.resetGlobalSingletonLifecycleState;
  using modelFailure = vi.spyOn(singletons, "resetGlobalSingletonLifecycleState");
  modelFailure.mockImplementation(async (key) => {
    if (key === PREPARED_MODEL_RUNTIME_LIFETIMES_KEY) {
      await model.wait();
      events.push("models");
      throw new Error("model shutdown failed");
    }
    await reset(key);
  });

  const command = runCommand(() => "command-result");
  try {
    await model.entered;
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(command).resolves.toBe("command-result");
    expect(events).toEqual([]);
  } finally {
    model.release();
    await waitForPendingCliDisposers();
  }
  expect(events).toEqual(["models", "database", "workers", "postgres"]);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining("model shutdown failed"));
});

it.each(["database", "workers"] as const)(
  "retains PostgreSQL services and reports a rejected %s drain",
  async (stage) => {
    const failure = new Error(`${stage} drain failed`);
    const close = stage === "database" ? closeDatabase : closeWorkers;
    close.mockRejectedValueOnce(failure);

    await expect(runCommand(() => "command-result")).resolves.toBe("command-result");

    expect(closePostgres).not.toHaveBeenCalled();
    expect(closeWorkers).toHaveBeenCalledTimes(stage === "database" ? 0 : 1);
    expect(console.error).toHaveBeenCalledWith(
      `CLI cleanup failed: shared-state: ${failure.message}`,
    );
  },
);

it("defers shared-state closure until expired disposal and its late write settle", async () => {
  const parent = lifecycle.createLifecycleGate();
  const write = lifecycle.createLifecycleGate();
  const completed = vi.fn();
  const closing = runCommand(async () => {
    await runCliDisposer("plugin-parent", async () => {
      await parent.wait();
      await runCliDisposer("plugin-write", async () => {
        await write.wait();
        events.push("write");
      });
    });
    return "command-result";
  }).then(completed);
  try {
    await parent.entered;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(completed).toHaveBeenCalledWith("command-result");
    expect(console.error).toHaveBeenCalledWith(
      "CLI cleanup deferred: shared-state until pending disposers settle: plugin-parent, prepared-model-runtime",
    );
    // A subsequent command's drain must follow the first without waiting on itself.
    await runCommand(() => {});
    parent.release();
    await write.entered;
    await lifecycle.advanceWithoutCalls(5_000, closeDatabase);
    write.release();
    await waitForPendingCliDisposers();
    expect(events).toEqual([
      "write",
      "database",
      "workers",
      "postgres",
      "database",
      "workers",
      "postgres",
    ]);
  } finally {
    parent.release();
    write.release();
    await closing;
    await waitForPendingCliDisposers();
  }
});

it.each(["database", "workers", "postgres"] as const)("bounds %s cleanup", async (stage) => {
  const stalled = lifecycle.createLifecycleGate();
  const commandError = new Error("command failed");
  const completed = vi.fn();
  const close =
    stage === "database" ? closeDatabase : stage === "workers" ? closeWorkers : closePostgres;
  close.mockImplementationOnce(stalled.wait);
  const closing = runCommand(() => {
    if (stage === "database") {
      throw commandError;
    }
    return "command-result";
  }).then(completed, completed);
  try {
    await stalled.entered;
    await lifecycle.advanceWithoutCalls(4_999, completed);
    await vi.advanceTimersByTimeAsync(1);
    expect(completed).toHaveBeenCalledWith(stage === "database" ? commandError : "command-result");
    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      "CLI cleanup timed out: shared-state after 5000ms",
    );
    expect(closeWorkers).toHaveBeenCalledTimes(stage === "database" ? 0 : 1);
  } finally {
    stalled.release();
    await closing;
    await waitForPendingCliDisposers();
  }
  expect(closeWorkers).toHaveBeenCalledOnce();
  expect(closePostgres).toHaveBeenCalledOnce();
});
