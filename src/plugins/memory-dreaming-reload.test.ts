import "../test-utils/prepare-compiled-subprocesses.js";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../test/helpers/promise.js";
import * as fixtureConfig from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readScheduledHookJob } from "../cron/execution-context-registry.js";
import { createTestPluginServiceScheduler } from "../plugin-sdk/plugin-test-api.js";
import { createDeferredCore } from "../shared/deferred.js";
import { prepareDreamingCronRun } from "../test-utils/dreaming-hook.test-support.js";
import { createHookRunner } from "./hooks.js";
import {
  createLazyPluginRuntime,
  createPluginModuleLoader,
  runPluginRegisterSyncInRegistry,
} from "./loader-module-runtime.js";
import { tryNativeRequireModule } from "./native-module-require.js";
import { bindPluginInstanceModuleLoader } from "./plugin-instance-module-loader.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import type { PluginInstance } from "./plugin-instance.js";
import { createPluginRegistry } from "./registry.js";
import type { PluginRuntime } from "./runtime/types.js";
import { preparePluginLoaderAliases } from "./sdk-alias.js";
import { createPluginRecord } from "./status.test-helpers.js";
import type { OpenClawPluginDefinition } from "./types.js";

const repository = fileURLToPath(new URL("../..", import.meta.url));
const memorySource = path.join(repository, "extensions/memory-core/index.ts");
const loaderOptions = { devSourceRoot: repository, pluginSdkResolution: "src" as const };
const pluginSource = {
  origin: "bundled" as const,
  source: memorySource,
  rootDir: path.dirname(memorySource),
};
const loadHost = createPluginModuleLoader(loaderOptions);
const { createOpenClawTestState } = loadHost(
  path.join(repository, "src/test-utils/openclaw-test-state.ts"),
) as typeof import("../test-utils/openclaw-test-state.js");
const { MEMORY_DREAMING_SYSTEM_EVENT_TEXT } = loadHost(
  path.join(repository, "src/plugin-sdk/memory-core-host-status.ts"),
) as typeof import("../plugin-sdk/memory-core-host-status.js");

const configRuntime = tryNativeRequireModule(path.join(repository, "src/config/io.ts"), {
  aliasMap: preparePluginLoaderAliases({
    modulePath: memorySource,
    ...loaderOptions,
  }).resolveAlias,
});
assert(configRuntime.ok, "Expected the native config runtime fixture");
const nativeConfig = configRuntime.moduleExport as typeof fixtureConfig;

it("keeps successor sweeps and diary publication owned after another registration retires", async () => {
  const state = await createOpenClawTestState({ label: "memory-dreaming-reload" });
  const instances: PluginInstance[] = [];
  const stops: Array<() => Promise<void>> = [];
  const completion = createDeferredCore<{ text: string }>();
  const completionStarted = createDeferredCore<void>();
  let sweepSequence = 0;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const config: OpenClawConfig = {
    agents: { entries: { main: { workspace: state.workspaceDir } } },
  };
  await state.writeConfig(config);
  nativeConfig.setRuntimeConfigSnapshot(config, config);
  fixtureConfig.setRuntimeConfigSnapshot(config, config);
  await nativeConfig.captureRuntimeConfigAsyncReader()();
  await fixtureConfig.captureRuntimeConfigAsyncReader()();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const load = () => {
    const subagent = {
      complete: vi.fn(() => {
        completionStarted.resolve();
        return completion.promise;
      }),
      forkSession: vi.fn(async () => ({ text: "" })),
      runForkedTurn: vi.fn(async () => ({
        status: "refused" as const,
        reason: "tool_policy" as const,
      })),
      run: vi.fn(async () => ({ runId: "unused" })),
      waitForRun: vi.fn(async () => ({ status: "ok" as const })),
      getSessionMessages: vi.fn(async () => ({ messages: [] })),
      deleteSession: vi.fn(async () => {}),
    } satisfies PluginRuntime["subagent"];
    const host = createPluginRegistry({
      logger,
      runtime: createLazyPluginRuntime({ ...loaderOptions, runtimeOptions: { subagent } }),
      activateGlobalSideEffects: false,
    });
    const record = createPluginRecord({
      id: "memory-core",
      ...pluginSource,
      kind: "memory",
      memorySlotSelected: true,
    });
    host.registry.plugins.push(record);
    const api = host.createApi(record, { config });
    const instance = getPluginInstance(record) as PluginInstance;
    instances.push(instance);
    bindPluginInstanceModuleLoader({ instance, ...pluginSource, ...loaderOptions });
    const module = instance.loadModule(memorySource) as { default: OpenClawPluginDefinition };
    assert(module.default.register);
    runPluginRegisterSyncInRegistry(module.default.register, api, host.registry, record.id);
    const runner = createHookRunner(host.registry);
    const service = host.registry.services.find(
      (entry) => entry.service.id === "memory-core-dreaming",
    )?.service;
    assert(service);
    if (service?.apiVersion !== 2) {
      throw new Error("Expected service API version 2");
    }
    const scheduler = createTestPluginServiceScheduler();
    const context = {
      config,
      stateDir: state.stateDir,
      logger,
      scheduler,
      getCron: () => ({
        list: async () => [],
        add: async () => ({}),
        update: async () => ({}),
        remove: async () => ({ removed: false }),
        removeStaleJobFamily: async () => 0,
      }),
    };
    const stop = async () => {
      await service.stop?.(context);
      await scheduler.stop();
    };
    stops.push(stop);
    return {
      instance,
      subagent,
      start: () => service.start(context),
      stop,
      sweep: async () => {
        const admission = await prepareDreamingCronRun({
          config,
          runId: `dreaming-reload-${++sweepSequence}`,
        });
        try {
          return await runner.runBeforeAgentReply(
            { cleanedBody: MEMORY_DREAMING_SYSTEM_EVENT_TEXT },
            {
              trigger: "cron",
              agentId: "main",
              workspaceDir: state.workspaceDir,
              scheduledJob: readScheduledHookJob(admission.preparedRunAdmission),
            },
          );
        } finally {
          admission.release();
        }
      },
    };
  };
  try {
    const initial = load();
    await initial.start();
    await expect(initial.sweep()).resolves.toMatchObject({ handled: true });
    expect(logger.error.mock.calls).toEqual([]);
    await initial.stop();
    stops.pop();
    await expect(initial.instance.dispose()).resolves.toEqual({ errors: [] });
    const successor = load();
    await successor.start();
    const inspection = load();
    await inspection.stop();
    stops.pop();
    await expect(inspection.instance.dispose()).resolves.toEqual({ errors: [] });
    await expect(successor.sweep()).resolves.toMatchObject({ handled: true });
    expect(logger.error.mock.calls).toEqual([]);
    await fs.mkdir(path.join(state.workspaceDir, "memory"), { recursive: true });
    await fs.writeFile(
      path.join(state.workspaceDir, "memory", `${new Date().toISOString().slice(0, 10)}.md`),
      "- The violet telescope belongs on the library roof.\n",
    );
    let sweepSettled = false;
    const sweeping = successor.sweep().then((result) => {
      sweepSettled = true;
      return result;
    });
    await awaitGateBeforeSettlement(
      completionStarted.promise,
      sweeping,
      "sweep ended before its completion started",
    );
    expect(sweepSettled).toBe(false);
    expect(successor.subagent.complete).toHaveBeenCalled();
    expect(initial.subagent.complete).not.toHaveBeenCalled();
    expect(inspection.subagent.complete).not.toHaveBeenCalled();
    let stopped = false;
    const stopping = successor.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    const text = "The violet telescope gathered constellations above the library.";
    completion.resolve({ text });
    await Promise.all([stopping, expect(sweeping).resolves.toMatchObject({ handled: true })]);
    expect(sweepSettled).toBe(true);
    stops.pop();
    await expect(successor.instance.dispose()).resolves.toEqual({ errors: [] });
    expect(await fs.readFile(path.join(state.workspaceDir, "DREAMS.md"), "utf8")).toContain(text);
    expect(logger.error.mock.calls).toEqual([]);
  } finally {
    completion.resolve({ text: "settled" });
    await Promise.all(stops.map((stop) => stop()));
    await Promise.all(instances.map((instance) => instance.dispose()));
    vi.useRealTimers();
    await state.cleanup().finally(() => {
      nativeConfig.clearRuntimeConfigSnapshot();
      fixtureConfig.clearRuntimeConfigSnapshot();
    });
  }
});
