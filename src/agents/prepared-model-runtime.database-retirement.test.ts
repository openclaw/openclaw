// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "./prepared-model-runtime.test-harness.js";
import { sleepWithAbort } from "@openclaw/retry";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createAbortError } from "../infra/abort-signal.js";
import {
  AgentDeletionPendingError,
  assertAgentSessionWriteAdmission,
} from "../sessions/session-agent-work-admission.js";
import { closeAgentWorkAdmissions } from "../sessions/session-controller.lifecycle.js";
import * as agentDatabase from "../state/openclaw-agent-execution.js";
import { createTestCheckpoint } from "./entered-gate.test-support.js";
import {
  getPreparedModelRuntimeSnapshot,
  loadPublishedGatewayReplyDispatchRuntime,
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
    const entered = createTestCheckpoint<AbortSignal>();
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
      const retired = await entered.waitBefore(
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
  const entered = createTestCheckpoint();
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
    await entered.waitBefore(refresh, "Refresh skipped database preparation");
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

it.each(["before-refresh", "during-database-prep"] as const)(
  "skips a draining agent %s, converges live agents, and recovers on first reply after rollback",
  async (timing) => {
    fixture.mocks.configuredAgentIds = ["default", "draining"];
    const initialCfg = {};
    const reloadedCfg = {
      agents: { defaults: { model: { primary: "custom/reloaded-model" } } },
    };
    await refreshPreparedModelRuntimeSnapshots(initialCfg, {
      gatewayLifecycle: true,
      catalogMode: "static",
    });
    const reason = new AgentDeletionPendingError(
      "Agent draining deletion is draining active work.",
    );
    let reopen: (() => void) | undefined;
    if (timing === "before-refresh") {
      reopen = closeAgentWorkAdmissions({ agentId: "draining", reason });
    }
    const preparedAgentIds: string[] = [];
    using preparation = vi
      .spyOn(agentDatabase, "prepareOpenClawAgentDatabaseExecution")
      .mockImplementation(async (options) => {
        preparedAgentIds.push(options.agentId);
        if (timing === "during-database-prep" && options.agentId === "draining") {
          reopen ??= closeAgentWorkAdmissions({ agentId: "draining", reason });
        }
        assertAgentSessionWriteAdmission(options);
      });
    try {
      await expect(
        refreshPreparedModelRuntimeSnapshots(reloadedCfg, { catalogMode: "static" }),
      ).resolves.toBeUndefined();
      expect(
        getPreparedModelRuntimeSnapshot({
          config: reloadedCfg,
          agentId: "default",
          agentDir: fixture.state.agentDir("default"),
        })?.isCurrent(),
      ).toBe(true);
      expect((await loadPublishedGatewayReplyDispatchRuntime({ agentId: "default" }))?.config).toBe(
        reloadedCfg,
      );
      expect(
        getPreparedModelRuntimeSnapshot({
          config: reloadedCfg,
          agentId: "draining",
          agentDir: fixture.state.agentDir("draining"),
        }),
      ).toBeUndefined();
      await expect(loadPublishedGatewayReplyDispatchRuntime({ agentId: "draining" })).rejects.toBe(
        reason,
      );
      if (timing === "before-refresh") {
        expect(preparedAgentIds).not.toContain("draining");
      } else {
        expect(preparedAgentIds).toContain("draining");
      }
      expect(preparation).toHaveBeenCalled();
    } finally {
      reopen?.();
    }
    const recovered = await loadPublishedGatewayReplyDispatchRuntime({ agentId: "draining" });
    expect(recovered?.agentId).toBe("draining");
    expect(recovered?.config).toBe(reloadedCfg);
    expect(
      getPreparedModelRuntimeSnapshot({
        config: reloadedCfg,
        agentId: "draining",
        agentDir: fixture.state.agentDir("draining"),
      })?.isCurrent(),
    ).toBe(true);
  },
);

it("skips a draining agent during inherited auth mutation refresh and recovers after rollback", async () => {
  fixture.mocks.configuredAgentIds = ["default", "draining"];
  const cfg = {};
  await refreshPreparedModelRuntimeSnapshots(cfg, {
    gatewayLifecycle: true,
    catalogMode: "static",
  });
  const reason = new AgentDeletionPendingError("Agent draining deletion is draining active work.");
  const reopen = closeAgentWorkAdmissions({ agentId: "draining", reason });
  using preparation = vi
    .spyOn(agentDatabase, "prepareOpenClawAgentDatabaseExecution")
    .mockImplementation(async (options) => {
      assertAgentSessionWriteAdmission(options);
    });
  try {
    fixture.mocks.mutationListener!({
      affectsInheritedStores: true,
      profileSetChanged: true,
    });
    await expect(
      refreshPreparedModelRuntimeSnapshots(cfg, { catalogMode: "static" }),
    ).resolves.toBeUndefined();
    expect((await loadPublishedGatewayReplyDispatchRuntime({ agentId: "default" }))?.agentId).toBe(
      "default",
    );
    await expect(loadPublishedGatewayReplyDispatchRuntime({ agentId: "draining" })).rejects.toBe(
      reason,
    );
  } finally {
    reopen();
  }
  const recovered = await loadPublishedGatewayReplyDispatchRuntime({ agentId: "draining" });
  expect(recovered?.agentId).toBe("draining");
  expect(preparation).toHaveBeenCalled();
});

it("still fails refresh on non-deletion database preparation errors", async () => {
  fixture.mocks.configuredAgentIds = ["default", "failing"];
  const cfg = {};
  const failure = new Error("disk read failed");
  using preparation = vi
    .spyOn(agentDatabase, "prepareOpenClawAgentDatabaseExecution")
    .mockImplementation(async (options) => {
      if (options.agentId === "failing") {
        throw failure;
      }
    });
  await expect(
    refreshPreparedModelRuntimeSnapshots(cfg, {
      gatewayLifecycle: true,
      catalogMode: "static",
    }),
  ).rejects.toBe(failure);
  expect(preparation).toHaveBeenCalled();
});
