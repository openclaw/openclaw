import { createHash } from "node:crypto";
import {
  createPluginStateKeyedStoreForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveTelegramForumTopicMetadata } from "./forum-topic-metadata.js";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
import {
  clearTelegramRuntimeForTest,
  resetTelegramTopicNameCacheForTest,
} from "./runtime.test-support.js";
import {
  getTopicCreatorUserId,
  getTopicName,
  peekTopicName,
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

  it("keeps unmarked legacy names even when a reply quotes the original suggestion", async () => {
    const scope = "upgrade";
    const namespace = `telegram.topic-name-cache.${createHash("sha256").update(scope).digest("hex").slice(0, 16)}`;
    const store = createPluginStateKeyedStoreForTests("telegram", { namespace, maxEntries: 2048 });
    await store.register("42:7", { name: "Review an i...", updatedAt: 1 });
    resetPluginStateStoreForTests();
    const chat = { id: 42, type: "private", first_name: "Test" } as const;
    const replay = () =>
      resolveTelegramForumTopicMetadata({
        scope,
        threadId: 7,
        msg: {
          chat,
          date: 1,
          message_id: 8,
          text: "Review an invoice",
          reply_to_message: {
            chat,
            date: 1,
            message_id: 7,
            from: { id: 42, first_name: "Test", is_bot: false },
            reply_to_message: undefined,
            forum_topic_created: {
              name: "Review an i...",
              icon_color: 7322096,
              is_name_implicit: true,
            },
          },
        },
      });
    await expect(getTopicName(42, 7, scope)).resolves.toBe("Review an i...");
    await replay();
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    const legacy = await peekTopicName(42, 7, scope);
    expect(legacy?.name).toBe("Review an i...");
    expect(legacy?.nameIsImplicit).toBeUndefined();
    expect(legacy?.generatedForSession).toBeUndefined();
    await expect(getTopicCreatorUserId(42, 7, scope)).resolves.toBe(42);
    for (const name of ["Manual", "Review an i..."]) {
      await updateTopicName(42, 7, { name }, scope);
      await replay();
      await expect(peekTopicName(42, 7, scope)).resolves.toMatchObject({
        nameIsImplicit: false,
        name,
      });
    }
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
