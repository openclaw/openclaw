import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/config.js";
import {
  attachRuntimeConfigWriteApplication,
  createRuntimeConfigWriteApplication,
} from "../config/runtime-write-application.js";
import { PluginHostCleanupTimeoutError } from "../plugins/host-hook-cleanup-timeout.js";
import { getPluginRuntimeGeneration, PluginRuntimeApplicationError } from "../plugins/lifecycle.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import { createTestPluginRegistry } from "../plugins/registry-runtime.test-helpers.js";
import {
  createPluginRegistryOwner,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import { buildGatewayReloadPlan } from "./config-reload-plan.js";
import { createConfigPluginDrainTracker } from "./config-reload-plugin-drain.js";
import {
  closeTestConfigReloaders,
  createReloaderHarness,
  flushReload,
  flushWatcherChange,
  makeSnapshot,
  makeWrite,
  makeZeroDebounceHookWrite,
  prepareConfigReloadTest,
} from "./config-reload.test-support.js";
import {
  PluginAdmittedWorkTimeoutError,
  PluginReloadDeferredError,
} from "./server-plugin-reload-cleanup.js";

vi.mock("../config/io.audit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/io.audit.js")>()),
  appendConfigAuditRecord: vi.fn(),
}));
vi.mock("../config/config-journal-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config-journal-snapshot.js")>()),
  readLatestConfigSnapshotAuditRecordAsync: vi.fn(async () => null),
  upsertConfigSnapshotAuditRecordAsync: vi.fn(),
}));

beforeEach((context) => {
  prepareConfigReloadTest(context);
  vi.useFakeTimers();
});
afterEach(async () => {
  await closeTestConfigReloaders();
  resetPluginRuntimeStateForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("plugin drain recovery", () => {
  it("rechecks owner-held cleanup failure instead of waiting forever after a deferred receipt", async () => {
    const cleanup = createDeferredCore();
    const onWorkSettled = vi.fn();
    const tracker = createConfigPluginDrainTracker({
      signal: new AbortController().signal,
      onWorkSettled,
    });
    tracker.recordDeferred(
      buildGatewayReloadPlan(["plugins.entries.notes"]),
      new PluginReloadDeferredError("cleanup pending", [], cleanup.promise),
    );
    tracker.observeAfterReceipt();
    cleanup.reject(new Error("owner cleanup failed"));
    await vi.waitFor(() => expect(onWorkSettled).toHaveBeenCalledOnce());
    tracker.clear();
  });

  it.each(["settle", "supersede", "stop"] as const)(
    "returns saved/deferred before waiting and retries with fresh admission: %s",
    async (outcome) => {
      const initialConfig: OpenClawConfig = {
        plugins: { entries: { notes: { enabled: true, config: { value: "old" } } } },
      };
      let config: OpenClawConfig = {
        plugins: { entries: { notes: { enabled: true, config: { value: "saved" } } } },
      };
      const builder = createTestPluginRegistry();
      const record = createPluginRecord({ id: "notes", source: "/synthetic/notes.ts" });
      builder.registry.plugins.push(record);
      builder.createApi(record, { config: {} });
      setActivePluginRegistry(builder.registry);
      const owner = createPluginRegistryOwner(builder.registry);
      const instance = getPluginInstance(record);
      assert(instance);
      const releaseWork = instance.retainWork();
      const cleanup = createDeferredCore();
      let cleanupPending = true;
      let writerActive = true;
      const writerScope = vi.fn(() => {
        expect(writerActive).toBe(true);
      });
      const application = createRuntimeConfigWriteApplication(async (run) => {
        writerScope();
        return run();
      });
      const harness = createReloaderHarness(async () => makeSnapshot({ config, hash: "saved" }), {
        initialConfig,
        onHotReload: async () => {
          if (instance.retainedWorkCount || cleanupPending) {
            throw new PluginReloadDeferredError(
              "Notes is busy; the previous plugin configuration remains active.",
              [instance],
              cleanup.promise,
            );
          }
          return "applied";
        },
      });
      try {
        await harness.reloader.ready;
        application.recordConfigChange(initialConfig, config);
        harness.emitWrite(
          attachRuntimeConfigWriteApplication(makeWrite(config, "saved"), application),
        );
        await flushReload(harness.reloader);
        await expect(application.result).resolves.toMatchObject({
          status: "deferred",
          reason: expect.stringContaining("previous plugin configuration remains active"),
          appliesWhen: expect.stringContaining("cleanup"),
        });
        expect(harness.onConfigApplied).not.toHaveBeenCalled();
        expect(harness.onConfigAccepted.mock.lastCall?.[3]).toMatchObject({
          runtimeApplied: false,
        });
        const scopesAtReceipt = writerScope.mock.calls.length;
        writerActive = false;
        if (outcome === "stop") {
          await harness.reloader.stop();
        } else if (outcome === "supersede") {
          config = {
            plugins: { entries: { notes: { enabled: true, config: { value: "newest" } } } },
          };
          await flushWatcherChange(harness);
        }
        releaseWork();
        await flushReload(harness.reloader);
        expect(harness.onConfigApplied).not.toHaveBeenCalled();
        cleanupPending = false;
        cleanup.resolve();
        await flushReload(harness.reloader);
        expect(writerScope).toHaveBeenCalledTimes(scopesAtReceipt);
        if (outcome === "stop") {
          expect(harness.onConfigApplied).not.toHaveBeenCalled();
        } else {
          expect(harness.onConfigApplied.mock.lastCall?.[1]).toEqual(config);
        }
        await expect(application.result).resolves.toMatchObject({ status: "deferred" });
      } finally {
        cleanupPending = false;
        cleanup.resolve();
        releaseWork();
        await harness.reloader.stop();
        await owner.close();
      }
    },
  );

  it("hot-applies model settings without replacing the Codex generation", async () => {
    const initialConfig: OpenClawConfig = {
      plugins: { entries: { codex: { enabled: true } } },
    };
    let config = initialConfig;
    const harness = createReloaderHarness(async () => makeSnapshot({ config }), {
      initialConfig,
    });
    await harness.reloader.ready;

    for (const update of [
      { agents: { defaults: { models: { "openai/gpt-5.6-sol": { alias: "primary" } } } } },
      { agents: { entries: { worker: { model: { primary: "openai/gpt-5.6-sol" } } } } },
      {
        models: {
          providers: { openai: { baseUrl: "https://api.openai.com/v1", models: [] } },
        },
      },
    ] satisfies OpenClawConfig[]) {
      config = { ...initialConfig, ...update };
      await flushWatcherChange(harness);
      expect(harness.onHotReload.mock.lastCall?.[0].reloadPlugins).toBe(false);
      expect(harness.onConfigApplied.mock.lastCall?.[1]).toEqual(config);
    }
    expect(harness.onHotReload).toHaveBeenCalledTimes(3);
    expect(harness.onRestart).not.toHaveBeenCalled();
  });

  it("replays a deferred plugin replacement with later edits once its admitted work settles", async () => {
    const codex = (sandbox: string) => ({ enabled: true, config: { sandbox } });
    const initialConfig: OpenClawConfig = {
      plugins: { entries: { codex: codex("read-only") } },
      agents: { entries: { main: {} } },
    };
    let config: OpenClawConfig = {
      ...initialConfig,
      plugins: { entries: { codex: codex("workspace-write") } },
    };
    let configHash = "initial";
    const application = createRuntimeConfigWriteApplication();
    const builder = createTestPluginRegistry();
    const record = createPluginRecord({ id: "codex", source: "/synthetic/codex.ts" });
    builder.registry.plugins.push(record);
    builder.createApi(record, { config: {} });
    setActivePluginRegistry(builder.registry);
    const registryOwner = createPluginRegistryOwner(builder.registry);
    const instance = getPluginInstance(record);
    assert(instance);
    const releaseWork = instance.retainWork();
    const cleanup = createDeferredCore();
    let cleanupCall: Promise<void> | undefined;
    const harness = createReloaderHarness(async () => makeSnapshot({ config, hash: configHash }), {
      initialConfig,
      // Stands in for the reload owner's 60s pre-stop drain expiring on the held work.
      onHotReload: async (plan) => {
        if (plan.reloadPlugins && instance.retainedWorkCount > 0) {
          throw new PluginRuntimeApplicationError(
            "admitted work did not settle",
            {
              operationId: "failed-automatic-drain",
              generation: getPluginRuntimeGeneration(),
              pluginIds: ["codex"],
              phase: "drain",
              committed: false,
            },
            {
              cause: new PluginAdmittedWorkTimeoutError(
                new Set(["codex"]),
                [instance],
                new PluginHostCleanupTimeoutError("plugin codex admitted work"),
                60_000,
              ),
            },
          );
        }
        return plan.reloadPlugins
          ? {
              status: "applied",
              runtime: {
                operationId: "codex-replacement",
                generation: getPluginRuntimeGeneration(),
                pluginIds: ["codex"],
              },
            }
          : "applied";
      },
    });
    try {
      await harness.reloader.ready;
      configHash = "plugin-change";
      application.recordConfigChange(initialConfig, config);
      harness.emitWrite(
        attachRuntimeConfigWriteApplication(makeWrite(config, configHash), application),
      );
      await flushReload(harness.reloader);
      await expect(application.result).resolves.toBe("failed");
      config = { ...config, agents: { entries: { main: { skills: [] } } } };
      await flushWatcherChange(harness);
      expect(harness.onHotReload).toHaveBeenCalledOnce();
      expect(harness.onConfigApplied).not.toHaveBeenCalled();
      expect(harness.log.info).toHaveBeenCalledWith(
        expect.stringContaining("config reload deferred"),
      );
      expect(harness.log.info).not.toHaveBeenCalledWith(expect.stringContaining("--wait"));

      // The pre-stop drain also joins cleanup calls, so the retry waits for them too.
      cleanupCall = instance.runCleanup(() => cleanup.promise);
      releaseWork();
      await flushReload(harness.reloader);
      expect(harness.onHotReload).toHaveBeenCalledOnce();

      cleanup.resolve();
      await cleanupCall;
      await flushReload(harness.reloader);
      expect(harness.onHotReload).toHaveBeenCalledTimes(2);
      expect(harness.onHotReload.mock.lastCall?.[0].reloadPlugins).toBe(true);
      expect(harness.onConfigApplied.mock.lastCall?.[1]).toEqual(config);
      expect(harness.log.error).toHaveBeenCalledOnce();
    } finally {
      await harness.reloader.stop();
      releaseWork();
      cleanup.resolve();
      await cleanupCall;
      await registryOwner.close();
    }
  });

  it.each(["explicit wait", "revert", "revert with model edit"] as const)(
    "retains a failed automatic plugin drain until recovery: %s",
    async (recovery) => {
      const initialConfig: OpenClawConfig = {
        plugins: { entries: { codex: { enabled: true, config: { sandbox: "read-only" } } } },
      };
      let config: OpenClawConfig = {
        plugins: {
          entries: { codex: { enabled: true, config: { sandbox: "workspace-write" } } },
        },
      };
      const failure = new PluginRuntimeApplicationError("admitted work did not settle", {
        operationId: "failed-automatic-drain",
        generation: getPluginRuntimeGeneration(),
        pluginIds: ["codex"],
        phase: "drain",
        committed: false,
      });
      const runtime = {
        operationId: "explicit-wait-recovery",
        generation: getPluginRuntimeGeneration(),
        pluginIds: ["codex"],
      };
      const harness = createReloaderHarness(async () => makeSnapshot({ config }), {
        initialConfig,
        onHotReload: async (plan) => {
          if (plan.reloadPlugins && !plan.pluginLifecycle?.waitForDrain) {
            throw failure;
          }
          return plan.reloadPlugins ? { status: "applied", runtime } : "applied";
        },
      });
      await harness.reloader.ready;
      await flushWatcherChange(harness);
      expect(harness.onHotReload).toHaveBeenCalledOnce();

      await flushWatcherChange(harness);
      config = {
        ...config,
        agents: { defaults: { models: { "openai/gpt-5.6-sol": { alias: "primary" } } } },
      };
      await flushWatcherChange(harness);
      expect(harness.onHotReload).toHaveBeenCalledOnce();
      expect(harness.log.error).toHaveBeenCalledOnce();
      expect(harness.onConfigApplied).not.toHaveBeenCalled();
      // Nothing watches a drain that failed without an admitted-work timeout.
      expect(harness.log.info).toHaveBeenCalledWith(expect.stringContaining("--wait"));

      if (recovery !== "explicit wait") {
        config = {
          ...initialConfig,
          ...(recovery === "revert with model edit" ? { agents: config.agents } : {}),
        };
        await flushWatcherChange(harness);
        expect(harness.onConfigAccepted.mock.lastCall?.[0]).toEqual(config);
        const attempts = harness.onHotReload.mock.calls.length;
        config = {
          ...config,
          plugins: { entries: { codex: { enabled: true, config: { sandbox: "new-settings" } } } },
        };
        await flushWatcherChange(harness);
        expect(harness.onHotReload).toHaveBeenCalledTimes(attempts + 1);
        expect(harness.log.error).toHaveBeenCalledTimes(2);
        await flushWatcherChange(harness);
        expect(harness.onHotReload).toHaveBeenCalledTimes(attempts + 1);
        return;
      }

      await expect(
        harness.reloader.applyPluginLifecycleChange({
          config,
          pluginIds: ["codex"],
          reason: "reload",
        }),
      ).rejects.toBe(failure);
      expect(harness.onHotReload).toHaveBeenCalledOnce();
      await expect(
        harness.reloader.applyPluginLifecycleChange({
          config,
          pluginIds: ["codex"],
          reason: "reload",
          waitForDrain: true,
        }),
      ).resolves.toBe(runtime);
      expect(harness.onHotReload).toHaveBeenCalledTimes(2);
      expect(harness.onConfigApplied.mock.lastCall?.[1]).toEqual(config);

      config = { ...config, agents: { defaults: { model: "openai/gpt-5.6-sol" } } };
      await flushWatcherChange(harness);
      expect(harness.onHotReload).toHaveBeenCalledTimes(3);
      expect(harness.onHotReload.mock.lastCall?.[0].reloadPlugins).toBe(false);
      expect(harness.onConfigApplied.mock.lastCall?.[1]).toEqual(config);
    },
  );

  it.each([true, false])(
    "applies a different plugin after partial then complete reversion (existing entries: %s)",
    async (existingEntries) => {
      const codex = {
        enabled: true,
        config: { sandbox: "read-only", appServer: { args: ["--original"] } },
      };
      const other = { enabled: true, config: { value: "original" } };
      const initialConfig: OpenClawConfig = existingEntries
        ? { plugins: { entries: { codex, other } } }
        : {};
      const pendingCodex = {
        ...codex,
        config: { sandbox: "workspace-write", appServer: { args: ["--replacement"] } },
      };
      let config: OpenClawConfig = {
        plugins: { entries: { codex: pendingCodex, ...(existingEntries ? { other } : {}) } },
      };
      const harness = createReloaderHarness(async () => makeSnapshot({ config }), {
        initialConfig,
      });
      await harness.reloader.ready;
      harness.onHotReload.mockRejectedValueOnce(
        new PluginRuntimeApplicationError("admitted work did not settle", {
          operationId: "failed-codex-drain",
          generation: getPluginRuntimeGeneration(),
          pluginIds: ["codex"],
          phase: "drain",
          committed: false,
        }),
      );
      await flushWatcherChange(harness);
      expect(harness.onHotReload).toHaveBeenCalledOnce();

      const nextOther = { ...other, config: { value: "replacement" } };
      config = {
        plugins: {
          entries: {
            codex: {
              ...pendingCodex,
              config: existingEntries
                ? { ...pendingCodex.config, sandbox: codex.config.sandbox }
                : { appServer: pendingCodex.config.appServer },
            },
            other: nextOther,
          },
        },
      };
      await flushWatcherChange(harness);
      expect(harness.onHotReload).toHaveBeenCalledOnce();
      expect(harness.onConfigApplied).not.toHaveBeenCalled();

      config = {
        plugins: { entries: { ...(existingEntries ? { codex } : {}), other: nextOther } },
      };
      await flushWatcherChange(harness);
      expect(harness.onHotReload).toHaveBeenCalledTimes(2);
      expect(harness.onHotReload.mock.lastCall?.[0].reloadPlugins).toBe(true);
      expect(harness.onConfigApplied.mock.lastCall?.[1]).toEqual(config);
      expect(harness.log.error).toHaveBeenCalledOnce();
    },
  );
});

describe("plugin observations", () => {
  const runtime = { operationId: "manual", generation: 1, pluginIds: ["notes"] };
  const failure = () =>
    new PluginRuntimeApplicationError("candidate activation failed", {
      ...runtime,
      phase: "activate",
      committed: false,
    });

  it.each(["none", "file-before", "file-during", "write-during"] as const)(
    "retains only real config work after a failed manual reload: %s",
    async (event) => {
      const config: OpenClawConfig = {};
      const write = makeZeroDebounceHookWrite("next");
      let snapshot = makeSnapshot({ config, hash: "initial" });
      const entered = createDeferred();
      const release = createDeferred();
      const error = failure();
      let reject = false;
      const harness = createReloaderHarness(async () => snapshot, {
        initialConfig: config,
        onHotReload: async (plan) => {
          if (plan.pluginLifecycle && reject) {
            entered.resolve();
            await release.promise;
            throw error;
          }
          return plan.pluginLifecycle ? { status: "applied", runtime } : "applied";
        },
      });
      await harness.reloader.ready;
      const reload = (sourceConfig = config) =>
        withPluginLifecycleLease({}, () =>
          harness.reloader.applyPluginLifecycleChange({
            config: sourceConfig,
            pluginIds: ["notes"],
            reason: "reload",
          }),
        );
      await expect(reload()).resolves.toEqual(runtime);
      harness.onConfigAccepted.mockClear();
      if (event === "file-before") {
        snapshot = write.snapshot;
        harness.watcher.emit("change");
      }
      reject = true;
      const result = reload(snapshot.sourceConfig).catch((caught: unknown) => caught);
      try {
        await entered.promise;
        if (event === "file-during" || event === "write-during") {
          snapshot = write.snapshot;
          if (event === "write-during") {
            harness.emitWrite(write);
          } else {
            harness.watcher.emit("change");
          }
          await vi.advanceTimersByTimeAsync(0);
        }
        release.resolve();
        expect(await result).toBe(error);
        await flushReload(harness.reloader);
        expect(harness.onConfigAccepted).toHaveBeenCalledTimes(event === "none" ? 0 : 1);
        if (event !== "none") {
          expect(harness.onConfigAccepted.mock.calls[0]?.[2]).toEqual(write.sourceConfig);
        }
        // A later genuine observation remains admissible after either outcome.
        harness.onConfigAccepted.mockClear();
        harness.watcher.emit("change");
        await flushReload(harness.reloader);
        expect(harness.onConfigAccepted).toHaveBeenCalledOnce();
      } finally {
        release.resolve();
        await result;
      }
    },
  );

  it.each(["resolve", "reject"] as const)(
    "discards a late initial source read after manual failure: %s",
    async (outcome) => {
      const initialRead = createDeferred<ConfigFileSnapshot>();
      const config: OpenClawConfig = {};
      const snapshot = makeSnapshot({ config, hash: "same" });
      const readSnapshot = vi
        .fn<() => Promise<ConfigFileSnapshot>>()
        .mockImplementationOnce(() => initialRead.promise)
        .mockResolvedValue(snapshot);
      const error = failure();
      const harness = createReloaderHarness(readSnapshot, {
        initialConfig: config,
        onHotReload: async () => {
          throw error;
        },
      });
      await harness.reloader.ready;
      harness.watcher.emit("ready");
      await expect(
        withPluginLifecycleLease({}, () =>
          harness.reloader.applyPluginLifecycleChange({
            config,
            pluginIds: ["notes"],
            reason: "reload",
          }),
        ),
      ).rejects.toBe(error);
      if (outcome === "reject") {
        initialRead.reject(new Error("old read failed"));
      } else {
        initialRead.resolve(makeSnapshot({ exists: false, valid: false }));
      }
      await flushReload(harness.reloader);
      expect(readSnapshot).toHaveBeenCalledTimes(2);
      expect(harness.onConfigAccepted).not.toHaveBeenCalled();
    },
  );

  it("applies transcript changes through the plugin reload transaction without a plugin policy", async () => {
    const registry = createTestRegistry([]);
    setActivePluginRegistry(registry);
    const config: OpenClawConfig = {
      transcripts: { autoStart: [{ providerId: "capture", channelId: "old-room" }] },
    };
    const nextConfig: OpenClawConfig = {
      transcripts: { autoStart: [{ providerId: "capture", channelId: "new-room" }] },
    };
    const drainSignal = new AbortController().signal;
    const appliedRuntime = {
      operationId: "transcript-reload",
      generation: 2,
      pluginIds: ["notes"],
    };
    const harness = createReloaderHarness(
      async () => makeSnapshot({ config: nextConfig, sourceConfig: nextConfig, hash: "next" }),
      {
        initialConfig: config,
        initialCompareConfig: config,
        onHotReload: async (plan, next, ownership) => {
          ownership.markRuntimeCommitted(next, plan);
          return { status: "applied", runtime: appliedRuntime };
        },
      },
    );
    await harness.reloader.ready;
    try {
      const applied = harness.reloader.applyPluginLifecycleChange({
        config: nextConfig,
        pluginIds: ["notes"],
        reason: "reload",
        waitForDrain: true,
        drainSignal,
      });
      await expect(applied).resolves.toEqual(appliedRuntime);
      expect(harness.onHotReload).toHaveBeenCalledOnce();
      expect(harness.onHotReload.mock.calls[0]?.[0]).toMatchObject({
        pluginLifecycle: { waitForDrain: true, drainSignal },
        reloadPlugins: true,
        restartGateway: false,
        changedPaths: ["transcripts.autoStart"],
      });
      expect(harness.onHotReload.mock.calls[0]?.[1]).toEqual(nextConfig);
      expect(harness.onRestart).not.toHaveBeenCalled();
    } finally {
      await harness.reloader.stop();
    }
  });
});
