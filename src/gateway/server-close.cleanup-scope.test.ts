import "./server-worker-free.test-support.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { isAgentRunRestartAbortReason } from "../agents/run-termination.js";
import { createOwnedInstance } from "../plugins/plugin-instance.test-support.js";
import { retainGatewayPluginMetadata } from "../plugins/plugin-metadata-lifecycle.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { getPluginLoaderCacheState } from "../plugins/registry-lifecycle.js";
import {
  createPluginRegistryOwner,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { runWithProcessCleanupBudget } from "../process/supervisor/cleanup-budget.js";
import { registerActiveDebugProxyCapture } from "../proxy-capture/runtime-cleanup.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../sessions/session-controller.mailbox.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { sleep } from "../utils/sleep.js";
import { completeGatewayClose, prepareGatewayClose } from "./server-close.js";
import { createGatewayCloseTestDepsFactory } from "./server-close.test-support.js";
import { GatewayConnectionWork } from "./server-connection-work.js";

const sharedStateLifecycle = resolveGlobalMap<string, boolean>(
  Symbol("gateway-close-cleanup-shared-state"),
  "shared-state",
);

const createGatewayCloseTestDeps = createGatewayCloseTestDepsFactory({
  disposeAllBundleLspRuntimes: async () => {},
  stopGmailWatcher: async () => {},
  disposeAllCodeModeRuns: async () => {},
  closeProviderTransportDispatcherPool: async () => {},
  drainRetainedEmbeddingProviders: async () => {},
});

function closeGateway(
  params = createGatewayCloseTestDeps(),
  options: Parameters<typeof prepareGatewayClose>[1] = { reason: "test" },
) {
  return prepareGatewayClose(params, options).then((preparation) =>
    completeGatewayClose(params, preparation),
  );
}

it.each([
  [undefined, undefined, 2_000],
  [500, undefined, 500],
  [12_000, undefined, 12_000],
  [undefined, 8_000, 8_000],
  [500, 8_000, 500],
] as const)(
  "passes the total session drain setting %s during shutdown (legacy %s)",
  async (totalMs, legacyMs, expected) => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({
        "gateway.active-sessions-shutdown-drain.total": totalMs,
        "gateway.active-sessions-shutdown-drain": legacyMs,
      }),
    );
    try {
      const drain = vi.fn(async () => ({ timedOut: false, emittedSessionIds: [] }));
      await closeGateway(createGatewayCloseTestDeps({ drainActiveSessionsForShutdown: drain }));
      expect(drain).toHaveBeenCalledWith({ reason: "shutdown", totalTimeoutMs: expected });
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

async function observeMediaDrain(entered: Deferred) {
  const media = await import("./server-media-cleanup-lifecycle.js");
  const wait = media.waitForMediaCleanupDrainsToSettle;
  vi.spyOn(media, "waitForMediaCleanupDrainsToSettle").mockImplementation(() => {
    entered.resolve();
    return wait();
  });
  return wait;
}

beforeEach(() => {
  sharedStateLifecycle.set("open", true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetPluginRuntimeStateForTest();
});

it("stops inputs claimed during marker persistence without stopping another Gateway", async () => {
  const resolveGatewayContext = () => undefined;
  const reserve = (sessionKey: string) =>
    reserveSessionControllerSource(sessionKey, { policy: { mode: "followup" } });
  const inputs = withPluginRuntimeGatewayContextResolver(resolveGatewayContext, () =>
    Array.from({ length: 49 }, (_, i) => reserve(`agent:main:starting-${i}`)),
  );
  const other = withPluginRuntimeGatewayContextResolver(
    () => undefined,
    () => reserve("agent:main:starting-0"),
  );
  const writing = createDeferredCore();
  const release = createDeferredCore();
  const params = createGatewayCloseTestDeps({
    resolveGatewayContext,
    persistRunningSessionsForRestart: () => writing.promise,
  });
  const preparing = prepareGatewayClose(params, { reason: "restart", restartExpectedMs: 1500 });
  const signals: AbortSignal[] = [];
  const turns = withPluginRuntimeGatewayContextResolver(resolveGatewayContext, () =>
    inputs.map((controllerInput, i) =>
      withSessionTurn(
        { sessionKey: `agent:main:starting-${i}`, sessionId: `starting-${i}`, controllerInput },
        async (_, signal) => {
          signals.push(signal);
          if (signals.length === inputs.length) {
            writing.resolve();
          }
          await release.promise;
        },
      ),
    ),
  );
  try {
    const preparation = await preparing;
    expect(signals).toHaveLength(inputs.length);
    expect(signals.every((signal) => isAgentRunRestartAbortReason(signal.reason))).toBe(true);
    expect(other.abortSignal.aborted).toBe(false);
    release.resolve();
    await expect(completeGatewayClose(params, preparation)).resolves.toMatchObject({
      warnings: [],
    });
  } finally {
    release.resolve();
    retireSessionControllerInput(other);
    await Promise.all(turns);
  }
});

it("persists restart markers through a slow writer before cancelling its turns", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const writer = createDeferredCore();
  const persist = vi.fn(async (signal: AbortSignal) => {
    await writer.promise;
    signal.throwIfAborted();
  });
  const cancelReceivedWork = vi.fn();
  const params = createGatewayCloseTestDeps({
    persistRunningSessionsForRestart: persist,
    cancelReceivedWork,
  });
  const closing = runWithProcessCleanupBudget(
    { deadline: performance.now() + 83_000, warn() {} },
    () => closeGateway(params, { reason: "restart", restartExpectedMs: 1500 }),
  );
  void closing.catch(() => {});
  try {
    await vi.advanceTimersByTimeAsync(11_500);
    expect(persist).toHaveBeenCalledOnce();
    expect(cancelReceivedWork).not.toHaveBeenCalled();
    writer.resolve();
    await expect(closing).resolves.toMatchObject({ warnings: [] });
    expect(cancelReceivedWork).toHaveBeenCalledOnce();
  } finally {
    writer.resolve();
    await closing.catch(() => {});
  }
});

it.each(
  ["session persistence", "subagent settlement"].flatMap((step) =>
    ["rejected", "slow", "timed out"].map((outcome) => ({ step, outcome })),
  ),
)("closes its listener and resources after $step $outcome", async ({ step, outcome }) => {
  const { listener, releaseListener, claim } = await reserveTestPortListener({
    offsets: [0],
    createListener: () => createServer(),
  });
  const committed = createDeferredCore();
  const settle = async (signal?: AbortSignal) => {
    if (outcome === "rejected") {
      throw new Error("store refused");
    }
    await committed.promise;
    signal?.throwIfAborted();
  };
  const marker = step === "session persistence";
  const params = createGatewayCloseTestDeps({
    httpServer: listener,
    channelIds: ["telegram"],
    persistRunningSessionsForRestart: marker ? settle : () => sleep(500),
    terminateRunningSubagentsForShutdown: marker ? undefined : settle,
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const markerTimeout = marker && outcome === "timed out";
  const closing = runWithProcessCleanupBudget(
    { deadline: performance.now() + (marker ? 85_000 : 3_000), warn() {} },
    () => closeGateway(params).catch((error: unknown) => error),
  );
  try {
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(
      markerTimeout ? 74_500 : outcome === "timed out" ? 2_500 : 1_500,
    );
    committed.resolve();
    const expected =
      outcome === "rejected"
        ? "store refused"
        : `Shutdown ${step} did not settle within ${marker ? 75_000 : 2_500}ms`;
    expect(await closing).toMatchObject(
      outcome === "slow" ? { warnings: [] } : new Error(expected),
    );
    expect(listener.listening).toBe(false);
    expect(params.stopChannel).toHaveBeenCalledWith("telegram");
    expect(sharedStateLifecycle.size).toBe(0);
  } finally {
    committed.resolve();
    vi.useRealTimers();
    if (listener.listening) {
      await releaseListener();
    }
    await claim.release();
  }
});

it("finalizes capture after media drains even when stopping media cleanup fails", async () => {
  const mediaCleanup = await import("./server-media-cleanup-lifecycle.js");
  const releaseMedia = createDeferredCore();
  const drainEntered = createDeferredCore();
  mediaCleanup.registerMediaCleanupDrain(releaseMedia.promise);
  await observeMediaDrain(drainEntered);
  const captureEnteredGate = createEnteredGate();
  const finalizeCapture = vi.fn(captureEnteredGate.wait);
  const unregisterCapture = registerActiveDebugProxyCapture(finalizeCapture);
  const registry = createEmptyPluginRegistry();
  setActivePluginRegistry(registry);
  const owner = createPluginRegistryOwner(registry);
  const params = createGatewayCloseTestDeps({
    closePluginRegistry: owner.close,
    pluginMetadata: retainGatewayPluginMetadata(createTestGatewayScheduler()),
    stopMediaCleanup: async () => {
      throw new Error("media cleanup stop failed");
    },
  });
  let closed = false;
  const closing = closeGateway(params).then((result) => {
    closed = true;
    return result;
  });
  try {
    await Promise.race([drainEntered.promise, captureEnteredGate.entered, closing]);
    expect(finalizeCapture).not.toHaveBeenCalled();
    expect(closed).toBe(false);
    expect(sharedStateLifecycle.has("open")).toBe(true);
    releaseMedia.resolve();
    await Promise.race([captureEnteredGate.entered, closing]);
    expect(finalizeCapture).toHaveBeenCalledOnce();
    expect(closed).toBe(false);
    captureEnteredGate.release();
    await expect(closing).resolves.toMatchObject({ warnings: ["media-cleanup"] });
    expect(sharedStateLifecycle.size).toBe(0);
  } finally {
    releaseMedia.resolve();
    captureEnteredGate.release();
    await closing.catch(() => {});
    unregisterCapture();
  }
});

it("owns plugin cleanup and its descendants after the requesting connection drains", async () => {
  const connectionWork = new GatewayConnectionWork();
  const requestContext = connectionWork.run(() => AsyncLocalStorage.snapshot());
  await connectionWork.drain();
  const entered = createDeferredCore();
  const release = createDeferredCore();
  const completed = vi.fn();
  const { registry, record, instance } = createOwnedInstance("drain-cleanup");
  const cleanup = vi.fn(async () => {
    await trackAsyncWork(async () => {});
    void trackAsyncWork(async () => {
      entered.resolve();
      await release.promise;
      expect(sharedStateLifecycle.has("open")).toBe(true);
      completed();
    });
  });
  registry.runtimeLifecycles.push({
    pluginId: record.id,
    pluginName: record.name,
    source: "drain-cleanup-fixture",
    lifecycle: { id: "async-cleanup", cleanup },
  });
  const metadata = retainGatewayPluginMetadata(createTestGatewayScheduler());
  getPluginLoaderCacheState().set("drain-cleanup", registry);
  const servingRegistry = createEmptyPluginRegistry();
  setActivePluginRegistry(servingRegistry);
  const owner = createPluginRegistryOwner(servingRegistry);
  const params = createGatewayCloseTestDeps({
    closePluginRegistry: owner.close,
    pluginMetadata: metadata,
  });
  const closing = requestContext(() =>
    closeGateway(params, { restartExpectedMs: 0, drainTimeoutMs: 0 }),
  );
  try {
    await Promise.race([entered.promise, closing]);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(sharedStateLifecycle.has("open")).toBe(true);
    release.resolve();
    await expect(closing).resolves.toMatchObject({ warnings: [] });
    expect(instance.lifecycle.signal.aborted).toBe(true);
    expect(completed).toHaveBeenCalledOnce();
    expect(sharedStateLifecycle.size).toBe(0);
  } finally {
    release.resolve();
    await closing.catch(() => {});
  }
});
