import { createHash } from "node:crypto";
import type { Message } from "grammy/types";
import {
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/channel-test-helpers";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { loadPluginInstanceForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveTelegramForumTopicMetadata } from "./forum-topic-metadata.js";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
import { getTelegramRuntime } from "./runtime.js";
import {
  clearTelegramRuntimeForTest,
  resetTelegramTopicNameCacheForTest,
} from "./runtime.test-support.js";
import {
  getTopicCreatorUserId,
  getTopicName,
  resolveTelegramDirectTopicNameCacheScope,
  updateTopicName,
} from "./topic-name-cache.js";

describe("topic-name-cache", () => {
  let state: OpenClawTestState;

  beforeEach(async () => {
    state = await createOpenClawTestState({
      prefix: "telegram-topic-names-",
      layout: "state-only",
      applyEnv: true,
    });
    setTelegramPluginStateRuntimeForTests();
    resetTelegramTopicNameCacheForTest();
  });

  afterEach(async () => {
    resetTelegramTopicNameCacheForTest();
    clearTelegramRuntimeForTest();
    resetPluginStateStoreForTests();
    await state.cleanup();
  });

  it("preserves a renamed topic through status-only events without inventing unnamed topics", async () => {
    await updateTopicName(-100123, 42, { name: "Deployments", creatorUserId: 7 });
    await updateTopicName(-100123, 42, { name: "CI/CD" });
    await updateTopicName(-100123, 42, { closed: true });
    await updateTopicName(-100123, 43, { closed: true });
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    await expect(getTopicName(-100123, 42)).resolves.toBe("CI/CD");
    await expect(getTopicCreatorUserId(-100123, 42)).resolves.toBe(7);
    await expect(getTopicName(-100123, 43)).resolves.toBeUndefined();
  });

  it("retains active topics and evicts the inactive oldest topic across database reopen", async () => {
    await updateTopicName(-100000, 1, { name: "Active" });
    for (let id = 2; id <= 2048; id++) {
      await updateTopicName(-100000, id, { name: `Topic ${id}`, creatorUserId: 7 });
    }
    await getTopicName(-100000, 1);
    await updateTopicName(-100000, 9999, { name: "Newcomer" });
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    await expect(getTopicName(-100000, 2)).resolves.toBeUndefined();
    await expect(getTopicCreatorUserId(-100000, 2)).resolves.toBeUndefined();
    await expect(getTopicName(-100000, 1)).resolves.toBe("Active");
    await expect(getTopicName(-100000, 9999)).resolves.toBe("Newcomer");
  });

  it("isolates identical private bot topic coordinates by Telegram account", async () => {
    const sharedStore = "/state/sessions.json";
    const firstAccount = resolveTelegramDirectTopicNameCacheScope(sharedStore, "first-account");
    const secondAccount = resolveTelegramDirectTopicNameCacheScope(sharedStore, "second-account");
    await updateTopicName(42001, 77, { name: "Work" }, firstAccount);
    await updateTopicName(42001, 77, { name: "Personal" }, secondAccount);
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    await expect(getTopicName(42001, 77, firstAccount)).resolves.toBe("Work");
    await expect(getTopicName(42001, 77, secondAccount)).resolves.toBe("Personal");
  });

  it("isolates identical topic coordinates in separate persisted scopes", async () => {
    await updateTopicName(-100123, 42, { name: "Deployments" }, "first");
    await updateTopicName(-100123, 42, { name: "Incidents" }, "second");
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    await expect(getTopicName(-100123, 42, "first")).resolves.toBe("Deployments");
    await expect(getTopicName(-100123, 42, "second")).resolves.toBe("Incidents");
  });
});

type StoredTopic = { name: string; creatorUserId?: number; updatedAt: number };

it("keeps forum metadata writable after its Telegram instance is replaced", async () => {
  const state = await createOpenClawTestState({
    prefix: "telegram-topic-lifecycle-",
    layout: "state-only",
    applyEnv: true,
  });
  const instances: Awaited<ReturnType<typeof loadPluginInstanceForTest>>[] = [];
  const scope = "forum-topic-lifecycle";
  const options = {
    namespace: `telegram.topic-name-cache.${createHash("sha256").update(scope).digest("hex").slice(0, 16)}`,
    maxEntries: 2_048,
  };
  const msg: Message = {
    message_id: 43,
    date: 1,
    chat: { id: -100123, type: "supergroup", title: "Engineering", is_forum: true },
    from: { id: 7, is_bot: false, first_name: "Alice" },
    message_thread_id: 42,
    is_topic_message: true,
    text: "Status?",
  };
  const resolve = (message = msg) =>
    resolveTelegramForumTopicMetadata({ msg: message, threadId: 42, scope });
  const load = async () => {
    const instance = await loadPluginInstanceForTest({
      pluginId: "telegram",
      config: { plugins: { allow: ["telegram"], entries: { telegram: { enabled: true } } } },
    });
    instances.push(instance);
    setActivePluginRegistry(instance.registry);
    return instance;
  };
  resetTelegramTopicNameCacheForTest();
  try {
    const previous = await load();
    await expect(
      previous.run(() =>
        resolve({ ...msg, forum_topic_created: { name: "Deployments", icon_color: 0x6fb9f0 } }),
      ),
    ).resolves.toEqual({ topicName: "Deployments", creatorUserId: 7 });
    await expect(previous.run(() => resolve())).resolves.toEqual({
      topicName: "Deployments",
      creatorUserId: 7,
    });
    const previousStore = previous.run(() =>
      getTelegramRuntime().state.openKeyedStore<StoredTopic>(options),
    );
    const original = await previousStore.lookup("-100123:42");
    expect(original?.name).toBe("Deployments");
    await previous.dispose();

    const successor = await load();
    await expect(successor.run(() => resolve())).resolves.toEqual({
      topicName: "Deployments",
      creatorUserId: 7,
    });
    const successorStore = successor.run(() =>
      getTelegramRuntime().state.openKeyedStore<StoredTopic>(options),
    );
    const touched = await successorStore.lookup("-100123:42");
    expect(touched!.updatedAt).toBeGreaterThan(original!.updatedAt);
    await expect(
      successor.run(() => resolve({ ...msg, forum_topic_edited: { name: "CI/CD" } })),
    ).resolves.toEqual({ topicName: "CI/CD", creatorUserId: 7 });
    await expect(
      previousStore.register("-100123:42", { name: "Stale A", updatedAt: Date.now() }),
    ).rejects.toThrow(/runtime is no longer active/u);
    expect(await successorStore.lookup("-100123:42")).toMatchObject({
      name: "CI/CD",
      creatorUserId: 7,
    });
    await successor.dispose();
    resetPluginStateStoreForTests();

    const reloaded = await load();
    await expect(reloaded.run(() => resolve())).resolves.toEqual({
      topicName: "CI/CD",
      creatorUserId: 7,
    });
  } finally {
    for (const instance of instances.toReversed()) {
      await instance.dispose();
    }
    resetPluginRuntimeStateForTest();
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    await state.cleanup();
  }
});
