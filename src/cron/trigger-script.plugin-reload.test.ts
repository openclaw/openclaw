import { afterEach, expect, it } from "vitest";
import { jsonResult } from "../agents/tools/common.js";
import {
  adoptRuntimeChannelRegistrations,
  captureRuntimeChannelSource,
  RuntimeChannelOwnerChangedError,
} from "../plugins/channel-registry-adoption.js";
import { ensureGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { addTestHook } from "../plugins/hooks.test-helpers.js";
import { PluginInstance } from "../plugins/plugin-instance.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { markPluginRegistryRetired } from "../plugins/registry-lifecycle.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import { cronScriptFailureMetadata } from "./script-failure.js";
import { resolveTransientCronRetryDecision } from "./service/timer-trigger.js";
import { createCronScriptRuntimeFixture as createCronScriptRuntime } from "./trigger-script.test-helpers.js";

type PreparedRuntime = Awaited<
  ReturnType<NonNullable<Parameters<typeof createCronScriptRuntime>[0]["prepareRuntime"]>>
>;
const registries: ReturnType<typeof createEmptyPluginRegistry>[] = [];

afterEach(() => {
  registries.splice(0).forEach((registry) => markPluginRegistryRetired(registry));
});

function preparePluginRuntime(generation: number, execute = () => jsonResult({ generation })) {
  const registry = createEmptyPluginRegistry();
  const record = createPluginRecord({ id: "probe" });
  registry.plugins.push(record);
  registries.push(registry);
  const instance = new PluginInstance("probe", { record, registry });
  const createTools = instance.wrap(async () => [
    {
      name: "probe",
      label: "Probe",
      description: "Observe the plugin generation",
      parameters: { type: "object", properties: {} },
      execute: async () => execute(),
    },
  ]);
  const prepared: PreparedRuntime = {
    pluginRegistry: registry,
    context: { config: {}, agentId: "main", sessionKey: "agent:main:cron:reload:trigger" },
    createTools,
    scheduledToolPolicy: undefined,
  };
  return { prepared, instance, registry };
}

const request = { jobId: "reload", script: "return { state: await probe({}) };", state: null };

async function expectGeneration(
  runtime: ReturnType<typeof createCronScriptRuntime>,
  generation: number,
) {
  await expect(runtime.executePayload(request)).resolves.toMatchObject({
    kind: "completed",
    state: { generation },
  });
}

it.each(["registry", "hook plugin"] as const)(
  "refreshes a cached runtime after retiring its %s",
  async (retired) => {
    if (retired === "hook plugin") {
      ensureGlobalHookRunner();
    }
    let generation = 0;
    const disposed: number[] = [];
    const guarded: number[] = [];
    const guards: PluginInstance[] = [];
    const prepareRuntime = async () => {
      const current = ++generation;
      const { prepared, registry } = preparePluginRuntime(current);
      if (retired === "hook plugin") {
        const record = createPluginRecord({ id: "guard" });
        registry.plugins.push(record);
        const guard = new PluginInstance("guard", { record, registry });
        guards.push(guard);
        addTestHook({
          registry,
          pluginId: "guard",
          hookName: "before_tool_call",
          handler: guard.wrap(async () => {
            guarded.push(current);
            return undefined;
          }),
        });
      }
      return {
        ...prepared,
        [Symbol.dispose]: () => disposed.push(current),
      };
    };
    const runtime = createCronScriptRuntime({ config: {}, prepareRuntime });
    await expectGeneration(runtime, 1);
    if (retired === "registry") {
      markPluginRegistryRetired(registries[0]);
    } else {
      await guards[0]?.dispose();
      expect(guards).toHaveLength(1);
    }
    await expectGeneration(runtime, 2);
    expect(disposed).toEqual([1]);
    expect(guarded).toEqual(retired === "hook plugin" ? [1, 2] : []);
  },
);

it("never replays a script that fails after a tool effect and plugin retirement", async () => {
  let effects = 0;
  const current = preparePluginRuntime(1, () => {
    effects += 1;
    current.instance.quiesce();
    return current.instance.wrap(() => jsonResult({ generation: 1 }))();
  });
  const prepareRuntime = async () => current.prepared;
  const runtime = createCronScriptRuntime({ config: {}, prepareRuntime });
  await expect(
    runtime.executePayload({
      ...request,
      script: "await probe({}); throw new Error('stopped after effect');",
    }),
  ).resolves.toMatchObject({ kind: "error" });
  expect(effects).toBe(1);
});

it("lets a one-time script retry when a reload replaces the channel owner during preparation", async () => {
  const previous = captureActivePluginRegistrySnapshot();
  const plugin = createChannelTestPluginBase({ id: "probe-channel" });
  const createChannelRegistry = () =>
    createTestRegistry([{ pluginId: "probe-channel", plugin, source: "test" }]);
  let preparations = 0;
  const runtime = createCronScriptRuntime({
    config: {},
    prepareRuntime: async () => {
      preparations += 1;
      if (preparations === 1) {
        const live = createChannelRegistry();
        setActivePluginRegistry(live);
        const source = captureRuntimeChannelSource(live);
        await Promise.resolve();
        setActivePluginRegistry(createChannelRegistry());
        adoptRuntimeChannelRegistrations(createChannelRegistry(), source);
      }
      return preparePluginRuntime(preparations).prepared;
    },
  });
  try {
    const failed = await runtime.executePayload(request);
    if (failed.kind !== "error") {
      throw new Error("Expected the owner change to stop preparation");
    }
    expect(failed.error).toContain("Channel runtime owner changed");
    expect(
      resolveTransientCronRetryDecision({
        ...cronScriptFailureMetadata("payload", failed.code),
        error: failed.error,
        consecutiveErrors: 1,
      }),
    ).toMatchObject({ retryable: true });
    await expectGeneration(runtime, 2);
  } finally {
    restoreActivePluginRegistrySnapshot(previous);
  }
});

it("does not mark an owner change retryable once the script was admitted", async () => {
  const runtime = createCronScriptRuntime({
    config: {},
    prepareRuntime: async () => preparePluginRuntime(1).prepared,
    runHeadless: async () => {
      throw new RuntimeChannelOwnerChangedError();
    },
  });
  await expect(runtime.executePayload(request)).resolves.toMatchObject({
    kind: "error",
    code: "internal_error",
  });
});
