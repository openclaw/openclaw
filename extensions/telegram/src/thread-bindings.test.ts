import {
  IncognitoSessionEndedError,
  rethrowIncognitoSessionError,
} from "openclaw/plugin-sdk/acp-runtime";
import { getSessionBindingService } from "openclaw/plugin-sdk/conversation-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { PluginStateOperationDefinitions } from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  openOpenClawStateDatabase,
  type OpenClawStateKyselyDatabaseForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import * as runtimeEnv from "openclaw/plugin-sdk/runtime-env";
import { importFreshModule } from "openclaw/plugin-sdk/test-fixtures";
import { beforeEach, describe, expect, it, vi } from "vitest";

const createForumTopicMock = vi.hoisted(() =>
  vi.fn<typeof import("./send-forum-topics.js").createForumTopicTelegram>(),
);

vi.mock("./send-runtime.js", () => ({
  loadTelegramSendModule: async () => ({ createForumTopicTelegram: createForumTopicMock }),
}));

import { clearTelegramRuntimeForTest } from "./runtime.test-support.js";
import { resolveStoredBindingKey } from "./thread-bindings-store.js";
import {
  acpHost,
  TELEGRAM_THREAD_BINDINGS_TEST_CFG,
  useTelegramThreadBindingsFixture,
} from "./thread-bindings.test-support.js";

const {
  getTelegramThreadBindingManager,
  setTelegramThreadBindingIdleTimeoutBySessionKey: setLegacyIdleTimeout,
  setTelegramThreadBindingIdleTimeoutBySessionKeyAsync: setIdleTimeout,
  setTelegramThreadBindingMaxAgeBySessionKey: setLegacyMaxAge,
  setTelegramThreadBindingMaxAgeBySessionKeyAsync: setMaxAge,
} = await import("./thread-bindings.js");

describe("telegram thread bindings", () => {
  const fixture = useTelegramThreadBindingsFixture();
  const { installStore: installThreadBindingStore, storedBindings } = fixture;
  const createManager = (options: Parameters<typeof fixture.createManager>[0]) =>
    fixture.createManager({ persist: true, enableSweeper: false, ...options });
  const conversationFor = (accountId: string, conversationId = "thread") => ({
    channel: "telegram",
    accountId,
    conversationId,
  });
  type BindOptions = Partial<Parameters<ReturnType<typeof getSessionBindingService>["bind"]>[0]>;
  const bind = (accountId: string, targetSessionKey: string, options: BindOptions = {}) =>
    getSessionBindingService().bind({
      targetSessionKey,
      targetKind: "subagent",
      conversation: conversationFor(accountId),
      ...options,
    });
  const pauseRegistration = (commitFirst = false) => {
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const register = fixture.store.register.bind(fixture.store);
    vi.spyOn(fixture.store, "register").mockImplementationOnce(async (...args) => {
      if (commitFirst) {
        await register(...args);
      }
      entered.resolve();
      await release.promise;
      if (!commitFirst) {
        await register(...args);
      }
    });
    return { entered, release };
  };

  beforeEach(() => {
    createForumTopicMock.mockReset();
  });

  it.each([
    { rotation: "replacement", token: "654321:replacement", apiRoot: undefined },
    { rotation: "endpoint", token: "123456:renewed", apiRoot: "https://api.telegram.org/test" },
    { rotation: "renewal", token: "123456:renewed", apiRoot: "https://API.Telegram.org:443/" },
  ])(
    "checks the private fork manager after bot $rotation",
    async ({ rotation, token, apiRoot }) => {
      const { prepareTelegramConversationFork } = await import("./conversation-fork.js");
      const accountId = "default";
      const original = await createManager({ accountId });
      const prepared = await prepareTelegramConversationFork({
        cfg: TELEGRAM_THREAD_BINDINGS_TEST_CFG,
        accountId,
        source: { conversationId: "456:topic:77" },
        channelContext: { chat: { topicId: 77, botUserId: 123456, botApiEndpointId: "telegram" } },
        isGroup: false,
        senderId: "456",
        assertCurrent: vi.fn(),
      });
      if (!prepared.ok) {
        throw new Error(prepared.reason);
      }
      createForumTopicMock.mockImplementationOnce(async () => {
        await original.stop();
        await createManager({
          accountId,
          cfg: { channels: { telegram: { botToken: token, apiRoot } } },
        });
        return { chatId: "456", topicId: 89, name: "Forked conversation" };
      });
      const result = prepared.create("agent:main:fork:private");
      if (rotation !== "renewal") {
        await expect(result).rejects.toThrow(
          rotation === "endpoint"
            ? /456:topic:89 was created.*Telegram Bot API endpoint changed/
            : /456:topic:89 was created.*Telegram bot changed/,
        );
        expect(await storedBindings()).toEqual([]);
        expect(getTelegramThreadBindingManager(accountId)?.listBindings()).toEqual([]);
        return;
      }
      await result;
      const saved = await storedBindings();
      expect(saved).toMatchObject([{ conversationId: "456:topic:89", botUserId: 123456 }]);
      expect(saved[0]).not.toHaveProperty("metadata.expectedBotUserId");
    },
  );

  it.each(["queued", "dispatch"])(
    "rechecks inherited creation policy for a child at %s",
    async (stage) => {
      const accountId = "default";
      const config = (allowed: boolean) => ({
        channels: {
          telegram: {
            actions: { createForumTopic: allowed },
            accounts: { default: { botToken: "123456:fixture", actions: { sendMessage: true } } },
          },
        },
      });
      const cfg = config(true);
      setRuntimeConfigSnapshot(cfg);
      try {
        const manager = await createManager({ accountId, cfg });
        let nativeCreates = 0;
        createForumTopicMock.mockImplementationOnce(async (_chatId, _name, options) => {
          if (stage === "dispatch") {
            setRuntimeConfigSnapshot(config(false));
          }
          options.assertPlatformSendAuthorized?.();
          nativeCreates += 1;
          return { chatId: "-100200300", topicId: 88, name: "Bound topic" };
        });
        const { entered, release } = pauseRegistration();
        const first = bind(accountId, "agent:main:subagent:existing");
        try {
          await entered.promise;
          const pending = bind(accountId, "agent:main:subagent:policy", {
            conversation: conversationFor(accountId, "-100200300"),
            placement: "child",
          });
          if (stage === "queued") {
            setRuntimeConfigSnapshot(config(false));
          }
          release.resolve();
          await expect(pending).rejects.toMatchObject({
            message: expect.stringMatching(/bot administrator.*actions\.createForumTopic/),
            retryable: false,
          });
          expect(createForumTopicMock).toHaveBeenCalledTimes(stage === "queued" ? 0 : 1);
          expect(nativeCreates).toBe(0);
          expect(manager.getByConversationId("-100200300:topic:88")).toBeUndefined();
        } finally {
          release.resolve();
          await first;
        }
      } finally {
        clearRuntimeConfigSnapshot();
      }
    },
  );

  it("honors the account's topic creation switch for child placement", async () => {
    const accountId = "default";
    await createManager({
      accountId,
      cfg: {
        channels: {
          telegram: { botToken: "123456:fixture", actions: { createForumTopic: false } },
        },
      },
    });
    await expect(
      bind(accountId, "agent:main:subagent:disabled", {
        conversation: conversationFor(accountId, "-100200300"),
        placement: "child",
      }),
    ).rejects.toThrow(/bot administrator.*actions\.createForumTopic/);
    expect(createForumTopicMock).not.toHaveBeenCalled();
  });

  it("approves, refreshes, reloads, and detaches an opaque plugin target without an agent owner", async () => {
    const { createInteractiveConversationBindingHelpers } =
      await import("openclaw/plugin-sdk/plugin-runtime");
    const { resolvePluginConversationBindingApproval } =
      await import("openclaw/plugin-sdk/conversation-runtime");
    const cfg = { agents: { entries: { alpha: {}, beta: {} } } };
    const accountId = "plugin-owner";
    let manager = await createManager({ accountId, cfg });
    const conversation = conversationFor(accountId, "-10042:topic:7");
    const owner = { pluginId: "fixture-runtime", pluginRoot: "/plugins/fixture-runtime" };
    const helpers = createInteractiveConversationBindingHelpers({
      registration: owner,
      senderId: "user-1",
      conversation,
    });
    const requested = await helpers.requestConversationBinding({ data: { externalThread: "17" } });
    expect(requested.status).toBe("pending");
    if (requested.status !== "pending") {
      throw new Error("Expected plugin binding approval");
    }
    await expect(
      resolvePluginConversationBindingApproval({
        approvalId: requested.approvalId,
        decision: "allow-once",
        senderId: "user-1",
      }),
    ).resolves.toMatchObject({ status: "approved", binding: owner });
    const record = await getSessionBindingService().resolveByConversationAsync(conversation);
    expect(record?.targetSessionKey).toMatch(/^plugin-binding:fixture-runtime:/);
    expect(record?.metadata?.agentId).toBeUndefined();
    if (!record) {
      throw new Error("Expected approved plugin binding");
    }
    await expect(
      getSessionBindingService().bind({
        conversation,
        targetSessionKey: record.targetSessionKey,
        targetKind: "session",
        metadata: { label: "updated" },
      }),
    ).resolves.toMatchObject({
      metadata: { pluginBindingOwner: "plugin", ...owner, label: "updated" },
    });
    await expect(
      getSessionBindingService().bind({
        conversation,
        targetSessionKey: "plugin-binding:fixture-runtime:replacement",
        targetKind: "session",
        metadata: { label: "replacement" },
      }),
    ).rejects.toMatchObject({ code: "AGENT_SELECTION_REQUIRED" });
    expect(manager.listBindings()[0]?.targetKind).toBe("session");
    await expect(helpers.requestConversationBinding()).resolves.toMatchObject({
      status: "bound",
      binding: owner,
    });
    await manager.stop();
    manager = await createManager({ accountId, cfg });
    await expect(helpers.getCurrentConversationBinding()).resolves.toMatchObject(owner);
    expect(manager.listBindings()[0]?.agentId).toBeUndefined();
    await expect(helpers.detachConversationBinding()).resolves.toEqual({ removed: true });
    expect(manager.listBindings()).toEqual([]);
    const subagentKey = "agent:alpha:subagent:kind-change";
    await getSessionBindingService().bind({
      conversation,
      targetSessionKey: subagentKey,
      targetKind: "session",
      metadata: { pluginBindingOwner: "plugin", ...owner },
    });
    const changedKind = await getSessionBindingService().bind({
      conversation,
      targetSessionKey: subagentKey,
      targetKind: "subagent",
      metadata: { label: "new kind" },
    });
    expect(changedKind.targetKind).toBe("subagent");
    expect(changedKind.metadata?.pluginBindingOwner).toBeUndefined();
    await expect(helpers.getCurrentConversationBinding()).resolves.toBeNull();
    await getSessionBindingService().unbind({
      bindingId: changedKind.bindingId,
      scope: conversation,
      reason: "manual",
    });
  });

  it.each([
    undefined,
    { pluginBindingOwner: "plugin" },
    { pluginBindingOwner: "plugin", pluginId: "fixture-runtime" },
  ])(
    "does not infer ownership from an opaque prefix or incomplete plugin metadata: %j",
    async (metadata) => {
      const manager = await createManager({
        accountId: "unowned",
        cfg: { agents: { entries: { alpha: {}, beta: {} } } },
      });
      await expect(
        bind("unowned", "plugin-binding:fixture-runtime:unowned", {
          targetKind: "session",
          metadata,
        }),
      ).rejects.toMatchObject({ code: "AGENT_SELECTION_REQUIRED" });
      expect(manager.listBindings()).toEqual([]);
    },
  );

  it("joins concurrent startup across module instances before exposing hydrated bindings", async () => {
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const entries = fixture.store.entries.bind(fixture.store);
    const entriesSpy = vi.spyOn(fixture.store, "entries").mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return await entries();
    });
    const params = { accountId: "coalesced", persist: true, enableSweeper: false };
    const first = createManager(params);
    await entered.promise;
    const other = await importFreshModule<typeof import("./thread-bindings.js")>(
      import.meta.url,
      "./thread-bindings.js?scope=concurrent-startup",
    );
    const second = other.createTelegramThreadBindingManager({
      cfg: TELEGRAM_THREAD_BINDINGS_TEST_CFG,
      ...params,
    });
    expect(getTelegramThreadBindingManager(params.accountId)).toBeNull();
    release.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(entriesSpy).toHaveBeenCalledOnce();
    await bind(params.accountId, "agent:main:subagent:child-shared", { placement: "current" });
    expect(
      other.getTelegramThreadBindingManager(params.accountId)?.getByConversationId("thread")
        ?.targetSessionKey,
    ).toBe("agent:main:subagent:child-shared");
  });

  it("shares forum deletion with a binding being published on another account", async () => {
    const { retireTelegramTopicBindings } = await import("./thread-bindings-state.js");
    const { openTelegramTopicProgress, telegramTopicDeletionKey } =
      await import("./topic-discovery-state.js");
    const accountId = "other";
    const conversation = conversationFor(accountId, "-1001:topic:77");
    const manager = await createManager({ accountId });
    const attach = () =>
      bind(accountId, "agent:main:subagent:pending", { conversation, placement: "current" });
    const paused = pauseRegistration(true);
    const result = attach();
    try {
      await Promise.race([paused.entered.promise, result]);
      const key = telegramTopicDeletionKey("default", "-1001", 77);
      await openTelegramTopicProgress().register(key, true);
      retireTelegramTopicBindings(key);
    } finally {
      paused.release.resolve();
    }
    await expect(result).rejects.toThrow(/topic was deleted/);
    await expect(attach()).rejects.toThrow(/topic was deleted/);
    expect(manager.listBindings()).toEqual([]);
    expect(await storedBindings()).toHaveLength(1);
  });

  it.each([
    ["private", "456", 123456],
    ["forum", "-1001", undefined],
  ] as const)(
    "checks %s receipts with the manager runtime when a different plugin binds",
    async (_kind, chatId, botUserId) => {
      const { openTelegramTopicProgress, telegramTopicDeletionKey } =
        await import("./topic-discovery-state.js");
      const accountId = "default";
      const manager = await createManager({ accountId });
      const receipts = openTelegramTopicProgress();
      clearTelegramRuntimeForTest();
      const attach = (id: number) =>
        bind(accountId, "agent:main:fork:copy", {
          conversation: conversationFor(accountId, chatId + ":topic:" + id),
          placement: "current",
          targetKind: "session",
        });
      await receipts.register(telegramTopicDeletionKey(accountId, chatId, 23, botUserId), true);
      await expect(attach(23)).rejects.toThrow(/topic was deleted/);
      await attach(24);
      const expected = {
        conversationId: chatId + ":topic:24",
        targetSessionKey: "agent:main:fork:copy",
      };
      expect(manager.listBindings()).toMatchObject([expected]);
      expect(await storedBindings()).toMatchObject([expected]);
    },
  );

  it("checks each restored private binding against its own bot and endpoint", async () => {
    const { openTelegramTopicProgress, telegramTopicDeletionKey } =
      await import("./topic-discovery-state.js");
    const accountId = "default";
    const id = "456:topic:77";
    const telegram = { botToken: "123456:original", apiRoot: "https://api.telegram.org" };
    const open = () => createManager({ accountId, cfg: { channels: { telegram } } });
    const attach = (name: string) =>
      bind(accountId, "agent:main:" + name, {
        conversation: conversationFor(accountId, id),
        placement: "current",
        targetKind: "session",
      });
    const first = await open();
    await attach("original");
    telegram.botToken = "654321:other";
    await attach("other");
    await first.stop();
    telegram.apiRoot = "https://example.org/test";
    telegram.botToken = "123456:original";
    const separate = await open();
    await attach("separate");
    await separate.stop();

    const key = telegramTopicDeletionKey(accountId, "456", 77, 123456);
    await openTelegramTopicProgress().register(key, true);
    telegram.apiRoot = "https://api.telegram.org/";
    telegram.botToken = "654321:other";
    const restored = await open();
    expect(restored.getByConversationId(id)?.targetSessionKey).toBe("agent:main:other");
    telegram.botToken = "123456:rotated";
    expect(restored.getByConversationId(id)).toBeUndefined();
    expect(restored.listBindings()).toEqual([]);
    expect(await restored.touchConversation(id)).toBeNull();
    await expect(attach("again")).rejects.toThrow(/topic was deleted/);
    telegram.botToken = "654321:again";
    expect(restored.getByConversationId(id)?.targetSessionKey).toBe("agent:main:other");
    await restored.stop();

    telegram.apiRoot = "https://example.org/test";
    telegram.botToken = "123456:rotated";
    expect((await open()).getByConversationId(id)?.targetSessionKey).toBe("agent:main:separate");
    expect(await storedBindings()).toHaveLength(3);
  });

  it("shares forum receipts across equivalent Bot API URLs and keeps proxy paths separate", async () => {
    const { openTelegramTopicProgress, telegramTopicDeletionKey } =
      await import("./topic-discovery-state.js");
    const accountId = "other";
    const conversationId = "-1001:topic:77";
    const binding = {
      accountId,
      conversationId,
      targetSessionKey: "agent:main:subagent:forum",
      targetKind: "subagent" as const,
      boundAt: Date.now(),
      lastActivityAt: Date.now(),
    };
    await fixture.store.register(resolveStoredBindingKey(binding), binding);
    await openTelegramTopicProgress().register(
      telegramTopicDeletionKey("default", "-1001", 77),
      true,
    );
    const open = (apiRoot: string) =>
      createManager({
        accountId,
        cfg: { channels: { telegram: { accounts: { other: { apiRoot } } } } },
      });
    const same = await open("https://API.Telegram.org:443/");
    expect(same.listBindings()).toEqual([]);
    await same.stop();
    const separate = await open("https://api.telegram.org/test");
    expect(separate.getByConversationId(conversationId)?.targetSessionKey).toBe(
      binding.targetSessionKey,
    );
    expect(await storedBindings()).toEqual([binding]);
  });

  it.each(["store", "row", "number", "false", "object"] as const)(
    "keeps other bindings available when a forum deletion %s is unreadable",
    async (failure) => {
      const { getTelegramRuntime } = await import("./runtime.js");
      const { openTelegramTopicProgress, telegramTopicDeletionKey } =
        await import("./topic-discovery-state.js");
      const accountId = "default";
      const blocked = "-1001:topic:77";
      const live = "-1001:topic:78";
      const deleted = "-1001:topic:79";
      const dm = "456";
      const privateTopic = "456:topic:77";
      const openManager = () =>
        createManager({
          accountId,
          cfg: { channels: { telegram: { botToken: "123456:fixture" } } },
        });
      for (const conversationId of [blocked, live, deleted, dm, privateTopic]) {
        const binding = {
          accountId,
          conversationId,
          targetKind: "subagent" as const,
          targetSessionKey: "agent:main:subagent:" + conversationId,
          ...(conversationId === privateTopic
            ? { botUserId: 123456, topicEndpoint: "telegram" }
            : {}),
          boundAt: Date.now(),
          lastActivityAt: Date.now(),
        };
        await fixture.store.register(resolveStoredBindingKey(binding), binding);
      }
      const saved = await storedBindings();
      const progress = openTelegramTopicProgress();
      await progress.register(telegramTopicDeletionKey(accountId, "-1001", 79), true);
      const key = telegramTopicDeletionKey(accountId, "-1001", 77);
      const state = getTelegramRuntime().state;
      const open = state.openKeyedStoreV2.bind(state);
      const intercept = vi.spyOn(state, "openKeyedStoreV2");
      if (failure === "store") {
        intercept.mockImplementation((options, authority) => {
          if (options.namespace === "telegram.topic-discovery") {
            throw new Error("receipt store unavailable");
          }
          return open(options, authority);
        });
      } else {
        // A malformed retained value fails just one slot of the batched lookup.
        const { db } = openOpenClawStateDatabase();
        const sql =
          getNodeSqliteKysely<Pick<OpenClawStateKyselyDatabaseForTests, "plugin_state_entries">>(
            db,
          );
        executeSqliteQuerySync(
          db,
          sql.insertInto("plugin_state_entries").values({
            plugin_id: "telegram",
            namespace: "@retained.telegram.topic-discovery",
            entry_key: key,
            value_json: {
              row: "invalid",
              number: "1",
              false: "false",
              object: '{"cleanup":{}}',
            }[failure],
            created_at: Date.now(),
            expires_at: null,
          }),
        );
      }
      try {
        const manager = await openManager();
        expect(manager.getByConversationId(dm)).toBeDefined();
        expect(Boolean(manager.getByConversationId(privateTopic))).toBe(failure !== "store");
        expect(manager.getByConversationId(blocked)).toBeUndefined();
        expect(manager.getByConversationId(deleted)).toBeUndefined();
        expect(Boolean(manager.getByConversationId(live))).toBe(failure !== "store");
        await expect(
          bind(accountId, "agent:main:subagent:other", {
            conversation: conversationFor(accountId, blocked),
            placement: "current",
          }),
        ).rejects.toThrow(
          failure === "store"
            ? /receipt store unavailable/
            : failure === "row"
              ? /corrupt JSON/
              : /saved Telegram deletion record/,
        );
        await manager.stop();
        expect(await storedBindings()).toEqual(saved);
      } finally {
        intercept.mockRestore();
      }
      if (failure !== "store") {
        await progress.delete(key);
      }
      const restored = await openManager();
      expect(restored.getByConversationId(privateTopic)).toBeDefined();
      expect(restored.getByConversationId(blocked)).toBeDefined();
      expect(restored.getByConversationId(live)).toBeDefined();
      expect(restored.getByConversationId(dm)).toBeDefined();
      expect(restored.getByConversationId(deleted)).toBeUndefined();
      expect(await storedBindings()).toEqual(saved);
    },
  );

  it("requires a numeric forum for a new topic binding", async () => {
    const accountId = "default";
    const manager = await createManager({ accountId });
    await expect(
      bind(accountId, "agent:main:subagent:alias", {
        conversation: conversationFor(accountId, "builds:topic:77"),
        placement: "current",
      }),
    ).rejects.toThrow(/numeric Telegram forum ID/);
    expect(manager.listBindings()).toEqual([]);
    expect(await storedBindings()).toEqual([]);
  });

  it("requires a numeric forum for a restored topic binding", async () => {
    const accountId = "default";
    const targetSessionKey = "agent:main:subagent:alias";
    const conversationId = "telegram:@builds:77";
    const binding = {
      accountId,
      conversationId,
      targetSessionKey,
      targetKind: "subagent" as const,
      boundAt: Date.now(),
      lastActivityAt: Date.now(),
    };
    await fixture.store.register(resolveStoredBindingKey(binding), binding);
    const logger = runtimeEnv.createSubsystemLogger("telegram/bindings");
    using warning = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    using subsystem = vi.spyOn(runtimeEnv, "createSubsystemLogger").mockReturnValue(logger);
    const manager = await createManager({ accountId });
    expect(subsystem).toHaveBeenCalledWith("telegram/bindings");
    expect(warning).toHaveBeenCalledWith(
      expect.stringMatching(
        /1 saved username.*default.*telegram:@builds:77.*numeric Telegram forum ID/,
      ),
    );
    expect.soft(manager.getByConversationId(conversationId)).toBeUndefined();
    expect.soft(manager.listBySessionKey(targetSessionKey)).toEqual([]);
    expect(await storedBindings()).toEqual([binding]);
    await bind(accountId, targetSessionKey, {
      conversation: conversationFor(accountId, "-1002:topic:77"),
      placement: "current",
    });
    const numeric = {
      targetSessionKey,
      targetKind: binding.targetKind,
      conversationId: "-1002:topic:77",
      topicEndpoint: "telegram",
    };
    expect(manager.listBindings()).toMatchObject([numeric]);
    await manager.stop();
    const restored = await createManager({ accountId });
    expect(restored.getByConversationId(conversationId)).toBeUndefined();
    expect(restored.listBySessionKey(targetSessionKey)).toMatchObject([numeric]);
    expect(await storedBindings()).toEqual(
      expect.arrayContaining([binding, expect.objectContaining(numeric)]),
    );
  });

  it.each([
    ["private endpoint", "456:topic:77", "https://api.telegram.org/test", "123456:original"],
    ["forum endpoint", "-1001:topic:77", "https://api.telegram.org/test", "123456:original"],
    ["private bot", "456:topic:77", "https://api.telegram.org", "654321:replacement"],
  ])(
    "keeps independent bindings at the same address across a changed %s",
    async (_kind, address, apiRoot, botToken) => {
      installThreadBindingStore(fixture.store, true);
      const accountId = "default";
      const open = (root = "https://API.Telegram.org:443/", token = "123456:renewed") =>
        createManager({
          accountId,
          cfg: { channels: { telegram: { apiRoot: root, botToken: token } } },
        });
      const attach = (target: string) =>
        bind(accountId, target, {
          conversation: conversationFor(accountId, address),
          placement: "current",
          targetKind: "session",
        });
      const first = "agent:main:first";
      const second = "agent:main:second";
      const original = await open();
      await attach(first);
      const saved = await storedBindings();
      await original.stop();

      const next = await open(apiRoot, botToken);
      expect(next.getByConversationId(address)).toBeUndefined();
      await attach(second);
      await next.touchConversation(address, 41);
      next.updateConversationSync(address, (binding) => ({ ...binding, lastActivityAt: 42 }));
      expect.soft(await storedBindings()).toContainEqual(saved[0]);
      expect.soft(await storedBindings()).toHaveLength(2);
      await next.stop();

      const restored = await open();
      expect.soft(restored.getByConversationId(address)?.targetSessionKey).toBe(first);
      await restored.stop();
      const reopened = await open(apiRoot + "/", botToken);
      expect(reopened.getByConversationId(address)).toMatchObject({
        targetSessionKey: second,
        lastActivityAt: 42,
      });
      await reopened.unbindConversation({ conversationId: address });
      expect(await storedBindings()).toEqual(saved);
      await reopened.stop();
    },
  );

  it("removes hidden endpoint bindings only when the target session ends", async () => {
    const accountId = "default";
    const address = "456:topic:77";
    const open = (apiRoot?: string) =>
      createManager({
        accountId,
        cfg: { channels: { telegram: { apiRoot, botToken: "123456:fixture" } } },
      });
    const service = getSessionBindingService();
    const source = await open();
    const targetSessionKey = "agent:main:archived";
    await bind(accountId, targetSessionKey, {
      conversation: conversationFor(accountId, address),
      placement: "current",
      targetKind: "session",
    });
    await source.stop();
    const other = await open("https://api.telegram.org/test");
    expect(other.listBindings()).toEqual([]);
    expect(await service.unbind({ targetSessionKey, reason: "session-reset" })).toHaveLength(1);
    expect(await service.unbind({ targetSessionKey, reason: "session-reset" })).toEqual([]);
    expect(await storedBindings()).toEqual([]);
    await other.stop();
    expect((await open()).getByConversationId(address)).toBeUndefined();
  });

  it.each([true, false])(
    "keeps a private binding inactive until its owner is verified (same target %s)",
    async (sameTarget) => {
      const accountId = "default";
      const conversationId = "456:topic:77";
      const conversation = conversationFor(accountId, conversationId);
      const targetSessionKey = "agent:main:subagent:original";
      const targetKind = "subagent" as const;
      const legacy = {
        accountId,
        conversationId,
        targetSessionKey,
        targetKind,
        boundAt: 1,
        lastActivityAt: 1,
        metadata: { label: "old bot" },
      };
      await fixture.store.register(resolveStoredBindingKey(legacy), legacy);
      const logger = runtimeEnv.createSubsystemLogger("telegram/bindings");
      using warning = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      using subsystem = vi.spyOn(runtimeEnv, "createSubsystemLogger").mockReturnValue(logger);
      const telegram = { botToken: "123456:fixture" };
      const open = () => createManager({ accountId, cfg: { channels: { telegram } } });
      const manager = await open();
      expect(subsystem).toHaveBeenCalledWith("telegram/bindings");
      expect(warning).toHaveBeenCalledWith(
        expect.stringMatching(/1 saved private topic.*default.*bind the existing session/),
      );
      expect(manager.getByConversationId(conversationId)).toBeUndefined();
      expect(manager.listBySessionKey(targetSessionKey)).toEqual([]);
      expect(await getSessionBindingService().resolveByConversationAsync(conversation)).toBeNull();
      expect(await manager.touchConversation(conversationId)).toBeNull();
      expect(await storedBindings()).toEqual([legacy]);

      const next = sameTarget ? targetSessionKey : "agent:main:subagent:another";
      await bind(accountId, next, { conversation, placement: "current" });
      const current = {
        targetSessionKey: next,
        targetKind,
        botUserId: 123456,
        topicEndpoint: "telegram",
      };
      expect(manager.listBindings()).toMatchObject([current]);
      expect(manager.getByConversationId(conversationId)?.metadata?.label).toBeUndefined();
      await manager.stop();
      const restored = await open();
      expect(restored.listBindings()).toMatchObject([current]);
      expect(await storedBindings()).toHaveLength(sameTarget ? 1 : 2);
      telegram.botToken = "654321:replacement";
      expect(restored.getByConversationId(conversationId)).toBeUndefined();
      telegram.botToken = "123456:rotated";
      await restored.unbindConversation({ conversationId });
      expect(await storedBindings()).toEqual(sameTarget ? [] : [legacy]);
      expect(restored.listBindings()).toEqual([]);
    },
  );

  it.each(["session-reset", "session-delete", "rebind"])(
    "does not revive a skipped forum binding after %s",
    async (action) => {
      const { openTelegramTopicProgress, telegramTopicDeletionKey } =
        await import("./topic-discovery-state.js");
      const accountId = "default";
      const conversationId = "-1001:topic:77";
      const targetSessionKey = "agent:main:earlier";
      const legacy = {
        accountId,
        conversationId,
        targetSessionKey,
        targetKind: "session" as const,
        boundAt: 1,
        lastActivityAt: 1,
      };
      const sibling = {
        ...legacy,
        conversationId: "-1001:topic:78",
        targetSessionKey: "agent:main:other",
      };
      for (const row of [legacy, sibling]) {
        await fixture.store.register(resolveStoredBindingKey(row), row);
      }
      const progress = openTelegramTopicProgress();
      const key = telegramTopicDeletionKey(accountId, "-1001", 77);
      await progress.register(key, { displayUntil: 1 });
      const manager = await createManager({ accountId });
      expect(manager.getByConversationId(conversationId)).toBeUndefined();
      expect(manager.getByConversationId(sibling.conversationId)).toMatchObject(sibling);
      const service = getSessionBindingService();
      expect(await service.unbind({ targetSessionKey, reason: "manual" })).toEqual([]);
      expect(await fixture.store.lookup(resolveStoredBindingKey(legacy))).toEqual(legacy);
      if (action === "rebind") {
        await progress.delete(key);
        await bind(accountId, "agent:main:current", {
          conversation: conversationFor(accountId, conversationId),
          placement: "current",
          targetKind: "session",
        });
        expect(manager.getByConversationId(conversationId)?.targetSessionKey).toBe(
          "agent:main:current",
        );
        await manager.unbindConversation({ conversationId });
      } else {
        await service.unbind({ targetSessionKey, reason: action });
        await progress.delete(key);
      }
      await manager.stop();
      const restored = await createManager({ accountId });
      expect(restored.getByConversationId(conversationId)).toBeUndefined();
      expect(restored.getByConversationId(sibling.conversationId)).toMatchObject(sibling);
      expect(await storedBindings()).toEqual([sibling]);
    },
  );

  async function openLegacyBinding() {
    const accountId = "default";
    const conversationId = "-1001:topic:77";
    const legacy = {
      accountId,
      conversationId,
      targetKind: "session" as const,
      targetSessionKey: "agent:main:earlier",
      boundAt: 1,
      lastActivityAt: 1,
    };
    await fixture.store.register(resolveStoredBindingKey(legacy), legacy);
    const original = await createManager({ accountId });
    expect(original.getByConversationId(conversationId)).toMatchObject(legacy);
    const replace = () =>
      bind(accountId, "agent:main:current", {
        conversation: conversationFor(accountId, conversationId),
        placement: "current",
        targetKind: "session",
      });
    return { legacy, original, replace, accountId, conversationId };
  }

  it("does not revive an upgraded binding after an explicit rebind and detach", async () => {
    const { accountId, conversationId, original, replace } = await openLegacyBinding();
    await replace();
    expect(await storedBindings()).toMatchObject([
      { topicEndpoint: "telegram", targetSessionKey: "agent:main:current" },
    ]);
    await original.unbindConversation({ conversationId });
    await original.stop();
    expect(
      (await createManager({ accountId })).getByConversationId(conversationId),
    ).toBeUndefined();
  });

  it.each(["DELETE", "INSERT"])(
    "keeps a legacy binding intact if replacement fails at %s",
    async (operation) => {
      const { accountId, conversationId, original, replace, legacy } = await openLegacyBinding();
      const { db } = openOpenClawStateDatabase();
      db.exec(`CREATE TRIGGER fail_binding_upgrade BEFORE ${operation} ON plugin_state_entries
        WHEN ${operation === "INSERT" ? "NEW" : "OLD"}.namespace = 'telegram.thread-bindings'
        BEGIN SELECT RAISE(ABORT, 'injected binding failure'); END`);
      try {
        await expect(replace()).rejects.toThrow();
      } finally {
        db.exec("DROP TRIGGER fail_binding_upgrade");
      }
      expect(original.getByConversationId(conversationId)).toMatchObject(legacy);
      expect(await storedBindings()).toEqual([legacy]);
      await replace();
      expect(original.getByConversationId(conversationId)?.targetSessionKey).toBe(
        "agent:main:current",
      );
      await original.unbindConversation({ conversationId });
      await original.stop();
      expect(await storedBindings()).toEqual([]);
      expect((await createManager({ accountId })).listBindings()).toEqual([]);
    },
  );

  it("rejects a legacy replacement if either stored route changed", async () => {
    const { original, replace, legacy, conversationId } = await openLegacyBinding();
    const key = resolveStoredBindingKey(legacy);
    const newer = { ...legacy, targetSessionKey: "agent:main:newer", boundAt: 2 };
    await fixture.store.register(key, newer);
    await expect(replace()).rejects.toThrow(/binding changed/);
    expect(await storedBindings()).toEqual([newer]);
    await fixture.store.register(key, legacy);
    const scoped = { ...newer, topicEndpoint: "telegram" };
    await fixture.store.register(resolveStoredBindingKey(scoped), scoped);
    await expect(replace()).rejects.toThrow(/binding changed/);
    expect(await storedBindings()).toHaveLength(2);
    expect(await fixture.store.lookup(resolveStoredBindingKey(scoped))).toEqual(scoped);
    expect(original.getByConversationId(conversationId)).toMatchObject(legacy);
  });

  it("does not recreate a retired legacy key during a synchronous SDK touch", async () => {
    installThreadBindingStore(fixture.store, true);
    const { original, replace, conversationId } = await openLegacyBinding();
    const store = fixture.store;
    const create = store.createOperation;
    if (!create) {
      throw new Error("Expected worker state operations");
    }
    let touched = false;
    store.createOperation = <Operations extends PluginStateOperationDefinitions>(
      ...args: Parameters<typeof create<Operations>>
    ) => {
      const operation = create<Operations>(...args);
      const run = operation.execute.bind(operation);
      operation.execute = async (...input) => {
        const receipt = await run(...input);
        original.updateConversationSync(conversationId, (current) => ({
          ...current,
          lastActivityAt: 42,
        }));
        touched = true;
        return receipt;
      };
      return operation;
    };
    try {
      await replace();
    } finally {
      store.createOperation = create;
    }
    expect(touched).toBe(true);
    expect(original.getByConversationId(conversationId)?.targetSessionKey).toBe(
      "agent:main:current",
    );
    expect(await storedBindings()).toMatchObject([{ targetSessionKey: "agent:main:current" }]);
    await original.unbindConversation({ conversationId });
    expect(await storedBindings()).toEqual([]);
  });

  it("records the private bot at bind time independently of caller metadata", async () => {
    const accountId = "default";
    const conversationId = "456:topic:77";
    const cfg = { channels: { telegram: { botToken: "123456:fixture" } } };
    const manager = await createManager({ accountId, cfg });
    await bind(accountId, "agent:main:subagent:private", {
      conversation: conversationFor(accountId, conversationId),
      placement: "current",
      metadata: { botUserId: 654321 },
    });
    expect(manager.getByConversationId(conversationId)).toMatchObject({ botUserId: 123456 });
    expect(await storedBindings()).toMatchObject([{ botUserId: 123456 }]);
    await manager.stop();
    cfg.channels.telegram.botToken = "654321:replacement";
    const restored = await createManager({ accountId, cfg });
    expect(restored.getByConversationId(conversationId)).toBeUndefined();
    expect(restored.listBindings()).toEqual([]);
    expect(await storedBindings()).toMatchObject([{ botUserId: 123456 }]);
    await restored.stop();
    cfg.channels.telegram.botToken = "123456:renewed";
    const original = await createManager({ accountId, cfg });
    expect(original.getByConversationId(conversationId)).toMatchObject({ botUserId: 123456 });
  });

  it.each(["session-reset", "session-delete"] as const)(
    "retires active and inactive bot bindings for the same target on %s",
    async (reason) => {
      const accountId = "default";
      const targetSessionKey = "agent:main:shared";
      const other = "agent:main:other";
      const open = (botToken: string) =>
        createManager({ accountId, cfg: { channels: { telegram: { botToken } } } });
      const bindTopic = (topic: number, key: string) =>
        bind(accountId, key, {
          conversation: conversationFor(accountId, `456:topic:${topic}`),
          placement: "current",
          targetKind: "session",
        });
      const service = getSessionBindingService();
      const original = await open("123456:fixture");
      const hidden = await bindTopic(77, targetSessionKey);
      await bindTopic(78, other);
      await original.stop();

      const replacement = await open("654321:replacement");
      expect(replacement.listBySessionKey(targetSessionKey)).toEqual([]);
      expect(await service.unbind({ bindingId: hidden.bindingId, reason: "manual" })).toEqual([]);
      expect(await setIdleTimeout({ accountId, targetSessionKey, idleTimeoutMs: 42 })).toEqual([]);
      const active = await bindTopic(79, targetSessionKey);
      await bindTopic(80, other);
      expect(await storedBindings()).toHaveLength(4);

      const removed = await service.unbind({ targetSessionKey, reason });
      expect(removed.map((record) => record.bindingId).toSorted()).toEqual(
        [hidden.bindingId, active.bindingId].toSorted(),
      );
      expect(await service.unbind({ targetSessionKey, reason })).toEqual([]);
      expect((await storedBindings()).map((row) => row.conversationId).toSorted()).toEqual([
        "456:topic:78",
        "456:topic:80",
      ]);
      await replacement.stop();

      const restored = await open("123456:renewed");
      expect(restored.getByConversationId("456:topic:77")).toBeUndefined();
      expect(restored.getByConversationId("456:topic:78")?.targetSessionKey).toBe(other);
    },
  );

  it("drains accepted mutations in order before restart and rejects retired writes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-06T10:00:00.000Z"));
    const params = { accountId: "drain", persist: true, enableSweeper: false };
    const manager = await createManager(params);
    const { entered, release } = pauseRegistration();
    const binding = bind(params.accountId, "agent:main:subagent:drained");
    await entered.promise;
    expect(manager.getByConversationId("thread")).toBeUndefined();
    const metadata = { label: "requested", payload: { value: "submitted" }, values: ["original"] };
    const replacementBind = bind(params.accountId, "agent:main:subagent:replacement", { metadata });
    metadata.label = "changed after admission";
    metadata.payload.value = "changed";
    metadata.values.push("changed");
    const requestedActivityAt = Date.now() + 1;
    const clock = vi.spyOn(Date, "now").mockReturnValueOnce(requestedActivityAt);
    const touch = manager.touchConversation("thread");
    clock.mockRestore();
    const removal = { conversationId: "thread", throwOnPersistError: true };
    const remove = manager.unbindConversation(removal);
    removal.conversationId = "changed-after-admission";
    let stopped = false;
    const stop = manager.stop().then(() => {
      stopped = true;
    });
    const restart = createManager(params);
    await expect(manager.touchConversation("thread")).rejects.toThrow("stopping");
    expect(stopped).toBe(false);
    release.resolve();
    await binding;
    await expect(replacementBind).resolves.toMatchObject({
      metadata: { label: "requested", payload: { value: "submitted" }, values: ["original"] },
    });
    await expect(touch).resolves.toMatchObject({ lastActivityAt: requestedActivityAt });
    await expect(remove).resolves.toMatchObject({ lastActivityAt: requestedActivityAt });
    await stop;
    const replacement = await restart;
    expect(replacement.listBindings()).toEqual([]);
    expect(await storedBindings()).toEqual([]);
    await manager.stop();
    expect(getTelegramThreadBindingManager(params.accountId)).toBe(replacement);
  });

  it.each([false, true])("does not publish a revoked binding (persist=%s)", async (persist) => {
    const manager = await createManager({ accountId: "authority", persist });
    const service = getSessionBindingService();
    const conversation = conversationFor(manager.accountId);
    const targetSessionKey = "agent:main:subagent:refused";
    const paused = persist ? pauseRegistration() : undefined;
    let current = true;
    expect(service.resolveByConversation(conversation)).toBeNull();
    const binding = bind(manager.accountId, targetSessionKey, {
      assertCurrent: () => {
        if (!current) {
          throw new Error("Command revoked");
        }
      },
    });
    const publishedBeforeRevocation = service.resolveByConversation(conversation);
    if (paused) {
      await paused.entered.promise;
    }
    current = false;
    paused?.release.resolve();
    if (!persist && publishedBeforeRevocation) {
      await expect(binding).resolves.toMatchObject({ targetSessionKey });
      expect(service.resolveByConversation(conversation)).toMatchObject({ targetSessionKey });
    } else {
      await expect(binding).rejects.toThrow("Command revoked");
      expect(service.resolveByConversation(conversation)).toBeNull();
      expect(manager.listBindings()).toEqual([]);
    }
    expect(await storedBindings()).toEqual([]);
  });

  it.each(["before-commit", "after-commit", "after-commit-readonly"] as const)(
    "preserves synchronous SDK touch ordering with a worker binding (%s)",
    async (phase) => {
      installThreadBindingStore(fixture.store, true);
      const manager = await createManager({ accountId: "legacy" });
      const service = getSessionBindingService();
      const conversation = conversationFor(manager.accountId);
      const original = "agent:main:subagent:original";
      const replacement = "agent:main:subagent:replacement";
      const bound = await bind(manager.accountId, original);
      const { entered, release } = pauseRegistration(phase !== "before-commit");
      const pending = bind(manager.accountId, replacement);
      const settled =
        phase === "before-commit"
          ? expect(pending).rejects.toThrow("changed before persistence")
          : expect(pending).resolves.toMatchObject({ targetSessionKey: replacement });
      await entered.promise;
      const readOnly = phase === "after-commit-readonly";
      const native = readOnly ? openOpenClawStateDatabase().db : undefined;
      try {
        native?.exec("PRAGMA query_only = ON");
        service.touch(bound.bindingId, 42, conversation);
      } finally {
        native?.exec("PRAGMA query_only = OFF");
      }
      const targetAfterTouch = phase === "after-commit" ? replacement : original;
      expect(manager.getByConversationId("thread")).toMatchObject({
        targetSessionKey: targetAfterTouch,
        ...(!readOnly ? { lastActivityAt: 42 } : {}),
      });
      release.resolve();
      await settled;
      const targetSessionKey = phase === "before-commit" ? original : replacement;
      expect(manager.getByConversationId("thread")).toMatchObject({
        targetSessionKey,
        ...(!readOnly ? { lastActivityAt: 42 } : {}),
      });
      expect(await storedBindings()).toMatchObject([{ targetSessionKey }]);
      await service.touchAsync(bound.bindingId, 43, conversation);
      expect(await storedBindings()).toMatchObject([{ targetSessionKey, lastActivityAt: 43 }]);
    },
  );

  it("preserves a newer synchronous touch while a default async touch is queued", async () => {
    installThreadBindingStore(fixture.store, true);
    const manager = await createManager({ accountId: "queued-activity" });
    const service = getSessionBindingService();
    const conversation = conversationFor(manager.accountId);
    const bound = await bind(manager.accountId, "agent:main:subagent:active");
    const { entered, release } = pauseRegistration();
    const pending: Promise<unknown>[] = [];
    try {
      pending.push(
        bind(manager.accountId, "agent:main:subagent:queue-blocker", {
          conversation: { ...conversation, conversationId: "other-thread" },
        }),
      );
      await entered.promise;
      const capturedAt = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValueOnce(capturedAt);
      try {
        pending.push(service.touchAsync(bound.bindingId, undefined, conversation));
      } finally {
        clock.mockRestore();
      }
      const newerActivityAt = capturedAt + 1;
      service.touch(bound.bindingId, newerActivityAt, conversation);
      release.resolve();
      await Promise.all(pending);
      expect(manager.getByConversationId("thread")?.lastActivityAt).toBe(newerActivityAt);
      expect(
        (await storedBindings()).find((binding) => binding.conversationId === "thread")
          ?.lastActivityAt,
      ).toBe(newerActivityAt);
    } finally {
      release.resolve();
      await Promise.allSettled(pending);
    }
  });

  it("keeps deprecated lifecycle setters immediately visible and durable", async () => {
    installThreadBindingStore(fixture.store, true);
    const manager = await createManager({ accountId: "legacy-lifecycle" });
    const targetSessionKey = "agent:main:subagent:legacy-lifecycle";
    const target = { accountId: manager.accountId, targetSessionKey };
    const bound = await bind(manager.accountId, targetSessionKey);
    vi.spyOn(fixture.store, "register").mockRejectedValueOnce(new Error("temporary write failure"));
    await setIdleTimeout({ ...target, idleTimeoutMs: 321 });
    getSessionBindingService().touch(bound.bindingId, 42, bound.conversation);
    expect(await storedBindings()).toMatchObject([{ idleTimeoutMs: 321, lastActivityAt: 42 }]);
    const idle = setLegacyIdleTimeout({ ...target, idleTimeoutMs: 123 });
    expect(idle).toMatchObject([{ idleTimeoutMs: 123 }]);
    const lifecycle = { idleTimeoutMs: 123, maxAgeMs: 456 };
    expect(setLegacyMaxAge({ ...target, maxAgeMs: 456 })).toMatchObject([lifecycle]);
    expect(manager.getByConversationId("thread")).toMatchObject(lifecycle);
    expect(await storedBindings()).toMatchObject([lifecycle]);
  });

  it("expires an inactive bot's stale binding while preserving its live topic", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const accountId = "default";
    const open = (botToken: string, enableSweeper = false) =>
      createManager({
        accountId,
        cfg: { channels: { telegram: { botToken } } },
        idleTimeoutMs: 90_000,
        enableSweeper,
      });
    const first = await open("123456:fixture");
    const target = (topic: number) => `agent:main:private-${topic}`;
    for (const topic of [77, 78]) {
      await bind(accountId, target(topic), {
        conversation: conversationFor(accountId, `456:topic:${topic}`),
        placement: "current",
        targetKind: "session",
      });
    }
    await setIdleTimeout({ accountId, targetSessionKey: target(77), idleTimeoutMs: 1 });
    await first.stop();
    const replacement = await open("654321:replacement", true);
    expect(replacement.listBindings()).toEqual([]);
    expect(await storedBindings()).toHaveLength(2);
    vi.advanceTimersByTime(60_000);
    await replacement.stop();
    expect((await storedBindings()).map((row) => row.conversationId)).toEqual(["456:topic:78"]);
    const restored = await open("123456:renewed");
    expect(restored.getByConversationId("456:topic:77")).toBeUndefined();
    expect(restored.getByConversationId("456:topic:78")?.targetSessionKey).toBe(target(78));
  });

  it("rechecks later expiry candidates after a synchronous SDK touch", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    installThreadBindingStore(fixture.store, true);
    const manager = await createManager({
      accountId: "expiry",
      idleTimeoutMs: 1,
      enableSweeper: true,
    });
    const service = getSessionBindingService();
    const bindExpiry = (conversationId: string) =>
      bind(manager.accountId, "agent:main:subagent:expiry", {
        conversation: conversationFor(manager.accountId, conversationId),
      });
    await bindExpiry("first");
    const second = await bindExpiry("second");
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const remove = fixture.store.delete.bind(fixture.store);
    vi.spyOn(fixture.store, "delete").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return await remove(...args);
    });
    vi.advanceTimersByTime(60_000);
    await entered.promise;
    const touchedAt = Date.now();
    service.touch(second.bindingId, touchedAt, second.conversation);
    release.resolve();
    await manager.stop();
    expect(await storedBindings()).toMatchObject([
      { conversationId: "second", lastActivityAt: touchedAt },
    ]);
  });

  it("keeps an ordinary topic creation failure separate from a policy refusal", async () => {
    const accountId = "default";
    const manager = await createManager({ accountId });
    createForumTopicMock.mockRejectedValueOnce(new Error("Telegram rejected the request"));
    await expect(
      bind(accountId, "agent:main:subagent:rejected", {
        conversation: conversationFor(accountId, "-100200300"),
        placement: "child",
      }),
    ).rejects.toThrow("failed to bind");
    expect(createForumTopicMock).toHaveBeenCalledOnce();
    expect(manager.listBindings()).toEqual([]);
    expect(await storedBindings()).toEqual([]);
  });

  it.each(["before-create", "after-create"] as const)("topic admission: %s", async (revokeAt) => {
    const manager = await createManager({ accountId: "default", persist: false });
    const targetSessionKey = "agent:main:created-topic";
    let ownerCurrent = true;
    let nativeCreates = 0;
    createForumTopicMock.mockImplementationOnce(async (_chatId, _name, options) => {
      if (revokeAt === "before-create") {
        ownerCurrent = false;
      }
      options.assertPlatformSendAuthorized?.();
      nativeCreates += 1;
      ownerCurrent = false;
      return { chatId: "-100200300", topicId: 88, name: "Bound topic" };
    });
    const result = bind("default", targetSessionKey, {
      targetKind: "session",
      conversation: conversationFor("default", "-100200300"),
      placement: "child",
      assertCurrent: () => {
        if (!ownerCurrent) {
          throw new Error("Command owner was revoked");
        }
      },
    });
    if (revokeAt === "before-create") {
      await expect(result).rejects.toThrow("failed to bind");
      expect(nativeCreates).toBe(0);
      expect(manager.getByConversationId("-100200300:topic:88")).toBeUndefined();
    } else {
      await expect(result).resolves.toMatchObject({ targetSessionKey });
      expect(nativeCreates).toBe(1);
      expect(manager.getByConversationId("-100200300:topic:88")).toMatchObject({
        targetSessionKey,
      });
    }
  });

  it.each([
    ["agent:main:fork:ordinary", "session"],
    ["agent:main:telegram:group:acp:ordinary", "session"],
    ["agent:codex:acp:binding:telegram:default:configured", "acp"],
    ["global", "acp"],
    ["agent:main:subagent:child", "subagent"],
  ] as const)(
    "preserves classified %s through topic creation and restart",
    async (targetSessionKey, targetKind) => {
      const options = { accountId: "default" };
      const manager = await createManager(options);
      acpHost.classify.mockResolvedValueOnce(targetKind);
      createForumTopicMock.mockResolvedValueOnce({
        chatId: "-100200300",
        topicId: 88,
        name: "Bound topic",
      });
      const binding = await bind(options.accountId, targetSessionKey, {
        targetKind: targetKind === "subagent" ? "subagent" : "session",
        conversation: conversationFor(options.accountId, "-100200300"),
        placement: "child",
      });
      expect(acpHost.classify).toHaveBeenCalledWith(
        expect.objectContaining({
          cfg: TELEGRAM_THREAD_BINDINGS_TEST_CFG,
          targetSessionKey,
          targetKind: targetKind === "subagent" ? "subagent" : "session",
          metadata: {},
          agentId: undefined,
          channel: "Telegram",
          assertCurrent: expect.any(Function),
        }),
      );
      expect(manager.getByConversationId("-100200300:topic:88")?.targetKind).toBe(targetKind);
      await manager.stop();
      acpHost.read.mockClear().mockResolvedValue({ storeReadFailed: false });
      const reloaded = await createManager(options);
      if (targetKind === "acp" && targetSessionKey !== "global") {
        expect(reloaded.listBindings()).toEqual([]);
        expect(await storedBindings()).toEqual([]);
      } else {
        expect(reloaded.getByConversationId("-100200300:topic:88")?.targetKind).toBe(targetKind);
        expect(
          await getSessionBindingService().resolveByConversationAsync(binding.conversation),
        ).toMatchObject({ targetSessionKey });
        expect(acpHost.read).not.toHaveBeenCalled();
      }
    },
  );

  it("refreshes legacy ACP-coerced ordinary bindings without dropping target metadata", async () => {
    const options = { accountId: "legacy" };
    const manager = await createManager(options);
    const targetSessionKey = "agent:main:fork:legacy";
    await bind(options.accountId, targetSessionKey, {
      targetKind: "session",
      metadata: { label: "retained", opaque: "retained" },
    });
    await manager.stop();
    for (const row of await fixture.store.entries()) {
      await fixture.store.register(row.key, { ...row.value, targetKind: "acp" });
    }
    const reloaded = await createManager(options);
    await bind(options.accountId, targetSessionKey, { targetKind: "session" });
    expect(reloaded.getByConversationId("thread")).toMatchObject({
      targetKind: "session",
      label: "retained",
      metadata: { opaque: "retained" },
    });
  });

  it("forwards classification facts/current authority and refuses native creation on failure", async () => {
    const manager = await createManager({ accountId: "uncertain" });
    const assertCurrent = vi.fn();
    let forwardedAuthorityCalls = 0;
    const metadata = { agentId: "main", label: "classify this target" };
    acpHost.classify.mockImplementationOnce(async (input) => {
      const calls = assertCurrent.mock.calls.length;
      input.assertCurrent();
      forwardedAuthorityCalls = assertCurrent.mock.calls.length - calls;
      throw new Error("Classification refused");
    });
    await expect(
      bind(manager.accountId, "global", {
        targetKind: "session",
        conversation: conversationFor(manager.accountId, "-100200300"),
        placement: "child",
        metadata,
        assertCurrent,
      }),
    ).rejects.toThrow("Classification refused");
    expect(acpHost.classify).toHaveBeenCalledOnce();
    expect(acpHost.classify).toHaveBeenCalledWith(
      expect.objectContaining({
        cfg: TELEGRAM_THREAD_BINDINGS_TEST_CFG,
        targetSessionKey: "global",
        targetKind: "session",
        metadata,
        agentId: "main",
        channel: "Telegram",
      }),
    );
    expect(forwardedAuthorityCalls).toBe(1);
    expect(createForumTopicMock).not.toHaveBeenCalled();
    expect(manager.listBindings()).toEqual([]);
  });

  it("drops stopped-manager bindings without clearing a replacement generation", async () => {
    const options = { accountId: "manager-lifecycle", persist: false };
    const stopped = await createManager(options);
    await bind(options.accountId, "agent:main:subagent:stopped", {
      conversation: conversationFor(options.accountId, "stopped-thread"),
    });
    await stopped.stop();
    const replacement = await createManager(options);
    expect(replacement.getByConversationId("stopped-thread")).toBeUndefined();
    await bind(options.accountId, "agent:main:subagent:replacement", {
      conversation: conversationFor(options.accountId, "replacement-thread"),
    });
    await stopped.stop();
    expect(getTelegramThreadBindingManager("manager-lifecycle")).toBe(replacement);
    expect(replacement.getByConversationId("replacement-thread")?.targetSessionKey).toBe(
      "agent:main:subagent:replacement",
    );
  });

  it("persists only the changed binding without scanning or rewriting its siblings", async () => {
    const manager = await createManager({ accountId: "row-writes" });
    const entries = vi.spyOn(fixture.store, "entries");
    const register = vi.spyOn(fixture.store, "register");
    const remove = vi.spyOn(fixture.store, "delete");
    const first = await bind(manager.accountId, "agent:main:subagent:first-row", {
      conversation: conversationFor(manager.accountId, "first-thread"),
    });
    await bind(manager.accountId, "agent:main:subagent:second-row", {
      conversation: conversationFor(manager.accountId, "second-thread"),
    });
    await manager.touchConversation("first-thread");
    await getSessionBindingService().unbind({
      bindingId: first.bindingId,
      reason: "test-row-delete",
    });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(register.mock.calls.map(([, row]) => row.conversationId)).toEqual([
      "first-thread",
      "second-thread",
      "first-thread",
    ]);
    expect(entries).not.toHaveBeenCalled();
    expect(manager.getByConversationId("second-thread")).toBeDefined();
    await manager.stop();
    const reloaded = await createManager({ accountId: manager.accountId });
    expect(reloaded.getByConversationId("first-thread")).toBeUndefined();
    expect(reloaded.getByConversationId("second-thread")).toBeDefined();
  });

  it.each([false, true])("refreshes same-target metadata (replace=%s)", async (replace) => {
    const manager = await createManager({ accountId: "replacement-owner" });
    const service = getSessionBindingService();
    const conversation = conversationFor(manager.accountId, "replacement-thread");
    const originalTarget = "plugin-binding:owner-plugin:original";
    const runtimeMetadata = {
      pluginBindingOwner: "plugin",
      pluginId: "owner-plugin",
      pluginRoot: "/plugins/owner-plugin",
      agentId: "previous-agent",
      boundBy: "previous-user",
      opaque: { runtimeId: "original" },
    };
    await bind(manager.accountId, originalTarget, {
      targetKind: "session",
      conversation,
      metadata: { ...runtimeMetadata, idleTimeoutMs: 90_000 },
    });
    const targetSessionKey = replace ? "agent:main:subagent:replacement" : originalTarget;

    await bind(manager.accountId, targetSessionKey, {
      targetKind: replace ? "subagent" : "session",
      conversation,
      metadata: { label: "updated" },
    });
    await manager.stop();
    await createManager({ accountId: manager.accountId });

    const binding = service.resolveByConversation(conversation);
    expect(binding?.targetSessionKey).toBe(targetSessionKey);
    expect(binding?.metadata).toMatchObject({ label: "updated", idleTimeoutMs: 90_000 });
    for (const [key, value] of Object.entries(runtimeMetadata)) {
      expect(binding?.metadata?.[key]).toEqual(replace ? undefined : value);
    }
  });

  it("starts with empty bindings when the plugin-state store cannot be read", async () => {
    installThreadBindingStore({
      ...fixture.store,
      entries() {
        throw new Error("state unavailable");
      },
    });
    const manager = await createManager({ accountId: "read-failure" });
    expect(manager.listBindings()).toStrictEqual([]);
  });

  it.each([
    { persist: false, idleTimeoutMs: 60 * 60 * 1000, maxAgeMs: 2 * 60 * 60 * 1000 },
    { persist: true, idleTimeoutMs: 90_000, maxAgeMs: 6 * 60 * 60 * 1000 },
  ])("durable lifecycle (persist=$persist)", async ({ persist, idleTimeoutMs, maxAgeMs }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-06T10:00:00.000Z"));
    const options = { accountId: "lifecycle", persist, enableSweeper: false };
    const manager = await createManager(options);
    const targetSessionKey = "agent:main:subagent:child";
    const target = { accountId: manager.accountId, targetSessionKey };
    await bind(manager.accountId, targetSessionKey, {
      metadata: { retained: "yes", omitted: undefined },
    });
    await setIdleTimeout({ ...target, idleTimeoutMs });
    vi.setSystemTime(new Date("2026-03-06T12:00:00.000Z"));
    await setMaxAge({ ...target, maxAgeMs });
    await manager.stop();
    const reloaded = await createManager(options);
    const stored = (await storedBindings()).filter((row) => row.accountId === manager.accountId);
    if (persist) {
      expect(reloaded.getByConversationId("thread")).toMatchObject({
        idleTimeoutMs,
        maxAgeMs,
        boundAt: Date.parse("2026-03-06T10:00:00.000Z"),
        lastActivityAt: Date.parse("2026-03-06T12:00:00.000Z"),
      });
      expect(reloaded.getByConversationId("thread")?.metadata).toStrictEqual({ retained: "yes" });
      expect(stored[0]?.idleTimeoutMs).toBe(90_000);
      expect(stored[0]?.metadata).toStrictEqual({ retained: "yes" });
    } else {
      expect(reloaded.getByConversationId("thread")).toBeUndefined();
      expect(stored).toStrictEqual([]);
    }
  });

  const options = { accountId: "default" };
  const storeBinding = async (targetSessionKey: string, conversationId = "thread") => {
    const manager = await createManager(options);
    await bind(options.accountId, targetSessionKey, {
      targetKind: "session",
      conversation: conversationFor(options.accountId, conversationId),
    });
    await manager.stop();
    acpHost.read.mockClear();
  };
  const expectStoredBinding = async (conversationId: string, targetSessionKey: string) => {
    expect(await storedBindings()).toContainEqual(
      expect.objectContaining({ conversationId, targetSessionKey }),
    );
  };

  it.each([
    { target: "agent:main:acp:stale", storeReadFailed: false, retained: false },
    { target: "agent:main:acp:read-failed", storeReadFailed: true, retained: true },
    { target: "plugin-binding:openclaw-codex-app-server:valid", retained: true },
  ])("reconciles $target on restart", async ({ target, storeReadFailed, retained }) => {
    await storeBinding(target);
    if (storeReadFailed !== undefined) {
      acpHost.read.mockResolvedValue({ storeReadFailed });
    }
    const reloaded = await createManager(options);
    if (retained) {
      expect(reloaded.getByConversationId("thread")?.targetSessionKey).toBe(target);
    } else {
      expect(reloaded.getByConversationId("thread")).toBeUndefined();
      expect((await storedBindings()).map((binding) => binding.conversationId)).not.toContain(
        "thread",
      );
    }
    if (storeReadFailed === undefined) {
      expect(acpHost.read).not.toHaveBeenCalled();
    }
  });

  it("propagates a refused session join without deleting the stored binding", async () => {
    const target = "agent:main:acp:refused";
    await storeBinding(target, "refused");
    const error = new IncognitoSessionEndedError();
    acpHost.read.mockRejectedValue(error);

    await expect(createManager(options)).rejects.toBe(error);
    await expectStoredBinding("refused", target);
  });

  it("retains persisted incognito bindings when prepared cleanup loses authority", async () => {
    const target = "agent:main:dashboard:incognito-prepared";
    acpHost.classify.mockResolvedValueOnce("acp");
    await storeBinding(target, "prepared");
    let current = true;
    const error = new IncognitoSessionEndedError();
    const remove = fixture.store.delete.bind(fixture.store);
    const deletion = vi.spyOn(fixture.store, "delete").mockImplementation(async (...args) => {
      current = false;
      return remove(...args);
    });
    const release = vi.fn();
    try {
      const failure = await createManager({
        ...options,
        prepareAcpSession: async () => ({
          session: { cfg: {}, storePath: "/fixture", sessionKey: target, storeSessionKey: target },
          assertCurrent() {
            if (!current) {
              throw error;
            }
          },
          release,
        }),
      }).catch((caught: unknown) => caught);
      expect(() => rethrowIncognitoSessionError(failure)).toThrow();
      await expectStoredBinding("prepared", target);
      expect(release).toHaveBeenCalledOnce();
    } finally {
      deletion.mockRestore();
    }
  });
});
