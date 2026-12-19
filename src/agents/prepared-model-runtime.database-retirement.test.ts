// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "./prepared-model-runtime.test-harness.js";
import { sleepWithAbort } from "@openclaw/retry";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { createAbortError } from "../infra/abort-signal.js";
import * as agentDatabase from "../state/openclaw-agent-execution.js";
import {
  getPreparedModelRuntimeSnapshot,
  prepareModelRuntimeSnapshot,
  refreshPreparedModelRuntimeSnapshots,
} from "./prepared-model-runtime.js";

const fixture = usePreparedModelRuntimeHarness({ label: "model-database-retirement" });

const abort = (message: string, cause?: unknown) => createAbortError(message, { cause });
const cleanupFailure = (signal: AbortSignal) =>
  new AggregateError([signal.reason, new Error("cleanup failed")], "build failed", {
    cause: signal.reason,
  });

it.each([
  ["retirement", (signal: AbortSignal) => signal.reason, true, ["default"]],
  ["unrelated", () => new DOMException("unrelated cancellation", "AbortError"), false, ["default"]],
  ["wrapped", (signal: AbortSignal) => abort("aborted", signal.reason), true, ["default"]],
  [
    "independent-cause",
    () => abort("provider cancelled", new Error("independent")),
    false,
    ["default"],
  ],
  ["mixed-cleanup", cleanupFailure, false, ["default"]],
  ["two-agent-join", null, true, ["default", "second"]],
] as const)(
  "handles %s database cancellation during startup replacement",
  async (failureSource, makeFailure, recovers, configuredAgentIds) => {
    fixture.mocks.configuredAgentIds = [...configuredAgentIds];
    const cfg = {};
    const entered = createDeferred<AbortSignal>();
    let failure!: Error;
    using preparation = vi
      .spyOn(agentDatabase, "prepareOpenClawAgentDatabaseExecution")
      .mockImplementationOnce(async (options, _assertCurrent, signal) => {
        if (!signal) {
          throw new Error("Startup database preparation needs an abort signal");
        }
        expect(options.agentId).toBe("default");
        entered.resolve(signal);
        if (makeFailure === null) {
          await sleepWithAbort(60_000, signal, { ref: false });
          throw new Error("Startup database preparation completed without supersession");
        }
        await new Promise<never>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              failure = makeFailure(signal);
              reject(failure);
            },
            { once: true },
          );
        });
      });
    const startup = refreshPreparedModelRuntimeSnapshots(cfg, {
      gatewayLifecycle: true,
      startup: true,
      catalogMode: "static",
      joinSupersedingPublication: true,
    });
    const outcome = startup.catch((error: unknown) => error);
    let replacement: Promise<void> | undefined;
    try {
      const retired = await awaitGateBeforeSettlement(
        entered.promise,
        startup,
        "Startup settled before database preparation",
      );
      replacement = refreshPreparedModelRuntimeSnapshots(cfg, {
        agentIds: new Set([failureSource === "two-agent-join" ? "second" : "default"]),
        catalogMode: "static",
      });
      expect(retired.aborted).toBe(true);
      await replacement;
      expect(await outcome).toBe(recovers ? undefined : failure);
      expect(preparation).toHaveBeenCalledTimes(configuredAgentIds.length + 1);
      for (const agentId of configuredAgentIds) {
        expect(
          getPreparedModelRuntimeSnapshot({
            config: cfg,
            agentId,
            agentDir: fixture.state.agentDir(agentId),
          })?.isCurrent(),
        ).toBe(true);
      }
    } finally {
      await Promise.allSettled([startup, replacement]);
    }
  },
);

it("applies an auth removal that retires an owner during config database preparation", async () => {
  fixture.mocks.configuredAgentIds = ["default"];
  const cfg = {};
  const input = { config: cfg, agentId: "default", agentDir: fixture.state.agentDir("default") };
  await refreshPreparedModelRuntimeSnapshots(cfg, {
    gatewayLifecycle: true,
    catalogMode: "static",
  });
  const initial = await prepareModelRuntimeSnapshot(input);
  expect(initial.createStores().authStorage.getAll()).not.toEqual({});
  const entered = createDeferred();
  const release = createDeferred();
  const prepareDatabase = agentDatabase.prepareOpenClawAgentDatabaseExecution;
  using preparation = vi
    .spyOn(agentDatabase, "prepareOpenClawAgentDatabaseExecution")
    .mockImplementationOnce(async (options, assertCurrent, signal) => {
      entered.resolve();
      await release.promise;
      signal?.throwIfAborted();
      await prepareDatabase(options, assertCurrent, signal);
    });
  const refresh = refreshPreparedModelRuntimeSnapshots(cfg, { catalogMode: "static" });
  const outcome = refresh.catch((error: unknown) => error);
  try {
    await awaitGateBeforeSettlement(
      entered.promise,
      refresh,
      "Refresh skipped database preparation",
    );
    expect(preparation).toHaveBeenCalled();
    fixture.mocks.authStorage.getAll.mockReturnValue({});
    fixture.mocks.mutationListener!({
      agentDir: input.agentDir,
      affectsInheritedStores: false,
      profileSetChanged: true,
    });
    release.resolve();
    expect(await outcome).toBeUndefined();
    const snapshot = await prepareModelRuntimeSnapshot(input);
    expect(snapshot.isCurrent()).toBe(true);
    expect(snapshot.createStores().authStorage.getAll()).toEqual({});
  } finally {
    release.resolve();
    await outcome;
  }
});
