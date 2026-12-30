import { afterEach, expect, it } from "vitest";
import { jsonResult } from "../agents/tools/common.js";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import { captureTelegramPostingRestrictions } from "../channels/telegram-posting-restrictions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  adoptRuntimeChannelRegistrations,
  captureRuntimeChannelSource,
  RuntimeChannelOwnerChangedError,
} from "../plugins/channel-registry-adoption.js";
import { ensureGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { addTestHook } from "../plugins/hooks.test-helpers.js";
import { PluginInventoryRetiredError } from "../plugins/plugin-instance-error.js";
import { PluginInstance } from "../plugins/plugin-instance.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { markPluginRegistryRetired } from "../plugins/registry-lifecycle.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import { TEST_SCHEDULED_OCCURRENCE } from "./scheduled-occurrence.test-support.js";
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

function retireInventoryDuringLoad(): never {
  throw new PluginInventoryRetiredError();
}

function retireFinishedLoad() {
  const { prepared, registry } = preparePluginRuntime(1);
  markPluginRegistryRetired(registry);
  return prepared;
}

function replaceChannelOwnerDuringLoad(): never {
  const plugin = createChannelTestPluginBase({ id: "probe-channel" });
  const createChannelRegistry = () =>
    createTestRegistry([{ pluginId: "probe-channel", plugin, source: "test" }]);
  const live = createChannelRegistry();
  setActivePluginRegistry(live);
  const source = captureRuntimeChannelSource(live);
  setActivePluginRegistry(createChannelRegistry());
  adoptRuntimeChannelRegistrations(createChannelRegistry(), source);
  throw new Error("Expected the replaced channel owner to be rejected");
}

it.each([
  ["replaces the channel owner", replaceChannelOwnerDuringLoad],
  ["retires the plugin inventory", retireInventoryDuringLoad],
  [
    "retires the inventory of several loading plugins",
    () => {
      const cause = new PluginInventoryRetiredError();
      throw new AggregateError([cause, cause], "rollback failed", { cause });
    },
  ],
  ["retires a plugin that finished loading", retireFinishedLoad],
] as const)(
  "keeps the occurrence when a reload %s during preparation",
  async (_name, interrupt) => {
    const previous = captureActivePluginRegistrySnapshot();
    let preparations = 0;
    const runtime = createCronScriptRuntime({
      config: {},
      prepareRuntime: async () => {
        preparations += 1;
        return preparations === 1 ? interrupt() : preparePluginRuntime(preparations).prepared;
      },
    });
    try {
      await expectGeneration(runtime, 2);
    } finally {
      restoreActivePluginRegistrySnapshot(previous);
    }
  },
);

it("restarts when a reload retires the plugins while the occurrence is authorized", async () => {
  let preparations = 0;
  const releases: number[] = [];
  const runtime = createCronScriptRuntime({
    config: {},
    prepareRuntime: async () => preparePluginRuntime(++preparations).prepared,
  });
  await expect(
    runtime.executePayload({
      ...request,
      occurrence: {
        ...TEST_SCHEDULED_OCCURRENCE,
        mint: async (run) => {
          const attempt = preparations;
          const minted = await TEST_SCHEDULED_OCCURRENCE.mint(run);
          if (attempt === 1) {
            markPluginRegistryRetired(registries[0]);
          }
          return {
            ...minted,
            release: () => {
              releases.push(attempt);
              minted.release();
            },
          };
        },
      },
    }),
  ).resolves.toMatchObject({ kind: "completed", state: { generation: 2 } });
  expect(preparations).toBe(2);
  expect(releases[0]).toBe(1);
});

it("keeps Telegram permissions when it starts before the reload publishes", async () => {
  const createTelegramRuntime = (generation: number) => {
    const runtime = preparePluginRuntime(generation);
    const plugin: ChannelPlugin = {
      ...createChannelTestPluginBase({ id: "telegram" }),
      messaging: {
        captureBoundConversationPermissions: runtime.instance.wrap(async () => ({ "42": true })),
      },
    };
    runtime.registry.channels.push({ pluginId: "probe", plugin, source: "test" });
    return runtime;
  };
  const stopped = createTelegramRuntime(1);
  stopped.instance.quiesce();
  const fresh = createTelegramRuntime(2);
  const cfg: OpenClawConfig = {
    agents: { entries: { main: {}, other: {} } },
    bindings: [{ agentId: "other", match: { channel: "telegram", accountId: "shared" } }],
  };
  const permissions: unknown[] = [];
  const runtime = createCronScriptRuntime({
    config: {},
    prepareRuntime: async () => fresh.prepared,
  });
  await expect(
    withPluginRuntimeRegistryScope(stopped.registry, () =>
      runtime.executePayload({
        ...request,
        occurrence: {
          ...TEST_SCHEDULED_OCCURRENCE,
          mint: async (run) => {
            permissions.push(await captureTelegramPostingRestrictions(cfg, "main"));
            return await TEST_SCHEDULED_OCCURRENCE.mint(run);
          },
        },
      }),
    ),
  ).resolves.toMatchObject({ kind: "completed", state: { generation: 2 } });
  expect(permissions).toEqual([[{ accountId: "shared", conversations: { "42": true } }]]);
});

it.each([
  ["interrupt every load", retireInventoryDuringLoad],
  ["retire every finished load", retireFinishedLoad],
] as const)("reports a retryable failure when reloads %s", async (_name, prepare) => {
  let preparations = 0;
  let runs = 0;
  const runtime = createCronScriptRuntime({
    config: {},
    prepareRuntime: async () => {
      preparations += 1;
      return prepare();
    },
    runHeadless: async () => {
      runs += 1;
      throw new Error("Expected no script run");
    },
  });
  const failed = await runtime.executePayload(request);
  if (failed.kind !== "error") {
    throw new Error("Expected the retired inventory to stop preparation");
  }
  expect(preparations).toBe(3);
  expect(runs).toBe(0);
  expect(
    resolveTransientCronRetryDecision({
      ...cronScriptFailureMetadata("payload", failed.code),
      error: failed.error,
      consecutiveErrors: 1,
    }),
  ).toMatchObject({ retryable: true });
});

it("does not retry a reload interruption once the script was admitted", async () => {
  let runs = 0;
  const runtime = createCronScriptRuntime({
    config: {},
    prepareRuntime: async () => preparePluginRuntime(1).prepared,
    runHeadless: async () => {
      runs += 1;
      throw new RuntimeChannelOwnerChangedError();
    },
  });
  await expect(runtime.executePayload(request)).resolves.toMatchObject({
    kind: "error",
    code: "internal_error",
  });
  expect(runs).toBe(1);
});
