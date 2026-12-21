import path from "node:path";
import type { Message } from "grammy/types";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import {
  addChannelAllowFromStoreEntry,
  openOpenClawStateDatabase,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  createTestRegistry,
  getActivePluginRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { captureEnv } from "openclaw/plugin-sdk/test-env";
import { awaitGateBeforeSettlement, withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { telegramPlugin } from "./channel.js";
import {
  listTelegramDirectoryGroupsLive,
  listTelegramDirectoryPeersFromConfig,
} from "./directory-config.js";
import {
  isTelegramMessageCacheSourceMessage,
  resolveTelegramMessageCacheScope,
} from "./message-cache-persistence.js";
import { createTelegramMessageCache } from "./message-cache.js";
import { recordOutboundMessageForPromptContext } from "./outbound-message-context.js";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
import { getTelegramRuntime } from "./runtime.js";
import {
  clearTelegramRuntimeForTest,
  resetTelegramAccountThrottlersForTest,
  resetTelegramMessageCacheForTest,
  resetTelegramTopicNameCacheForTest,
} from "./runtime.test-support.js";
import {
  resolveTelegramTestUpload,
  useTelegramHttpFixture,
} from "./send.telegram-http.test-support.js";
import { telegramThreadBindingSupport } from "./thread-bindings-channel.js";
import { loadBindingsFromStore, persistBindingMutation } from "./thread-bindings-persistence.js";
import { listBindingsForAccount } from "./thread-bindings-state.js";
import {
  createTelegramThreadBindingManager,
  getTelegramThreadBindingManager,
} from "./thread-bindings.js";
import {
  acknowledgeTelegramThreadNotice,
  prepareTelegramThreadListing,
} from "./thread-directory.js";
import * as topicProgress from "./topic-discovery-state.js";
import {
  openTelegramTopicProgress,
  readDeletedTelegramTopics,
  telegramTopicDeletionKey,
} from "./topic-discovery-state.js";
import {
  forgetTelegramTopic,
  getTopicMetadata,
  observeTelegramTopic,
  observeTelegramTopicForDeletion,
  readTelegramSessionTopic,
  readTelegramTopicSnapshot,
  recordTopicCreation,
  resolveTelegramAccountTopicCacheScope,
  resolveTelegramTopicNameCacheScope,
  updateTopicMetadata,
} from "./topic-name-cache.js";

describe("Telegram registered action authority and input contracts", () => {
  const directoryContext = { inputError: Error, assertCurrent: () => {} };
  const fixture = useTelegramHttpFixture();
  const { requests, endpoints, rejections } = fixture;
  let state: OpenClawTestState;
  let env = captureEnv([]);
  let cfg: OpenClawConfig;
  const trusted = {
    conversationReadOrigin: "delegated" as const,
    requesterAccountId: "default",
    toolContext: {
      currentChannelProvider: "telegram" as const,
      currentChannelId: "telegram:-1001:topic:77",
      currentMessageId: "456",
    },
  };
  const invoke = (
    action: ChannelMessageActionContext["action"],
    params: Record<string, unknown>,
    context: Partial<ChannelMessageActionContext> = {},
  ) =>
    telegramPlugin.actions!.handleAction!({
      channel: "telegram",
      action,
      params,
      cfg,
      conversationReadOrigin: "direct-operator",
      ...context,
    });

  beforeEach(async () => {
    env = captureEnv(["TELEGRAM_BOT_TOKEN"]);
    delete process.env.TELEGRAM_BOT_TOKEN;
    state = await createOpenClawTestState({
      layout: "state-only",
      prefix: "telegram-actions-http-",
    });
    cfg = {
      ...fixture.cfg,
      channels: { telegram: { ...fixture.cfg.channels.telegram, reactionLevel: "minimal" } },
      session: { store: path.join(state.stateDir, "{agentId}", "sessions.json") },
    };
    resetTelegramMessageCacheForTest();
    setTelegramPluginStateRuntimeForTests();
  });
  afterEach(async () => {
    clearTelegramRuntimeForTest();
    // The fixture reuses a bot token. A prior scenario's group calls must
    // not consume a directory read in the next scenario.
    resetTelegramAccountThrottlersForTest();
    resetTelegramMessageCacheForTest();
    env.restore();
    await state.cleanup();
  });

  const pollInput = { question: "Ready?", answers: ["Yes", "No"] };
  const sendInput = { to: "123", message: "Shipped" };
  const nativeButtons = '[[{"text":"Yes","callback_data":"yes"}]]';
  const conflictingPoll = { to: "123", ...pollInput, pollAnonymous: true, pollPublic: true };
  const customEmojis = (length: number) =>
    Array.from({ length }, (_, id) => ({
      type: "custom_emoji",
      custom_emoji_id: String(9000 + id),
    }));

  it.each([
    ["messageThreadId", 77],
    ["message_thread_id", 77],
    ["messageThreadId", "-1002:topic:77"],
    ["message_thread_id", "-1002:77"],
  ] as const)(
    "delivers a native Telegram poll using %s before threadId %s",
    async (key, threadId) => {
      await invoke("poll", { ...pollInput, to: "-1001:topic:77", threadId, [key]: "88" });
      expect(requests).toEqual([
        {
          method: "sendPoll",
          fields: expect.objectContaining({ chat_id: "-1001", message_thread_id: 88 }),
        },
      ]);
    },
  );

  it("uploads media using the selected agent without a producing session", async () => {
    cfg.agents = { ownership: "explicit", entries: { main: {}, ops: {} } };
    cfg.bindings = [{ agentId: "ops", match: { channel: "telegram", accountId: "default" } }];
    const context = { agentId: "ops", mediaAccess: { localRoots: [fixture.mediaDir] } };
    const previousRegistry = getActivePluginRegistry();
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
    );
    try {
      await invoke("send", sendInput, context);
      await invoke("send", { ...sendInput, media: fixture.photoPath }, context);
      expect(requests.map(({ method }) => method)).toEqual(["sendMessage", "sendPhoto"]);
      const fields = requests[1]!.fields;
      expect(fields).toMatchObject({ chat_id: "123", caption: "Shipped" });
      expect(resolveTelegramTestUpload(fields, "photo").size).toBe(68);
    } finally {
      if (previousRegistry) {
        setActivePluginRegistry(previousRegistry);
      } else {
        resetPluginRuntimeStateForTest();
      }
    }
  });
  it.each([
    { label: "true", params: { silent: true }, notification: { disable_notification: true } },
    { label: "false", params: { silent: false }, notification: {} },
    { label: "omitted", params: {}, notification: {} },
  ])("preserves silent sticker delivery ($label)", async ({ params, notification }) => {
    cfg.channels!.telegram!.actions = { sticker: true };
    await invoke("sticker", { to: "-1001", stickerId: ["sticker-file"], ...params });
    const fields = { chat_id: "-1001", sticker: "sticker-file", ...notification };
    expect(requests).toEqual([{ method: "sendSticker", fields }]);
  });

  it.for([
    { action: "poll", params: pollInput, method: "sendPoll", revoke: false },
    { action: "poll", params: pollInput, method: "sendPoll", revoke: true },
    { action: "sticker", params: { fileId: "fixture-sticker" }, revoke: true },
    { action: "topic-create", params: { name: "Guarded topic" }, revoke: true },
    { action: "topic-edit", params: { threadId: 77, name: "Guarded topic" }, revoke: true },
    { action: "react", params: { messageId: 456, emoji: "👍" }, revoke: true },
  ] as const)(
    "retains host authority after $action chat lookup (revoked: $revoke)",
    async (testCase, { signal }) => {
      cfg.channels!.telegram!.actions = {
        sticker: true,
        createForumTopic: true,
        editForumTopic: true,
      };
      fixture.responseFor = (method) =>
        method === "getChat"
          ? { id: -1001, type: "supergroup", title: "Fixture forum", is_forum: true }
          : method === "createForumTopic"
            ? { message_thread_id: 77, name: "Guarded topic" }
            : undefined;
      const held = { arrived: createDeferred<void>(), release: createDeferred<void>() };
      fixture.requestHold = held;
      let current = true;
      const pending = invoke(
        testCase.action,
        { to: "@retirement_fixture", ...testCase.params },
        {
          assertDirectAdapterHandoff: () => {
            signal.throwIfAborted();
            if (!current) {
              throw new Error("Telegram action owner retired");
            }
          },
        },
      );
      try {
        await withinTest(
          awaitGateBeforeSettlement(held.arrived.promise, pending, "Action skipped chat lookup"),
          signal,
        );
        expect(requests).toEqual([
          { method: "getChat", fields: { chat_id: "@retirement_fixture" } },
        ]);
        current = !testCase.revoke;
        held.release.resolve();
        if (!testCase.revoke) {
          await expect(pending).resolves.toMatchObject({ details: { ok: true } });
          expect(requests.map(({ method }) => method)).toEqual(["getChat", testCase.method]);
        } else {
          await pending.catch(() => undefined);
          if (testCase.action === "react") {
            await expect(pending).resolves.toMatchObject({
              details: { ok: false, reason: "error", hint: "Reaction failed. Do not retry." },
            });
          } else {
            await expect(pending).rejects.toThrow("Telegram action owner retired");
          }
          expect(requests.map(({ method }) => method)).toEqual(["getChat"]);
        }
      } finally {
        current = false;
        held.release.resolve();
        if (fixture.requestHold === held) {
          fixture.requestHold = undefined;
        }
        await pending.catch(() => undefined);
      }
    },
  );

  it.each(["123", "-1001"])(
    "records topic creation and edits in the metadata owner's scope for %s",
    async (chatId) => {
      cfg.agents = { ownership: "explicit", entries: { main: {}, ops: {} } };
      cfg.bindings = [{ agentId: "ops", match: { channel: "telegram", accountId: "alerts" } }];
      cfg.channels!.telegram!.defaultAccount = "alerts";
      cfg.channels!.telegram!.accounts = {
        alerts: { botToken: "654321:topic-edit-fixture" },
        other: { botToken: "789012:topic-create-fixture" },
      };
      cfg.channels!.telegram!.actions = { createForumTopic: true, editForumTopic: true };
      cfg.bindings.push({ agentId: "ops", match: { channel: "telegram", accountId: "other" } });
      fixture.responseFor = (method, fields) =>
        method === "createForumTopic"
          ? { message_thread_id: 77, name: fields.name, icon_color: 7322096 }
          : undefined;
      await invoke("topic-create", { chatId, name: "Initial topic title" });
      if (chatId === "123") {
        await invoke("topic-create", { chatId, name: "Other bot" }, { accountId: "other" });
      }
      resetTelegramTopicNameCacheForTest();
      const ownerStore = resolveStorePath(cfg.session?.store, { agentId: "ops" });
      const scope = resolveTelegramTopicNameCacheScope({
        cfg,
        accountId: "alerts",
        ownerAgentId: "ops",
      });
      expect(await getTopicMetadata(chatId, 77, scope)).toMatchObject({
        name: "Initial topic title",
        creatorUserId: 654321,
      });
      if (chatId === "123") {
        expect(await getTopicMetadata(chatId, 77, ownerStore)).toBeUndefined();
      }
      await invoke("topic-edit", { chatId, threadId: 77, name: "Explicit topic title" });
      expect(await getTopicMetadata(chatId, 77, scope)).toMatchObject({
        name: "Explicit topic title",
      });
      const otherScope = resolveTelegramTopicNameCacheScope({
        cfg,
        accountId: "other",
        ownerAgentId: "ops",
      });
      expect((await getTopicMetadata(chatId, 77, otherScope))?.name).toBe(
        chatId === "123" ? "Other bot" : undefined,
      );
      expect(
        await getTopicMetadata(
          chatId,
          77,
          resolveTelegramTopicNameCacheScope({ cfg, accountId: "alerts", ownerAgentId: "main" }),
        ),
      ).toBeUndefined();
    },
  );

  it.each([
    { chatId: "-1001:direct-topic:77" },
    { chatId: "-1001", directMessagesTopicId: 77 },
    { chatId: "-1001", direct_messages_topic_id: 77 },
  ])("rejects inbox addresses for topic edits before calling Telegram %j", async (params) => {
    await expect(invoke("topic-edit", { ...params, threadId: 88, name: "Builds" })).rejects.toThrow(
      "channel inbox",
    );
    expect(requests).toEqual([]);
  });

  const listCurrentTopic = async (
    target: string,
    accountId = "default",
    assertDirectAdapterHandoff?: () => void,
  ) => {
    const group = target.startsWith("-");
    return (
      await invoke(
        "thread-list",
        {},
        {
          ...trusted,
          accountId,
          requesterAccountId: accountId,
          assertDirectAdapterHandoff,
          requesterSenderId: "456",
          sessionKey: `agent:main:telegram:${group ? "group" : "direct"}:${target}`,
          toolContext: {
            ...trusted.toolContext,
            currentChannelId: "telegram:" + target,
            currentChatType: group ? "group" : "direct",
          },
        },
      )
    ).details;
  };

  const admin = { accountId: "default", gatewayClientScopes: ["operator.admin"] };
  const endpointId = () =>
    sha256Hex(new URL(cfg.channels!.telegram!.apiRoot!.replace(/\/+$/u, "") + "/").href).slice(
      0,
      32,
    );
  const confirmed = (address: string) => `${address}:api:${endpointId()}`;
  const deletion = {
    to: "-1001:topic:77",
    get confirmDelete() {
      return confirmed("default:-1001:topic:77");
    },
  };
  it("requires its own switch and direct administrator confirmation of exactly one eligible topic", async () => {
    cfg.channels!.telegram!.actions = { manageForumTopics: true, deleteMessage: true };
    await expect(invoke("thread-delete", deletion, admin)).rejects.toThrow(/deleteForumTopic/);
    cfg.channels!.telegram!.actions = { deleteForumTopic: true };
    for (const context of [
      { ...admin, ...trusted },
      { ...admin, gatewayClientScopes: ["operator.write"] },
    ]) {
      await expect(invoke("thread-delete", deletion, context)).rejects.toThrow(/administrator/);
    }
    for (const change of [
      { to: "-1001:topic:1", confirmDelete: confirmed("default:-1001:topic:1") },
      { to: "-1001:direct-topic:77" },
      { to: "-1001" },
      { chatId: "-1002" },
      { message_thread_id: 78 },
      { thread_id: 78 },
      { confirmDelete: confirmed("other:-1001:topic:77") },
      { to: "-1001:topic:78" },
      { confirmDelete: undefined },
    ]) {
      await expect(invoke("thread-delete", { ...deletion, ...change }, admin)).rejects.toThrow();
    }
    expect(requests).toEqual([]);
  });

  it("does not replay topic creation after the server receives it but drops the response", async () => {
    cfg.channels!.telegram!.actions = { createForumTopic: true };
    fixture.handleRequest = (method, _fields, res) => {
      if (method !== "createForumTopic") {
        return false;
      }
      res.destroy();
      return true;
    };
    await expect(invoke("topic-create", { chatId: "-1001", name: "Planning" })).rejects.toThrow(
      /did not confirm topic creation/,
    );
    expect(requests.map(({ method }) => method)).toEqual(["createForumTopic"]);
  });

  const privateDeletionKey = (accountId: string, threadId: number, botUserId: number) =>
    telegramTopicDeletionKey(
      accountId,
      "456",
      threadId,
      botUserId,
      cfg.channels!.telegram!.apiRoot,
    );

  function interruptTopicHistoryScan() {
    const local = getTelegramRuntime().state;
    const open = local.openKeyedStoreV2.bind(local);
    const queries: string[][] = [];
    const spy = vi.spyOn(local, "openKeyedStoreV2").mockImplementation((opts, authority) => {
      const store = open(opts, authority);
      if (opts.namespace === "telegram.topic-discovery") {
        vi.spyOn(store, "entriesInKeyRange").mockRejectedValue(new Error("History unavailable"));
        const lookup = store.lookupMany.bind(store);
        vi.spyOn(store, "lookupMany").mockImplementation((keys) => {
          queries.push([...keys]);
          return lookup(keys);
        });
      }
      return store;
    });
    return { queries, restore: () => spy.mockRestore() };
  }

  it("keeps the current address when legacy deletion history cannot be read", async () => {
    cfg.channels!.telegram!.allowFrom = ["456"];
    const accountId = "default";
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId });
    const local = getTelegramRuntime().state;
    const cache = local.openKeyedStoreV2({
      namespace: `telegram.topic-name-cache.${scope.cacheId}`,
      maxEntries: 2048,
    });
    await cache.register("456:77", {
      name: "Earlier",
      observedByBotId: 123456,
      observedAt: 16,
      updatedAt: 17,
    });
    resetTelegramTopicNameCacheForTest();
    const target = "456:topic:77";
    const history = interruptTopicHistoryScan();
    try {
      expect(await listCurrentTopic(target)).toEqual(
        expect.objectContaining({
          threads: [{ target, threadId: "77", thread: { source: "session" } }],
        }),
      );
      const deletionKey = privateDeletionKey(accountId, 77, 123456);
      await openTelegramTopicProgress().register(deletionKey, true);
      expect(await listCurrentTopic(target)).toMatchObject({ threads: [] });
      expect(history.queries).toEqual([[deletionKey], [deletionKey]]);
      await expect(readTelegramTopicSnapshot("456", scope, "dm")).rejects.toThrow(
        "History unavailable",
      );
    } finally {
      history.restore();
    }
    expect(requests).toEqual([]);
  });

  it("applies the directory limit after omitting unverified topics", async () => {
    const accountId = "default";
    cfg.channels!.telegram!.direct = { "456": { topics: { "77": {}, "78": {}, "79": {} } } };
    const store = openTelegramTopicProgress();
    const bad = privateDeletionKey(accountId, 77, 123456);
    await store.register(bad, { displayUntil: 1 });
    await store.register(privateDeletionKey(accountId, 78, 123456), true);
    const list = () =>
      listTelegramDirectoryPeersFromConfig({ cfg, accountId, query: "topics:456", limit: 1 });
    expect((await list()).map(({ id }) => id)).toEqual(["456:topic:79"]);
    await store.delete(bad);
    expect((await list()).map(({ id }) => id)).toEqual(["456:topic:77"]);
    expect(requests).toEqual([]);
  });

  it("checks only configured keys in deletion history before applying the topic limit", async () => {
    const accountId = "default";
    cfg.channels!.telegram!.direct = {
      "456": { topics: { "77": {}, "78": {}, "79": {}, "80": { enabled: false } } },
    };
    const key = (id: number) => privateDeletionKey(accountId, id, 123456);
    const progress = openTelegramTopicProgress();
    const cache = await observeTelegramTopicForDeletion(
      "456",
      77,
      resolveTelegramTopicNameCacheScope({ cfg, accountId }),
    );
    await progress.register(key(77), { cleanup: { accountId, cache, bindings: [] } });
    await progress.register(key(78), { retainedBinding: true });
    await progress.register(privateDeletionKey(accountId, 79, 654321), true);
    const history = interruptTopicHistoryScan();
    try {
      expect(
        await listTelegramDirectoryPeersFromConfig({
          cfg,
          accountId,
          query: "topics:456",
          limit: 1,
        }),
      ).toEqual([{ kind: "user", id: "456:topic:79", threadOwnerId: "123456." + endpointId() }]);
      expect(history.queries).toEqual([[key(77), key(78), key(79)]]);
    } finally {
      history.restore();
    }
    expect(requests).toEqual([]);
  });

  const forumDeletionKey = (chatId: string, threadId: number) =>
    telegramTopicDeletionKey(
      "default",
      chatId,
      threadId,
      undefined,
      cfg.channels!.telegram!.apiRoot,
    );

  it("reads every deletion page for the requested forum only", async () => {
    const store = openTelegramTopicProgress();
    const ids = Array.from({ length: 257 }, (_, index) => index + 2);
    for (const id of ids) {
      await store.register(forumDeletionKey("-1001", id), true);
    }
    await store.register(forumDeletionKey("-1002", 800), true);
    expect((await readDeletedTelegramTopics("default", "-1001", cfg)).deleted).toEqual(
      new Set(ids),
    );
  });

  it("checks Telegram deletion rights, preserves an uncertain outcome and records a confirmed deletion once", async () => {
    cfg.channels!.telegram!.actions = { deleteForumTopic: true, deleteMessage: false };
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
    await recordTopicCreation(
      "-1001",
      77,
      { name: "Planning", creatorUserId: 654321 },
      scope,
      "inbound",
    );
    let allowed = false;
    let loseResponse = false;
    fixture.responseFor = (method) => {
      if (method === "getChat") {
        return { id: -1001, type: "supergroup", is_forum: true };
      }
      if (method === "getChatMember") {
        return { status: "administrator", can_delete_messages: allowed };
      }
      return method === "deleteForumTopic" ? true : undefined;
    };
    fixture.handleRequest = (method, _fields, res) => {
      if (method === "deleteForumTopic" && loseResponse) {
        res.destroy();
        return true;
      }
      return false;
    };
    const remove = () => invoke("thread-delete", deletion, admin);
    await expect(remove()).rejects.toThrow(/delete messages/);
    expect(requests.map((r) => r.method)).toEqual(["getChat", "getChatMember"]);
    allowed = true;
    await expect(
      invoke("thread-delete", deletion, {
        ...admin,
        assertDirectAdapterHandoff() {
          throw new Error("operator permission revoked");
        },
      }),
    ).rejects.toThrow(/permission revoked/);
    expect(requests.some((r) => r.method === "deleteForumTopic")).toBe(false);
    loseResponse = true;
    await expect(remove()).rejects.toThrow(/did not confirm/);
    expect(requests.filter((r) => r.method === "deleteForumTopic")).toHaveLength(1);
    expect((await readDeletedTelegramTopics("default", "-1001", cfg)).deleted).toEqual(new Set());
    expect(await getTopicMetadata("-1001", 77, scope)).toMatchObject({
      name: "Planning",
      creatorUserId: 654321,
    });
    cfg.channels!.telegram!.groups = { "-1001": { allowFrom: ["456"] } };
    expect(await listCurrentTopic("-1001:topic:77")).toMatchObject({
      threads: [{ target: "-1001:topic:77", label: "Planning" }],
    });
    loseResponse = false;
    expect((await remove()).details).toMatchObject({
      deleted: true,
      chatId: "-1001",
      threadId: 77,
    });
    expect(requests.at(-1)).toEqual({
      method: "deleteForumTopic",
      fields: { chat_id: "-1001", message_thread_id: 77 },
    });
    resetTelegramTopicNameCacheForTest();
    expect(await getTopicMetadata("-1001", 77, scope)).toBeUndefined();
    expect((await remove()).details).toMatchObject({ alreadyDeleted: true });
    expect(requests.filter((r) => r.method === "deleteForumTopic")).toHaveLength(2);
    expect((await readDeletedTelegramTopics("default", "-1001", cfg)).deleted).toEqual(
      new Set([77]),
    );
    expect((await readDeletedTelegramTopics("other", "-1001", cfg)).deleted).toEqual(new Set([77]));
    expect(await listCurrentTopic("-1001:topic:77")).toMatchObject({ threads: [] });
  });

  function failDeletionWrite(failure: "record" | "cache") {
    const failRecord = vi.fn(async () => {
      throw new Error("storage unavailable");
    });
    const failRemoval = vi.fn(async () => {
      throw new Error("cache unavailable");
    });
    const local = getTelegramRuntime().state;
    const open = local.openKeyedStoreV2.bind(local);
    const spy = vi.spyOn(local, "openKeyedStoreV2").mockImplementation((opts, authority) => {
      const store = open(opts, authority);
      if (failure === "record" && opts.namespace === "telegram.topic-discovery") {
        vi.spyOn(store, "register").mockImplementationOnce(failRecord);
      }
      if (failure === "cache" && opts.namespace.startsWith("telegram.topic-name-cache.")) {
        vi.spyOn(store, "compareAndApply").mockImplementationOnce(failRemoval);
      }
      return store;
    });
    return { spy, failRemoval, failRecord };
  }

  it.for(["confirmed", "lost", "revoked", "unrecorded", "cleanup"] as const)(
    "shares overlapping forum deletion across accounts (%s)",
    async (outcome, { signal }) => {
      const telegram = cfg.channels!.telegram!;
      telegram.actions = { deleteForumTopic: true };
      telegram.accounts = { other: { botToken: "654321:other", apiRoot: telegram.apiRoot + "/" } };
      const held = { arrived: createDeferred<void>(), release: createDeferred<void>() };
      const admitted = createDeferred<void>();
      fixture.responseFor = (method) => {
        if (method === "getChat") {
          return { id: -1001, type: "supergroup", is_forum: true };
        }
        if (method === "getChatMember") {
          fixture.requestHold = held;
          return { status: "administrator", can_delete_messages: true };
        }
        return true;
      };
      fixture.handleRequest = (method, _fields, res) => {
        if (method !== "deleteForumTopic" || outcome !== "lost") {
          return false;
        }
        res.destroy();
        return true;
      };
      if (outcome === "cleanup") {
        const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
        await updateTopicMetadata("-1001", 77, { name: "Budget" }, scope, "edit", "observe");
        resetTelegramTopicNameCacheForTest();
      }
      const failure =
        outcome === "unrecorded"
          ? failDeletionWrite("record")
          : outcome === "cleanup"
            ? failDeletionWrite("cache")
            : undefined;
      const first = invoke("thread-delete", deletion, admin);
      let second: ReturnType<typeof invoke> | undefined;
      let revoked = false;
      try {
        await withinTest(
          awaitGateBeforeSettlement(held.arrived.promise, first, "First delete skipped"),
          signal,
        );
        second = invoke(
          "thread-delete",
          { to: deletion.to, confirmDelete: confirmed("other:" + deletion.to) },
          {
            ...admin,
            accountId: "other",
            assertDirectAdapterHandoff() {
              if (revoked) {
                throw new Error("Second operator revoked");
              }
              admitted.resolve();
            },
          },
        );
        await withinTest(
          awaitGateBeforeSettlement(admitted.promise, second, "Second delete skipped"),
          signal,
        );
        revoked = outcome === "revoked";
        held.release.resolve();
        const results = await Promise.allSettled([first, second]);
        expect(requests.map((r) => r.method)).toEqual([
          "getChat",
          "getChatMember",
          "deleteForumTopic",
        ]);
        if (outcome === "lost") {
          for (const result of results) {
            expect(result).toMatchObject({
              status: "rejected",
              reason: { message: expect.stringContaining("did not confirm") },
            });
          }
        } else {
          expect(results[0]).toMatchObject({
            status: "fulfilled",
            value: { details: { deleted: true } },
          });
          expect(results[1]).toMatchObject(
            revoked
              ? { status: "rejected", reason: { message: "Second operator revoked" } }
              : { status: "fulfilled", value: { details: { alreadyDeleted: true } } },
          );
        }
        if (failure) {
          const missing = outcome === "unrecorded";
          expect(failure.failRecord).toHaveBeenCalledTimes(missing ? 1 : 0);
          expect(failure.failRemoval).toHaveBeenCalledTimes(missing ? 0 : 1);
          const stop = /could not record the deletion.*Do not repeat.*Verify the topic/;
          expect(results[0]).toMatchObject({
            value: {
              details: {
                warning: expect.stringMatching(missing ? stop : /retry local cleanup only/),
              },
            },
          });
          expect(results[1]).toMatchObject({
            value: {
              details: {
                warning: expect.stringMatching(missing ? stop : /Check the original request/),
              },
            },
          });
        }
        expect((await readDeletedTelegramTopics("other", "-1001", cfg)).deleted).toEqual(
          new Set(outcome === "lost" || outcome === "unrecorded" ? [] : [77]),
        );
      } finally {
        held.release.resolve();
        await Promise.allSettled([first, second]);
        failure?.spy.mockRestore();
      }
    },
  );

  it("shares forum deletion across accounts without transferring pending cleanup", async () => {
    const telegram = cfg.channels!.telegram!;
    telegram.actions = { deleteForumTopic: true };
    telegram.groups = { "-1001": { topics: { "77": {}, "78": {} } } };
    telegram.accounts = { other: { botToken: "654321:other", apiRoot: telegram.apiRoot + "/" } };
    fixture.responseFor = (method) =>
      method === "getChat"
        ? { id: -1001, type: "supergroup", is_forum: true }
        : method === "getChatMember"
          ? { status: "administrator", can_delete_messages: true }
          : true;
    const runtime = getTelegramRuntime();
    const targetSessionKey = "agent:main:subagent:shared";
    for (const accountId of ["default", "other"]) {
      await persistBindingMutation({
        runtime,
        accountId,
        persist: true,
        reason: "bind",
        throwOnError: true,
        binding: {
          accountId,
          topicEndpoint: endpointId(),
          conversationId: deletion.to,
          targetKind: "subagent",
          targetSessionKey,
          boundAt: Date.now(),
          lastActivityAt: Date.now(),
        },
      });
    }
    const open = (accountId: string) =>
      createTelegramThreadBindingManager({ cfg, accountId, enableSweeper: false });
    const owner = await open("default");
    let other = await open("other");
    try {
      expect(other.listBySessionKey(targetSessionKey)).toHaveLength(1);
      vi.spyOn(owner, "unbindConversation").mockRejectedValueOnce(new Error("store busy"));
      const first = await invoke("thread-delete", deletion, admin);
      expect(first.details).toMatchObject({
        deleted: true,
        warning: expect.stringContaining("retry local cleanup"),
      });
      expect(other.getByConversationId(deletion.to)).toBeUndefined();
      expect(other.listBySessionKey(targetSessionKey)).toEqual([]);
      expect(await other.touchConversation(deletion.to)).toBeNull();
      const retry = await invoke(
        "thread-delete",
        { to: deletion.to, confirmDelete: confirmed("other:" + deletion.to) },
        { ...admin, accountId: "other" },
      );
      expect(retry.details).toMatchObject({
        alreadyDeleted: true,
        warning: expect.stringContaining("original account"),
      });
      expect(await loadBindingsFromStore(runtime, "default")).toHaveLength(1);
      expect(await loadBindingsFromStore(runtime, "other")).toHaveLength(1);
      expect(
        await listTelegramDirectoryGroupsLive({
          cfg,
          accountId: "other",
          query: "topics:-1001",
          limit: 1,
        }),
      ).toEqual([{ kind: "group", id: "-1001:topic:78", threadOwnerId: endpointId() }]);
      const settled = await invoke("thread-delete", deletion, admin);
      expect(settled.details).not.toHaveProperty("warning");
      expect(await loadBindingsFromStore(runtime, "default")).toEqual([]);
      await other.stop();
      resetPluginStateStoreForTests();
      other = await open("other");
      expect(other.listBindings()).toEqual([]);
      expect(await loadBindingsFromStore(runtime, "other")).toHaveLength(1);
      expect(requests.filter(({ method }) => method === "deleteForumTopic")).toHaveLength(1);
    } finally {
      await other.stop();
      await owner.stop();
    }
  });

  it.each(["persistent", "transient", "stopped"] as const)(
    "removes only a confirmed topic binding and filters its configured address (manager %s)",
    async (mode) => {
      const running = mode !== "stopped";
      cfg.channels!.telegram!.actions = { deleteForumTopic: true };
      cfg.channels!.telegram!.groups = { "-1001": { topics: { "77": {}, "78": {} } } };
      fixture.responseFor = (method) =>
        method === "getChat"
          ? { id: -1001, type: "supergroup", is_forum: true }
          : method === "getChatMember"
            ? { status: "administrator", can_delete_messages: true }
            : true;
      const runtime = getTelegramRuntime();
      const accountId = "default";
      const sibling = "-1001:topic:78";
      const keep = [sibling, "-1001:direct-topic:77", "-1002:topic:77", "telegram:other:-1001:77"];
      const aliases = [
        deletion.to,
        "-1001:77",
        "telegram:group:-1001:topic:77",
        "tg:default:group:-1001:Topic:77",
      ];
      const all = [...keep, ...aliases];
      for (const [owner, conversationId] of [
        ...all.map((id) => [accountId, id] as const),
        ["other", deletion.to] as const,
      ]) {
        await persistBindingMutation({
          runtime,
          accountId: owner,
          persist: true,
          reason: "bind",
          throwOnError: true,
          binding: {
            accountId: owner,
            topicEndpoint: endpointId(),
            conversationId,
            targetKind: "subagent",
            targetSessionKey: "agent:main:subagent:task",
            boundAt: Date.now(),
            lastActivityAt: Date.now(),
          },
        });
      }
      if (mode === "transient") {
        await telegramThreadBindingSupport.createManager!({ cfg, accountId });
      } else if (mode === "persistent") {
        await createTelegramThreadBindingManager({ cfg, accountId, enableSweeper: false });
      }
      const manager = getTelegramThreadBindingManager(accountId);
      try {
        expect(Boolean(manager)).toBe(running);
        if (manager) {
          expect(manager.shouldPersistMutations()).toBe(mode === "persistent");
          expect(manager.listBindings()).toHaveLength(all.length);
          const failOnce = vi
            .spyOn(manager, "unbindConversation")
            .mockRejectedValueOnce(new Error("binding store unavailable"));
          const result = await invoke("thread-delete", deletion, admin);
          expect(result.details).toMatchObject({
            deleted: true,
            warning: expect.stringMatching(/binding.*retry local cleanup only/),
          });
          failOnce.mockRestore();
        }
        const settled = await invoke("thread-delete", deletion, admin);
        expect(settled.details).toMatchObject(
          running ? { alreadyDeleted: true } : { deleted: true },
        );
        expect(settled.details).not.toHaveProperty("warning");
        expect(requests.filter((r) => r.method === "deleteForumTopic")).toHaveLength(1);
        if (manager) {
          expect(new Set(manager.listBindings().map((b) => b.conversationId))).toEqual(
            new Set(keep),
          );
        }
        expect(
          new Set((await loadBindingsFromStore(runtime, accountId)).map((b) => b.conversationId)),
        ).toEqual(new Set(keep));
        expect(
          (await loadBindingsFromStore(runtime, "other")).map((b) => b.conversationId),
        ).toEqual([deletion.to]);
        expect(
          await listTelegramDirectoryGroupsLive({
            cfg,
            accountId,
            query: "topics:-1001",
            limit: 1,
          }),
        ).toEqual([{ kind: "group", id: sibling, threadOwnerId: endpointId() }]);
        const listing = await prepareTelegramThreadListing({
          cfg,
          accountId,
          agentId: "main",
          parent: "-1001",
          ...directoryContext,
        });
        expect(listing.resolve({ target: deletion.to })).toBeUndefined();
        expect(listing.entries.map((row) => row.id)).toEqual([sibling]);
      } finally {
        await manager?.stop();
      }
      const restarted = await createTelegramThreadBindingManager({
        cfg,
        accountId,
        enableSweeper: false,
      });
      try {
        expect(new Set(restarted.listBindings().map((binding) => binding.conversationId))).toEqual(
          new Set(keep),
        );
      } finally {
        await restarted.stop();
      }
    },
  );

  it.each([1, 2])(
    "resumes forum cleanup in the original store after cache write %i fails",
    async (failedWrite) => {
      cfg.channels!.telegram!.actions = { deleteForumTopic: true };
      fixture.responseFor = (method) =>
        method === "getChat"
          ? { id: -1001, type: "supergroup", is_forum: true }
          : method === "getChatMember"
            ? { status: "administrator", can_delete_messages: true }
            : true;
      const seed = async (name: string, creatorUserId: number) => {
        const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
        await recordTopicCreation("-1001", 77, { name, creatorUserId }, scope, "inbound");
        resetTelegramTopicNameCacheForTest();
        return scope;
      };
      const original = await seed("Planning", 111);
      const local = getTelegramRuntime().state;
      const open = local.openKeyedStoreV2.bind(local);
      let writes = 0;
      const interrupt = vi
        .spyOn(local, "openKeyedStoreV2")
        .mockImplementation((options, authority) => {
          const store = open(options, authority);
          if (
            options.namespace.startsWith("telegram.topic-name-cache.") &&
            ++writes === failedWrite
          ) {
            vi.spyOn(store, "compareAndApply").mockRejectedValueOnce(
              new Error("cache unavailable"),
            );
          }
          return store;
        });
      try {
        expect((await invoke("thread-delete", deletion, admin)).details).toMatchObject({
          deleted: true,
          warning: expect.stringMatching(/cached.*retry local cleanup only/),
        });
      } finally {
        interrupt.mockRestore();
        resetTelegramTopicNameCacheForTest();
      }
      cfg.session = { store: path.join(state.stateDir, "another-agent", "sessions.json") };
      const moved = await seed("Separate store", 222);
      expect(moved.cacheId).not.toBe(original.cacheId);
      const replay = (await invoke("thread-delete", deletion, admin)).details;
      expect(replay).toMatchObject({ alreadyDeleted: true });
      expect(replay).not.toHaveProperty("warning");
      resetTelegramTopicNameCacheForTest();
      expect.soft(await getTopicMetadata("-1001", 77, original)).toBeUndefined();
      expect.soft(await getTopicMetadata("-1001", 77, moved)).toMatchObject({
        name: "Separate store",
        creatorUserId: 222,
      });
      expect(requests.map((r) => r.method)).toEqual([
        "getChat",
        "getChatMember",
        "deleteForumTopic",
      ]);
    },
  );

  it.each([
    "complete",
    "interrupted",
    "resume",
    "moved account",
    "queued touch",
    "cache refresh",
    "same title",
  ])("retries private cleanup only against the original bot state (%s)", async (mode) => {
    const telegram = cfg.channels!.telegram!;
    telegram.actions = { deleteForumTopic: true };
    fixture.responseFor = (method) => (method === "getChat" ? { id: 456, type: "private" } : true);
    const accountId = "default";
    const conversationId = "456:topic:77";
    const runtime = getTelegramRuntime();
    telegram.botToken = "123456:original";
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId });
    const save = async (name: string, boundAt: number, botUserId: number) => {
      const activeScope = resolveTelegramTopicNameCacheScope({ cfg, accountId });
      await updateTopicMetadata("456", 77, { name }, activeScope, "edit", "observe");
      await persistBindingMutation({
        runtime,
        persist: true,
        accountId,
        reason: "bind",
        throwOnError: true,
        binding: {
          accountId,
          conversationId,
          botUserId,
          topicEndpoint: endpointId(),
          targetKind: "session",
          targetSessionKey: "agent:main:main",
          boundAt,
          lastActivityAt: boundAt,
        },
      });
      resetTelegramTopicNameCacheForTest();
    };
    const remove = () =>
      invoke(
        "thread-delete",
        { to: conversationId, confirmDelete: confirmed("default:bot:123456:456:topic:77") },
        admin,
      );
    const now = Date.now();
    await save("Original", now, 123456);
    const live =
      mode === "queued touch"
        ? await createTelegramThreadBindingManager({ cfg, accountId, enableSweeper: false })
        : undefined;
    if (live) {
      expect(live.getByConversationId(conversationId)?.boundAt).toBe(now);
      const unbind = live.unbindConversation;
      vi.spyOn(live, "unbindConversation").mockImplementationOnce(async (params) => {
        await live.touchConversation(conversationId, now + 10);
        return unbind(params);
      });
    }
    const open = runtime.state.openKeyedStoreV2.bind(runtime.state);
    const fail = vi
      .spyOn(runtime.state, "openKeyedStoreV2")
      .mockImplementation((opts, authority) => {
        const store = open(opts, authority);
        if (
          mode !== "complete" &&
          (opts.namespace.startsWith("telegram.topic-name-cache.") ||
            opts.namespace === "telegram.thread-bindings")
        ) {
          const unavailable = new Error("local cleanup interrupted");
          vi.spyOn(store, "delete").mockRejectedValue(unavailable);
          vi.spyOn(store, "compareAndApply").mockRejectedValue(unavailable);
        }
        return store;
      });
    try {
      const first = (await remove()).details;
      expect(first).toMatchObject({ deleted: true });
      if (mode === "complete") {
        expect(first).not.toHaveProperty("warning");
      } else {
        expect(first).toMatchObject({
          warning: expect.stringMatching(/cached.*binding.*retry local cleanup/),
        });
      }
      if (live) {
        expect(live.unbindConversation).toHaveBeenCalledOnce();
        expect(live.getByConversationId(conversationId)).toBeUndefined();
        expect(live.listBindings()).toEqual([]);
        expect(await live.touchConversation(conversationId)).toBeNull();
      }
    } finally {
      fail.mockRestore();
      await live?.stop();
      resetTelegramTopicNameCacheForTest();
    }
    expect((await readDeletedTelegramTopics(accountId, "456", cfg)).deleted).toEqual(new Set([77]));
    if (mode === "cache refresh") {
      expect((await getTopicMetadata("456", 77, scope))?.name).toBe("Original");
      resetTelegramTopicNameCacheForTest();
    }
    const replaced = mode === "complete" || mode === "interrupted" || mode === "same title";
    const replacementName = mode === "same title" ? "Original" : "Replacement";
    if (replaced) {
      telegram.botToken = "654321:replacement";
      await save(replacementName, now + 1, 654321);
    }
    if (mode === "moved account") {
      cfg.session = { store: path.join(state.stateDir, "other-agent", "sessions.json") };
    }
    const current = resolveTelegramTopicNameCacheScope({ cfg, accountId });
    if (mode === "moved account") {
      expect(current.cacheId).not.toBe(scope.cacheId);
      await updateTopicMetadata("456", 77, { name: "Separate store" }, current, "edit", "observe");
    }
    const manager = await createTelegramThreadBindingManager({
      cfg,
      accountId,
      enableSweeper: false,
    });
    try {
      telegram.botToken = "123456:rotated";
      expect(manager.getByConversationId(conversationId)).toBeUndefined();
      expect(manager.listBySessionKey("agent:main:main")).toEqual([]);
      const replay = (await remove()).details;
      expect(replay).toMatchObject({ alreadyDeleted: true });
      expect(replay).not.toHaveProperty("warning");
      resetTelegramTopicNameCacheForTest();
      telegram.botToken = "654321:replacement";
      if (mode === "moved account") {
        expect((await getTopicMetadata("456", 77, current))?.name).toBe("Separate store");
      }
      const expected = replaced ? [now + 1] : [];
      expect
        .soft((await getTopicMetadata("456", 77, replaced ? current : scope))?.name)
        .toBe(replaced ? replacementName : undefined);
      expect.soft(manager.listBindings().map((b) => b.boundAt)).toEqual(expected);
      expect
        .soft((await loadBindingsFromStore(runtime, accountId)).map((b) => b.boundAt))
        .toEqual(expected);
      expect(requests.map((r) => r.method)).toEqual(["getChat", "deleteForumTopic"]);
    } finally {
      await manager.stop();
    }
  });

  it.each([
    ["previous bot", 654321],
    ["unattributed before replacement", 654321],
    ["unattributed after upgrade", 123456],
  ] as const)(
    "preserves private bindings and reports unknown ownership (%s)",
    async (origin, botUserId) => {
      const telegram = cfg.channels!.telegram!;
      telegram.actions = { deleteForumTopic: true };
      telegram.botToken = "123456:original";
      fixture.responseFor = (method) =>
        method === "getChat" ? { id: 456, type: "private" } : true;
      const accountId = "default";
      const conversationId = "456:topic:77";
      const runtime = getTelegramRuntime();
      const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId });
      const savedScope =
        origin === "previous bot"
          ? scope
          : resolveTelegramAccountTopicCacheScope(
              resolveStorePath(cfg.session?.store, { agentId: "main" }),
              accountId,
            );
      await updateTopicMetadata(456, 77, { name: "Original" }, savedScope);
      const row = {
        accountId,
        conversationId,
        targetKind: "session" as const,
        targetSessionKey: "agent:main:main",
        boundAt: Date.now(),
        lastActivityAt: Date.now(),
        ...(origin === "previous bot" ? { botUserId: 123456, topicEndpoint: endpointId() } : {}),
      };
      await persistBindingMutation({
        runtime,
        persist: true,
        accountId,
        reason: "bind",
        throwOnError: true,
        binding: row,
      });
      resetTelegramTopicNameCacheForTest();
      if (botUserId === 654321) {
        telegram.botToken = "654321:replacement";
      }
      const manager = await createTelegramThreadBindingManager({
        cfg,
        accountId,
        enableSweeper: false,
      });
      try {
        const remove = () =>
          invoke(
            "thread-delete",
            {
              to: conversationId,
              confirmDelete: confirmed(`default:bot:${botUserId}:456:topic:77`),
            },
            admin,
          );
        const result = (await remove()).details;
        const replay = (await remove()).details;
        expect(result).toMatchObject({ deleted: true });
        expect(replay).toMatchObject({ alreadyDeleted: true });
        for (const details of [result, replay]) {
          if (origin === "previous bot") {
            expect(details).not.toHaveProperty("warning");
          } else {
            expect(details).toMatchObject({
              warning: expect.stringMatching(/without a bot ID.*before detaching/i),
            });
            expect(details).not.toMatchObject({
              warning: expect.stringContaining("retry local cleanup"),
            });
          }
        }
        const key = privateDeletionKey(accountId, 77, botUserId);
        expect(await topicProgress.readTelegramTopicDeletions([key])).toEqual(new Set([key]));
        expect(requests.map((r) => r.method)).toEqual(["getChat", "deleteForumTopic"]);
        resetTelegramTopicNameCacheForTest();
        const saved = await runtime.state
          .openKeyedStoreV2({
            namespace: `telegram.topic-name-cache.${scope.cacheId}`,
            maxEntries: 2048,
          })
          .lookup(origin === "previous bot" ? scope.topicEndpoint + ".123456/456:77" : "456:77");
        expect.soft(saved).toMatchObject({ name: "Original" });
        if (origin === "previous bot") {
          expect.soft(await getTopicMetadata(456, 77, scope)).toMatchObject({ name: "Original" });
        } else {
          expect.soft(saved).not.toHaveProperty("botUserId");
          expect.soft(await getTopicMetadata(456, 77, scope)).toBeUndefined();
        }
        expect.soft(listBindingsForAccount(accountId)).toMatchObject([row]);
        expect.soft(manager.getByConversationId(conversationId)).toBeUndefined();
        expect.soft(manager.listBySessionKey(row.targetSessionKey)).toEqual([]);
        expect.soft(await loadBindingsFromStore(runtime, accountId)).toMatchObject([row]);
      } finally {
        await manager.stop();
      }
    },
  );

  it.each([false, true])(
    "clears a failed private title write on deletion with stored data %s",
    async (persisted) => {
      const telegram = cfg.channels!.telegram!;
      telegram.actions = { deleteForumTopic: true };
      telegram.botToken = "123456:fixture";
      fixture.responseFor = (method) =>
        method === "getChat" ? { id: 456, type: "private" } : true;
      const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
      if (persisted) {
        await updateTopicMetadata(456, 77, { name: "First" }, scope);
        resetTelegramTopicNameCacheForTest();
      }
      const stateApi = getTelegramRuntime().state;
      const open = stateApi.openKeyedStoreV2.bind(stateApi);
      const intercept = vi
        .spyOn(stateApi, "openKeyedStoreV2")
        .mockImplementation((opts, authority) => {
          const store = open(opts, authority);
          if (opts.namespace.startsWith("telegram.topic-name-cache.")) {
            vi.spyOn(store, "register").mockRejectedValueOnce(new Error("write unavailable"));
          }
          return store;
        });
      try {
        await expect(updateTopicMetadata(456, 77, { name: "Updated" }, scope)).rejects.toThrow(
          "write unavailable",
        );
      } finally {
        intercept.mockRestore();
      }
      expect((await readTelegramTopicSnapshot("456", scope)).get(77)?.name).toBe("Updated");
      const result = await invoke(
        "thread-delete",
        {
          to: "456:topic:77",
          confirmDelete: confirmed("default:bot:123456:456:topic:77"),
        },
        admin,
      );
      expect(result.details).not.toHaveProperty("warning");
      expect.soft((await readTelegramTopicSnapshot("456", scope)).has(77)).toBe(false);
      expect.soft(await getTopicMetadata(456, 77, scope)).toBeUndefined();
      resetTelegramTopicNameCacheForTest();
      expect(await getTopicMetadata(456, 77, scope)).toBeUndefined();
      expect(requests.map((r) => r.method)).toEqual(["getChat", "deleteForumTopic"]);
    },
  );

  it("stops a revoked current listing after checking the deletion record", async () => {
    cfg.channels!.telegram!.groups = { "-1001": { allowFrom: ["456"] } };
    const local = getTelegramRuntime().state;
    const open = local.openKeyedStoreV2.bind(local);
    let current = true;
    const spy = vi.spyOn(local, "openKeyedStoreV2").mockImplementation((opts, authority) => {
      const store = open(opts, authority);
      if (opts.namespace === "telegram.topic-discovery") {
        const lookup = store.lookupMany.bind(store);
        vi.spyOn(store, "lookupMany").mockImplementationOnce(async (...args) => {
          const deleted = await lookup(...args);
          current = false;
          return deleted;
        });
      }
      return store;
    });
    try {
      await expect(
        listCurrentTopic("-1001:topic:77", "default", () => {
          if (!current) {
            throw new Error("Listing permission revoked");
          }
        }),
      ).rejects.toThrow(/Listing permission revoked/);
      expect(requests).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([false, true])(
    "scopes new private activity without claiming a legacy name (deleted %s)",
    async (deleted) => {
      const telegram = cfg.channels!.telegram!;
      const accountId = "default";
      const scopeFor = (token: string) => {
        telegram.botToken = token;
        return resolveTelegramTopicNameCacheScope({ cfg, accountId });
      };
      const scope = scopeFor("123456:original");
      const cache = getTelegramRuntime().state.openKeyedStoreV2({
        namespace: `telegram.topic-name-cache.${scope.cacheId}`,
        maxEntries: 2048,
      });
      await cache.register("456:77", { name: "Earlier", updatedAt: 17 });
      const read = async (token: string) =>
        (await readTelegramTopicSnapshot("456", scopeFor(token), "dm")).get(77);

      await getTopicMetadata("456", 77, scope, "observe");
      resetTelegramTopicNameCacheForTest();
      const current = await read("123456:rotated");
      expect(current).toMatchObject({ observedAt: expect.any(Number) });
      expect(current?.name).toBeUndefined();
      expect(await cache.lookup("456:77")).toEqual({
        name: "Earlier",
        updatedAt: 17,
        retiredOn: [scope.topicEndpoint],
      });
      expect(await cache.lookup(`${scope.topicEndpoint}.123456/456:77`)).toMatchObject({
        name: "Earlier",
        observedByBotId: 123456,
        observedAt: current?.observedAt,
      });
      expect(current?.botUserId).toBeUndefined();
      expect.soft(await read("654321:new")).toBeUndefined();
      const other = scopeFor("654321:new");
      await forgetTelegramTopic(
        "456",
        77,
        await observeTelegramTopicForDeletion("456", 77, other),
        other.topicEndpoint,
        other.botUserId,
      );
      resetTelegramTopicNameCacheForTest();
      expect.soft(await read("123456:again")).toEqual(current);
      if (deleted) {
        await forgetTelegramTopic(
          "456",
          77,
          await observeTelegramTopicForDeletion("456", 77, scope),
          scope.topicEndpoint,
          scope.botUserId,
        );
        resetTelegramTopicNameCacheForTest();
        expect(await read("123456:again")).toBeUndefined();
        expect(await cache.lookup("456:77")).toMatchObject({
          name: "Earlier",
          retiredOn: [scope.topicEndpoint],
        });
      }
      const fresh = await getTopicMetadata("456", 77, other, "observe");
      expect(fresh).toMatchObject({ botUserId: 654321, observedAt: expect.any(Number) });
      expect(fresh?.name).toBeUndefined();
      expect(requests).toEqual([]);
    },
  );

  it.each([false, true])(
    "keeps deleted unowned labels out of replacement bot discovery (observed %s)",
    async (observed) => {
      const telegram = cfg.channels!.telegram!;
      telegram.actions = { deleteForumTopic: true };
      telegram.botToken = "123456:original";
      fixture.responseFor = (method) =>
        method === "getChat" ? { id: 456, type: "private" } : true;
      const accountId = "default";
      const original = resolveTelegramTopicNameCacheScope({ cfg, accountId });
      const cache = getTelegramRuntime().state.openKeyedStoreV2({
        namespace: `telegram.topic-name-cache.${original.cacheId}`,
        maxEntries: 2048,
      });
      const old = { name: "Earlier", updatedAt: 17, ...(observed ? { observedAt: 16 } : {}) };
      await cache.register("456:77", old);
      const list = async () =>
        (
          await prepareTelegramThreadListing({
            cfg,
            accountId,
            agentId: "main",
            parent: "456",
            ...directoryContext,
          })
        ).entries;
      expect(await list()).toEqual([]);
      expect(await cache.lookup("456:77")).toEqual(old);
      const privateDeletion = await invoke(
        "thread-delete",
        { to: "456:topic:77", confirmDelete: confirmed("default:bot:123456:456:topic:77") },
        admin,
      );
      expect(privateDeletion.details).toMatchObject({ deleted: true });
      expect(privateDeletion.details).not.toHaveProperty("warning");
      telegram.botToken = "654321:replacement";
      const current = resolveTelegramTopicNameCacheScope({ cfg, accountId });
      expect.soft(await list()).toEqual([]);
      resetTelegramTopicNameCacheForTest();
      expect.soft(await list()).toEqual([]);
      expect(await cache.lookup("456:77")).toMatchObject(old);
      expect.soft(await getTopicMetadata("456", 77, current)).toBeUndefined();
      const fresh = await getTopicMetadata("456", 77, current, "observe");
      expect(fresh).toMatchObject({ botUserId: 654321, observedAt: expect.any(Number) });
      expect(fresh?.name).toBeUndefined();
      resetTelegramTopicNameCacheForTest();
      expect(await list()).toEqual([{ kind: "user", id: "456:topic:77", name: undefined }]);
      expect(requests.map((r) => r.method)).toEqual(["getChat", "deleteForumTopic"]);
    },
  );

  it("requires the binding bot for private discovery without independent topic evidence", async () => {
    const accountId = "default";
    const conversationId = "456:topic:77";
    const telegram = cfg.channels!.telegram!;
    telegram.botToken = "123456:original";
    const missingEndpoint = "456:topic:76";
    for (const id of [conversationId, missingEndpoint]) {
      await persistBindingMutation({
        runtime: getTelegramRuntime(),
        accountId,
        persist: true,
        reason: "bind",
        throwOnError: true,
        binding: {
          accountId,
          conversationId: id,
          botUserId: 123456,
          ...(id === conversationId ? { topicEndpoint: endpointId() } : {}),
          targetKind: "session",
          targetSessionKey: "agent:main:main",
          boundAt: Date.now(),
          lastActivityAt: Date.now(),
        },
      });
    }
    const manager = await createTelegramThreadBindingManager({
      cfg,
      accountId,
      enableSweeper: false,
    });
    try {
      const list = () =>
        prepareTelegramThreadListing({
          cfg,
          accountId,
          agentId: "main",
          parent: "456",
          ...directoryContext,
        });
      telegram.botToken = "123456:rotated";
      telegram.direct = { "456": { topics: { "78": {} } } };
      await openTelegramTopicProgress().register(privateDeletionKey(accountId, 78, 123456), true);
      const openProgress = topicProgress.openTelegramTopicProgress;
      const rotate = vi
        .spyOn(topicProgress, "openTelegramTopicProgress")
        .mockImplementationOnce((assertCurrent) => {
          telegram.botToken = "654321:replacement";
          return openProgress(assertCurrent);
        });
      try {
        const original = await list();
        expect(original.entries).toMatchObject([{ id: conversationId }]);
        expect(original.resolve({ target: conversationId })?.source).toBe("binding");
        expect(original.resolve({ target: missingEndpoint })?.source).toBeUndefined();
        expect((await list()).entries).toMatchObject([{ id: "456:topic:78" }]);
      } finally {
        rotate.mockRestore();
      }
      delete telegram.direct;
      const replacement = await list();
      expect(replacement.entries).toEqual([]);
      expect(replacement.resolve({ target: conversationId })?.source).toBeUndefined();
      expect(manager.getByConversationId(conversationId)).toBeUndefined();
      const saved = listBindingsForAccount(accountId);
      expect(saved).toHaveLength(2);
      expect(saved.find((row) => row.conversationId === conversationId)).toMatchObject({
        botUserId: 123456,
        topicEndpoint: endpointId(),
      });
      expect(saved.find((row) => row.conversationId === missingEndpoint)).toMatchObject({
        botUserId: 123456,
        unverifiedPrivateTopic: true,
      });
      await updateTopicMetadata(
        456,
        77,
        { name: "New" },
        resolveTelegramTopicNameCacheScope({ cfg, accountId }),
        "edit",
        "observe",
      );
      const fresh = await list();
      expect(fresh.entries).toMatchObject([{ id: conversationId, name: "New" }]);
      expect(fresh.resolve({ target: conversationId })?.source).toBe("observed");
      expect(requests).toEqual([]);
    } finally {
      await manager.stop();
    }
  });

  it("hides a pending deletion across restart and keeps a replacement bot observation", async () => {
    const telegram = cfg.channels!.telegram!;
    telegram.actions = { deleteForumTopic: true };
    telegram.botToken = "123456:original";
    fixture.responseFor = (method) => (method === "getChat" ? { id: 456, type: "private" } : true);
    const accountId = "default";
    const source = resolveTelegramTopicNameCacheScope({ cfg, accountId });
    const stateApi = getTelegramRuntime().state;
    const namespace = `telegram.topic-name-cache.${source.cacheId}`;
    const cache = stateApi.openKeyedStoreV2({ namespace, maxEntries: 2048 });
    const old = { name: "Earlier", updatedAt: 17, observedAt: 16 };
    await cache.register("456:77", old);
    const owned = { ...old, name: "Replacement", botUserId: 654321 };
    await cache.register("456:78", owned);
    await cache.register("456:79", old);
    const remove = () =>
      invoke(
        "thread-delete",
        { to: "456:topic:77", confirmDelete: confirmed("default:bot:123456:456:topic:77") },
        admin,
      );
    const open = stateApi.openKeyedStoreV2.bind(stateApi);
    const fail = vi.spyOn(stateApi, "openKeyedStoreV2").mockImplementation((options, authority) => {
      const store = open(options, authority);
      if (options.namespace === namespace) {
        vi.spyOn(store, "compareAndApply").mockRejectedValueOnce(new Error("cleanup interrupted"));
      }
      return store;
    });
    try {
      expect((await remove()).details).toMatchObject({
        deleted: true,
        warning: expect.stringMatching(/cached.*retry local cleanup/),
      });
    } finally {
      fail.mockRestore();
    }
    expect(await cache.lookup("456:77")).toEqual(old);
    telegram.botToken = "654321:replacement";
    const current = resolveTelegramTopicNameCacheScope({ cfg, accountId });
    const list = async () =>
      (
        await prepareTelegramThreadListing({
          cfg,
          accountId,
          agentId: "main",
          parent: "456",
          ...directoryContext,
        })
      ).entries;
    const sibling = { kind: "user", id: "456:topic:78", name: owned.name };
    expect.soft(await list()).toEqual([sibling]);
    resetTelegramTopicNameCacheForTest();
    expect.soft(await list()).toEqual([sibling]);
    resetTelegramTopicNameCacheForTest();
    expect.soft(await getTopicMetadata("456", 77, current)).toBeUndefined();
    resetTelegramTopicNameCacheForTest();
    const fresh = await getTopicMetadata("456", 77, current, "observe");
    expect(fresh).toMatchObject({ botUserId: 654321, observedAt: expect.any(Number) });
    expect(fresh?.name).toBeUndefined();
    telegram.botToken = "123456:rotated";
    expect((await remove()).details).toMatchObject({ alreadyDeleted: true });
    resetTelegramTopicNameCacheForTest();
    telegram.botToken = "654321:replacement";
    expect((await readTelegramTopicSnapshot("456", current)).get(77)).toEqual(fresh);
    const afterReplay = await list();
    expect(afterReplay).toHaveLength(2);
    expect(afterReplay).toContainEqual(sibling);
    expect(await cache.lookup("456:78")).toEqual(owned);
    expect(await cache.lookup("456:79")).toEqual(old);
    expect(afterReplay).toContainEqual({ kind: "user", id: "456:topic:77", name: undefined });
    expect(requests.map((r) => r.method)).toEqual(["getChat", "deleteForumTopic"]);
  });

  it("discovers a confirmed private send after bot replacement without copying old details", async () => {
    const telegram = cfg.channels!.telegram!;
    const accountId = "default";
    telegram.botToken = "123456:original";
    const original = resolveTelegramTopicNameCacheScope({ cfg, accountId });
    const previous = await updateTopicMetadata(
      "456",
      77,
      {
        name: "Original",
        iconColor: 7322096,
        creatorUserId: 123456,
        closed: true,
      },
      original,
    );
    const captured = await observeTelegramTopicForDeletion("456", 77, original);
    telegram.botToken = "654321:replacement";
    const current = resolveTelegramTopicNameCacheScope({ cfg, accountId });
    const record = (botUserId: number, messageId: number) =>
      recordOutboundMessageForPromptContext({
        cfg,
        account: { accountId },
        botUserId,
        chatId: 456,
        messageId,
        message: {
          message_id: messageId,
          message_thread_id: 77,
          chat: { id: 456, type: "private" },
          text: "confirmed",
        },
        successfulSendThread: { scope: "dm", id: 77 },
      });
    expect(await getTopicMetadata("456", 77, current)).toBeUndefined();
    expect((await readTelegramTopicSnapshot("456", original)).get(77)).toEqual(previous);
    expect(await record(654321, 901)).toBe(true);
    resetTelegramTopicNameCacheForTest();
    const snapshot = async () => (await readTelegramTopicSnapshot("456", current)).get(77);
    const fresh = await snapshot();
    expect(fresh).toEqual({
      botUserId: 654321,
      topicEndpoint: endpointId(),
      observedAt: expect.any(Number),
      updatedAt: expect.any(Number),
      contentRevision: expect.any(String),
    });
    expect(fresh?.contentRevision).not.toBe(previous?.contentRevision);
    const listing = await prepareTelegramThreadListing({
      cfg,
      accountId,
      agentId: "main",
      parent: "456",
      ...directoryContext,
    });
    expect(listing.entries.map((entry) => entry.id)).toEqual(["456:topic:77"]);
    expect(await record(123456, 902)).toBe(true);
    await forgetTelegramTopic("456", 77, captured, original.topicEndpoint, original.botUserId);
    resetTelegramTopicNameCacheForTest();
    expect(await snapshot()).toEqual(fresh);
    expect(requests).toEqual([]);
  });

  it("requires deletion state even when the current topic metadata is unavailable", async () => {
    cfg.channels!.telegram!.groups = { "-1001": { allowFrom: ["456"] } };
    const key = forumDeletionKey("-1001", 77);
    await openTelegramTopicProgress().register(key, true);
    resetTelegramTopicNameCacheForTest();
    const stores = getTelegramRuntime().state;
    const open = stores.openKeyedStoreV2.bind(stores);
    let available = true;
    const spy = vi.spyOn(stores, "openKeyedStoreV2").mockImplementation((opts, authority) => {
      if (opts.namespace.startsWith("telegram.topic-name-cache.")) {
        throw new Error("Topic store unavailable");
      }
      if (!available && opts.namespace === "telegram.topic-discovery") {
        throw new Error("Deletion state unavailable");
      }
      return open(opts, authority);
    });
    try {
      expect(await listCurrentTopic("-1001:topic:77")).toMatchObject({ threads: [] });
      available = false;
      await expect(listCurrentTopic("-1001:topic:77")).rejects.toThrow(
        "Deletion state unavailable",
      );
    } finally {
      spy.mockRestore();
    }
    expect(requests).toEqual([]);
  });

  it("shares forum deletion across retained sessions during cleanup and preserves inboxes", async () => {
    const telegram = cfg.channels!.telegram!;
    telegram.groups = { "-1001": { allowFrom: ["456"] } };
    telegram.accounts = { other: { botToken: "654321:other" } };
    const target = "-1001:topic:77";
    const key = forumDeletionKey("-1001", 77);
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
    await recordTopicCreation("-1001", 77, { name: "Old label" }, scope, "inbound");
    await openTelegramTopicProgress().register(key, {
      cleanup: {
        accountId: "default",
        cache: await observeTelegramTopicForDeletion(
          "-1001",
          77,
          resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" }),
        ),
      },
    });
    resetTelegramTopicNameCacheForTest();
    expect(await listCurrentTopic(target)).toMatchObject({ scope: "current", threads: [] });
    expect(await listCurrentTopic(target, "other")).toMatchObject({ threads: [] });
    telegram.accounts.other!.apiRoot = cfg.channels!.telegram!.apiRoot + "/test";
    expect(await listCurrentTopic(target, "other")).toMatchObject({ threads: [{ target }] });
    const inbox = "-1001:direct-topic:77";
    expect(await listCurrentTopic(inbox)).toMatchObject({ threads: [{ target: inbox }] });
    expect((await getTopicMetadata("-1001", 77, scope))?.name).toBe("Old label");
    expect(requests).toEqual([]);
  });

  it.each(["other endpoint", "unknown endpoint"] as const)(
    "keeps saved forum metadata and bindings during deletion (%s)",
    async (origin) => {
      const telegram = cfg.channels!.telegram!;
      const original = telegram.apiRoot;
      const accountId = "default";
      const runtime = getTelegramRuntime();
      telegram.actions = { deleteForumTopic: true };
      const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId });
      const older = origin === "unknown endpoint";
      const savedScope = older ? scope.accountScope : scope;
      await recordTopicCreation(
        "-1001",
        77,
        { name: "Planning", creatorUserId: 111 },
        savedScope,
        "inbound",
      );
      const binding = {
        accountId,
        conversationId: deletion.to,
        targetKind: "session" as const,
        targetSessionKey: "agent:main:main",
        boundAt: Date.now(),
        lastActivityAt: Date.now(),
        ...(older ? {} : { topicEndpoint: endpointId() }),
      };
      await persistBindingMutation({
        runtime,
        accountId,
        persist: true,
        reason: "bind",
        throwOnError: true,
        binding,
      });
      const copied = { ...deletion };
      telegram.apiRoot = original + "/test";
      const proxyScope = resolveTelegramTopicNameCacheScope({ cfg, accountId });
      if (!older) {
        expect(await getTopicMetadata("-1001", 77, proxyScope)).toBeUndefined();
      }
      fixture.responseFor = (method) =>
        method === "getChat"
          ? { id: -1001, type: "supergroup", is_forum: true }
          : method === "getChatMember"
            ? { status: "administrator", can_delete_messages: true }
            : true;
      await expect(invoke("thread-delete", copied, admin)).rejects.toThrow(
        "--confirm-delete " + deletion.confirmDelete,
      );
      expect(requests).toEqual([]);
      const result = await invoke("thread-delete", deletion, admin);
      expect(result.details).toMatchObject({ deleted: true });
      const retry = await invoke("thread-delete", deletion, admin);
      expect(retry.details).toMatchObject({ alreadyDeleted: true });
      for (const { details } of [result, retry]) {
        if (older) {
          expect(details).toMatchObject({
            warning: expect.stringMatching(/verified endpoint.*before detaching/),
          });
        } else {
          expect(details).not.toHaveProperty("warning");
        }
      }
      resetTelegramTopicNameCacheForTest();
      resetPluginStateStoreForTests();
      expect(await loadBindingsFromStore(runtime, accountId)).toMatchObject([binding]);
      const open = () =>
        createTelegramThreadBindingManager({ cfg, accountId, enableSweeper: false });
      const separate = await open();
      try {
        expect(separate.listBindings()).toEqual([]);
      } finally {
        await separate.stop();
      }
      telegram.apiRoot = original;
      const restored = await open();
      try {
        expect(restored.getByConversationId(binding.conversationId)).toMatchObject(binding);
        expect(await getTopicMetadata("-1001", 77, scope)).toMatchObject({
          name: "Planning",
          creatorUserId: 111,
        });
      } finally {
        await restored.stop();
      }
      expect(requests.map((r) => r.method)).toEqual([
        "getChat",
        "getChatMember",
        "deleteForumTopic",
      ]);
      expect(endpoints.every((url) => url.startsWith("/test/"))).toBe(true);
    },
  );

  it("refuses to dispatch a second delete for a malformed saved receipt", async () => {
    cfg.channels!.telegram!.actions = { deleteForumTopic: true };
    const store = getTelegramRuntime().state.openKeyedStoreV2<unknown>({
      namespace: "telegram.topic-discovery",
      retention: "retained",
    });
    const key = forumDeletionKey("-1001", 77);
    for (const invalid of [
      false,
      1,
      { displayUntil: 1 },
      { retainedBinding: false },
      { retainedBinding: 1 },
      { retainedBinding: "true" },
      { cleanup: { accountId: "default", cache: [] } },
    ]) {
      await store.register(key, invalid);
      await expect(invoke("thread-delete", deletion, admin)).rejects.toThrow(
        /saved Telegram deletion record/,
      );
      expect(await store.lookup(key)).toEqual(invalid);
    }
    expect(requests).toEqual([]);
  });

  it("checks a private deletion against the selected API root before replay", async () => {
    const telegram = cfg.channels!.telegram!;
    const original = telegram.apiRoot;
    telegram.actions = { deleteForumTopic: true };
    telegram.allowFrom = ["456"];
    telegram.direct = { "456": { topics: { "77": {} } } };
    fixture.responseFor = (method) => (method === "getChat" ? { id: 456, type: "private" } : true);
    const target = "456:topic:77";
    const current = () => confirmed(`default:bot:123456:${target}`);
    const first = current();
    const remove = (confirmDelete = first) =>
      invoke("thread-delete", { to: target, confirmDelete }, admin);
    const check = async (visible: boolean) => {
      const accountId = "default";
      const peers = await listTelegramDirectoryPeersFromConfig({
        cfg,
        accountId,
        query: "topics:456",
      });
      expect(peers.map((p) => p.id)).toEqual(visible ? [target] : []);
      const { deleted } = await readDeletedTelegramTopics(accountId, "456", cfg);
      expect(deleted.has(77)).toBe(!visible);
      expect(await listCurrentTopic(target)).toMatchObject({
        threads: visible ? [{ target }] : [],
      });
    };
    expect((await remove()).details).toMatchObject({ deleted: true });
    telegram.apiRoot = original + "/test";
    await check(true);
    await expect(remove()).rejects.toThrow("--confirm-delete " + current());
    expect(requests.map((r) => r.method)).toEqual(["getChat", "deleteForumTopic"]);
    expect((await remove(current())).details).toMatchObject({ deleted: true });
    await check(false);
    telegram.apiRoot = original + "/";
    expect((await remove()).details).toMatchObject({ alreadyDeleted: true });
    await check(false);
    expect(requests.map((r) => r.method)).toEqual([
      "getChat",
      "deleteForumTopic",
      "getChat",
      "deleteForumTopic",
    ]);
    expect(endpoints.map((url) => url.startsWith("/test/"))).toEqual([false, false, true, true]);
  });

  it.each([false, true])(
    "isolates a first private rename across bot changes and restart (write fails %s)",
    async (failWrite) => {
      const telegram = cfg.channels!.telegram!;
      telegram.actions = { editForumTopic: true };
      const scopeFor = (token: string) => {
        telegram.botToken = token;
        return resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
      };
      const scope = scopeFor("123456:original");
      const namespace = `telegram.topic-name-cache.${scope.cacheId}`;
      const cache = getTelegramRuntime().state.openKeyedStoreV2({ namespace, maxEntries: 2048 });
      const original = { name: "Earlier", updatedAt: 17 };
      await cache.register("456:77", original);
      const { db } = openOpenClawStateDatabase();
      if (failWrite) {
        db.exec(`CREATE TRIGGER fail_private_rename BEFORE INSERT ON plugin_state_entries
          WHEN NEW.namespace = '${namespace}' AND NEW.entry_key != '456:77'
          BEGIN SELECT RAISE(ABORT, 'injected rename failure'); END`);
      }
      try {
        const edit = await invoke("topic-edit", { chatId: "456", threadId: 77, name: "Renamed" });
        expect(edit.details).toMatchObject({ ok: true });
        if (failWrite) {
          expect(edit.details).toMatchObject({ warning: expect.stringContaining("Local state") });
        } else {
          expect(edit.details).not.toHaveProperty("warning");
        }
      } finally {
        if (failWrite) {
          db.exec("DROP TRIGGER fail_private_rename");
        }
      }
      expect(requests.map((request) => request.method)).toEqual(["editForumTopic"]);
      expect(await cache.lookup("456:77")).toEqual(
        failWrite ? original : { ...original, retiredOn: [scope.topicEndpoint] },
      );
      const read = (token: string) => getTopicMetadata("456", 77, scopeFor(token));
      const check = async () => {
        if (failWrite) {
          expect((await read("123456:rotated"))?.name).toBe("Earlier");
          return;
        }
        expect(await read("123456:rotated")).toMatchObject({ name: "Renamed", botUserId: 123456 });
        expect(await read("654321:replacement")).toBeUndefined();
        const other = scopeFor("654321:replacement");
        expect(await readTelegramSessionTopic("456", 77, other, "dm")).toBeUndefined();
        expect((await readTelegramTopicSnapshot("456", other, "dm")).has(77)).toBe(false);
      };
      await check();
      resetTelegramTopicNameCacheForTest();
      resetPluginStateStoreForTests();
      await check();
      telegram.apiRoot += "/test";
      expect((await read("654321:replacement"))?.name).toBe("Earlier");
    },
  );

  it("keeps private activity on the observing endpoint across cleanup and restart", async () => {
    const accountId = "default";
    const telegram = cfg.channels!.telegram!;
    const original = telegram.apiRoot!;
    const other = original + "/test";
    const local = (apiRoot: string, bot = 123456) => {
      telegram.apiRoot = apiRoot;
      telegram.botToken = bot + ":fixture";
      return resolveTelegramTopicNameCacheScope({ cfg, accountId });
    };
    const scope = local(other);
    const cache = getTelegramRuntime().state.openKeyedStoreV2({
      namespace: `telegram.topic-name-cache.${scope.cacheId}`,
      maxEntries: 2048,
    });
    const target = "456:topic:77";
    await cache.register("456:77", { name: "Earlier", updatedAt: 17 });
    const read = (root: string, bot?: number) =>
      readTelegramSessionTopic("456", 77, local(root, bot), "dm");
    const resolve = async (root: string) => {
      local(root);
      const directory = await prepareTelegramThreadListing({
        cfg,
        accountId,
        agentId: "main",
        parent: "456",
        ...directoryContext,
      });
      return directory.resolve({ target });
    };
    const before = await resolve(original);
    expect(before?.name).toBeUndefined();
    expect(before?.observedAt).toBeUndefined();
    await getTopicMetadata("456", 77, scope, "observe");
    resetTelegramTopicNameCacheForTest();
    expect(await resolve(other)).toMatchObject({
      source: "observed",
      observedAt: expect.any(Number),
    });
    expect.soft(await resolve(original)).toEqual(before);
    // Import can expose the observed address, never an unverified private title.
    const observed = await read(other);
    expect(observed?.observedAt).toBeGreaterThan(0);
    expect(observed?.name).toBeUndefined();
    expect(await read(original)).toBeUndefined();
    expect(await read(original, 654321)).toBeUndefined();
    expect.soft(await read(other, 654321)).toBeUndefined();
    const saved = await observeTelegramTopicForDeletion("456", 77, scope);
    const key = telegramTopicDeletionKey(accountId, "456", 77, 123456, other);
    await openTelegramTopicProgress().register(key, {
      cleanup: { accountId, cache: saved, bindings: [] },
    });
    resetTelegramTopicNameCacheForTest();
    expect.soft(await read(other)).toBeUndefined();
    for (let attempt = 0; attempt < 2; attempt++) {
      await forgetTelegramTopic("456", 77, saved, scope.topicEndpoint, scope.botUserId);
      resetTelegramTopicNameCacheForTest();
      expect(await cache.lookup("456:77")).toEqual({
        name: "Earlier",
        updatedAt: 17,
        retiredOn: [scope.topicEndpoint],
      });
      expect(await read(original)).toBeUndefined();
      expect.soft(await resolve(original)).toEqual(before);
      expect.soft(await read(other, 654321)).toBeUndefined();
    }
    expect(requests).toEqual([]);
  });

  it("preserves the private title if saving the first scoped observation fails", async () => {
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
    const namespace = `telegram.topic-name-cache.${scope.cacheId}`;
    const cache = getTelegramRuntime().state.openKeyedStoreV2({ namespace, maxEntries: 2048 });
    const original = { name: "Earlier", updatedAt: 17 };
    await cache.register("456:77", original);
    const { db } = openOpenClawStateDatabase();
    db.exec(`CREATE TRIGGER fail_private_scope BEFORE INSERT ON plugin_state_entries
      WHEN NEW.namespace = '${namespace}' AND NEW.entry_key != '456:77'
      BEGIN SELECT RAISE(ABORT, 'injected observation failure'); END`);
    try {
      await expect(updateTopicMetadata("456", 77, {}, scope, "edit", "observe")).rejects.toThrow();
    } finally {
      db.exec("DROP TRIGGER fail_private_scope");
    }
    const read = () => readTelegramSessionTopic("456", 77, scope, "dm");
    expect(await cache.lookup("456:77")).toEqual(original);
    expect(await read()).toBeUndefined();
    resetTelegramTopicNameCacheForTest();
    expect(await cache.lookup("456:77")).toEqual(original);
    expect(await read()).toBeUndefined();
    await getTopicMetadata("456", 77, scope, "observe");
    const observed = await read();
    expect(observed?.observedAt).toBeGreaterThan(0);
    expect(observed?.name).toBeUndefined();
  });

  it("keeps legacy labels on the original endpoint during cleanup and replay", async () => {
    const accountId = "default";
    const telegram = cfg.channels!.telegram!;
    telegram.botToken = "123456:original";
    const original = resolveTelegramTopicNameCacheScope({ cfg, accountId });
    const cache = getTelegramRuntime().state.openKeyedStoreV2({
      namespace: `telegram.topic-name-cache.${original.cacheId}`,
      maxEntries: 2048,
    });
    await cache.register("456:77", { name: "Still live", updatedAt: 17 });
    telegram.apiRoot += "/test";
    const other = resolveTelegramTopicNameCacheScope({ cfg, accountId });
    const captured = await observeTelegramTopicForDeletion("456", 77, other);
    const key = privateDeletionKey(accountId, 77, 123456);
    await openTelegramTopicProgress().register(key, {
      cleanup: { accountId, cache: captured, bindings: [] },
    });
    const read = async () => {
      expect(await getTopicMetadata("456", 77, other)).toBeUndefined();
      expect.soft((await getTopicMetadata("456", 77, original))?.name).toBe("Still live");
    };
    await read();
    for (const replay of [false, true]) {
      await forgetTelegramTopic("456", 77, captured, other.topicEndpoint, other.botUserId);
      await openTelegramTopicProgress().register(key, true);
      if (replay) {
        resetTelegramTopicNameCacheForTest();
      }
      await read();
      expect(await cache.lookup("456:77")).toMatchObject({
        name: "Still live",
        retiredOn: [other.topicEndpoint],
      });
    }
  });

  it("limits pending private cache retirement to the receipt API root", async () => {
    const telegram = cfg.channels!.telegram!;
    const accountId = "default";
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId });
    const cache = getTelegramRuntime().state.openKeyedStoreV2({
      namespace: `telegram.topic-name-cache.${scope.cacheId}`,
      maxEntries: 2048,
    });
    await cache.register("456:77", { name: "Live", updatedAt: 17 });
    const receipt = telegramTopicDeletionKey(
      accountId,
      "456",
      77,
      123456,
      telegram.apiRoot + "/test",
    );
    await openTelegramTopicProgress().register(receipt, {
      cleanup: {
        accountId,
        cache: [{ cacheId: scope.cacheId, privateTopic: { memory: null, stored: "17" } }],
        bindings: [],
      },
    });
    resetTelegramTopicNameCacheForTest();
    expect((await getTopicMetadata("456", 77, scope))?.name).toBe("Live");
    telegram.apiRoot += "/test";
    telegram.botToken = "654321:replacement";
    const replacement = resolveTelegramTopicNameCacheScope({ cfg, accountId });
    expect(await getTopicMetadata("456", 77, replacement)).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it("scopes a private deletion to the bot across token rotation and replacement", async () => {
    const telegram = cfg.channels!.telegram!;
    telegram.actions = { deleteForumTopic: true };
    telegram.allowFrom = ["456"];
    telegram.direct = { "456": { topics: { "77": {} } } };
    fixture.responseFor = (method) => (method === "getChat" ? { id: 456, type: "private" } : true);
    const target = "456:topic:77";
    const remove = (confirmDelete = confirmed(`default:bot:123456:${target}`)) =>
      invoke("thread-delete", { to: target, confirmDelete }, admin);
    const check = async (visible: boolean) => {
      const accountId = "default";
      const listing = await prepareTelegramThreadListing({
        cfg,
        accountId,
        agentId: "main",
        parent: "456",
        ...directoryContext,
      });
      const peers = await listTelegramDirectoryPeersFromConfig({
        cfg,
        accountId,
        query: "topics:456",
      });
      const expected = visible ? [target] : [];
      expect(peers.map((p) => p.id)).toEqual(expected);
      expect(listing.entries.map((p) => p.id)).toEqual(expected);
      expect(Boolean(listing.resolve({ target }))).toBe(visible);
      expect(await listCurrentTopic(target)).toMatchObject({
        threads: visible ? [{ target }] : [],
      });
    };
    telegram.botToken = "123456:original";
    await expect(remove(`default:${target}`)).rejects.toThrow(
      /--confirm-delete default:bot:123456:456:topic:77/,
    );
    expect(requests).toEqual([]);
    expect((await remove()).details).toMatchObject({ deleted: true });
    telegram.botToken = "123456:rotated";
    await check(false);
    expect((await remove()).details).toMatchObject({ alreadyDeleted: true });
    telegram.botToken = "654321:replacement";
    await check(true);
    await expect(remove()).rejects.toThrow(/--confirm-delete default:bot:654321:456:topic:77/);
    expect(requests.map((r) => r.method)).toEqual(["getChat", "deleteForumTopic"]);
    expect((await remove(confirmed(`default:bot:654321:${target}`))).details).toMatchObject({
      deleted: true,
    });
    await check(false);
    expect(requests.map((r) => r.method)).toEqual([
      "getChat",
      "deleteForumTopic",
      "getChat",
      "deleteForumTopic",
    ]);
  });

  it.each(["record", "cache"] as const)(
    "reports recovery after a confirmed deletion with a failed %s write",
    async (failure) => {
      cfg.channels!.telegram!.actions = { deleteForumTopic: true };
      cfg.channels!.telegram!.botToken = "123456:original";
      if (failure === "cache") {
        const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
        await updateTopicMetadata("456", 77, { name: "Budget" }, scope, "edit", "observe");
        resetTelegramTopicNameCacheForTest();
      }
      fixture.responseFor = (method) =>
        method === "getChat" ? { id: 456, type: "private" } : true;
      const { spy, failRemoval } = failDeletionWrite(failure);
      try {
        const result = await invoke(
          "thread-delete",
          { to: "456:topic:77", confirmDelete: confirmed("default:bot:123456:456:topic:77") },
          admin,
        );
        expect(result.details).toMatchObject({
          deleted: true,
          warning: expect.stringMatching(
            failure === "record"
              ? /Telegram deleted.*Do not repeat.*Verify the topic/
              : /cached.*Check local storage.*retry local cleanup only/,
          ),
        });
        expect(failRemoval).toHaveBeenCalledTimes(failure === "cache" ? 1 : 0);
        expect((await readDeletedTelegramTopics("default", "456", cfg)).deleted).toEqual(
          failure === "record" ? new Set() : new Set([77]),
        );
        expect(requests.filter((r) => r.method === "deleteForumTopic")).toHaveLength(1);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("deletes a private topic without requesting group-only rights", async () => {
    cfg.channels!.telegram!.actions = { deleteForumTopic: true };
    cfg.channels!.telegram!.direct = { "456": { topics: { "77": {} } } };
    fixture.responseFor = (method) => (method === "getChat" ? { id: 456, type: "private" } : true);
    const result = await invoke(
      "thread-delete",
      { to: "456:topic:77", confirmDelete: confirmed("default:bot:123456:456:topic:77") },
      admin,
    );
    expect(result.details).toMatchObject({ deleted: true, chatId: "456", threadId: 77 });
    expect(requests.map((r) => r.method)).toEqual(["getChat", "deleteForumTopic"]);
    expect(
      await listTelegramDirectoryPeersFromConfig({
        cfg,
        accountId: "default",
        query: "topics:456",
      }),
    ).toEqual([]);
  });

  it("requires enabled topic controls and an unambiguous, authorized forum target", async () => {
    const target = { to: "-1001:topic:77" };
    await expect(invoke("thread-close", target)).rejects.toThrow(/manageForumTopics/);
    cfg.channels!.telegram!.actions = { manageForumTopics: true };
    for (const params of [
      { to: "-1001:direct-topic:77" },
      { ...target, directMessagesTopicId: 77 },
      { to: "-1001" },
      { to: "123:topic:77" },
      { to: "@forum:topic:77" },
      { ...target, threadId: 88 },
      { ...target, chatId: "-1002" },
      { ...target, channelId: "-1001:topic:78" },
      { ...target, threadId: 77, thread_id: 88 },
      { ...target, chatId: "-1001", chat_id: "-1002" },
      { ...target, direct_messages_topic_id: 77 },
      { ...target, threadId: 77, messageThreadId: 88 },
    ]) {
      await expect(invoke("thread-close", params)).rejects.toThrow(/forum topic/);
    }
    await expect(invoke("thread-hide", target)).rejects.toThrow(/General/);
    for (const context of [
      { ...trusted, requesterAccountId: "other" },
      {
        ...trusted,
        toolContext: {
          ...trusted.toolContext,
          currentChannelId: "telegram:-1001:direct-topic:77",
          currentThreadTs: "77",
        },
      },
      { ...trusted, toolContext: { ...trusted.toolContext, currentThreadTs: "88" } },
      {
        ...trusted,
        toolContext: { ...trusted.toolContext, currentChannelId: "telegram:-1002:topic:77" },
      },
      { ...trusted, toolContext: { ...trusted.toolContext, currentChannelId: "telegram:-1001" } },
    ]) {
      await expect(
        invoke(
          "thread-close",
          {
            ...target,
            conversationReadOrigin: "direct-operator",
            requesterAccountId: "default",
          },
          context,
        ),
      ).rejects.toThrow(/current topic and account/);
    }
    expect(requests).toEqual([]);
  });

  it("stops a revoked topic change before sending it to Telegram", async () => {
    cfg.channels!.telegram!.actions = { manageForumTopics: true };
    await expect(
      invoke(
        "thread-close",
        { to: "-1001:topic:77" },
        {
          ...trusted,
          assertDirectAdapterHandoff: () => {
            throw new Error("Owner changed");
          },
        },
      ),
    ).rejects.toThrow(/Owner changed/);
    expect(requests).toEqual([]);
  });

  it("keeps a confirmed topic discoverable when the shared creator write fails", async () => {
    cfg.channels!.telegram!.actions = { createForumTopic: true };
    fixture.responseFor = (method, fields) =>
      method === "createForumTopic"
        ? { message_thread_id: 77, name: fields.name, icon_color: 7322096 }
        : undefined;
    const owner = resolveStorePath(cfg.session?.store, { agentId: "main" });
    const snapshot = (accountId: string) =>
      readTelegramTopicSnapshot("-1001", resolveTelegramTopicNameCacheScope({ cfg, accountId }));
    resetTelegramTopicNameCacheForTest();
    const open = vi.spyOn(getTelegramRuntime().state, "openKeyedStoreV2");
    try {
      await readTelegramTopicSnapshot("-1001", owner);
      const opened = open.mock.results[0];
      if (opened?.type !== "return") {
        throw new Error("Missing creator store");
      }
      vi.spyOn(opened.value, "register").mockRejectedValueOnce(new Error("Write unavailable"));
      const result = await invoke("topic-create", { chatId: "-1001", name: "Builds" });
      expect(result.details).toMatchObject({
        ok: true,
        topicId: 77,
        warning: expect.stringContaining("Check the topic in Telegram before retrying"),
      });
      expect(requests.map(({ method }) => method)).toEqual(["createForumTopic"]);
      resetTelegramTopicNameCacheForTest();
      const observed = (await snapshot("default")).get(77);
      expect(observed?.name).toBe("Builds");
      expect(observed?.observedAt).toBeGreaterThan(0);
      expect(observed?.creatorUserId).toBeUndefined();
      const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
      expect((await getTopicMetadata("-1001", 77, scope))?.creatorUserId).toBeUndefined();
      expect((await readTelegramTopicSnapshot("-1001", owner)).has(77)).toBe(false);
      expect((await snapshot("other")).has(77)).toBe(false);
    } finally {
      open.mockRestore();
    }
  });

  it("reports confirmed changes once and gives a recovery step on a local state failure", async () => {
    cfg.channels!.telegram!.actions = { manageForumTopics: true };
    resetTelegramTopicNameCacheForTest();
    const storage = vi
      .spyOn(getTelegramRuntime().state, "openKeyedStoreV2")
      .mockImplementationOnce(() => {
        throw new Error("state unavailable");
      });
    try {
      const result = await invoke("thread-close", { to: "-1001:topic:77" }, trusted);
      expect(result.details).toMatchObject({
        ok: true,
        closed: true,
        threadId: 77,
        warning: expect.stringContaining("Check the topic in Telegram before retrying"),
      });
      expect(requests.map(({ method }) => method)).toEqual(["closeForumTopic"]);
    } finally {
      storage.mockRestore();
    }
  });

  it("calls dedicated General methods and persists only confirmed states after reopening the store", async () => {
    cfg.channels!.telegram!.actions = { manageForumTopics: true, sendMessage: false };
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
    for (const [action, threadId, method, expected] of [
      ["thread-close", 77, "closeForumTopic", { closed: true }],
      ["thread-reopen", 77, "reopenForumTopic", { closed: false }],
      ["thread-unhide", 1, "unhideGeneralForumTopic", { closed: true, hidden: false }],
      ["thread-close", 1, "closeGeneralForumTopic", { closed: true }],
      ["thread-hide", 1, "hideGeneralForumTopic", { closed: true, hidden: true }],
      ["thread-unhide", 1, "unhideGeneralForumTopic", { closed: true, hidden: false }],
      ["thread-hide", 1, "hideGeneralForumTopic", { hidden: true }],
      ["thread-reopen", 1, "reopenGeneralForumTopic", { closed: false, hidden: false }],
    ] as const) {
      const result = await invoke(
        action,
        threadId === 1 ? { chatId: "-1001", threadId } : { to: "-1001:topic:77" },
        threadId === 1 ? {} : trusted,
      );
      expect(result.details).toMatchObject({ ok: true, threadId, ...expected });
      expect(requests.at(-1)).toEqual({
        method,
        fields: { chat_id: "-1001", ...(threadId !== 1 ? { message_thread_id: threadId } : {}) },
      });
      resetTelegramTopicNameCacheForTest();
      expect(await getTopicMetadata("-1001", threadId, scope)).toMatchObject(expected);
    }
    rejections.push("Bad Request: not enough rights");
    await expect(invoke("thread-close", { to: "-1001:topic:77" }, trusted)).rejects.toThrow(
      /not enough rights/,
    );
    expect((await getTopicMetadata("-1001", 77, scope))?.closed).toBe(false);
  });

  it("requires host-owned current-message authority for reactions, edits and deletes", async () => {
    const params = {
      chatId: "telegram:-1001:topic:77",
      messageId: 456,
      emoji: "👍",
      message: "updated",
    };
    for (const action of ["react", "edit", "delete"] as const) {
      const denied = invoke(
        action,
        {
          ...params,
          conversationReadOrigin: "direct-operator",
          requesterAccountId: "default",
          toolContext: trusted.toolContext,
        },
        { ...trusted, toolContext: { ...trusted.toolContext, currentMessageId: "999" } },
      );
      if (action === "react") {
        await expect(denied).resolves.toMatchObject({ details: { ok: false, reason: "error" } });
      } else {
        await expect(denied).rejects.toThrow(/provider-observed binding/);
      }
    }
    expect(requests).toEqual([]);
    for (const action of ["react", "edit", "delete"] as const) {
      await invoke(action, params, trusted);
    }
    expect(
      requests.map(({ method, fields }) => [method, fields.chat_id, fields.message_id]),
    ).toEqual([
      ["setMessageReaction", "-1001", 456],
      ["editMessageText", "-1001", 456],
      ["deleteMessage", "-1001", 456],
    ]);
    rejections.push("Bad Request: message can't be deleted");
    const refused = await invoke("delete", params, trusted);
    expect(refused.details).toMatchObject({
      ok: false,
      deleted: false,
      warning: expect.stringContaining("message can't be deleted"),
    });
  });

  it.each([
    ["after a lost delete response", [{ resetConnection: true } as const]],
    ["when it is already gone", []],
  ])("reports a delete as done %s", async (_case, before) => {
    rejections.push(...before, "Bad Request: message to delete not found");
    const params = { chatId: "telegram:-1001:topic:77", messageId: 456 };
    const result = await invoke("delete", params, trusted);
    expect(result.details).toEqual({ ok: true, deleted: true });
    expect(requests.map(({ method }) => method)).toEqual(
      Array.from({ length: before.length + 1 }, () => "deleteMessage"),
    );
  });

  it.each(["77"])(
    "binds a topicless reaction to trusted topic %s without borrowing another chat",
    async (thread) => {
      const context = {
        ...trusted,
        toolContext: {
          ...trusted.toolContext,
          currentChannelId: "telegram:-1001",
          currentThreadTs: thread,
        },
      };
      await expect(
        invoke("react", { chatId: "-1002", emoji: "👍" }, context),
      ).resolves.toMatchObject({ details: { ok: false, reason: "error" } });
      expect(requests).toEqual([]);
      await invoke("react", { chatId: "-1001", emoji: "👍" }, context);
      expect(requests).toEqual([
        {
          method: "setMessageReaction",
          fields: { chat_id: "-1001", message_id: 456, reaction: [{ type: "emoji", emoji: "👍" }] },
        },
      ]);
    },
  );

  it("rejects conflicting host authority, including threadless and missing-origin invocations", async () => {
    const params = { chatId: "-1001:topic:77", messageId: 456 };
    for (const context of [
      { ...trusted, requesterAccountId: "other" },
      { ...trusted, requesterAccountId: " !!! " },
      { ...trusted, toolContext: { ...trusted.toolContext, currentChannelProvider: "slack" } },
      { ...trusted, toolContext: { ...trusted.toolContext, currentThreadTs: "88" } },
      {
        ...trusted,
        toolContext: { ...trusted.toolContext, currentMessagingTarget: "-1002:topic:77" },
      },
      { conversationReadOrigin: undefined },
    ] satisfies Partial<ChannelMessageActionContext>[]) {
      await expect(invoke("delete", params, context)).rejects.toThrow(/provider-observed binding/);
    }
    await expect(
      invoke(
        "delete",
        { chatId: "-1002", messageId: 456 },
        {
          ...trusted,
          toolContext: { ...trusted.toolContext, currentChannelId: "telegram:-1001" },
        },
      ),
    ).rejects.toThrow(/provider-observed binding/);
    expect(requests).toEqual([]);
    await invoke("delete", params, trusted);
    expect(requests.map(({ method }) => method)).toEqual(["deleteMessage"]);
  });

  it("discovers an enabled topic from an account-specific Telegram peer binding alone", async () => {
    cfg.channels!.telegram!.accounts = {
      ops: { botToken: "789013:topic-list-fixture" },
      alerts: { botToken: "654321:topic-list-fixture" },
      other: { botToken: "789012:topic-list-fixture" },
    };
    cfg.channels!.telegram!.groups = { "-1001": { topics: { "34": { enabled: false } } } };
    cfg.bindings = (
      [
        ["alerts", "-1001:topic:33"],
        ["alerts", "-1001:33"],
        ["alerts", "-1001:topic:34"],
        ["alerts", "-1002:topic:35"],
        ["alerts", "-1001:direct-topic:36"],
        ["alerts", "-1001:Direct-Topic:40"],
        ["alerts", "*"],
        ["*", "-1001:topic:38"],
        ["other", "telegram:group:-1001:37"],
      ] as const
    ).map(([accountId, id]) => ({
      agentId: "main",
      match: { channel: "telegram", accountId, peer: { kind: "group" as const, id } },
    }));
    cfg.bindings.push({
      type: "acp",
      agentId: "main",
      match: {
        channel: "telegram",
        accountId: "ops",
        peer: { kind: "group", id: "-1001:Topic:77" },
      },
    });
    fixture.responseFor = (method) =>
      method === "getChat" ? { id: -1001, type: "supergroup", is_forum: true } : undefined;
    for (const [accountId, target] of [
      ["ops", "-1001:topic:77"],
      ["alerts", "-1001:topic:33"],
      ["other", "-1001:topic:37"],
    ] as const) {
      const page = await prepareTelegramThreadListing({
        cfg,
        accountId,
        agentId: "main",
        parent: "-1001",
        ...directoryContext,
      });
      expect(page.entries).toEqual([{ kind: "group", id: target, name: undefined }]);
      expect(page.resolve({ target })).toMatchObject({ source: "binding", observedAt: undefined });
    }
  });

  it("keeps observed inbox topics separate from forum labels after restart", async () => {
    const args = {
      cfg,
      accountId: "default",
      agentId: "main",
      parent: "-1001",
      ...directoryContext,
    };
    const scope = resolveTelegramTopicNameCacheScope(args);
    await updateTopicMetadata(
      args.parent,
      77,
      { name: "Forum only", closed: true },
      scope,
      "edit",
      "observe",
    );
    const list = (inbox: boolean) => {
      fixture.responseFor = (method) =>
        method === "getChat"
          ? { id: -1001, type: "supergroup", is_forum: !inbox, is_direct_messages: inbox }
          : undefined;
      return prepareTelegramThreadListing(args);
    };
    expect((await list(true)).entries).toEqual([]);
    await observeTelegramTopic({
      cfg,
      accountId: args.accountId,
      chatId: args.parent,
      thread: { scope: "direct-messages", id: 77 },
    });
    resetTelegramTopicNameCacheForTest();
    const inbox = await list(true);
    const target = "-1001:direct-topic:77";
    expect(inbox.entries.map((entry) => entry.id)).toEqual([target]);
    expect(inbox.resolve({ target })).toMatchObject({
      target,
      threadId: "77",
      source: "observed",
      observedAt: expect.any(Number),
      name: undefined,
      closed: undefined,
    });
    expect(inbox.resolve({ target: "-1001:topic:77" })).toBeUndefined();
    const forum = await list(false);
    expect(forum.resolve({ target })).toBeUndefined();
    expect(forum.resolve({ target: "-1001:topic:77" })).toMatchObject({
      name: "Forum only",
      closed: true,
    });
  });

  it("keeps a split forum address out of the inbox when the same ID has different owners", async () => {
    const forum = "-1001:topic:77";
    const inbox = "-1001:direct-topic:77";
    cfg.bindings = [
      { agentId: "news", match: { channel: "telegram", peer: { kind: "group", id: forum } } },
      { agentId: "support", match: { channel: "telegram", peer: { kind: "group", id: inbox } } },
    ];
    fixture.responseFor = (method) =>
      method === "getChat"
        ? { id: -1001, type: "supergroup", is_direct_messages: true }
        : undefined;
    const page = await prepareTelegramThreadListing({
      cfg,
      accountId: "default",
      agentId: "support",
      parent: "-1001",
      ...directoryContext,
    });
    expect(page.resolve({ target: "telegram:-1001", threadId: "77" })).toBeUndefined();
    expect(page.resolve({ target: forum })).toBeUndefined();
    expect(page.resolve({ target: inbox, threadId: "77" })).toMatchObject({
      target: inbox,
      source: "binding",
    });
    expect(page.entries.map((entry) => entry.id)).toEqual([inbox]);
  });

  it("resolves account-qualified Telegram topics only for their owning account", async () => {
    cfg.channels!.telegram!.accounts = {
      staff: { botToken: "789013:topic-list-fixture" },
      other: { botToken: "789014:topic-list-fixture" },
    };
    cfg.channels!.telegram!.groups = { "-1001": { topics: { "34": { enabled: false } } } };
    cfg.bindings = [
      "tg:staff:group:-1001:7",
      "channel:-1001:topic:9",
      "tg:staff:channel:-1001:10",
      "tg:other:channel:-1001:11",
      "telegram:other:-1001:topic:8",
      "telegram:staff:-1001:topic:34",
    ].map((id) => ({
      agentId: "main",
      match: { channel: "telegram", accountId: "staff", peer: { kind: "group" as const, id } },
    }));
    fixture.responseFor = (method) =>
      method === "getChat" ? { id: -1001, type: "supergroup", is_forum: true } : undefined;
    const scope = { cfg, accountId: "staff", agentId: "main", ...directoryContext };
    const forum = await prepareTelegramThreadListing({ ...scope, parent: "-1001" });
    expect
      .soft(forum.entries.map((e) => e.id))
      .toEqual(["-1001:topic:7", "-1001:topic:9", "-1001:topic:10"]);
    for (const target of [
      "telegram:staff:-1001:topic:7",
      "tg:STAFF:group:-1001:7",
      "channel:-1001",
      "channel:-1001:topic:7",
      "tg:staff:channel:-1001:7",
      "group:telegram:staff:-1001:Topic:7",
      "telegram:staff:-1001",
    ]) {
      expect
        .soft(forum.resolve({ target, threadId: "7" }))
        .toMatchObject({ target: "-1001:topic:7", threadId: "7", source: "binding" });
    }
    for (const target of [
      "telegram:other:-1001:topic:7",
      "telegram:staff:other:-1001:topic:7",
      "tg:other:channel:-1001:7",
      "channel:-1001:direct-topic:7",
      "tg:*:-1001:7",
      "tg:staff:-1001:direct-topic:7",
      "tg:staff:-1001:topic:34",
      "tg:staff:-1002:topic:7",
      "tg:staff:-1001:8",
    ]) {
      expect(forum.resolve({ target, threadId: "7" })).toBeUndefined();
    }
    const dm = await prepareTelegramThreadListing({ ...scope, parent: "12345" });
    expect(dm.resolve({ target: "telegram:staff:12345:topic:7" })).toMatchObject({
      target: "12345:topic:7",
    });
    expect(dm.resolve({ target: "telegram:other:12345:topic:7" })).toBeUndefined();
    expect(dm.resolve({ target: "12345:7" })).toMatchObject({ target: "12345:topic:7" });
  });

  function configureExplicitTopicOwner(systemOwner = false) {
    cfg.agents = {
      ownership: "explicit",
      entries: { main: {}, invoices: {} },
      ...(systemOwner && { defaults: { systemAgent: { agentId: "main" } } }),
    };
    const accountId = "staff";
    const agentId = "invoices";
    const chat = { topics: { "7": { agentId } } };
    cfg.channels!.telegram!.accounts = {
      staff: {
        botToken: "654321:staff",
        dmPolicy: "allowlist",
        allowFrom: ["456"],
        groups: { "-100123": chat },
        direct: { "456": chat },
      },
    };
    return { accountId, agentId };
  }

  it.each(["456", "-100123"])(
    "uses the selected topic owner for confirmed deletion and restart in %s",
    async (chatId) => {
      const { accountId, agentId } = configureExplicitTopicOwner();
      cfg.channels!.telegram!.actions = { deleteForumTopic: true };
      const direct = chatId === "456";
      fixture.responseFor = (method) => {
        if (method === "getChat") {
          return direct
            ? { id: 456, type: "private" }
            : { id: -100123, type: "supergroup", is_forum: true };
        }
        return method === "getChatMember" ? { status: "creator" } : true;
      };
      const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId, ownerAgentId: agentId });
      await recordTopicCreation(chatId, 7, { name: "Invoices" }, scope, "inbound");
      const to = `${chatId}:topic:7`;
      const confirmDelete = confirmed(direct ? `staff:bot:654321:${to}` : `staff:${to}`);
      const remove = () => invoke("thread-delete", { to, confirmDelete }, { ...admin, accountId });
      const result = await remove();
      expect(result.details).toMatchObject({ deleted: true });
      expect(result.details).not.toHaveProperty("warning");
      resetTelegramTopicNameCacheForTest();
      resetPluginStateStoreForTests();
      expect(await getTopicMetadata(chatId, 7, scope)).toBeUndefined();
      cfg.channels!.telegram!.accounts!.staff = { botToken: "654321:staff" };
      expect((await remove()).details).toMatchObject({ alreadyDeleted: true });
      expect(requests.map(({ method }) => method)).toEqual([
        "getChat",
        ...(direct ? [] : ["getChatMember"]),
        "deleteForumTopic",
      ]);
    },
  );

  it("resumes pending cleanup after the topic assignment is removed", async () => {
    const { accountId, agentId } = configureExplicitTopicOwner();
    cfg.channels!.telegram!.actions = { deleteForumTopic: true };
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId, ownerAgentId: agentId });
    await recordTopicCreation("456", 7, { name: "Invoices" }, scope, "inbound");
    const key = privateDeletionKey(accountId, 7, 654321);
    const cache = await observeTelegramTopicForDeletion("456", 7, scope);
    await openTelegramTopicProgress().register(key, {
      cleanup: { accountId, cache, bindings: [] },
    });
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    cfg.channels!.telegram!.accounts!.staff = { botToken: "654321:staff" };
    const result = await invoke(
      "thread-delete",
      { to: "456:topic:7", confirmDelete: confirmed("staff:bot:654321:456:topic:7") },
      { ...admin, accountId },
    );
    expect(result.details).toMatchObject({ alreadyDeleted: true });
    expect(result.details).not.toHaveProperty("warning");
    expect(await openTelegramTopicProgress().lookup(key)).toBe(true);
    expect(await getTopicMetadata("456", 7, scope)).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it("uses the selected topic owner for edits and controls without an account owner", async () => {
    const { accountId, agentId } = configureExplicitTopicOwner();
    cfg.channels!.telegram!.actions = { manageForumTopics: true, editForumTopic: true };
    const topic = { chatId: "-100123", threadId: 7 };
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId, ownerAgentId: agentId });
    await invoke("topic-edit", { ...topic, name: "Updated" }, { accountId });
    await invoke("thread-close", topic, { accountId });
    expect(await getTopicMetadata(topic.chatId, 7, scope)).toMatchObject({
      name: "Updated",
      closed: true,
    });
    await invoke("thread-reopen", topic, { accountId });
    expect(await getTopicMetadata(topic.chatId, 7, scope)).toMatchObject({
      name: "Updated",
      closed: false,
    });
    await expect(invoke("thread-close", { ...topic, threadId: 8 }, { accountId })).rejects.toThrow(
      /has no explicit owner/,
    );
    expect(requests.map(({ method }) => method)).toEqual([
      "editForumTopic",
      "closeForumTopic",
      "reopenForumTopic",
    ]);
  });

  it.each([
    ["-100123", false],
    ["456", false],
    ["-100123", true],
    ["456", true],
  ] as const)(
    "lists an explicitly owned topic without a channel-wide binding for %s with system owner %s",
    async (parent, systemOwner) => {
      const { accountId, agentId } = configureExplicitTopicOwner(systemOwner);
      fixture.responseFor = (method) =>
        method === "getChat" ? { id: -100123, type: "supergroup", is_forum: true } : undefined;
      const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId, ownerAgentId: agentId });
      await updateTopicMetadata(
        parent,
        7,
        { name: systemOwner ? "Old name" : "Invoices" },
        scope,
        "edit",
        "observe",
      );
      if (systemOwner) {
        cfg.channels!.telegram!.actions = { editForumTopic: true };
        await invoke(
          "topic-edit",
          { chatId: parent, threadId: 7, name: "Invoices" },
          { accountId },
        );
        expect(requests).toEqual([
          {
            method: "editForumTopic",
            fields: { chat_id: parent, message_thread_id: 7, name: "Invoices" },
          },
        ]);
        resetTelegramTopicNameCacheForTest();
        resetPluginStateStoreForTests();
        expect((await getTopicMetadata(parent, 7, scope))?.name).toBe("Old name");
      }
      const page = await prepareTelegramThreadListing({
        cfg,
        accountId,
        agentId,
        parent,
        ...directoryContext,
      });
      expect(page.entries).toEqual([
        { id: `${parent}:topic:7`, kind: parent === "456" ? "user" : "group", name: "Invoices" },
      ]);
      expect(requests.map(({ method }) => method)).toEqual([
        ...(systemOwner ? ["editForumTopic"] : []),
        ...(parent === "456" ? [] : ["getChat"]),
      ]);
      if (parent === "456") {
        const current = await invoke(
          "thread-list",
          {},
          {
            ...trusted,
            accountId,
            requesterAccountId: accountId,
            requesterSenderId: parent,
            sessionKey: "agent:invoices:telegram:staff:direct:456:topic:7",
            toolContext: {
              currentChannelProvider: "telegram",
              currentChannelId: "telegram:456:topic:7",
              currentChatType: "direct",
            },
          },
        );
        expect(current.details).toMatchObject({
          threads: [{ target: "456:topic:7", label: "Invoices" }],
        });
      }
    },
  );

  it("keeps the account cache owner when a different agent lists its topic", async () => {
    cfg.agents = { ownership: "explicit", entries: { main: {}, invoices: {} } };
    cfg.bindings = [{ agentId: "main", match: { channel: "telegram", accountId: "default" } }];
    cfg.channels!.telegram!.direct = { "456": { topics: { "7": { agentId: "invoices" } } } };
    for (const agentId of ["main", "invoices"]) {
      const scope = resolveTelegramTopicNameCacheScope({
        cfg,
        accountId: "default",
        ownerAgentId: agentId,
      });
      await updateTopicMetadata("456", 7, { name: agentId }, scope, "edit", "observe");
    }
    const page = await prepareTelegramThreadListing({
      cfg,
      agentId: "invoices",
      accountId: "default",
      parent: "456",
      ...directoryContext,
    });
    expect(page.entries.map(({ name }) => name)).toEqual(["main"]);
  });

  it("keeps forum metadata separate when two accounts share a configured topic and store", async () => {
    cfg.channels!.telegram!.accounts = {
      alerts: { botToken: "654321:topic-list-fixture" },
      other: { botToken: "789012:topic-list-fixture" },
    };
    cfg.channels!.telegram!.groups = { "-1001": { topics: { "33": {} } } };
    cfg.channels!.telegram!.actions = { editForumTopic: true, manageForumTopics: true };
    fixture.responseFor = (method) =>
      method === "getChat" ? { id: -1001, type: "supergroup", is_forum: true } : undefined;
    const list = (accountId: string) =>
      prepareTelegramThreadListing({
        cfg,
        agentId: "main",
        accountId,
        parent: "-1001",
        ...directoryContext,
      });
    const topic = { chatId: "-1001", threadId: 33 };
    const address = { target: "-1001:topic:33" };
    await invoke("topic-edit", { ...topic, name: "Other account" }, { accountId: "other" });
    await invoke("thread-close", topic, { accountId: "other" });
    resetTelegramTopicNameCacheForTest();
    const first = await list("alerts");
    expect(first.entries).toEqual([{ kind: "group", id: address.target, name: undefined }]);
    expect(first.resolve(address)).toMatchObject({
      source: "configured",
      name: undefined,
      closed: undefined,
      observedAt: undefined,
    });
    await invoke("topic-edit", { ...topic, name: "Alerts" }, { accountId: "alerts" });
    resetTelegramTopicNameCacheForTest();
    expect((await list("other")).resolve(address)).toMatchObject({
      source: "observed",
      name: "Other account",
      closed: true,
      observedAt: expect.any(Number),
    });
    expect((await list("alerts")).resolve(address)).toMatchObject({
      source: "observed",
      name: "Alerts",
      closed: undefined,
      observedAt: expect.any(Number),
    });
  });

  it.each([
    ["a topic suffix", "-1001:topic:7", false],
    ["a malformed acknowledgement", "not-a-chat", true],
    ["a disabled chat", "-1002", false],
    ["a disabled chat acknowledgement", "-1002", true],
    ["a group without topics", "-1003", false],
  ] as const)("uses the caller's input error for %s", async (_, parent, acknowledge) => {
    cfg.channels!.telegram!.groups = { "-1002": { enabled: false } };
    fixture.responseFor = (method) =>
      method === "getChat" ? { id: -1003, type: "supergroup", is_forum: false } : undefined;
    const args = {
      cfg,
      accountId: "default",
      parent,
      ...directoryContext,
      inputError: RangeError,
    };
    await expect(
      acknowledge
        ? acknowledgeTelegramThreadNotice({ ...args, operatorId: "operator" })
        : prepareTelegramThreadListing({ ...args, agentId: "main" }),
    ).rejects.toBeInstanceOf(RangeError);
    expect(requests.map(({ method }) => method)).toEqual(parent === "-1003" ? ["getChat"] : []);
  });

  it("guides the operator to an enabled chat before probing a disabled Telegram directory", async () => {
    cfg.channels!.telegram!.groups = { "-1001": { enabled: false } };
    await expect(
      prepareTelegramThreadListing({
        cfg,
        agentId: "main",
        accountId: "default",
        parent: "-1001",
        ...directoryContext,
      }),
    ).rejects.toThrow(/Check the account or choose an enabled chat/);
    expect(requests).toEqual([]);
  });

  it("uses account-attributed forum evidence, skips disabled topics, and does not touch the cache when listing", async () => {
    const scope = resolveTelegramAccountTopicCacheScope(
      resolveStorePath(cfg.session?.store, { agentId: "main" }),
      "default",
    );
    cfg.channels!.telegram!.groups = {
      "-1001": { topics: { "11": {}, "34": { enabled: false } } },
    };
    fixture.responseFor = () => ({ id: -1001, type: "supergroup", is_forum: true });
    await updateTopicMetadata(
      "-1001",
      22,
      { name: "Seen", closed: true },
      scope,
      "edit",
      "observe",
    );
    const otherScope = resolveTelegramAccountTopicCacheScope(
      resolveStorePath(cfg.session?.store, { agentId: "main" }),
      "other",
    );
    await updateTopicMetadata(
      "-1001",
      33,
      { name: "Other account" },
      otherScope,
      "edit",
      "observe",
    );
    await updateTopicMetadata("-1001", 34, { name: "Disabled" }, scope, "edit", "observe");
    await updateTopicMetadata("-1002", 55, { name: "Elsewhere" }, scope, "edit", "observe");
    const before = await readTelegramTopicSnapshot("-1001", scope);
    const input = {
      cfg,
      agentId: "main",
      accountId: "default",
      parent: "-1001",
      ...directoryContext,
    };
    const page = await prepareTelegramThreadListing(input);
    expect(page.entries.map((entry) => entry.id)).toEqual(["-1001:topic:11", "-1001:topic:22"]);
    expect(page.resolve({ target: "telegram:-1001", threadId: "22" })).toMatchObject({
      source: "observed",
      target: "-1001:topic:22",
      name: "Seen",
      closed: true,
      observedAt: expect.any(Number),
    });
    expect(page.resolve({ target: "telegram:-1001", threadId: "1" })?.target).toBe("-1001:topic:1");
    expect(page.resolve({ target: "telegram:-1001:topic:34" })).toBeUndefined();
    expect(page.resolve({ target: "telegram:-1001:topic:22", threadId: "23" })).toBeUndefined();
    expect(page.resolve({ target: "telegram:-1001:direct-topic:22" })).toBeUndefined();
    expect(page.resolve({ target: "-1002:topic:55" })).toBeUndefined();
    expect(await readTelegramTopicSnapshot("-1001", scope)).toEqual(before);
    await page.onRegistered?.();
    resetTelegramTopicNameCacheForTest();
    const reopened = await prepareTelegramThreadListing(input);
    expect(reopened.onRegistered).toBeUndefined();
    expect(reopened.entries.map((entry) => entry.id)).toEqual(["-1001:topic:11", "-1001:topic:22"]);
  });

  it.each([
    { parent: "-1001", inbox: false, advice: "ID or link", absent: "inbox conversation" },
    { parent: "456", inbox: false, advice: "numeric ID", absent: "link" },
    { parent: "-1002", inbox: true, advice: "inbox conversation", absent: "import" },
  ])(
    "offers discovery guidance for the selected chat $parent",
    async ({ parent, inbox, advice, absent }) => {
      fixture.responseFor = (method) =>
        method === "getChat"
          ? { id: Number(parent), type: "supergroup", is_forum: !inbox, is_direct_messages: inbox }
          : undefined;
      const page = await prepareTelegramThreadListing({
        cfg,
        accountId: "default",
        agentId: "main",
        parent,
        ...directoryContext,
      });
      const view = { operatorId: "operator-a" };
      const message = await page.notice?.(view);
      expect(message).toContain(advice);
      expect(message).not.toContain(absent);
      expect(await page.notice?.(view)).toBeUndefined();
    },
  );

  it("returns the active bot on configured private thread search results", async () => {
    const telegram = cfg.channels!.telegram!;
    telegram.direct = { "456": { topics: { "77": {} } } };
    const peers = () =>
      listTelegramDirectoryPeersFromConfig({ cfg, accountId: "default", query: "topics:456" });
    const entry = { kind: "user", id: "456:topic:77" };
    telegram.botToken = "123456:original";
    expect(await peers()).toEqual([{ ...entry, threadOwnerId: "123456." + endpointId() }]);
    telegram.botToken = "654321:replacement";
    expect(await peers()).toEqual([{ ...entry, threadOwnerId: "654321." + endpointId() }]);
    expect(requests).toEqual([]);
  });

  it.each([false, true])(
    "keeps an unowned cache row out of imports after checkpoint %s",
    async (registered) => {
      cfg.channels!.telegram!.botToken = "654321:replacement";
      const accountId = "default";
      const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId });
      const cache = getTelegramRuntime().state.openKeyedStoreV2({
        namespace: `telegram.topic-name-cache.${scope.cacheId}`,
        maxEntries: 2048,
      });
      const prior = { name: "Earlier", closed: true, updatedAt: 17 };
      await cache.register("456:77", prior);
      const input = { cfg, agentId: "main", accountId, parent: "456", ...directoryContext };
      if (registered) {
        const store = resolveStorePath(cfg.session?.store, { agentId: input.agentId });
        await openTelegramTopicProgress().register(
          sha256Hex(
            `backfill.v1\0${scope.accountScope}\0${input.parent}\0${input.agentId}\0${store}`,
          ),
          true,
        );
      }
      fixture.responseFor = (method) => {
        if (method === "getMe") {
          return { id: 654321, has_topics_enabled: true };
        }
        return method === "getChat" ? { id: 456, type: "private" } : undefined;
      };
      cfg.channels!.telegram!.allowFrom = ["456"];
      const current = async () => {
        expect(await listCurrentTopic("456:topic:77")).toEqual(
          expect.objectContaining({
            scope: "current",
            threads: [{ target: "456:topic:77", threadId: "77", thread: { source: "session" } }],
          }),
        );
      };
      resetTelegramTopicNameCacheForTest();
      await current();
      const listing = await prepareTelegramThreadListing(input);
      await current();
      expect.soft(listing.entries).toEqual([]);
      expect(listing.threadOwnerId).toBe("654321." + endpointId());
      expect(await listing.resolveImport?.([{ id: "77", name: "Orders" }])).toEqual([
        { kind: "user", id: "456:topic:77", name: "Orders" },
      ]);
      const entry = listing.resolve({ target: "456:topic:77" });
      expect(entry).toMatchObject({ target: "456:topic:77", threadId: "77" });
      expect.soft(entry?.name).toBeUndefined();
      expect.soft(entry?.closed).toBeUndefined();
      expect(await cache.lookup("456:77")).toEqual(prior);
    },
  );

  it("scopes forum listings and directory entries to the endpoint across bots", async () => {
    const telegram = cfg.channels!.telegram!;
    telegram.groups = { "-1001": { topics: { "77": {} } } };
    fixture.responseFor = () => ({ id: -1001, type: "supergroup", is_forum: true });
    const read = async () => {
      const params = { cfg, accountId: "default" };
      const listing = await prepareTelegramThreadListing({
        ...params,
        agentId: "main",
        parent: "-1001",
        ...directoryContext,
      });
      const rows = await listTelegramDirectoryGroupsLive({ ...params, query: "topics:-1001" });
      expect(rows).toEqual([{ kind: "group", id: "-1001:topic:77", threadOwnerId: endpointId() }]);
      return listing.threadOwnerId;
    };
    const owner = endpointId();
    expect(await read()).toBe(owner);
    telegram.botToken = "654321:replacement";
    telegram.apiRoot += "/";
    expect(await read()).toBe(owner);
    telegram.apiRoot += "test";
    expect(endpointId()).not.toBe(owner);
    expect(await read()).toBe(endpointId());
  });

  it("binds private import names to the bot ID across rotation and replacement", async () => {
    const telegram = cfg.channels!.telegram!;
    const owner = async (botToken: string) => {
      telegram.botToken = botToken;
      const listing = await prepareTelegramThreadListing({
        cfg,
        agentId: "main",
        accountId: "default",
        parent: "456",
        ...directoryContext,
      });
      return listing.threadOwnerId;
    };
    const first = "123456." + endpointId();
    expect(await owner("123456:original")).toBe(first);
    telegram.apiRoot += "/";
    expect(await owner("123456:rotated")).toBe(first);
    expect(await owner("654321:replacement")).toBe("654321." + endpointId());
    telegram.apiRoot += "test";
    const other = "123456." + endpointId();
    expect(other).not.toBe(first);
    expect(await owner("123456:original")).toBe(other);
    telegram.direct = { "456": { topics: { "77": {} } } };
    expect(
      await listTelegramDirectoryPeersFromConfig({
        cfg,
        accountId: "default",
        query: "topics:456",
      }),
    ).toMatchObject([{ threadOwnerId: other }]);
  });

  it.each([
    ["disabled", { id: 123456, has_topics_enabled: false }],
    ["unknown", { id: 123456 }],
    ["malformed", { id: 123456, has_topics_enabled: "false" }],
    ["another bot", { id: 654321, has_topics_enabled: true }],
  ] as const)("rejects private import for %s topic capability", async (_mode, me) => {
    cfg.channels!.telegram!.botToken = "123456:fixture";
    fixture.responseFor = (method) => {
      if (method === "getMe") {
        return me;
      }
      return method === "getChat" ? { id: 456, type: "private" } : undefined;
    };
    const listing = await prepareTelegramThreadListing({
      cfg,
      agentId: "main",
      accountId: "default",
      parent: "456",
      ...directoryContext,
      inputError: RangeError,
    });
    expect(requests).toEqual([]);
    await expect(listing.resolveImport?.([{ id: "77" }])).rejects.toBeInstanceOf(RangeError);
    expect(requests.map(({ method }) => method)).toEqual(["getChat", "getMe"]);
  });

  it.each(["-1001", "-1002", "456"])(
    "rejects invalid import entries as input for %s",
    async (parent) => {
      cfg.channels!.telegram!.botToken = "123456:fixture";
      fixture.responseFor = (method) => {
        if (method === "getMe") {
          return { id: 123456, has_topics_enabled: true };
        }
        if (method !== "getChat") {
          return undefined;
        }
        return parent === "456"
          ? { id: Number(parent), type: "private" }
          : {
              id: Number(parent),
              type: "supergroup",
              is_forum: parent === "-1001",
              is_direct_messages: parent === "-1002",
            };
      };
      const listing = await prepareTelegramThreadListing({
        cfg,
        agentId: "main",
        accountId: "default",
        parent,
        ...directoryContext,
        inputError: RangeError,
      });
      await expect(
        listing.resolveImport?.([{ id: parent === "-1002" ? "7" : "invalid" }]),
      ).rejects.toBeInstanceOf(RangeError);
      expect(requests.map(({ method }) => method)).toEqual(
        parent === "456" ? ["getChat", "getMe"] : ["getChat"],
      );
    },
  );

  it("scopes topic backfill to the stores without repeating the operator notice", async () => {
    const input = { agentId: "main", accountId: "default", parent: "456", ...directoryContext };
    const view = { operatorId: "operator-a" };
    const storeConfig = (name: string) => ({
      ...cfg,
      session: { store: path.join(state.stateDir, name, "{agentId}", "sessions.json") },
    });
    const stores = [storeConfig("first"), storeConfig("second")];
    for (const [index, config] of stores.entries()) {
      const scope = resolveTelegramTopicNameCacheScope({
        cfg: config,
        accountId: input.accountId,
        ownerAgentId: input.agentId,
      });
      await updateTopicMetadata("456", 77 + index, { name: "Prior DM" }, scope);
    }
    for (const [index, config] of stores.entries()) {
      resetTelegramTopicNameCacheForTest();
      const request = { ...input, cfg: config };
      const page = await prepareTelegramThreadListing(request);
      expect(page.entries.map(({ id }) => id)).toEqual([`456:topic:${77 + index}`]);
      await page.onRegistered?.();
      if (index === 0) {
        expect(await page.notice?.(view)).toContain("known Telegram topics");
        await acknowledgeTelegramThreadNotice({ ...request, ...view });
      } else {
        expect(await page.notice?.(view)).toBeUndefined();
      }
    }
    for (const config of stores) {
      const page = await prepareTelegramThreadListing({ ...input, cfg: config });
      expect(page.entries).toEqual([]);
      expect(await page.notice?.(view)).toBeUndefined();
    }
  });

  it.each(["prior checkpoint", "different bot", "different endpoint", "new address"])(
    "rebuilds verified private addresses after a %s without repeating the FYI",
    async (change) => {
      const telegram = cfg.channels!.telegram!;
      telegram.botToken = "123456:original";
      const input = {
        cfg,
        agentId: "main",
        accountId: "default",
        parent: "456",
        ...directoryContext,
      };
      const view = { operatorId: "operator-a" };
      const scope = () => resolveTelegramTopicNameCacheScope({ cfg, accountId: input.accountId });
      const list = () => prepareTelegramThreadListing(input);
      const first = scope();
      await updateTopicMetadata(input.parent, 77, { name: "Initial" }, first);
      const page = await list();
      expect(page.entries.map(({ name }) => name)).toEqual(["Initial"]);
      expect(await page.notice?.(view)).toContain("known Telegram topics");
      await acknowledgeTelegramThreadNotice({ ...input, ...view });
      if (change === "prior checkpoint") {
        const store = resolveStorePath(cfg.session?.store, { agentId: input.agentId });
        await openTelegramTopicProgress().register(
          sha256Hex(
            `backfill.v1\0${first.accountScope}\0${input.parent}\0${input.agentId}\0${store}`,
          ),
          true,
        );
      } else {
        await page.onRegistered?.();
        telegram.botToken = "123456:rotated";
        expect((await list()).entries).toEqual([]);
        if (change === "different bot") {
          telegram.botToken = "654321:replacement";
        } else if (change === "different endpoint") {
          telegram.apiRoot += "/test";
        }
        await updateTopicMetadata(
          input.parent,
          change === "new address" ? 78 : 77,
          { name: "Current" },
          scope(),
        );
      }
      resetTelegramTopicNameCacheForTest();
      const refreshed = await list();
      expect(refreshed.threadOwnerId).toBe(String(scope().botUserId) + "." + endpointId());
      const initial = { kind: "user", id: "456:topic:77", name: "Initial" };
      const current = { kind: "user", id: "456:topic:77", name: "Current" };
      const expected =
        change === "prior checkpoint"
          ? [initial]
          : change === "new address"
            ? [initial, { ...current, id: "456:topic:78" }]
            : [current];
      expect(refreshed.entries.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(expected);
      expect(await refreshed.notice?.(view)).toBeUndefined();
      await refreshed.onRegistered?.();
      resetTelegramTopicNameCacheForTest();
      const later = await list();
      expect(later.entries).toEqual([]);
      expect(later.onRegistered).toBeUndefined();
      expect(await later.notice?.(view)).toBeUndefined();
      expect(requests).toEqual([]);
    },
  );

  it("keeps private backfill independent across accounts sharing a store and chat", async () => {
    cfg.channels!.telegram!.accounts = {
      work: { botToken: "123456:work" },
      personal: { botToken: "654321:personal" },
    };
    const input = { cfg, agentId: "main", parent: "456", ...directoryContext };
    const store = resolveStorePath(cfg.session?.store, { agentId: input.agentId });
    for (const accountId of ["work", "personal"]) {
      const scope = resolveTelegramTopicNameCacheScope({
        cfg,
        accountId,
        ownerAgentId: input.agentId,
      });
      await updateTopicMetadata("456", 77, { name: accountId }, scope);
      const request = { ...input, accountId };
      const page = await prepareTelegramThreadListing(request);
      expect(page.entries.map(({ name }) => name)).toEqual([accountId]);
      await page.onRegistered?.();
      const key = sha256Hex(
        JSON.stringify([
          "backfill",
          scope.accountScope,
          input.parent,
          input.agentId,
          store,
          page.threadOwnerId,
        ]),
      );
      expect
        .soft(await openTelegramTopicProgress().lookup(key))
        .toEqual({ registeredTopics: sha256Hex("77") });
      resetTelegramTopicNameCacheForTest();
      expect((await prepareTelegramThreadListing(request)).entries).toEqual([]);
    }
  });

  it("keeps backfill retryable after a malformed topic receipt", async () => {
    cfg.channels!.telegram!.botToken = "123456:original";
    const input = {
      cfg,
      agentId: "main",
      accountId: "default",
      parent: "456",
      ...directoryContext,
    };
    const scope = resolveTelegramTopicNameCacheScope({
      cfg,
      accountId: input.accountId,
      ownerAgentId: input.agentId,
    });
    await updateTopicMetadata("456", 77, { name: "Pending" }, scope);
    await updateTopicMetadata("456", 78, { name: "Live" }, scope);
    const store = openTelegramTopicProgress();
    const bad = privateDeletionKey(input.accountId, 77, 123456);
    await store.register(bad, { displayUntil: 1 });
    const partial = await prepareTelegramThreadListing(input);
    expect(partial.entries.map(({ id }) => id)).toEqual(["456:topic:78"]);
    expect(partial.onRegistered).toBeUndefined();
    await store.delete(bad);
    const restored = await prepareTelegramThreadListing(input);
    expect(restored.entries.map(({ id }) => id).toSorted()).toEqual([
      "456:topic:77",
      "456:topic:78",
    ]);
    await restored.onRegistered?.();
    expect((await prepareTelegramThreadListing(input)).entries).toEqual([]);
  });

  it("completes private backfill alongside a deleted legacy topic", async () => {
    cfg.channels!.telegram!.botToken = "123456:original";
    const input = {
      cfg,
      agentId: "main",
      accountId: "default",
      parent: "456",
      ...directoryContext,
    };
    const scope = resolveTelegramTopicNameCacheScope({
      cfg,
      accountId: input.accountId,
      ownerAgentId: input.agentId,
    });
    await updateTopicMetadata("456", 77, { name: "Deleted" }, scope);
    await updateTopicMetadata("456", 78, { name: "Live" }, scope);
    await openTelegramTopicProgress().register(privateDeletionKey("default", 77, 123456), true);
    const page = await prepareTelegramThreadListing(input);
    expect(page.entries.map(({ id }) => id)).toEqual(["456:topic:78"]);
    await page.onRegistered?.();
    resetTelegramTopicNameCacheForTest();
    expect((await prepareTelegramThreadListing(input)).entries).toEqual([]);
  });

  it("distinguishes imported names from configured and bound topics across pages", async () => {
    const accountId = "default";
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId, ownerAgentId: "main" });
    cfg.channels!.telegram!.direct = { "456": { topics: { "78": {} } } };
    cfg.bindings = [
      {
        agentId: "main",
        match: { channel: "telegram", accountId, peer: { kind: "direct", id: "456:topic:79" } },
      },
    ];
    for (const id of [76, 77, 78, 79]) {
      await updateTopicMetadata("456", id, { name: "Saved " + id }, scope);
    }
    const list = () =>
      prepareTelegramThreadListing({
        cfg,
        accountId,
        agentId: "main",
        parent: "456",
        ...directoryContext,
      });
    const first = await list();
    expect(first.entries.map(({ id }) => id).toSorted()).toEqual([
      "456:topic:76",
      "456:topic:77",
      "456:topic:78",
      "456:topic:79",
    ]);
    const expected = [
      [76, "imported"],
      [77, "imported"],
      [78, "configured"],
      [79, "binding"],
    ] as const;
    const checkSources = (page: typeof first) => {
      for (const [id, source] of expected) {
        expect(page.resolve({ target: "456:topic:" + id })).toMatchObject({
          name: "Saved " + id,
          source,
          observedAt: undefined,
        });
      }
    };
    checkSources(first);
    await first.onRegistered?.();
    resetTelegramTopicNameCacheForTest();
    const second = await list();
    checkSources(second);
    expect(second.entries.map(({ id }) => id).toSorted()).toEqual(["456:topic:78", "456:topic:79"]);
    expect(second.onRegistered).toBeUndefined();
  });

  it("retains skipped private topics until they are eligible for backfill", async () => {
    const scope = resolveTelegramTopicNameCacheScope({
      cfg,
      accountId: "default",
      ownerAgentId: "main",
    });
    await updateTopicMetadata("456", 77, { name: "Paused" }, scope);
    await updateTopicMetadata("456", 78, { name: "Open" }, scope);
    cfg.channels!.telegram!.direct = { "456": { topics: { "77": { enabled: false } } } };
    const input = {
      cfg,
      agentId: "main",
      accountId: "default",
      parent: "456",
      ...directoryContext,
    };
    const page = await prepareTelegramThreadListing(input);
    expect(page.entries.map(({ id }) => id)).toEqual(["456:topic:78"]);
    await page.onRegistered?.();
    resetTelegramTopicNameCacheForTest();
    delete cfg.channels!.telegram!.direct;
    const enabled = await prepareTelegramThreadListing(input);
    expect(enabled.entries.map(({ id }) => id).toSorted()).toEqual([
      "456:topic:77",
      "456:topic:78",
    ]);
    await enabled.onRegistered?.();
    const restored = await prepareTelegramThreadListing(input);
    expect(restored.entries).toEqual([]);
    expect(
      restored.resolve({ target: "telegram:456", peerId: "456:topic:77", threadId: "77" })?.name,
    ).toBe("Paused");
  });

  it.each([false, true])(
    "keeps private topics available after a checkpoint read fails unless cancelled (%s)",
    async (cancel) => {
      const cache = resolveTelegramTopicNameCacheScope({
        cfg,
        accountId: "default",
        ownerAgentId: "main",
      });
      await updateTopicMetadata("456", 77, { name: "Prior DM" }, cache);
      cfg.channels!.telegram!.direct = { "456": { topics: { "78": {} } } };
      let current = true;
      const assertCurrent = () => {
        if (!current) {
          throw new Error("Listing cancelled");
        }
      };
      const input = {
        cfg,
        agentId: "main",
        accountId: "default",
        parent: "456",
        inputError: Error,
        assertCurrent,
      };
      const progress = topicProgress.openTelegramTopicProgress(assertCurrent);
      const lookup = vi.spyOn(progress, "lookup").mockImplementationOnce(async () => {
        current = !cancel;
        throw new Error("Checkpoint unavailable");
      });
      const open = vi
        .spyOn(topicProgress, "openTelegramTopicProgress")
        .mockReturnValueOnce(progress);
      try {
        const pending = prepareTelegramThreadListing(input);
        if (cancel) {
          await expect(pending).rejects.toThrow("Listing cancelled");
          return;
        }
        const listing = await pending;
        expect(listing.entries.map(({ id }) => id).toSorted()).toEqual([
          "456:topic:77",
          "456:topic:78",
        ]);
        expect(listing.resolve({ target: "456:topic:77" })?.name).toBe("Prior DM");
        await listing.onRegistered?.();
        const reopened = await prepareTelegramThreadListing(input);
        expect(reopened.entries.map(({ id }) => id)).toEqual(["456:topic:78"]);
        expect(reopened.onRegistered).toBeUndefined();
        expect(reopened.resolve({ target: "456:topic:77", threadId: "77" })?.name).toBe("Prior DM");
      } finally {
        open.mockRestore();
        lookup.mockRestore();
      }
    },
  );

  it("keeps configured listings independent of progress reads while the runtime is active", async () => {
    cfg.channels!.telegram!.direct = { "456": { topics: { "78": {} } } };
    const input = {
      cfg,
      agentId: "main",
      accountId: "default",
      parent: "456",
      ...directoryContext,
    };
    const progress = topicProgress.openTelegramTopicProgress(input.assertCurrent);
    const lookup = vi.spyOn(progress, "lookup");
    const observe = vi.spyOn(progress, "observe");
    const open = vi.spyOn(topicProgress, "openTelegramTopicProgress").mockReturnValueOnce(progress);
    try {
      const listing = await prepareTelegramThreadListing(input);
      expect(listing.entries.map(({ id }) => id)).toEqual(["456:topic:78"]);
      expect(listing.onRegistered).toBeUndefined();
      expect(lookup).not.toHaveBeenCalled();
      expect(observe).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
      lookup.mockRestore();
      observe.mockRestore();
    }

    // A warm snapshot must not outlive the plugin that authorized it.
    clearTelegramRuntimeForTest();
    try {
      await expect(prepareTelegramThreadListing(input)).rejects.toThrow(/runtime not initialized/i);
    } finally {
      setTelegramPluginStateRuntimeForTests();
    }
  });

  it("keeps the prepared notice store and checks request authority outside the plugin call", async () => {
    const scope = resolveTelegramTopicNameCacheScope({
      cfg,
      accountId: "default",
      ownerAgentId: "main",
    });
    await updateTopicMetadata("456", 77, { name: "Prior DM" }, scope);
    let current = true;
    const assertCurrent = () => {
      if (!current) {
        throw new Error("Request cancelled");
      }
    };
    const input = {
      cfg,
      agentId: "main",
      accountId: "default",
      parent: "456",
      inputError: Error,
      assertCurrent,
    };
    const listing = await prepareTelegramThreadListing(input);
    const view = { operatorId: "operator-a" };
    clearTelegramRuntimeForTest();
    try {
      await expect(listing.notice?.(view)).resolves.toContain("known Telegram topics");
      current = false;
      await expect(listing.onRegistered?.()).rejects.toThrow(/cancelled/);
      await expect(listing.notice?.({ ...view, operatorId: "operator-b" })).rejects.toThrow(
        /cancelled/,
      );
    } finally {
      setTelegramPluginStateRuntimeForTests();
    }
    await expect(acknowledgeTelegramThreadNotice({ ...input, ...view })).rejects.toThrow(
      /cancelled/,
    );
    current = true;
    const reopened = await prepareTelegramThreadListing(input);
    expect(reopened.onRegistered).toBeDefined();
    expect(await reopened.notice?.({ ...view, operatorId: "operator-b" })).toContain(
      "known Telegram topics",
    );
  });

  it.each(["-1001", "456"])(
    "keeps the notice pending while chat %s is disabled",
    async (parent) => {
      fixture.responseFor = (method) =>
        method === "getChat" ? { id: -1001, type: "supergroup", is_forum: true } : undefined;
      const input = {
        cfg,
        accountId: "default",
        agentId: "main",
        parent,
        ...directoryContext,
        inputError: RangeError,
      };
      const view = { operatorId: "operator" };
      const notice = async (elapsedMs = 0) => {
        const page = await prepareTelegramThreadListing(input);
        if (!elapsedMs) {
          return page.notice?.(view);
        }
        // Keep getChat on real time or its shared rate limiter delays later requests.
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + elapsedMs);
        try {
          return await page.notice?.(view);
        } finally {
          clock.mockRestore();
        }
      };
      expect(await notice()).toContain("known Telegram topics");

      const telegram = cfg.channels!.telegram!;
      telegram.groups = { "-1001": { enabled: false } };
      telegram.direct = { "*": { enabled: false } };
      const before = requests.length;
      const open = vi.spyOn(topicProgress, "openTelegramTopicProgress");
      try {
        await expect(acknowledgeTelegramThreadNotice({ ...input, ...view })).rejects.toBeInstanceOf(
          RangeError,
        );
        expect(open).not.toHaveBeenCalled();
        expect(requests).toHaveLength(before);
      } finally {
        open.mockRestore();
      }

      telegram.groups = { "-1001": { enabled: true } };
      telegram.direct = { "*": { enabled: false }, "456": { enabled: true } };
      resetPluginStateStoreForTests();
      expect(await notice(61_000)).toContain("known Telegram topics");
      const after = requests.length;
      await acknowledgeTelegramThreadNotice({ ...input, ...view });
      expect(requests).toHaveLength(after);
      resetPluginStateStoreForTests();
      expect(await notice(122_000)).toBeUndefined();
    },
  );

  it("acknowledges the operator notice independently of backfill, by account, user and chat", async () => {
    const scope = resolveTelegramTopicNameCacheScope({
      cfg,
      accountId: "default",
      ownerAgentId: "main",
    });
    await updateTopicMetadata("456", 77, { name: "Prior DM" }, scope);
    const input = {
      cfg,
      agentId: "main",
      accountId: "default",
      parent: "456",
      ...directoryContext,
    };
    const first = await prepareTelegramThreadListing(input);
    expect(first.entries.map((entry) => entry.id)).toEqual(["456:topic:77"]);
    const view = { operatorId: "operator-a" };
    await acknowledgeTelegramThreadNotice({ ...input, ...view });
    const competing = await prepareTelegramThreadListing(input);
    const displayed = await Promise.all([first.notice?.(view), competing.notice?.(view)]);
    expect(displayed.filter(Boolean)).toEqual([expect.stringContaining("known Telegram topics")]);
    await first.onRegistered?.();
    const next = await prepareTelegramThreadListing(input);
    expect(next.entries).toEqual([]);
    expect(await next.notice?.(view)).toBeUndefined();
    const interruptedDisplay = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try {
      expect(await next.notice?.(view)).toContain("known Telegram topics");
    } finally {
      interruptedDisplay.mockRestore();
    }
    await acknowledgeTelegramThreadNotice({ ...input, ...view });
    resetTelegramTopicNameCacheForTest();
    const reopened = await prepareTelegramThreadListing(input);
    expect(await reopened.notice?.(view)).toBeUndefined();
    expect(await reopened.notice?.({ ...view, operatorId: "operator-b" })).toContain(
      "known Telegram topics",
    );
    for (const override of [{ parent: "457" }, { accountId: "other" }]) {
      const other = await prepareTelegramThreadListing({ ...input, ...override });
      expect(await other.notice?.(view)).toContain("known Telegram topics");
      expect(other.entries).toEqual([]);
    }
  });

  it("names the requested action when the Telegram account is unavailable", async () => {
    cfg.channels!.telegram!.enabled = false;
    const current = {
      ...trusted,
      requesterSenderId: "456",
      sessionKey: "agent:main:telegram:group:-1001:topic:77",
      toolContext: { ...trusted.toolContext, currentChatType: "group" as const },
    };
    await expect(invoke("thread-list", {}, current)).rejects.toThrow(
      /thread listing is unavailable.*enabled and configured/,
    );
    await expect(invoke("read", {}, current)).rejects.toThrow(
      "Telegram history is unavailable for the current account.",
    );
    expect(requests).toEqual([]);
  });

  it("lists only the authenticated inbox topic without exposing forum history or metadata", async () => {
    cfg.channels!.telegram!.groups = { "-1001": { allowFrom: ["456"] } };
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
    await recordTopicCreation("-1001", 77, { name: "Forum only" }, scope, "inbound");
    const target = "-1001:direct-topic:77";
    const current = {
      ...trusted,
      requesterSenderId: "456",
      sessionKey: "agent:main:telegram:group:" + target,
      toolContext: {
        ...trusted.toolContext,
        currentChannelId: "telegram:" + target,
        currentMessagingTarget: "-1001",
        currentChatType: "group" as const,
        currentThreadTs: "77",
      },
    };
    const page = await invoke("thread-list", { target, threadId: "77" }, current);
    expect(page.details).toMatchObject({
      parent: "-1001",
      scope: "current",
      threads: [{ target, threadId: "77" }],
    });
    expect(JSON.stringify(page.details)).not.toContain("Forum only");
    await observeTelegramTopic({
      cfg,
      accountId: "default",
      chatId: "-1001",
      thread: { scope: "direct-messages", id: 77 },
    });
    const observedAt = (await readTelegramTopicSnapshot("-1001", scope, "direct-messages")).get(
      77,
    )?.observedAt;
    expect(observedAt).toEqual(expect.any(Number));
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    const reopened = await invoke("thread-list", { target, threadId: "77" }, current);
    expect(reopened.details).toHaveProperty("threads", [
      { target, threadId: "77", thread: { source: "session", observedAt } },
    ]);
    for (const args of [
      { target: "-1001:topic:77" },
      { target: "-1001:direct-topic:78" },
      { directMessagesTopicId: "78" },
      { messageThreadId: "77" },
    ]) {
      await expect(invoke("thread-list", args, current)).rejects.toThrow(/exact topic/);
    }
    await expect(
      invoke(
        "thread-list",
        {},
        {
          ...current,
          toolContext: { ...current.toolContext, currentMessagingTarget: "-1001:topic:77" },
        },
      ),
    ).rejects.toThrow(/exact topic/);
    await expect(
      invoke("thread-list", {}, { ...current, requesterSenderId: "999" }),
    ).rejects.toThrow(/thread listing.*group policy.*allowed chat or topic/);
    await expect(invoke("read", {}, current)).rejects.toThrow(
      /authenticated current group session.*exact topic/,
    );
    expect(requests).toEqual([]);
  });

  it.each(["file", "env"] as const)(
    "lists configured private topics without resolving a blocked %s reference",
    async (source) => {
      const accountId = "default";
      const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId });
      await recordTopicCreation("456", 77, { name: "Earlier bot" }, scope, "inbound");
      await recordTopicCreation("456", 78, { name: "Observed only" }, scope, "inbound");

      const telegram = cfg.channels!.telegram!;
      telegram.allowFrom = ["456"];
      telegram.direct = { "456": { topics: { "77": {} } } };
      telegram.accounts = {
        default: {
          botToken:
            source === "file"
              ? { source, provider: "vault", id: "/telegram/token" }
              : { source, provider: "restricted", id: "TG_LIST_TOKEN" },
        },
      };
      const page = await prepareTelegramThreadListing({
        cfg,
        accountId,
        agentId: "main",
        parent: "456",
        ...directoryContext,
      });
      expect(page.entries).toEqual([{ kind: "user", id: "456:topic:77" }]);
      expect(page.resolve({ target: "456:topic:77" })).toMatchObject({ source: "configured" });
      expect(page.resolve({ target: "456:topic:77" })?.name).toBeUndefined();

      const current = await invoke(
        "thread-list",
        {},
        {
          ...trusted,
          requesterSenderId: "456",
          sessionKey: "agent:main:telegram:direct:456:topic:77",
          toolContext: {
            ...trusted.toolContext,
            currentChannelId: "telegram:456:topic:77",
            currentChatType: "direct",
          },
        },
      );
      expect(current.details).toMatchObject({ threads: [{ target: "456:topic:77" }] });
      expect(current.details).not.toHaveProperty("threads.0.label", "Earlier bot");
      expect(requests).toEqual([]);
    },
  );

  it("requires an addressed private conversation even when the reply ID matches a known topic", async () => {
    const input = {
      cfg,
      accountId: "default",
      agentId: "main",
      parent: "456",
      ...directoryContext,
    };
    const bare = { target: "telegram:456", threadId: "77" };
    const topic = { ...bare, peerId: "456:topic:77" };
    const page = await prepareTelegramThreadListing(input);
    expect(page.resolve(bare)).toBeUndefined();
    expect(page.resolve({ ...bare, target: "tg:default:456" })).toBeUndefined();
    expect(page.resolve({ ...bare, target: "456:77" })?.target).toBe("456:topic:77");
    expect(page.resolve({ ...bare, target: "456:topic:78" })).toBeUndefined();

    cfg.channels!.telegram!.direct = { "456": { topics: { "77": {} } } };
    const configured = await prepareTelegramThreadListing(input);
    expect(configured.resolve(bare)).toBeUndefined();
    expect(configured.resolve(topic)).toMatchObject({
      target: "456:topic:77",
      source: "configured",
    });
    delete cfg.channels!.telegram!.direct;
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
    await recordTopicCreation("456", 77, { name: "Confirmed" }, scope, "inbound");
    const observed = await prepareTelegramThreadListing(input);
    expect(observed.resolve(bare)).toBeUndefined();
    expect(observed.resolve({ ...topic, peerId: "456:topic:78" })).toBeUndefined();
    expect(observed.resolve({ ...topic, peerId: "tg:other:456:77" })).toBeUndefined();
    expect(observed.resolve({ ...topic, peerId: "654:topic:77" })).toBeUndefined();
    const addressed = { target: "telegram:456:topic:77", threadId: "77" };
    expect(observed.resolve({ ...addressed, peerId: "456" })?.target).toBe("456:topic:77");
    expect.soft(observed.resolve({ ...addressed, peerId: "654" })).toBeUndefined();
    expect.soft(observed.resolve({ ...addressed, peerId: "tg:other:456" })).toBeUndefined();
    expect.soft(observed.resolve({ ...addressed, peerId: "@default:456" })).toBeUndefined();
    const qualified = observed.resolve({ ...addressed, peerId: "telegram:DEFAULT:456" });
    expect.soft(qualified?.target).toBe("456:topic:77");
    expect.soft(observed.resolve({ ...addressed, peerId: "456:direct-topic:77" })).toBeUndefined();
    expect(observed.resolve(topic)).toMatchObject({ target: "456:topic:77", name: "Confirmed" });
    expect(observed.resolve({ ...bare, threadId: "78" })).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it("keeps ordinary private replies out of delegated listings even with a cached title", async () => {
    cfg.channels!.telegram!.dmPolicy = "open";
    cfg.channels!.telegram!.allowFrom = ["*"];
    const context = {
      ...trusted,
      requesterSenderId: "456",
      sessionKey: "agent:main:main",
      toolContext: {
        ...trusted.toolContext,
        currentChannelId: "telegram:456",
        currentChatType: "direct" as const,
        currentThreadTs: "77",
      },
    };
    const list = async () => (await invoke("thread-list", {}, context)).details;
    expect(await list()).toMatchObject({ parent: "456", threads: [] });
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
    await recordTopicCreation("456", 77, { name: "Unrelated" }, scope, "inbound");
    expect(await list()).toMatchObject({ parent: "456", threads: [] });
    await expect(invoke("thread-list", { target: "456:topic:77" }, context)).rejects.toThrow(
      /exact topic/,
    );
    expect(requests).toEqual([]);
  });

  it.each([
    ["chat", { direct: { "456": { enabled: false } } }, /Telegram chat is disabled/],
    ["policy", { dmPolicy: "disabled" }, /Telegram DM policy blocks this chat/],
  ] as const)(
    "identifies disabled %s access when listing an ordinary DM",
    async (_scope, config, reason) => {
      cfg.channels!.telegram = { ...cfg.channels!.telegram, ...config };
      await expect(
        invoke(
          "thread-list",
          {},
          {
            ...trusted,
            requesterSenderId: "456",
            sessionKey: "agent:main:main",
            toolContext: {
              ...trusted.toolContext,
              currentChannelId: "telegram:456",
              currentChatType: "direct",
            },
          },
        ),
      ).rejects.toThrow(reason);
      expect(requests).toEqual([]);
    },
  );

  const privateTopicContext = () => ({
    ...trusted,
    requesterSenderId: "456",
    sessionKey: "agent:main:telegram:direct:456:topic:77",
    toolContext: {
      ...trusted.toolContext,
      currentChannelId: "telegram:456:topic:77",
      currentChatType: "direct" as const,
    },
  });

  it("rechecks paired DM senders and topic overrides before reading a private listing", async () => {
    const current = privateTopicContext();
    const telegram = cfg.channels!.telegram!;
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
    await recordTopicCreation("456", 77, { name: "Invoices" }, scope, "inbound");
    const list = async () => (await invoke("thread-list", {}, current)).details;
    const denied = async () => {
      resetTelegramTopicNameCacheForTest();
      const open = vi.spyOn(getTelegramRuntime().state, "openKeyedStoreV2");
      try {
        await expect(list()).rejects.toThrow(/Telegram DM policy blocks this chat/);
        expect(open).not.toHaveBeenCalled();
      } finally {
        open.mockRestore();
      }
    };
    const allowed = async () => {
      expect(await list()).toMatchObject({
        scope: "current",
        threads: [{ target: "456:topic:77", label: "Invoices" }],
      });
    };
    telegram.dmPolicy = "pairing";
    await addChannelAllowFromStoreEntry({ channel: "telegram", accountId: "other", entry: "456" });
    await denied();
    await addChannelAllowFromStoreEntry({
      channel: "telegram",
      accountId: "default",
      entry: "456",
    });
    await allowed();
    telegram.direct = { "456": { allowFrom: ["456"], topics: { "77": { allowFrom: ["999"] } } } };
    await denied();
    telegram.direct = { "456": { allowFrom: ["999"], topics: { "77": { allowFrom: ["456"] } } } };
    await allowed();
    delete telegram.direct;
    const operator = async () => {
      const page = await prepareTelegramThreadListing({
        cfg,
        accountId: "default",
        agentId: "main",
        parent: "456",
        ...directoryContext,
      });
      expect(page.entries).toEqual([{ id: "456:topic:77", kind: "user", name: "Invoices" }]);
    };
    telegram.dmPolicy = "allowlist";
    telegram.allowFrom = ["456"];
    await operator();
    await allowed();
    telegram.allowFrom = ["999"];
    await denied();
    await operator();
    telegram.allowFrom = ["456"];
    await allowed();
    telegram.direct = { "456": { allowFrom: ["999"] } };
    await denied();
    telegram.direct = { "456": { dmPolicy: "disabled" } };
    await denied();
    expect(requests).toEqual([]);
  });

  it("keeps the current topic address when optional metadata is unavailable", async () => {
    cfg.channels!.telegram!.allowFrom = ["456"];
    const current = privateTopicContext();
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
    await recordTopicCreation("456", 77, { name: "Invoices" }, scope, "inbound");
    resetTelegramTopicNameCacheForTest();
    const open = vi.spyOn(getTelegramRuntime().state, "openKeyedStoreV2");
    const unavailable = () => {
      throw new Error("Topic store unavailable");
    };
    try {
      open.mockImplementationOnce(unavailable);
      const page = await invoke("thread-list", {}, current);
      expect(page.details).toEqual(
        expect.objectContaining({
          scope: "current",
          threads: [{ target: "456:topic:77", threadId: "77", thread: { source: "session" } }],
        }),
      );
      open.mockImplementationOnce(unavailable);
      await expect(readTelegramTopicSnapshot("456", scope)).rejects.toThrow(
        "Topic store unavailable",
      );
      expect((await invoke("thread-list", {}, current)).details).toMatchObject({
        threads: [{ target: "456:topic:77", label: "Invoices" }],
      });
    } finally {
      open.mockRestore();
    }
    expect(requests).toEqual([]);
  });

  it("reads only the current and pre-upgrade keys for one cold topic without hydrating the directory", async () => {
    cfg.channels!.telegram!.allowFrom = ["456"];
    const current = privateTopicContext();
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
    await recordTopicCreation("456", 77, { name: "Invoices" }, scope, "inbound");
    await recordTopicCreation("456", 78, { name: "Other" }, scope, "inbound");
    resetTelegramTopicNameCacheForTest();
    const open = vi.spyOn(getTelegramRuntime().state, "openKeyedStoreV2");
    const read = () => invoke("thread-list", {}, current);
    try {
      expect((await read()).details).toMatchObject({
        threads: [{ target: "456:topic:77", label: "Invoices" }],
      });
      const result = open.mock.results[0];
      if (result?.type !== "return") {
        throw new Error("Missing topic store");
      }
      const lookup = vi.spyOn(result.value, "lookupMany");
      const scan = vi.spyOn(result.value, "entries");
      try {
        lookup.mockRejectedValueOnce(new Error("Topic read unavailable"));
        const page = await read();
        expect(page.details).toEqual(
          expect.objectContaining({
            threads: [{ target: "456:topic:77", threadId: "77", thread: { source: "session" } }],
          }),
        );
        expect(lookup).toHaveBeenCalledExactlyOnceWith([
          scope.topicEndpoint + ".123456/456:77",
          "456:77",
        ]);
        expect(scan).not.toHaveBeenCalled();
        expect((await read()).details).toMatchObject({
          threads: [{ target: "456:topic:77", label: "Invoices" }],
        });
      } finally {
        lookup.mockRestore();
        scan.mockRestore();
      }
    } finally {
      open.mockRestore();
    }
    expect(requests).toEqual([]);
  });

  it.each([
    ["pageToken", "next"],
    ["page_token", "next"],
    ["pageSize", 5],
    ["page_size", 5],
    ["around", "88"],
    ["before", "88"],
    ["after", "88"],
    ["fromMe", true],
    ["from_me", true],
    ["guildId", "123"],
    ["guild_id", "123"],
    ["includeArchived", true],
    ["include_archived", true],
  ] as const)("rejects %s on a delegated topic listing", async (key, value) => {
    cfg.channels!.telegram!.allowFrom = ["456"];
    await expect(invoke("thread-list", { [key]: value }, privateTopicContext())).rejects.toThrow(
      /Omit paging and guild filters/,
    );
    expect(requests).toEqual([]);
  });

  it("keeps a delegated listing within the exact authenticated DM topic", async () => {
    cfg.channels!.telegram!.allowFrom = ["456"];
    const current = privateTopicContext();
    const page = await invoke("thread-list", {}, current);
    expect(page.details).toEqual({
      ok: true,
      scope: "current",
      parent: "456",
      partial: true,
      hasMore: false,
      threads: [expect.objectContaining({ target: "456:topic:77", threadId: "77" })],
    });
    for (const args of [{ threadId: "78" }, { target: "457" }, { to: "456:topic:78" }]) {
      await expect(invoke("thread-list", args, current)).rejects.toThrow(
        /exact topic.*Omit the target to list the current topic/,
      );
    }
    await expect(invoke("thread-list", {}, { ...current, accountId: "other" })).rejects.toThrow(
      /exact topic/,
    );
    await expect(
      invoke("thread-list", {}, { ...current, requesterSenderId: "999" }),
    ).rejects.toThrow(/exact topic/);
    await expect(invoke("thread-list", { to: "456" })).rejects.toThrow(/conversations.list/);
    cfg.channels!.telegram!.direct = { "456": { topics: { "77": { enabled: false } } } };
    await expect(invoke("thread-list", {}, current)).rejects.toThrow(
      /private Telegram topic is disabled/,
    );
    expect(requests).toEqual([]);
  });

  it("retains account- and topic-bound historical authority after the cache restarts", async () => {
    cfg.channels!.telegram!.accounts = { work: { botToken: "654321:other-account" } };
    const cache = createTelegramMessageCache({
      scope: resolveTelegramMessageCacheScope(
        resolveStorePath(cfg.session?.store, { agentId: "main" }),
      ),
    });
    const message = (id: number, thread: number) =>
      ({
        message_id: id,
        message_thread_id: thread,
        is_topic_message: true,
        date: 1_736_380_700,
        chat: { id: -1001, type: "supergroup", title: "QA", is_forum: true },
        text: "historical context",
        from: { id: 1, is_bot: false, first_name: "QA" },
      }) satisfies Message.TextMessage;
    for (const [id, thread, observed] of [
      [900, 77, true],
      [898, 77, false],
      [897, 88, true],
    ] as const) {
      const msg: unknown = {
        ...message(id, thread),
        ...(id === 900 ? { reply_to_message: message(899, 77) } : {}),
      };
      if (!isTelegramMessageCacheSourceMessage(msg)) {
        throw new Error("Invalid Telegram cache source fixture");
      }
      await cache.record({
        accountId: "default",
        chatId: -1001,
        msg,
        threadId: thread,
        ...(observed ? { providerObservedThread: { scope: "forum" as const, id: thread } } : {}),
      });
    }
    resetTelegramMessageCacheForTest();
    const mutate = (messageId: number, accountId = "default") =>
      invoke(
        "delete",
        { chatId: "-1001:topic:77", messageId },
        {
          ...trusted,
          accountId,
          requesterAccountId: accountId,
        },
      );
    await mutate(900);
    await mutate(899);
    await expect(mutate(898)).rejects.toThrow(/provider-observed binding/);
    await expect(mutate(897)).rejects.toThrow(/provider-observed binding/);
    await expect(mutate(900, "work")).rejects.toThrow(/provider-observed binding/);
    expect(requests.map(({ fields }) => fields.message_id)).toEqual([900, 899]);
  });

  it("reads a routed account owner's persisted send observation after restart", async () => {
    cfg.agents = { ownership: "explicit", entries: { main: {}, ops: {}, research: {} } };
    cfg.channels!.telegram!.accounts = { alerts: { botToken: "654321:routed-alerts" } };
    cfg.bindings = [{ agentId: "ops", match: { channel: "telegram", accountId: "alerts" } }];
    await recordOutboundMessageForPromptContext({
      cfg,
      account: { accountId: "alerts", name: "Alerts" },
      chatId: -1001,
      messageId: 902,
      message: {
        message_id: 902,
        message_thread_id: 77,
        date: 1_736_380_700,
        chat: { id: -1001, type: "supergroup", title: "QA" },
        text: "earlier reply",
      },
      successfulSendThread: { scope: "forum", id: 77 },
    });
    resetTelegramMessageCacheForTest();
    await invoke(
      "delete",
      { chatId: "-1001:topic:77", messageId: 902 },
      { ...trusted, accountId: "alerts", requesterAccountId: "alerts" },
    );
    expect(endpoints).toEqual(["/bot654321:routed-alerts/deleteMessage"]);
    expect(requests[0]!.fields).toEqual({ chat_id: "-1001", message_id: 902 });
  });

  it("keeps direct operator bypass local to its concurrent operation", async () => {
    const params = { chatId: "-1001:topic:77", messageId: 800 };
    const outcomes = await Promise.allSettled([
      invoke("delete", params),
      invoke("delete", params, trusted),
    ]);
    expect(outcomes.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
    expect(requests.map(({ fields }) => fields.message_id)).toEqual([800]);
  });

  it("uses the configured default account for reaction permission and the actual endpoint", async () => {
    cfg.channels!.telegram = {
      ...fixture.cfg.channels.telegram,
      defaultAccount: "kitt",
      reactionLevel: "minimal",
      actions: { reactions: false },
      accounts: { kitt: { botToken: "654321:default-kitt", actions: { reactions: true } } },
    };
    await invoke("react", { chatId: "123", messageId: 456, emoji: "👍" });
    expect(endpoints).toEqual(["/bot654321:default-kitt/setMessageReaction"]);
  });

  it("bounds rejected-reaction guidance while preferring portable alternatives", async () => {
    rejections.push("Bad Request: REACTION_INVALID");
    fixture.responseFor = (method) =>
      method === "getChat"
        ? {
            id: 123,
            type: "private",
            first_name: "Fixture",
            available_reactions: [...customEmojis(25), { type: "emoji", emoji: "👍" }],
          }
        : undefined;
    const result = await invoke("react", { chatId: "123", messageId: 456, emoji: "✅" });
    expect(result.details).toMatchObject({ ok: false });
    const details = JSON.stringify(result.details);
    expect(details).toContain("👍");
    expect(details).toContain("9018");
    expect(details).not.toContain("9019");
    expect(requests.map(({ method }) => method)).toEqual(["setMessageReaction", "getChat"]);
  });

  it.each([false, true])(
    "distinguishes unrestricted reactions from failed discovery (failed: %s)",
    async (failed) => {
      rejections.push(
        "Bad Request: REACTION_INVALID",
        ...(failed ? ["Bad Request: chat not found"] : []),
      );
      const result = await invoke("react", { chatId: "123", messageId: 456, emoji: "✅" });
      expect(result.details).toMatchObject({ ok: false });
      expect(JSON.stringify(result.details).includes("This chat allows:")).toBe(!failed);
    },
  );

  it("lists bounded topic icons separately from reactions within the current account", async () => {
    fixture.responseFor = () => [
      { emoji: "🎉", custom_emoji_id: "111" },
      { emoji: "🦊" },
      { emoji: "⭐", custom_emoji_id: "222" },
    ];
    const params = { topicIcons: true, limit: 1 };
    await expect(invoke("emoji-list", { ...params, chatId: "-1002" }, trusted)).rejects.toThrow(
      /exact current chat and account/,
    );
    await expect(invoke("emoji-list", params, trusted)).resolves.toMatchObject({
      details: { ok: true, topicIcons: [{ identifier: "111", name: "🎉" }], total: 2 },
    });
    cfg = {
      channels: {
        telegram: {
          ...fixture.cfg.channels.telegram,
          actions: { createForumTopic: false, editForumTopic: false },
        },
      },
    };
    await expect(invoke("emoji-list", params, trusted)).rejects.toThrow(
      /topic creation or editing/,
    );
    expect(requests.map(({ method }) => method)).toEqual(["getForumTopicIconStickers"]);
  });

  it("discovers only the delegated current chat and bounds provider reaction lists", async () => {
    fixture.responseFor = () => ({
      id: -1001,
      type: "supergroup",
      title: "Fixture",
      available_reactions: [{ type: "emoji", emoji: "👍" }, ...customEmojis(120)],
    });
    for (const context of [
      { ...trusted, requesterAccountId: "other" },
      { ...trusted, toolContext: { ...trusted.toolContext, currentChannelProvider: "discord" } },
    ]) {
      await expect(invoke("emoji-list", {}, context)).rejects.toThrow(
        /exact current chat and account/,
      );
    }
    await expect(invoke("emoji-list", { chatId: "-1002" }, trusted)).rejects.toThrow(
      /exact current chat and account/,
    );
    expect(requests).toEqual([]);
    const emojis = [
      { name: "👍", identifier: "👍" },
      { identifier: "9000", type: "custom_emoji" },
    ];
    await expect(invoke("emoji-list", { limit: 2 }, trusted)).resolves.toMatchObject({
      details: { ok: true, emojis },
    });
    const capped = await invoke("emoji-list", { chatId: "-1002", limit: 200 });
    expect(capped.details).toMatchObject({
      emojis: expect.arrayContaining([{ identifier: "9098", type: "custom_emoji" }]),
    });
    expect(JSON.stringify(capped.details)).not.toContain("9099");
    expect(requests.map(({ fields }) => fields.chat_id)).toEqual(["-1001", "-1002"]);
  });

  it.each([
    ["send", { to: "123" }, /content required/i],
    ["poll", conflictingPoll, /mutually exclusive/i],
    [
      "send",
      {
        to: "123",
        location: { latitude: 1, longitude: 2 },
        presentation: { blocks: [{ type: "text", text: "caption" }] },
      },
      /cannot be combined/,
    ],
    ["send", { ...sendInput, buttons: nativeButtons }, /native "buttons" is unsupported/],
  ] as const)("rejects invalid %s input %j", async (action, params, error) => {
    cfg.channels!.telegram!.actions = { sticker: true };
    await expect(invoke(action, params)).rejects.toThrow(error);
    expect(requests).toEqual([]);
  });

  it("preserves structured missing-topic-name validation", async () => {
    cfg.channels!.telegram!.actions = { createForumTopic: true };
    await expect(invoke("topic-create", { chatId: "123" })).rejects.toMatchObject({
      name: "ToolInputError",
      status: 400,
    });
    expect(requests).toEqual([]);
  });

  it.each([undefined, 456.5])("soft-fails invalid reaction message ids (%s)", async (messageId) => {
    await expect(invoke("react", { chatId: "123", messageId, emoji: "👍" })).resolves.toMatchObject(
      { details: { ok: false, reason: "missing_message_id" } },
    );
    expect(requests).toEqual([]);
  });

  it.each(["off", "action"] as const)(
    "soft-fails reactions disabled by %s policy",
    async (policy) => {
      cfg.channels!.telegram = {
        ...fixture.cfg.channels.telegram,
        reactionLevel: policy === "action" ? "minimal" : policy,
        actions: { reactions: policy !== "action" },
      };
      await expect(
        invoke("react", { chatId: "123", messageId: 456, emoji: "👍" }),
      ).resolves.toMatchObject({ details: { ok: false, reason: "disabled" } });
      expect(requests).toEqual([]);
    },
  );

  it.each([
    { action: "send", params: { to: "123", message: "hello" }, gate: "sendMessage" },
    {
      action: "poll",
      params: { to: "123", question: "Ready?", answers: ["Yes", "No"] },
      gate: "poll",
    },
    { action: "delete", params: { chatId: "123", messageId: 456 }, gate: "deleteMessage" },
    { action: "emoji-list", params: { chatId: "123" }, gate: "reactions" },
    { action: "sticker", params: { to: "123", fileId: "sticker" }, gate: "sticker" },
  ] as const)(
    "enforces registered $action gates before provider execution",
    async ({ action, params, gate }) => {
      cfg.channels!.telegram!.actions = { [gate]: false };
      await expect(invoke(action, params)).rejects.toThrow(/disabled/i);
      expect(requests).toEqual([]);
    },
  );

  it.each(["off", "dm"] as const)(
    "enforces inline-button %s scope before sending to groups",
    async (scope) => {
      cfg.channels!.telegram!.capabilities = { inlineButtons: scope };
      await expect(
        invoke("send", {
          to: "-1001",
          message: "Choose",
          presentation: {
            blocks: [{ type: "buttons", buttons: [{ label: "OK", value: "env|prod" }] }],
          },
        }),
      ).rejects.toThrow(/inline buttons/);
      expect(requests).toEqual([]);
    },
  );

  it("rejects sending without a configured credential", async () => {
    cfg = {};
    await expect(invoke("send", { to: "123", message: "hello" })).rejects.toThrow(
      /bot token missing/,
    );
    expect(requests).toEqual([]);
  });
});
