import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type {
  OpenAsyncKeyedStoreOptions,
  OpenKeyedStoreOptions,
  PluginStateActionAuthority,
  PluginStateKeyedStore,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  createChannelIngressQueueForTests,
  createPluginStateKeyedStoreForTests,
  createPluginStateSyncKeyedStoreForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import type { TelegramPollRegistryEntry } from "./poll-registry.js";
import { setTelegramRuntime } from "./runtime.js";
import {
  clearTelegramRuntimeForTest,
  resetTelegramTopicNameCacheForTest,
} from "./runtime.test-support.js";
import type { TelegramRuntime } from "./runtime.types.js";

export function setTelegramPluginStateRuntimeForTests(): void {
  setTelegramRuntime(
    createPluginRuntimeMock({
      state: {
        openKeyedStore: <T>(options: OpenAsyncKeyedStoreOptions) =>
          createPluginStateKeyedStoreForTests<T>("telegram", options),
        openKeyedStoreV2: <T>(
          options: OpenAsyncKeyedStoreOptions,
          authority?: PluginStateActionAuthority,
        ) =>
          createPluginStateKeyedStoreForTests<T>("telegram", options).withCurrent(
            authority ?? { assertCurrent: () => {} },
          ),
        openSyncKeyedStore: <T>(options: OpenKeyedStoreOptions) =>
          createPluginStateSyncKeyedStoreForTests<T>("telegram", options),
      },
    }),
  );
}

export async function setupTelegramTopicCacheForTest() {
  const state = await createOpenClawTestState({
    prefix: "telegram-topic-names-",
    layout: "state-only",
    applyEnv: true,
  });
  setTelegramPluginStateRuntimeForTests();
  resetTelegramTopicNameCacheForTest();
  return async () => {
    resetTelegramTopicNameCacheForTest();
    clearTelegramRuntimeForTest();
    resetPluginStateStoreForTests();
    await state.cleanup();
  };
}

export function installTelegramIngressQueueRuntime(
  resolveStateDir: () => string,
  queueOpenError?: Error,
): void {
  setTelegramRuntime(
    createPluginRuntimeMock({
      state: {
        resolveStateDir,
        openKeyedStore: <T>(options: OpenAsyncKeyedStoreOptions) =>
          createPluginStateKeyedStoreForTests<T>("telegram", {
            ...options,
            env: { ...process.env, OPENCLAW_STATE_DIR: resolveStateDir() },
          }),
        openKeyedStoreV2: <T>(options: OpenAsyncKeyedStoreOptions) =>
          createPluginStateKeyedStoreForTests<T>("telegram", {
            ...options,
            env: { ...process.env, OPENCLAW_STATE_DIR: resolveStateDir() },
          }).withCurrent({ assertCurrent: () => {} }),
        openChannelIngressQueue: (
          options?: Omit<Parameters<typeof createChannelIngressQueueForTests>[0], "channelId">,
        ) => {
          if (queueOpenError) {
            throw queueOpenError;
          }
          return createChannelIngressQueueForTests({ ...options, channelId: "telegram" });
        },
      },
    }),
  );
}

export function setTelegramPollRegistryRuntimeForTests(
  store: PluginStateKeyedStore<TelegramPollRegistryEntry, 2>,
): void {
  setTelegramRuntime(
    createPluginRuntimeMock({
      state: {
        openKeyedStoreV2: (() => store) as TelegramRuntime["state"]["openKeyedStoreV2"],
      },
    }),
  );
}

export function clearTelegramSessionStateFilesForTests(sessionStorePath: string): void {
  rmSync(`${sessionStorePath}.telegram-messages.json`, { force: true });
  const dir = path.dirname(sessionStorePath);
  if (!existsSync(dir)) {
    return;
  }
  const prefix = `${path.basename(sessionStorePath)}.telegram-message-dispatch-`;
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(prefix)) {
      rmSync(path.join(dir, entry), { force: true });
    }
  }
}
