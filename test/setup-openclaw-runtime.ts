import { afterAll, afterEach, beforeAll, beforeEach, vi, type TestContext } from "vitest";
import type {
  ChannelId,
  ChannelOutboundAdapter,
  ChannelPlugin,
} from "../src/channels/plugins/types.public.js";
import type { OpenClawConfig } from "../src/config/config.js";
import type { OutboundSendDeps } from "../src/infra/outbound/deliver.js";
import { createEmptyPluginRegistry } from "../src/plugins/registry-empty.js";
import type { PluginRegistryGatewayOwner } from "../src/plugins/registry-types.js";
import type { PluginRegistry } from "../src/plugins/registry.js";
import { readGlobalSingleton } from "../src/shared/global-singleton.js";
import { STATE_DATABASE_LIFECYCLE_KEY } from "../src/state/openclaw-state-db-contract.js";
import { installSharedTestSetup } from "./setup.shared.js";
import { sqliteTestAgentResources } from "./sqlite-test-close-diagnostic.js";

const testEnv = await installSharedTestSetup();

const WORKER_RUNTIME_STATE = Symbol.for("openclaw.testSetupRuntimeState");
const WORKER_CLEANUP_HELPERS = Symbol.for("openclaw.testSetupCleanupHelpers");
type WorkerRuntimeState = {
  defaultPluginRegistry: PluginRegistry | null;
  materializedDefaultPluginRegistry: PluginRegistry | null;
};
type WorkerCleanupHelpers = {
  drainOpenClawAgentWriteQueuesForTest: typeof import("../src/state/openclaw-agent-write-admission.test-support.js").drainOpenClawAgentWriteQueuesForTest;
  clearSessionStoreCacheForTest: typeof import("../src/config/sessions/store-writer-state.js").clearSessionStoreCacheForTest;
  drainFileLockStateForTest: typeof import("../src/plugin-sdk/file-lock.js").drainFileLockStateForTest;
  drainSessionStoreWriterQueuesForTest: typeof import("../src/config/sessions/store-writer-state.test-support.js").drainSessionStoreWriterQueuesForTest;
  resetContextWindowCacheForTest: typeof import("../src/agents/context.test-support.js").resetContextWindowCacheForTest;
  resetFileLockStateForTest: typeof import("../src/plugin-sdk/file-lock.js").resetFileLockStateForTest;
  resetModelsJsonReadyCacheForTest: typeof import("../src/agents/models-config-state.test-support.js").resetModelsJsonReadyCacheForTest;
  resetPreparedModelRuntimeSnapshotsForTest: typeof import("../src/agents/prepared-model-runtime.test-support.js").resetPreparedModelRuntimeSnapshotsForTest;
  resetStickySessionFallbacksForTest: typeof import("../src/agents/model-fallback-sticky.test-support.js").resetStickySessionFallbacksForTest;
};

type ReplyToModeResolver = NonNullable<
  NonNullable<ChannelPlugin["threading"]>["resolveReplyToMode"]
>;

const workerRuntimeState = (() => {
  const globalState = globalThis as typeof globalThis & {
    [WORKER_RUNTIME_STATE]?: WorkerRuntimeState;
  };
  if (!globalState[WORKER_RUNTIME_STATE]) {
    globalState[WORKER_RUNTIME_STATE] = {
      defaultPluginRegistry: null,
      materializedDefaultPluginRegistry: null,
    };
  }
  return globalState[WORKER_RUNTIME_STATE];
})();

function loadWorkerCleanupHelpers(): Promise<WorkerCleanupHelpers> {
  const globalState = globalThis as typeof globalThis & {
    [WORKER_CLEANUP_HELPERS]?: Promise<WorkerCleanupHelpers>;
  };
  globalState[WORKER_CLEANUP_HELPERS] ??= (async () => {
    const [
      contextTestSupport,
      modelsConfigState,
      preparedModelRuntime,
      sessionStoreWriterState,
      sessionStoreWriterTestState,
      agentWriteAdmission,
      fileLock,
      stickyFallbacks,
    ] = await Promise.all([
      vi.importActual<typeof import("../src/agents/context.test-support.js")>(
        "../src/agents/context.test-support.js",
      ),
      vi.importActual<typeof import("../src/agents/models-config-state.test-support.js")>(
        "../src/agents/models-config-state.test-support.js",
      ),
      vi.importActual<typeof import("../src/agents/prepared-model-runtime.test-support.js")>(
        "../src/agents/prepared-model-runtime.test-support.js",
      ),
      vi.importActual<typeof import("../src/config/sessions/store-writer-state.js")>(
        "../src/config/sessions/store-writer-state.js",
      ),
      vi.importActual<typeof import("../src/config/sessions/store-writer-state.test-support.js")>(
        "../src/config/sessions/store-writer-state.test-support.js",
      ),
      vi.importActual<typeof import("../src/state/openclaw-agent-write-admission.test-support.js")>(
        "../src/state/openclaw-agent-write-admission.test-support.js",
      ),
      vi.importActual<typeof import("../src/plugin-sdk/file-lock.js")>(
        "../src/plugin-sdk/file-lock.js",
      ),
      vi.importActual<typeof import("../src/agents/model-fallback-sticky.test-support.js")>(
        "../src/agents/model-fallback-sticky.test-support.js",
      ),
    ]);
    return {
      drainOpenClawAgentWriteQueuesForTest:
        agentWriteAdmission.drainOpenClawAgentWriteQueuesForTest,
      clearSessionStoreCacheForTest: sessionStoreWriterState.clearSessionStoreCacheForTest,
      drainFileLockStateForTest: fileLock.drainFileLockStateForTest,
      drainSessionStoreWriterQueuesForTest:
        sessionStoreWriterTestState.drainSessionStoreWriterQueuesForTest,
      resetContextWindowCacheForTest: contextTestSupport.resetContextWindowCacheForTest,
      resetFileLockStateForTest: fileLock.resetFileLockStateForTest,
      resetModelsJsonReadyCacheForTest: modelsConfigState.resetModelsJsonReadyCacheForTest,
      resetPreparedModelRuntimeSnapshotsForTest:
        preparedModelRuntime.resetPreparedModelRuntimeSnapshotsForTest,
      resetStickySessionFallbacksForTest: stickyFallbacks.resetStickySessionFallbacksForTest,
    };
  })();
  return globalState[WORKER_CLEANUP_HELPERS];
}

const pickSendFn = (id: ChannelId, deps?: OutboundSendDeps) => {
  return deps?.[id] as ((...args: unknown[]) => Promise<unknown>) | undefined;
};

function createTopLevelChannelReplyToModeResolverForTest(channelId: string): ReplyToModeResolver {
  return ({ cfg }) => {
    const channelConfig = (
      cfg.channels as Record<string, { replyToMode?: "off" | "first" | "all" }> | undefined
    )?.[channelId];
    return channelConfig?.replyToMode ?? "off";
  };
}

function createTestRegistryForSetup(
  channels: Array<{ pluginId: string; plugin: ChannelPlugin; source: string }> = [],
): PluginRegistry {
  return {
    ...createEmptyPluginRegistry(),
    channels: channels as unknown as PluginRegistry["channels"],
    channelSetups: channels.map((entry) => ({
      pluginId: entry.pluginId,
      plugin: entry.plugin,
      source: entry.source,
      enabled: true,
    })),
  };
}

function resolveSlackStubReplyToMode(params: {
  cfg: OpenClawConfig;
  chatType?: string | null;
}): "off" | "first" | "all" {
  const entry = (
    params.cfg.channels as
      | Record<
          string,
          {
            replyToMode?: "off" | "first" | "all";
            replyToModeByChatType?: Partial<
              Record<"direct" | "group" | "channel", "off" | "first" | "all">
            >;
            dm?: { replyToMode?: "off" | "first" | "all" };
          }
        >
      | undefined
  )?.slack;
  const normalizedChatType = params.chatType?.trim().toLowerCase();
  if (
    normalizedChatType === "direct" ||
    normalizedChatType === "group" ||
    normalizedChatType === "channel"
  ) {
    const byChatType = entry?.replyToModeByChatType?.[normalizedChatType];
    if (byChatType) {
      return byChatType;
    }
    if (normalizedChatType === "direct" && entry?.dm?.replyToMode) {
      return entry.dm.replyToMode;
    }
  }
  return entry?.replyToMode ?? "off";
}

const createStubOutbound = (
  id: ChannelId,
  deliveryMode: ChannelOutboundAdapter["deliveryMode"] = "direct",
): ChannelOutboundAdapter => ({
  deliveryMode,
  sendText: async ({ deps, to, text }) => {
    const send = pickSendFn(id, deps);
    if (send) {
      const result = (await send(to, text, { verbose: false })) as {
        messageId: string;
      };
      return { channel: id, ...result };
    }
    return { channel: id, messageId: "test" };
  },
  sendMedia: async ({ deps, to, text, mediaUrl }) => {
    const send = pickSendFn(id, deps);
    if (send) {
      const result = (await send(to, text, { verbose: false, mediaUrl })) as {
        messageId: string;
      };
      return { channel: id, ...result };
    }
    return { channel: id, messageId: "test" };
  },
});

const createStubPlugin = (params: {
  id: ChannelId;
  label?: string;
  aliases?: string[];
  deliveryMode?: ChannelOutboundAdapter["deliveryMode"];
  preferSessionLookupForAnnounceTarget?: boolean;
  resolveReplyToMode?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    chatType?: string | null;
  }) => "off" | "first" | "all";
}): ChannelPlugin => ({
  id: params.id,
  meta: {
    id: params.id,
    label: params.label ?? String(params.id),
    selectionLabel: params.label ?? String(params.id),
    docsPath: `/channels/${params.id}`,
    blurb: "test stub.",
    aliases: params.aliases,
    preferSessionLookupForAnnounceTarget: params.preferSessionLookupForAnnounceTarget,
  },
  capabilities: { chatTypes: ["direct", "group"] },
  threading: params.resolveReplyToMode
    ? {
        resolveReplyToMode: params.resolveReplyToMode,
      }
    : undefined,
  config: {
    listAccountIds: (cfg: OpenClawConfig) => {
      const channels = cfg.channels as Record<string, unknown> | undefined;
      const entry = channels?.[params.id];
      if (!entry || typeof entry !== "object") {
        return [];
      }
      const accounts = (entry as { accounts?: Record<string, unknown> }).accounts;
      const ids = accounts ? Object.keys(accounts).filter(Boolean) : [];
      return ids.length > 0 ? ids : ["default"];
    },
    resolveAccount: (cfg: OpenClawConfig, accountId?: string | null) => {
      const channels = cfg.channels as Record<string, unknown> | undefined;
      const entry = channels?.[params.id];
      if (!entry || typeof entry !== "object") {
        return {};
      }
      const accounts = (entry as { accounts?: Record<string, unknown> }).accounts;
      const match = accountId ? accounts?.[accountId] : undefined;
      return (match && typeof match === "object") || typeof match === "string" ? match : entry;
    },
    isConfigured: async (_account, cfg: OpenClawConfig) => {
      const channels = cfg.channels as Record<string, unknown> | undefined;
      return Boolean(channels?.[params.id]);
    },
  },
  outbound: createStubOutbound(params.id, params.deliveryMode),
});

const createDefaultRegistry = () =>
  createTestRegistryForSetup([
    {
      pluginId: "discord",
      plugin: createStubPlugin({
        id: "discord",
        label: "Discord",
        resolveReplyToMode: createTopLevelChannelReplyToModeResolverForTest(
          "discord",
        ) as Parameters<typeof createStubPlugin>[0]["resolveReplyToMode"],
      }),
      source: "test",
    },
    {
      pluginId: "slack",
      plugin: createStubPlugin({
        id: "slack",
        label: "Slack",
        resolveReplyToMode: ({ cfg, chatType }) => resolveSlackStubReplyToMode({ cfg, chatType }),
      }),
      source: "test",
    },
    {
      pluginId: "telegram",
      plugin: {
        ...createStubPlugin({
          id: "telegram",
          label: "Telegram",
          resolveReplyToMode: createTopLevelChannelReplyToModeResolverForTest(
            "telegram",
          ) as Parameters<typeof createStubPlugin>[0]["resolveReplyToMode"],
        }),
        status: {
          buildChannelSummary: async () => ({
            configured: false,
            tokenSource: process.env.TELEGRAM_BOT_TOKEN ? "env" : "none",
          }),
        },
      },
      source: "test",
    },
    {
      pluginId: "whatsapp",
      plugin: createStubPlugin({
        id: "whatsapp",
        label: "WhatsApp",
        deliveryMode: "gateway",
        preferSessionLookupForAnnounceTarget: true,
      }),
      source: "test",
    },
    {
      pluginId: "signal",
      plugin: createStubPlugin({ id: "signal", label: "Signal" }),
      source: "test",
    },
    {
      pluginId: "imessage",
      plugin: createStubPlugin({ id: "imessage", label: "iMessage", aliases: ["imsg"] }),
      source: "test",
    },
  ]);

function getDefaultPluginRegistry(): PluginRegistry {
  workerRuntimeState.materializedDefaultPluginRegistry ??= createDefaultRegistry();
  return workerRuntimeState.materializedDefaultPluginRegistry;
}

function resolveDefaultPluginRegistryProxy(): PluginRegistry {
  workerRuntimeState.defaultPluginRegistry ??= new Proxy({} as PluginRegistry, {
    defineProperty(_target, property, attributes) {
      return Reflect.defineProperty(getDefaultPluginRegistry() as object, property, attributes);
    },
    deleteProperty(_target, property) {
      return Reflect.deleteProperty(getDefaultPluginRegistry() as object, property);
    },
    get(_target, property, receiver) {
      return Reflect.get(getDefaultPluginRegistry() as object, property, receiver);
    },
    getOwnPropertyDescriptor(_target, property) {
      return Reflect.getOwnPropertyDescriptor(getDefaultPluginRegistry() as object, property);
    },
    has(_target, property) {
      return Reflect.has(getDefaultPluginRegistry() as object, property);
    },
    ownKeys() {
      return Reflect.ownKeys(getDefaultPluginRegistry() as object);
    },
    set(_target, property, value, receiver) {
      return Reflect.set(getDefaultPluginRegistry() as object, property, value, receiver);
    },
  });
  return workerRuntimeState.defaultPluginRegistry;
}

async function settlePluginCacheRetirements(): Promise<void> {
  const { waitForPluginCacheRetirement } = await vi.importActual<
    typeof import("../src/plugins/plugin-cache.js")
  >("../src/plugins/plugin-cache.js");
  const { failures } = await waitForPluginCacheRetirement();
  if (failures.length > 0) {
    throw new AggregateError(failures, "Plugin cache retirement failed during test cleanup");
  }
}

async function readLiveGatewayRegistryOwner() {
  const [{ getActivePluginRegistry }, { getPluginRegistryGatewayOwner }] = await Promise.all([
    vi.importActual<typeof import("../src/plugins/runtime.js")>("../src/plugins/runtime.js"),
    vi.importActual<typeof import("../src/plugins/registry-lifecycle.js")>(
      "../src/plugins/registry-lifecycle.js",
    ),
  ]);
  const registry = getActivePluginRegistry();
  const owner = registry && getPluginRegistryGatewayOwner(registry);
  return owner?.current() === registry ? owner : undefined;
}

const suiteRegistryOwners = new WeakMap<TestContext["task"], PluginRegistryGatewayOwner>();

async function installDefaultPluginRegistry(): Promise<void> {
  const { clearActivePluginRegistry, resetPluginRuntimeStateForTest, setActivePluginRegistry } =
    await vi.importActual<typeof import("../src/plugins/runtime.js")>("../src/plugins/runtime.js");
  await clearActivePluginRegistry();
  workerRuntimeState.materializedDefaultPluginRegistry = null;
  resetPluginRuntimeStateForTest();
  setActivePluginRegistry(resolveDefaultPluginRegistryProxy());
  await settlePluginCacheRetirements();
}

await installDefaultPluginRegistry();

beforeAll(async () => {
  await installDefaultPluginRegistry();
});

beforeEach(async ({ task }) => {
  const owner = await readLiveGatewayRegistryOwner();
  if (owner) {
    suiteRegistryOwners.set(task, owner);
  }
});

afterEach(async ({ task }) => {
  const suiteOwner = suiteRegistryOwners.get(task);
  suiteRegistryOwners.delete(task);
  const {
    drainOpenClawAgentWriteQueuesForTest,
    clearSessionStoreCacheForTest,
    drainFileLockStateForTest,
    drainSessionStoreWriterQueuesForTest,
    resetContextWindowCacheForTest,
    resetFileLockStateForTest,
    resetModelsJsonReadyCacheForTest,
    resetPreparedModelRuntimeSnapshotsForTest,
    resetStickySessionFallbacksForTest,
  } = await loadWorkerCleanupHelpers();
  await drainOpenClawAgentWriteQueuesForTest();
  await drainSessionStoreWriterQueuesForTest();
  clearSessionStoreCacheForTest();
  await drainFileLockStateForTest();
  resetFileLockStateForTest();
  resetContextWindowCacheForTest();
  resetModelsJsonReadyCacheForTest();
  resetStickySessionFallbacksForTest();
  await resetPreparedModelRuntimeSnapshotsForTest();
  // A beforeAll Gateway owns its registry until shutdown; case-created or replaced owners still reset.
  if (!suiteOwner || (await readLiveGatewayRegistryOwner()) !== suiteOwner) {
    await installDefaultPluginRegistry();
  } else {
    await settlePluginCacheRetirements();
  }
});

afterAll(async () => {
  const databaseCleanupOwned =
    Reflect.get(globalThis, Symbol.for("openclaw.testDatabaseCleanupOwned")) === true;
  // A hook timeout does not reject its pending promise before the worker exits.
  const preservePendingHome = () => testEnv.cleanup({ preserveHome: true });
  if (!databaseCleanupOwned) {
    process.prependOnceListener("exit", preservePendingHome);
  }
  try {
    const { clearActivePluginRegistry } = await vi.importActual<
      typeof import("../src/plugins/runtime.js")
    >("../src/plugins/runtime.js");
    await clearActivePluginRegistry();
    const {
      clearSessionStoreCacheForTest,
      drainFileLockStateForTest,
      drainOpenClawAgentWriteQueuesForTest,
      drainSessionStoreWriterQueuesForTest,
    } = await loadWorkerCleanupHelpers();
    await drainOpenClawAgentWriteQueuesForTest();
    await drainSessionStoreWriterQueuesForTest();
    clearSessionStoreCacheForTest();
    await drainFileLockStateForTest();
    await settlePluginCacheRetirements();
    if (databaseCleanupOwned) {
      return;
    }
    // Core-only projects isolate files; shared-worker runners own their database teardown.
    const agentResources = sqliteTestAgentResources();
    if (
      readGlobalSingleton(Symbol.for("openclaw.agentDatabaseLifecycle")) ||
      (agentResources && (agentResources.active.size > 0 || agentResources.closing.size > 0))
    ) {
      const { closeOpenClawAgentDatabasesAsync } = await vi.importActual<
        typeof import("../src/state/openclaw-agent-db-lifecycle.js")
      >("../src/state/openclaw-agent-db-lifecycle.js");
      await closeOpenClawAgentDatabasesAsync();
    }
    if (readGlobalSingleton(STATE_DATABASE_LIFECYCLE_KEY)) {
      const { closeOpenClawStateDatabaseAsync } = await vi.importActual<
        typeof import("../src/state/openclaw-state-db-cache.js")
      >("../src/state/openclaw-state-db-cache.js");
      await closeOpenClawStateDatabaseAsync();
    }
  } catch (error) {
    if (!databaseCleanupOwned) {
      testEnv.cleanup({ preserveHome: true });
    }
    throw error;
  } finally {
    process.removeListener("exit", preservePendingHome);
  }
});
