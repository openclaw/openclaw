import os from "node:os";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as resourceProfile from "../infra/gateway-resource-profile.js";
import * as hostIo from "../infra/host-io-pressure.js";
import * as hostMemory from "../infra/host-memory.js";
import {
  resetGatewayWorkAdmission,
  markGatewayRestartDraining,
  tryBeginGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  executeRequest: vi.fn(),
  prewarmLocalWorkspaceTemplates: vi.fn<
    typeof import("./worker-environments/local-workspace-prewarm.js").prewarmLocalWorkspaceTemplates
  >(async () => {}),
  prewarmGatewaySessionHistory: vi.fn(async () => {}),
  prewarmContextWindowCacheAfterReady: vi.fn(async () => {}),
  getMemoryCapabilityRegistration: vi.fn<() => { pluginId: string } | undefined>(),
  prewarmMemorySearchWorker: vi.fn(async () => {
    mocks.events.push("memory-search");
  }),
  loadBundledPluginPublicArtifactModuleSync: vi.fn(() => ({
    prewarmMemorySearchWorker: mocks.prewarmMemorySearchWorker,
  })),
  listManagedPlugins: vi.fn(async () => {
    mocks.events.push("plugins");
    return { plugins: [] };
  }),
  prewarmConfigDrivenReplyRuntime: vi.fn(async () => {}),
  loadGetReplyFromConfigRuntime: vi.fn(async () => ({
    prewarmConfigDrivenReplyRuntime: mocks.prewarmConfigDrivenReplyRuntime,
  })),
  replyLoaderImport: undefined as
    | { started: { resolve: () => void }; release: { promise: Promise<void> } }
    | undefined,
  replyLoaderModule: async () => {
    mocks.replyLoaderImport?.started.resolve();
    await mocks.replyLoaderImport?.release.promise;
    return { loadGetReplyFromConfigRuntime: mocks.loadGetReplyFromConfigRuntime };
  },
  prewarmCodingToolAssembly: vi.fn(async () => {}),
  runGitReadOperation: vi.fn(async () => undefined),
}));

// mock-isolation: Exercise scheduling and cancellation without allocating repository containers.
vi.mock("./worker-environments/local-workspace-prewarm.js", () => ({
  prewarmLocalWorkspaceTemplates: mocks.prewarmLocalWorkspaceTemplates,
}));

vi.mock("./server-history-prewarm.js", () => ({
  prewarmGatewaySessionHistory: mocks.prewarmGatewaySessionHistory,
}));

vi.mock("../plugins/management-service.js", () => ({
  listManagedPlugins: mocks.listManagedPlugins,
}));

vi.mock("./server-chat.js", () => {
  mocks.events.push("agent-events");
  return { createAgentEventHandler: mocks.executeRequest };
});
vi.mock("./server-session-key.js", () => ({ resolveSessionForRun: mocks.executeRequest }));
vi.mock("./server-methods/core-handlers.js", async () => {
  const { createLazyCoreHandlers } = await import("./server-methods/lazy-core-handlers.js");
  return {
    coreGatewayHandlers: createLazyCoreHandlers({
      methods: ["chat.history", "chat.send", "sessions.list"],
      loadHandlers: async () => {
        mocks.events.push("handlers");
        return {
          "chat.history": mocks.executeRequest,
          "chat.send": mocks.executeRequest,
          "sessions.list": mocks.executeRequest,
        };
      },
    }),
  };
});
// mock-isolation: Hold and count reply pipeline loads without loading the agent runtimes.
vi.mock("../auto-reply/reply/dispatch-from-config.runtime-loaders.js", () =>
  mocks.replyLoaderModule(),
);
// mock-isolation: Count tool assembly warmups without compiling the tool graph.
vi.mock("../agents/agent-tools.preparation.js", () => ({
  prewarmCodingToolAssembly: mocks.prewarmCodingToolAssembly,
}));
// mock-isolation: Detect workspace Git reads without starting a worker or running Git.
vi.mock("../infra/git-read-cache.js", () => ({
  runGitReadOperation: mocks.runGitReadOperation,
}));
vi.mock("../agents/context.js", () => ({
  prewarmContextWindowCacheAfterReady: mocks.prewarmContextWindowCacheAfterReady,
}));

vi.mock("../plugins/memory-state.js", () => ({
  getMemoryCapabilityRegistration: mocks.getMemoryCapabilityRegistration,
}));

vi.mock("../plugins/public-surface-loader.js", () => ({
  loadBundledPluginPublicArtifactModuleSync: mocks.loadBundledPluginPublicArtifactModuleSync,
}));

const { scheduleGatewayHandlerPrewarm, scheduleGatewayPrewarm } =
  await import("./server-startup-handler-prewarm.js");

type PrewarmOptions = Parameters<typeof scheduleGatewayHandlerPrewarm>[0];
const sidecars: Array<ReturnType<typeof scheduleGatewayHandlerPrewarm>> = [];
function prewarmOptions(options: Partial<PrewarmOptions> = {}): PrewarmOptions {
  return {
    scheduler: createTestGatewayScheduler("fake-timers"),
    getConfig: () => ({}),
    log: { warn: vi.fn() },
    ...options,
  };
}
function schedule(options: Partial<PrewarmOptions> = {}) {
  const sidecar = scheduleGatewayHandlerPrewarm(prewarmOptions(options));
  sidecars.push(sidecar);
  return sidecar;
}

async function drainPrewarm() {
  do {
    await vi.runAllTimersAsync();
    await vi.dynamicImportSettled();
  } while (vi.getTimerCount() > 0);
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.events.length = 0;
  vi.clearAllMocks();
  mocks.getMemoryCapabilityRegistration.mockReset();
  vi.spyOn(process, "constrainedMemory").mockReturnValue(0);
  vi.spyOn(process, "availableMemory").mockReturnValue(0);
  vi.spyOn(os, "freemem").mockReturnValue(1024 ** 3);
  vi.spyOn(os, "totalmem").mockReturnValue(1024 ** 3);
});

afterEach(async () => {
  await Promise.all(sidecars.splice(0).map((sidecar) => Promise.resolve(sidecar.stop())));
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetGatewayWorkAdmission();
});

it("prewarms handlers and Memory Core without executing requests", async () => {
  mocks.getMemoryCapabilityRegistration.mockReturnValue({ pluginId: "memory-core" });
  const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };

  schedule({ getConfig: () => cfg });
  await drainPrewarm();

  expect(mocks.events).toContain("handlers");
  expect(mocks.executeRequest).not.toHaveBeenCalled();
  expect(mocks.prewarmGatewaySessionHistory).toHaveBeenCalledExactlyOnceWith(cfg, {
    isCancelled: expect.any(Function),
  });
  expect(mocks.loadBundledPluginPublicArtifactModuleSync).toHaveBeenCalledOnce();
  expect(mocks.prewarmMemorySearchWorker).toHaveBeenCalledExactlyOnceWith(cfg);
});

it("prepares the reply pipeline and coding tools without reading an agent workspace", async () => {
  const cfg: OpenClawConfig = {
    agents: {
      entries: {
        ops: { workspace: "/srv/agents/ops" },
        research: { workspace: "/srv/agents/research" },
      },
    },
  };

  schedule({ getConfig: () => cfg });
  await drainPrewarm();

  expect(mocks.loadGetReplyFromConfigRuntime).toHaveBeenCalledOnce();
  expect(mocks.prewarmConfigDrivenReplyRuntime).toHaveBeenCalledOnce();
  expect(mocks.prewarmCodingToolAssembly).toHaveBeenCalledOnce();
  expect(mocks.runGitReadOperation).not.toHaveBeenCalled();
  expect(mocks.executeRequest).not.toHaveBeenCalled();
});

it("does not load the reply resolver when stopped during the reply loader import", async () => {
  const started = createDeferred();
  const release = createDeferred();
  mocks.replyLoaderImport = { started, release };
  // mock-isolation: Reevaluate the held reply loader module for this import.
  vi.doMock("../auto-reply/reply/dispatch-from-config.runtime-loaders.js", () =>
    mocks.replyLoaderModule(),
  );
  try {
    const sidecar = schedule();
    let importStarted = false;
    void started.promise.then(() => {
      importStarted = true;
    });
    await vi.waitFor(
      async () => {
        await vi.advanceTimersToNextTimerAsync();
        expect(importStarted).toBe(true);
      },
      { timeout: 10_000 },
    );

    const stopping = sidecar.stop();
    release.resolve();
    await stopping;
    await drainPrewarm();
  } finally {
    mocks.replyLoaderImport = undefined;
    release.resolve();
  }

  expect(mocks.loadGetReplyFromConfigRuntime).not.toHaveBeenCalled();
  expect(mocks.prewarmConfigDrivenReplyRuntime).not.toHaveBeenCalled();
});

it("leaves browser handlers cold when Control UI is explicitly disabled", async () => {
  const cfg: OpenClawConfig = { gateway: { controlUi: { enabled: false } } };
  schedule({ getConfig: () => cfg });
  await drainPrewarm();

  expect(mocks.events).not.toContain("handlers");
  expect(mocks.prewarmGatewaySessionHistory).not.toHaveBeenCalled();
  expect(mocks.listManagedPlugins).not.toHaveBeenCalled();
  expect(mocks.prewarmConfigDrivenReplyRuntime).toHaveBeenCalledOnce();
  expect(mocks.prewarmCodingToolAssembly).toHaveBeenCalledOnce();
  expect(mocks.prewarmContextWindowCacheAfterReady).toHaveBeenCalledExactlyOnceWith({
    config: cfg,
    isCancelled: expect.any(Function),
  });
  expect(mocks.executeRequest).not.toHaveBeenCalled();
});

it.each([
  ["handlers", false],
  ["handlers", true],
  ["dependencies", false],
  ["dependencies", true],
] as const)(
  "waits for readiness and respects shutdown (%s, stopped: %s)",
  async (kind, stopped) => {
    const ready = createDeferred();
    const warn = vi.fn();
    const observed =
      kind === "handlers"
        ? mocks.prewarmGatewaySessionHistory
        : mocks.prewarmLocalWorkspaceTemplates;
    const options = { waitForPostReadyWork: () => ready.promise, log: { warn } };
    const sidecar =
      kind === "handlers" ? schedule(options) : scheduleDependencyPreparation(options);
    await vi.advanceTimersByTimeAsync(0);
    expect(observed).not.toHaveBeenCalled();
    if (stopped) {
      await sidecar.stop();
    }
    ready.resolve();
    if (kind === "handlers") {
      await drainPrewarm();
    } else {
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.dynamicImportSettled();
    }
    expect(observed).toHaveBeenCalledTimes(stopped ? 0 : 1);
    await sidecar.stop();
    expect(warn).not.toHaveBeenCalled();
  },
);

it("stops before scheduling another event-loop turn", async () => {
  const firstDone = createDeferred();
  mocks.prewarmGatewaySessionHistory.mockImplementationOnce(() => firstDone.promise);
  const sidecar = schedule();

  await vi.advanceTimersToNextTimerAsync();
  await vi.dynamicImportSettled();
  expect(mocks.prewarmGatewaySessionHistory).toHaveBeenCalledOnce();
  const stopping = sidecar.stop();
  firstDone.resolve();
  await stopping;
  await drainPrewarm();

  expect(mocks.events).not.toContain("handlers");
});
it("skips optional discovery if foreground work arrives after admission", async () => {
  mocks.getMemoryCapabilityRegistration.mockReturnValue({ pluginId: "memory-core" });
  schedule({
    startupTrace: {
      measure: async (_name, load) => {
        const request = expectDefined(
          tryBeginGatewayIndependentRootWorkAdmission("test-request"),
          "foreground admission",
        );
        try {
          return await load();
        } finally {
          request.release();
        }
      },
    },
  });
  await drainPrewarm();
  expect(mocks.prewarmMemorySearchWorker).not.toHaveBeenCalled();
  expect(mocks.prewarmConfigDrivenReplyRuntime).not.toHaveBeenCalled();
  expect(mocks.prewarmCodingToolAssembly).not.toHaveBeenCalled();
  expect(mocks.prewarmGatewaySessionHistory).toHaveBeenCalledOnce();
});

function scheduleDependencyPreparation(options: Partial<PrewarmOptions> = {}) {
  const handles = scheduleGatewayPrewarm(prewarmOptions(options));
  const sidecar = {
    stop: async () => {
      await Promise.all(handles.map((handle) => Promise.resolve(handle.stop())));
    },
  };
  sidecars.push(sidecar);
  return sidecar;
}

it("leaves optional services cold in lean mode while preserving template preparation", async () => {
  vi.spyOn(resourceProfile, "getResourceProfile").mockReturnValue("lean");
  mocks.getMemoryCapabilityRegistration.mockReturnValue({ pluginId: "memory-core" });

  const handles = scheduleGatewayPrewarm(prewarmOptions());
  sidecars.push(...handles);
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.dynamicImportSettled();

  expect(handles).toHaveLength(1);
  expect(mocks.events).toEqual([]);
  expect(mocks.prewarmGatewaySessionHistory).not.toHaveBeenCalled();
  expect(mocks.prewarmMemorySearchWorker).not.toHaveBeenCalled();
  expect(mocks.prewarmContextWindowCacheAfterReady).not.toHaveBeenCalled();
  expect(mocks.listManagedPlugins).not.toHaveBeenCalled();
  expect(mocks.prewarmLocalWorkspaceTemplates).toHaveBeenCalledOnce();
});

it("retries dependency preparation after startup pressure and a failed idle pass", async () => {
  const lowMemory = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(true);
  mocks.prewarmLocalWorkspaceTemplates.mockRejectedValueOnce(new Error("fixture failure"));
  const options = prewarmOptions();
  sidecars.push(...scheduleGatewayPrewarm(options));
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.prewarmLocalWorkspaceTemplates).not.toHaveBeenCalled();

  lowMemory.mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.dynamicImportSettled();
  expect(options.log.warn).toHaveBeenCalledWith(expect.stringContaining("fixture failure"));

  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.prewarmLocalWorkspaceTemplates).toHaveBeenCalledTimes(2);
  expect(mocks.prewarmGatewaySessionHistory).not.toHaveBeenCalled();
});

it("retries dependency preparation promptly after the idle pass hits I/O pressure", async () => {
  vi.spyOn(resourceProfile, "getResourceProfile").mockReturnValue("lean");
  const hasIoPressure = vi.fn(async () => true);
  vi.spyOn(hostIo, "createHostIoPressureProbe").mockReturnValue(hasIoPressure);
  const observed: boolean[] = [];
  mocks.prewarmLocalWorkspaceTemplates.mockImplementation(async ({ shouldDefer }) => {
    observed.push((await shouldDefer?.()) ?? false);
  });
  scheduleDependencyPreparation();
  await vi.advanceTimersByTimeAsync(0);
  await vi.dynamicImportSettled();
  expect(observed).toEqual([true]);

  hasIoPressure.mockResolvedValue(false);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(observed).toEqual([true, false]);

  await vi.advanceTimersByTimeAsync(2_000);
  expect(observed).toEqual([true, false]);
  await vi.advanceTimersByTimeAsync(58_000);
  expect(observed).toEqual([true, false, false]);
});

it.each(["close", "restart"] as const)(
  "cancels dependency preparation on %s and joins installer cleanup",
  async (kind) => {
    const started = createDeferred<AbortSignal>();
    const cleanup = createDeferred();
    mocks.prewarmLocalWorkspaceTemplates.mockImplementationOnce(async ({ signal }) => {
      started.resolve(signal);
      await cleanup.promise;
    });
    const handle = scheduleDependencyPreparation();
    let stopping: Promise<void> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(0);
      const signal = await started.promise;
      if (kind === "restart") {
        markGatewayRestartDraining();
      }
      let closed = false;
      stopping = Promise.resolve(handle.stop()).then(() => {
        closed = true;
      });
      expect(signal.aborted).toBe(true);
      await Promise.resolve();
      expect(closed).toBe(false);
      cleanup.resolve();
      await stopping;
      expect(closed).toBe(true);
    } finally {
      cleanup.resolve();
      await handle.stop();
      await stopping;
    }
  },
);

it("skips handler warmups when readiness arrives under pressure and retries templates after recovery", async () => {
  const lowMemory = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
  const ready = createDeferred();
  scheduleDependencyPreparation({ waitForPostReadyWork: () => ready.promise });
  await vi.advanceTimersByTimeAsync(0);
  lowMemory.mockReturnValue(true);
  ready.resolve();
  await vi.advanceTimersByTimeAsync(1);
  await vi.dynamicImportSettled();
  expect(mocks.prewarmGatewaySessionHistory).not.toHaveBeenCalled();
  expect(mocks.prewarmLocalWorkspaceTemplates).not.toHaveBeenCalled();

  lowMemory.mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.dynamicImportSettled();
  expect(mocks.prewarmLocalWorkspaceTemplates).toHaveBeenCalledOnce();
  expect(mocks.prewarmGatewaySessionHistory).not.toHaveBeenCalled();
});

it("skips delayed context preparation when memory falls after history was warmed", async () => {
  const lowMemory = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
  schedule();
  await vi.advanceTimersByTimeAsync(4_999);
  expect(mocks.prewarmGatewaySessionHistory).toHaveBeenCalledOnce();
  lowMemory.mockReturnValue(true);
  await drainPrewarm();
  expect(mocks.prewarmContextWindowCacheAfterReady).not.toHaveBeenCalled();
  expect(mocks.listManagedPlugins).not.toHaveBeenCalled();
});

it("leaves the reply pipeline and coding tools cold when memory falls after startup", async () => {
  const lowMemory = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
  mocks.prewarmGatewaySessionHistory.mockImplementationOnce(async () => {
    lowMemory.mockReturnValue(true);
  });
  schedule();
  await drainPrewarm();
  expect(mocks.prewarmGatewaySessionHistory).toHaveBeenCalledOnce();
  expect(mocks.prewarmConfigDrivenReplyRuntime).not.toHaveBeenCalled();
  expect(mocks.prewarmCodingToolAssembly).not.toHaveBeenCalled();
});

it("checks memory between dependency template preparations", async () => {
  const lowMemory = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
  vi.spyOn(hostIo, "createHostIoPressureProbe").mockReturnValue(async () => false);
  let deferred: boolean | undefined;
  mocks.prewarmLocalWorkspaceTemplates.mockImplementationOnce(async ({ shouldDefer }) => {
    lowMemory.mockReturnValue(true);
    deferred = await shouldDefer?.();
  });
  const handles = scheduleGatewayPrewarm(prewarmOptions());
  sidecars.push(...handles);
  await expectDefined(
    handles.find((handle) => handle.name === "handler-prewarm"),
    "handler warmup",
  ).stop();
  await vi.advanceTimersByTimeAsync(1);
  await vi.dynamicImportSettled();
  expect(deferred).toBe(true);
});
