import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import * as stateRuntime from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, vi } from "vitest";
import { setTelegramRuntime } from "./runtime.js";
import { clearTelegramRuntimeForTest } from "./runtime.test-support.js";
import type { TelegramRuntime } from "./runtime.types.js";
import {
  TELEGRAM_THREAD_BINDINGS_MAX_ENTRIES,
  TELEGRAM_THREAD_BINDINGS_NAMESPACE,
  type TelegramThreadBindingRecord,
} from "./thread-bindings-store.js";
import { createTelegramThreadBindingManager } from "./thread-bindings.js";

const acpHost = vi.hoisted(() => ({
  read: vi.fn(),
  classify:
    vi.fn<
      typeof import("openclaw/plugin-sdk/thread-bindings-session-runtime").resolveThreadBindingTargetKind
    >(),
}));

vi.mock("openclaw/plugin-sdk/acp-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/acp-runtime")>();
  acpHost.read.mockImplementation(actual.readAcpSessionEntryAsync);
  return { ...actual, readAcpSessionEntryAsync: acpHost.read };
});

vi.mock("openclaw/plugin-sdk/thread-bindings-session-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/thread-bindings-session-runtime")>()),
  resolveThreadBindingTargetKind: acpHost.classify,
}));

export { acpHost };

export const TELEGRAM_THREAD_BINDINGS_TEST_CFG: OpenClawConfig = {
  channels: { telegram: { botToken: "123456:test-token" } },
};

export function useTelegramThreadBindingsFixture() {
  let state: OpenClawTestState;
  let store: PluginStateKeyedStore<TelegramThreadBindingRecord, 2>;
  const managers = new Set<Awaited<ReturnType<typeof createTelegramThreadBindingManager>>>();
  const installStore = (
    next: PluginStateKeyedStore<TelegramThreadBindingRecord, 2>,
    allowLegacySync = false,
  ) => {
    store = next;
    const runtime = createPluginRuntimeMock();
    runtime.state.openSyncKeyedStore = <T>(
      options: Parameters<TelegramRuntime["state"]["openSyncKeyedStore"]>[0],
    ) => {
      if (!allowLegacySync) {
        throw new Error("Bundled bindings must not execute host SQLite");
      }
      return stateRuntime.createPluginStateSyncKeyedStoreForTests<T>("telegram", options);
    };
    runtime.state.openKeyedStoreV2 = <T>(
      options: Parameters<TelegramRuntime["state"]["openKeyedStoreV2"]>[0],
      authority?: Parameters<TelegramRuntime["state"]["openKeyedStoreV2"]>[1],
    ) => {
      if (options.namespace === TELEGRAM_THREAD_BINDINGS_NAMESPACE) {
        // SAFETY: Only this namespace uses the canonical binding record fixture.
        return store as unknown as PluginStateKeyedStore<T, 2>;
      }
      return stateRuntime.createPluginStateKeyedStoreV2ForTests<T>(
        "telegram",
        options,
        authority ?? { assertCurrent() {} },
      );
    };
    setTelegramRuntime(runtime);
  };
  beforeEach(async () => {
    acpHost.read.mockReset();
    acpHost.classify.mockReset();
    const bindings = await vi.importActual<
      typeof import("openclaw/plugin-sdk/thread-bindings-session-runtime")
    >("openclaw/plugin-sdk/thread-bindings-session-runtime");
    acpHost.classify.mockImplementation(bindings.resolveThreadBindingTargetKind);
    const acpRuntime = await vi.importActual<typeof import("openclaw/plugin-sdk/acp-runtime")>(
      "openclaw/plugin-sdk/acp-runtime",
    );
    acpHost.read.mockImplementation(acpRuntime.readAcpSessionEntryAsync);
    state = await createOpenClawTestState({ layout: "state-only", prefix: "telegram-bindings-" });
    installStore(
      stateRuntime.createPluginStateKeyedStoreV2ForTests(
        "telegram",
        {
          namespace: TELEGRAM_THREAD_BINDINGS_NAMESPACE,
          maxEntries: TELEGRAM_THREAD_BINDINGS_MAX_ENTRIES,
        },
        { assertCurrent() {} },
      ),
    );
  });
  afterEach(async () => {
    vi.useRealTimers();
    for (const manager of managers) {
      await manager.stop();
    }
    managers.clear();
    clearTelegramRuntimeForTest();
    stateRuntime.resetPluginStateStoreForTests();
    await state.cleanup();
  });
  return {
    get store() {
      return store;
    },
    installStore,
    storedBindings: async () => (await store.entries()).map((entry) => entry.value),
    createManager: async (
      params: Omit<Parameters<typeof createTelegramThreadBindingManager>[0], "cfg"> & {
        cfg?: OpenClawConfig;
      },
    ) => {
      const manager = await createTelegramThreadBindingManager({
        cfg: TELEGRAM_THREAD_BINDINGS_TEST_CFG,
        ...params,
      });
      managers.add(manager);
      return manager;
    },
  };
}
