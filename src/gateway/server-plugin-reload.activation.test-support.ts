import { expect, vi } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import { heldWork, rejectWith } from "./server-plugin-reload.fixture-tools.test-support.js";
import {
  createRecoveryChannelManager,
  registerReloadChannel,
  expectSiblingUnchanged,
  waitForChannelAbort,
  type RecoveryFixtureFactory,
} from "./server-plugin-reload.recovery.test-support.js";

export async function verifyPreparedSidecarRecovery(
  createFixture: RecoveryFixtureFactory,
  mode: "live" | "aborted-predecessor",
) {
  const start = vi.fn();
  const stop = vi.fn();
  const signals: AbortSignal[] = [];
  const channelId = "early-running";
  const finishTask = createDeferredCore();
  const fixture = await createFixture({
    abortOnCandidateStart: false,
    registerFirst(api) {
      api.on("gateway_start", start);
      api.on("gateway_stop", stop);
      registerReloadChannel(api, {
        id: channelId,
        startAccount: async ({ accountId, abortSignal, setStatus }) => {
          signals.push(abortSignal);
          setStatus({ accountId, running: true, connected: true, lifecycle: "ready" });
          await waitForChannelAbort(abortSignal);
          if (mode === "aborted-predecessor") {
            await finishTask.promise;
          }
        },
      });
    },
  });
  let paused = false;
  const preparationError = new Error("later sidecar preparation failed");
  fixture.runtime.runtimeState.gatewayLifetimeSidecars.publish(
    {
      stop: async () => {},
      preparePluginReload: () => {
        paused = true;
        return {
          drain: async () => {},
          resume: () => {
            paused = false;
          },
        };
      },
    },
    {
      stop: async () => {},
      preparePluginReload: () => {
        throw preparationError;
      },
    },
  );
  const manager = createRecoveryChannelManager(fixture);
  fixture.runtime.channelManager = manager;
  let stopping: Promise<void> | undefined;
  try {
    await manager.startChannel(channelId);
    if (mode === "aborted-predecessor") {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      stopping = manager.stopChannel(channelId);
      await vi.advanceTimersByTimeAsync(5_000);
      await stopping;
      vi.useRealTimers();
      expect(signals[0]?.aborted).toBe(true);
    }
    const result = await fixture
      .reload({
        plugins: { allow: ["first", "sibling"], entries: { first: { enabled: false } } },
      })
      .catch((error: unknown) => error);
    // Preserve the timed-out manual stop, without wrapping the preparation error in a start failure.
    expect(result).toMatchObject({ details: { committed: false }, cause: preparationError });
    expect(paused).toBe(false);
    expect(fixture.registryOwner.registry).toBe(fixture.previousRegistry);
    expect([stop.mock.calls, start.mock.calls]).toEqual([[], []]);
    expect(signals).toMatchObject([{ aborted: mode === "aborted-predecessor" }]);
    expect(
      manager.getRuntimeSnapshot({ channelId, inspectAccounts: false }).channels[channelId],
    ).toMatchObject({ running: true, connected: true, lifecycle: "ready" });
  } finally {
    finishTask.resolve();
    vi.useRealTimers();
    await stopping;
    await manager.stopChannel(channelId);
  }
}

export async function verifyServiceCleanupRecovery(createFixture: RecoveryFixtureFactory) {
  const fixture = await createFixture({
    abortOnCandidateStart: false,
    initialStop: rejectWith(new Error("fixture service could not close")),
  });
  const disabled = await fixture.reload({
    plugins: { allow: ["first", "sibling"], entries: { first: { enabled: false } } },
  });
  expect(disabled.runtime).toMatchObject({
    pluginIds: ["first"],
    warnings: [expect.stringContaining("fixture service could not close")],
  });
  expect(new Set(fixture.registryOwner.registry.plugins.map((plugin) => plugin.id))).toEqual(
    new Set(["sibling"]),
  );

  const enabled = await fixture.reload({
    plugins: { allow: ["first", "sibling"], entries: { first: { enabled: true } } },
  });
  expect(enabled.runtime.generation).toBeGreaterThan(disabled.runtime.generation);
  expect(new Set(fixture.registryOwner.registry.plugins.map((plugin) => plugin.id))).toEqual(
    new Set(["first", "sibling"]),
  );
  expectSiblingUnchanged(fixture);
}

export async function verifyLifecycleHookSettlement(
  createFixture: RecoveryFixtureFactory,
  phase: "start" | "stop",
) {
  const hookGate = heldWork();
  const failure = new Error("lifecycle hook refused");
  const starts: number[] = [];
  let generation = 0;
  const fixture = await createFixture({
    abortOnCandidateStart: false,
    registerFirst(api) {
      const current = ++generation;
      if ((phase === "start" && current > 1) || (phase === "stop" && current === 1)) {
        const hook = phase === "start" ? "gateway_start" : "gateway_stop";
        api.on(hook, () => {
          throw failure;
        });
        api.on(hook, hookGate.run);
      }
      registerReloadChannel(api, {
        id: "hook-dependent",
        startAccount: async ({ abortSignal }) => {
          starts.push(current);
          await waitForChannelAbort(abortSignal);
        },
      });
    },
  });
  const manager = createRecoveryChannelManager(fixture);
  fixture.runtime.channelManager = manager;
  await manager.startChannel("hook-dependent");
  if (phase === "start") {
    await fixture.reload({
      plugins: { allow: ["first", "sibling"], entries: { first: { enabled: false } } },
    });
  }
  const reloading = fixture
    .reload({
      plugins: { allow: ["first", "sibling"], entries: { first: { enabled: phase === "start" } } },
    })
    .catch((error: unknown) => error);
  try {
    await Promise.race([
      hookGate.entered,
      reloading.then(() => {
        throw new Error("hook never entered");
      }),
    ]);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(starts).toEqual([1]);
    if (phase === "stop") {
      expect(fixture.firstStop).toHaveBeenCalledOnce();
    }
    hookGate.release();
    const result = await reloading;
    if (phase === "start") {
      expect(result).toMatchObject({ details: { committed: true }, cause: { cause: failure } });
    } else {
      expect(result).toMatchObject({ runtime: { pluginIds: ["first"] } });
      expect(fixture.firstStart).toHaveBeenCalledOnce();
      expect(fixture.registryOwner.registry).not.toBe(fixture.previousRegistry);
    }
    expect(starts).toEqual(phase === "start" ? [1, 2] : [1]);
  } finally {
    hookGate.release();
    await reloading;
    await manager.stopChannel("hook-dependent");
  }
}
