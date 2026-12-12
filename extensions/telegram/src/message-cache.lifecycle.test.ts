import type { Message } from "grammy/types";
import {
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/channel-test-helpers";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { loadPluginInstanceForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it } from "vitest";
import {
  type PersistedTelegramMessageCacheValue,
  resolveTelegramMessageCachePersistentScopeKey,
  TELEGRAM_MESSAGE_CACHE_PERSISTENT_MAX_MESSAGES,
  TELEGRAM_MESSAGE_CACHE_PERSISTENT_NAMESPACE,
} from "./message-cache-persistence.js";
import { createTelegramMessageCache } from "./message-cache.js";
import { getTelegramRuntime } from "./runtime.js";
import { resetTelegramMessageCacheForTest } from "./runtime.test-support.js";

it("keeps successor message history unchanged by a retired Telegram cache", async () => {
  const state = await createOpenClawTestState({
    prefix: "telegram-message-lifecycle-",
    layout: "state-only",
    applyEnv: true,
  });
  const instances: Awaited<ReturnType<typeof loadPluginInstanceForTest>>[] = [];
  const scope = "message-lifecycle";
  const target = { accountId: "default", chatId: 7, messageId: "43" };
  const key = `${resolveTelegramMessageCachePersistentScopeKey(scope)}:default:7:43`;
  const message = (text: string): Message => ({
    message_id: 43,
    date: 1,
    chat: { id: 7, type: "private", first_name: "Alice" },
    from: { id: 7, is_bot: false, first_name: "Alice" },
    text,
  });
  const load = async () => {
    const instance = await loadPluginInstanceForTest({
      pluginId: "telegram",
      config: { plugins: { allow: ["telegram"], entries: { telegram: { enabled: true } } } },
    });
    instances.push(instance);
    setActivePluginRegistry(instance.registry);
    const cache = instance.run(() => createTelegramMessageCache({ scope }));
    const store = instance.run(() =>
      getTelegramRuntime().state.openKeyedStore<PersistedTelegramMessageCacheValue>({
        namespace: TELEGRAM_MESSAGE_CACHE_PERSISTENT_NAMESPACE,
        maxEntries: TELEGRAM_MESSAGE_CACHE_PERSISTENT_MAX_MESSAGES,
      }),
    );
    return { instance, cache, store };
  };
  resetTelegramMessageCacheForTest();
  try {
    const previous = await load();
    await previous.instance.run(() =>
      previous.cache.record({ ...target, msg: message("Original") }),
    );
    const staleRecord = previous.cache.record;
    await previous.instance.dispose();

    const successor = await load();
    await expect(successor.cache.get(target)).resolves.toMatchObject({ body: "Original" });
    await successor.instance.run(() =>
      successor.cache.record({ ...target, msg: message("Successor") }),
    );
    await expect(
      previous.store.register(key, { version: 1, sourceMessage: message("Stale direct write") }),
    ).rejects.toThrow(/runtime is no longer active/u);
    await staleRecord({ ...target, msg: message("Stale callback") });
    expect(await successor.store.lookup(key)).toMatchObject({
      sourceMessage: { text: "Successor" },
    });
    await expect(successor.cache.get(target)).resolves.toMatchObject({ body: "Successor" });
    await successor.instance.dispose();
    resetPluginStateStoreForTests();

    const reloaded = await load();
    await expect(reloaded.cache.get(target)).resolves.toMatchObject({ body: "Successor" });
  } finally {
    for (const instance of instances.toReversed()) {
      await instance.dispose();
    }
    resetPluginRuntimeStateForTest();
    resetTelegramMessageCacheForTest();
    resetPluginStateStoreForTests();
    await state.cleanup();
  }
});
