import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { prepareConversationBindingInspections } from "openclaw/plugin-sdk/conversation-binding-inspection-runtime";
import {
  getSessionBindingService,
  registerSessionBindingAdapter,
  testing,
} from "openclaw/plugin-sdk/conversation-runtime";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import type { tryReadSecretFileSync } from "openclaw/plugin-sdk/secret-file-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveTelegramAccount } from "./accounts.js";
import { resolveTelegramMessageThreadSpec } from "./bot/helpers.js";
import { telegramPlugin } from "./channel.js";
import {
  inspectTelegramConversationRouteOwner,
  inspectTelegramConversationRouteOwners,
} from "./conversation-route-owner.test-support.js";
import {
  inspectTelegramConversationRouteAsync,
  resolveTelegramConversationRoute,
  resolveTelegramTargetSession,
} from "./conversation-route.js";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
import { clearTelegramRuntimeForTest } from "./runtime.test-support.js";
import { useTelegramThreadBindingsFixture } from "./thread-bindings.test-support.js";
import { openTelegramTopicProgress, telegramTopicDeletionKey } from "./topic-discovery-state.js";

const tryReadSecretFileSyncMock = vi.hoisted(() =>
  vi.fn((): ReturnType<typeof tryReadSecretFileSync> => {
    throw new Error("reply mode must not read Telegram credentials");
  }),
);

vi.mock("openclaw/plugin-sdk/secret-file-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/secret-file-runtime")>()),
  tryReadSecretFileSync: tryReadSecretFileSyncMock,
}));

const messaging = telegramPlugin.messaging!;
type TelegramConfig = NonNullable<NonNullable<OpenClawConfig["channels"]>["telegram"]>;
function config(
  telegram: TelegramConfig,
  rest: Omit<OpenClawConfig, "channels"> = {},
): OpenClawConfig {
  return { ...rest, channels: { telegram } };
}
type RouteParams = Parameters<NonNullable<typeof messaging.resolveOutboundSessionRoute>>[0];
function resolveRoute(target: string, params: Partial<Omit<RouteParams, "target">> = {}) {
  return messaging.resolveOutboundSessionRoute!({ cfg: {}, agentId: "main", target, ...params });
}
const session = (sessionKey: string, extra: Record<string, unknown> = {}) => ({
  sessionKey,
  baseSessionKey: sessionKey,
  ...extra,
});

describe("telegram session route", () => {
  it.each([
    ["-1001:topic:77", 88, "-1001:topic:88", 88],
    ["-1001:77", "88", "-1001:topic:88", 88],
    ["-1001:topic:77", "77", "-1001:topic:77", 77],
    ["-1001:direct-topic:77", 88, "-1001:direct-topic:77", 77],
    ["456:topic:77", 88, "456:topic:88", 88],
  ] as const)(
    "uses the delivered topic for policy and routing from %s with %s",
    async (to, threadId, expected, id) => {
      expect(telegramPlugin.threading?.resolveCurrentChannelId?.({ to, threadId })).toBe(expected);
      expect(await resolveRoute(to, { threadId })).toMatchObject({
        threadId: id,
        to: `telegram:${expected}`,
      });
      expect(
        messaging.prepareOutboundConversationPermissionKeys!({ to, params: { threadId } })[0],
      ).toBe(expected);
    },
  );

  it("scopes forum outbound routes to the selected account endpoint only", async () => {
    const cfg = config({
      accounts: { work: { apiRoot: "https://PROXY.example:443/api/", tokenFile: "unused" } },
    });
    const work = { cfg, accountId: "work" };
    const address = "-1001:topic:77";
    expect(await resolveRoute(address, work)).toMatchObject({
      threadOwnerId: sha256Hex("https://proxy.example/api/").slice(0, 32),
      threadId: 77,
    });
    expect(await resolveRoute(address)).toMatchObject({ threadOwnerId: null });
    expect(await resolveRoute("-1001:direct-topic:77", work)).not.toHaveProperty("threadOwnerId");
    expect(await resolveRoute("-1001", work)).not.toHaveProperty("threadOwnerId");
  });

  it("scopes explicitly addressed private topics to the selected bot and endpoint", async () => {
    const cfg = config({
      botToken: "123456:fixture",
      accounts: {
        work: { botToken: "654321:fixture", apiRoot: "https://PROXY.example:443/api/" },
        blocked: { botToken: { source: "file", provider: "vault", id: "/telegram/token" } },
      },
    });
    const target = "456:topic:77";
    const work = { cfg, accountId: "work" };
    const owner = `654321.${sha256Hex("https://proxy.example/api/").slice(0, 32)}`;
    expect(await resolveRoute(target, work)).toMatchObject({ threadOwnerId: owner, threadId: 77 });
    expect(await resolveRoute("telegram:456:77", { ...work, threadId: "77" })).toMatchObject({
      threadOwnerId: owner,
    });
    expect(await resolveRoute(target, { cfg, accountId: "default" })).toMatchObject({
      threadOwnerId: "123456",
    });
    for (const accountId of ["blocked", "missing"]) {
      expect(await resolveRoute(target, { cfg, accountId })).not.toHaveProperty("threadOwnerId");
    }
    for (const address of ["456", "456:direct-topic:77", "@alice:topic:77"]) {
      expect(await resolveRoute(address, work)).not.toHaveProperty("threadOwnerId");
    }
  });

  it("reads a private topic owner once per explicit route and never for reply IDs or listings", async () => {
    const cfg = config({ tokenFile: "fixture.bot" }, { session: { dmScope: "per-channel-peer" } });
    const read = tryReadSecretFileSyncMock.mockClear();
    const target = "456:topic:77";
    expect(await resolveRoute("456", { cfg, threadId: 77 })).not.toHaveProperty("threadOwnerId");
    expect(await resolveRoute(target, { cfg, threadId: 88 })).not.toHaveProperty("threadOwnerId");
    expect(
      await resolveRoute("456", {
        cfg,
        currentSessionKey: "agent:main:telegram:direct:456:thread:456:77",
      }),
    ).not.toHaveProperty("threadOwnerId");
    await resolveRoute(target, {
      cfg,
      resolvedTarget: { to: target, source: "directory", kind: "user" },
    });
    expect(read).not.toHaveBeenCalled();
    for (const id of ["123456", "654321"]) {
      read.mockReturnValueOnce({ status: "available", value: `${id}:fixture` });
      expect(await resolveRoute(target, { cfg })).toMatchObject({ threadOwnerId: id });
    }
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("aligns isolated direct topic sessions with inbound reply routing", async () => {
    const route = await resolveRoute("104506878:topic:174872", {
      cfg: { session: { dmScope: "per-account-channel-peer" } },
      agentId: "finance",
      accountId: "finance",
    });
    expect(route).toMatchObject(
      session("agent:finance:telegram:finance:direct:104506878", {
        sessionKey: "agent:finance:telegram:finance:direct:104506878:thread:104506878:174872",
        threadId: 174872,
        from: "telegram:104506878:topic:174872",
        to: "telegram:104506878:topic:174872",
        peer: { kind: "direct", id: "104506878" },
      }),
    );
  });

  it.each(["12345", "@alice"])("recovers isolated direct topic routes for %s", async (target) => {
    const baseSessionKey = `agent:main:telegram:direct:${target}`;
    const sessionKey = `${baseSessionKey}:thread:${target}:99`;
    const route = await resolveRoute(target, {
      cfg: { session: { dmScope: "per-channel-peer" } },
      currentSessionKey: sessionKey,
    });
    expect(route).toMatchObject(
      session(baseSessionKey, { sessionKey, threadId: 99, from: `telegram:${target}:topic:99` }),
    );
  });

  it('does not recover currentSessionKey threads for shared dmScope "main" DMs', async () => {
    const route = await resolveRoute("12345", {
      currentSessionKey: "agent:main:main:thread:12345:99",
    });

    expect(route).toMatchObject(session("agent:main:main", { recipientSessionExact: true }));
    expect(route?.threadId).toBeUndefined();
  });

  it.each([
    [undefined, "agent:main:telegram:work:direct:12345"],
    ["work", "agent:main:main"],
  ])("classifies direct sessions with defaultAccount=%s", async (defaultAccount, expected) => {
    const route = await resolveRoute("12345", {
      cfg: config({ defaultAccount, accounts: { work: {}, personal: {} } }),
      accountId: "work",
    });
    expect(route).toMatchObject(session(expected, { recipientSessionExact: true }));
  });

  const bindings = [
    { agentId: "fallback", match: { channel: "telegram", accountId: "*" } },
    { agentId: "drafts", match: { channel: "telegram", accountId: "drafts" } },
  ];
  const boundNamedAccountCfg = config(
    { accounts: { default: {}, drafts: {} } },
    { session: { dmScope: "per-channel-peer" }, bindings },
  );

  it.each([
    { dmScope: undefined, baseSessionKey: "agent:drafts:telegram:direct:12345" },
    {
      dmScope: "per-account-channel-peer" as const,
      baseSessionKey: "agent:drafts:telegram:drafts:direct:12345",
    },
  ])(
    "aligns explicitly bound DM topics with binding scope $dmScope",
    async ({ dmScope, baseSessionKey }) => {
      const cfg = {
        ...boundNamedAccountCfg,
        bindings: bindings.map((binding) =>
          Object.assign({}, binding, binding.agentId === "drafts" ? { session: { dmScope } } : {}),
        ),
      };
      const route = await resolveRoute("12345", {
        cfg,
        agentId: "drafts",
        accountId: "drafts",
        threadId: 21,
        currentSessionKey: "agent:drafts:telegram:direct:12345:thread:12345:10",
      });
      const { route: inboundRoute, bindingMode } = await resolveTelegramConversationRoute({
        cfg,
        accountId: "drafts",
        chatId: 12345,
        isGroup: false,
        threadSpec: { id: 21, scope: "dm" },
        isDmTopic: true,
        senderId: 12345,
      });
      const inboundSessionKey = resolveTelegramTargetSession({
        cfg,
        route: inboundRoute,
        bindingMode,
        chatId: 12345,
        isGroup: false,
        senderId: 12345,
        dmThreadId: 21,
        botHasTopicsEnabled: true,
      });

      expect(inboundSessionKey).toBe(`${baseSessionKey}:thread:12345:21`);
      expect(route).toMatchObject({ sessionKey: inboundSessionKey, baseSessionKey, threadId: 21 });
    },
  );

  it.each([
    ["fallback", boundNamedAccountCfg],
    [
      "drafts",
      {
        session: boundNamedAccountCfg.session,
        channels: boundNamedAccountCfg.channels,
        agents: { ownership: "explicit", entries: { drafts: {}, other: {} } },
      },
    ],
  ] satisfies [string, RouteParams["cfg"]][])(
    "keeps caller %s isolated when no binding selects it",
    async (agentId, cfg) => {
      const route = await resolveRoute("12345", { cfg, agentId, accountId: "drafts" });
      expect(route?.sessionKey).toBe(`agent:${agentId}:telegram:drafts:direct:12345`);
    },
  );

  it.each([
    ["direct-topic:99", "telegram:-100:direct-topic:99", 99],
    ["topic:99", "telegram:-100:topic:99", 99],
    ["topic:1", "telegram:-100", 1],
  ] as const)("routes group %s to its delivery target", async (scope, to, threadId) => {
    const target = `-100:${scope}`;
    expect(await resolveRoute(target)).toMatchObject({
      sessionKey: `agent:main:telegram:group:${target}`,
      from: `telegram:group:${target}`,
      to,
      threadId,
    });
  });

  it.each([
    ["-100:topic:42", "-100:topic:77", 77],
    ["-100:direct-topic:42", "-100:direct-topic:42", 42],
  ] as const)("routes an explicit send thread for %s", async (target, destination, threadId) => {
    expect(await resolveRoute(target, { threadId: "77" })).toMatchObject({
      sessionKey: `agent:main:telegram:group:${destination}`,
      from: `telegram:group:${destination}`,
      to: `telegram:${destination}`,
      threadId,
    });
  });

  it.each([
    ["-1001:Topic:77", "77", "-1001:topic:77"],
    ["-1001:direct-topic:77", "direct-topic:77", "-1001:direct-topic:77"],
  ])("round-trips registered session topic %s", (rawId, expectedThread, target) => {
    const conversation = messaging.resolveSessionConversation!({ kind: "group", rawId });
    expect(conversation).toMatchObject({
      id: "-1001",
      threadId: expectedThread,
      parentConversationCandidates: ["-1001"],
    });
    const { id, threadId } = conversation!;
    expect(messaging.resolveSessionTarget!({ kind: "group", id, threadId })).toBe(target);
  });

  it("keeps topicless sessions and username targets outside topic parsing", () => {
    expect(messaging.resolveSessionConversation!({ kind: "group", rawId: "-1001" })).toBeNull();
    expect(messaging.resolveSessionTarget!({ kind: "channel", id: "@OpenClawTeam" })).toBe(
      "@OpenClawTeam",
    );
  });

  it("skips unusable command candidates and preserves a later direct topic", () => {
    expect(
      telegramPlugin.bindings?.resolveCommandConversation?.({
        accountId: "default",
        originatingTo: "telegram:-100123",
        commandTo: "telegram:-100123:direct-topic:77",
      }),
    ).toEqual({
      conversationId: "-100123:direct-topic:77",
      parentConversationId: "-100123",
    });
  });

  it.each(["group", "user"] as const)(
    "retains Telegram thread scope while a %s alias needs lookup",
    async (kind) => {
      const to = "@builds_forum";
      const threadId = "-100123:topic:77";
      const route = await resolveRoute(to, {
        threadId,
        resolvedTarget: { to, kind, source: "normalized" },
      });
      expect(route).toMatchObject({ threadId, recipientSessionExact: false });
    },
  );

  it.each(["group", "user"] as const)(
    "keeps the selected inbox and expected chat for a %s alias",
    async (kind) => {
      const to = "@builds_forum:direct-topic:42";
      const threadId = "-100123:topic:77";
      const route = await resolveRoute(to, {
        threadId,
        resolvedTarget: { to, kind, source: "normalized" },
      });
      expect(route).toMatchObject({
        threadId: "-100123:42",
        to: "telegram:" + to,
        recipientSessionExact: false,
      });
      expect(route?.sessionKey).toContain("direct-topic:42");
    },
  );

  it("keeps an explicit username topic send separate from saved destinations", async () => {
    const route = await resolveRoute("@builds:topic:77", {
      resolvedTarget: { to: "@builds", kind: "group", source: "directory" },
    });
    expect(route).toMatchObject({
      to: "telegram:@builds:topic:77",
      threadId: 77,
      recipientSessionExact: false,
    });
  });

  it("does not treat directory-resolved usernames as canonical session ids", async () => {
    const route = await resolveRoute("@team", {
      resolvedTarget: { to: "@team", kind: "group", source: "directory" },
    });

    expect(route).toMatchObject({ peer: { kind: "group" }, recipientSessionExact: false });
  });
});

type Owner = Awaited<ReturnType<typeof inspectTelegramConversationRouteOwner>>;
const defaultAccounts = { default: {} };
const unbound = { enabled: false };
const adapterBase = { channel: "telegram", accountId: "default", listBySession: () => [] };
const configured = (overrides: TelegramConfig = {}) =>
  config({ accounts: defaultAccounts, ...overrides });

describe("inspectTelegramConversationRouteOwner", () => {
  let state: OpenClawTestState;
  beforeEach(async () => {
    state = await createOpenClawTestState({
      prefix: "telegram-route-owner-",
      layout: "state-only",
      applyEnv: true,
    });
    setTelegramPluginStateRuntimeForTests();
    vi.stubEnv("TELEGRAM_BOT_TOKEN", undefined);
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "telegram",
          source: "test",
          plugin: {
            id: "telegram",
            meta: { aliases: [] },
            conversationBindings: {
              supportsCurrentConversationBinding: true,
              createManager: () => ({ stop: () => undefined }),
            },
          },
        },
      ]),
    );
    testing.resetSessionBindingAdaptersForTests();
  });

  afterEach(async () => {
    resetPluginRuntimeStateForTest();
    testing.resetSessionBindingAdaptersForTests();
    vi.unstubAllEnvs();
    clearTelegramRuntimeForTest();
    resetPluginStateStoreForTests();
    await state.cleanup();
  });

  it.each([
    { kind: "group", peerId: "-100123:topic:42", threadId: "42", target: undefined },
    { kind: "direct", peerId: "1001", threadId: undefined, target: "2002" },
  ] as const)(
    "inspects the $kind runtime owner without touching liveness",
    async (conversation) => {
      const touch = vi.fn();
      const resolve = vi.fn((boundConversation) => ({
        bindingId: "binding-topic",
        targetSessionKey: "agent:runtime:bound",
        targetKind: "session" as const,
        conversation: boundConversation,
        status: "active" as const,
        boundAt: 1,
      }));
      registerSessionBindingAdapter({
        ...adapterBase,
        resolveByConversation: resolve,
        touch,
      });
      expect(
        await inspectTelegramConversationRouteOwner({
          cfg: configured({
            groups: { "-100123": { topics: { "42": { agentId: "configured" } } } },
          }),
          accountId: "default",
          conversation,
        }),
      ).toEqual({ kind: "agent", agentId: "runtime" });
      expect(touch).not.toHaveBeenCalled();
      if (conversation.kind === "direct") {
        expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "2002" }));
      }
    },
  );

  const tokenConfig = { botToken: "123456:synthetic", threadBindings: unbound };
  const accountBindings = (agentId: string) => [
    { agentId, match: { channel: "telegram", accountId: "bot-main" } },
  ];
  const mainOwner = { kind: "agent", agentId: "main" } as const;
  it("resolves an outbound DM topic with the same peer binding as an inbound DM", async () => {
    const cfg = config(tokenConfig, {
      agents: { entries: { main: {}, invoices: {} } },
      bindings: [
        {
          agentId: "invoices",
          match: { channel: "telegram", peer: { kind: "direct", id: "456" } },
        },
      ],
    });
    const inspect = (peerId: string, target = "telegram:456:topic:77") =>
      inspectTelegramConversationRouteOwner({
        cfg,
        accountId: "default",
        conversation: { kind: "direct", peerId, threadId: "77", target },
      });
    expect(await inspect("456")).toEqual({ kind: "agent", agentId: "invoices" });
    expect(await inspect("456:topic:77")).toEqual({ kind: "agent", agentId: "invoices" });
    expect(await inspect("456:topic:78")).toBeNull();
    expect(await inspect("987:topic:77")).toBeNull();
    expect.soft(await inspect("987")).toBeNull();
    expect.soft(await inspect("tg:default:987")).toBeNull();
    expect.soft(await inspect("tg:other:456")).toBeNull();
    expect.soft(await inspect("tg:default:topic:456")).toBeNull();
    expect.soft(await inspect("tg:default:456")).toEqual({ kind: "agent", agentId: "invoices" });
    const reply = await inspect("456", "telegram:987");
    expect.soft(reply).toEqual({ kind: "agent", agentId: "invoices" });
    expect.soft(await inspect("456:direct-topic:77")).toBeNull();
  });

  it.each(["456:topic:77", "tg:staff:456:77"])(
    "routes an exact private topic before its parent through %s",
    async (id) => {
      const binding = (agentId: string, peer: string) => ({
        agentId,
        match: {
          channel: "telegram",
          accountId: "staff",
          peer: { kind: "direct" as const, id: peer },
        },
      });
      const cfg = config(
        { accounts: { staff: { ...tokenConfig } } },
        {
          agents: { ownership: "explicit", entries: { main: {}, invoices: {}, finance: {} } },
          bindings: [
            binding("main", "456"),
            { ...binding("invoices", id), session: { dmScope: "per-account-channel-peer" } },
            binding("invoices", "tg:other:456:78"),
            binding("invoices", "456:direct-topic:79"),
          ],
        },
      );
      const chat = {
        cfg,
        accountId: "staff",
        chatId: 456,
        isGroup: false,
        isDmTopic: true,
      };
      const topic = { ...chat, threadSpec: { scope: "dm" as const, id: 77 } };
      const inspect = (target: string) =>
        inspectTelegramConversationRouteOwner({
          cfg,
          accountId: "staff",
          conversation: { kind: "direct", peerId: "456", target },
        });
      const reply = await resolveTelegramConversationRoute({
        ...topic,
        senderId: 456,
        isDmTopic: false,
      });
      expect(reply.route).toMatchObject({ agentId: "main", matchedBy: "binding.peer" });
      const inbound = await resolveTelegramConversationRoute({ ...topic, senderId: 456 });
      expect(inbound.route).toMatchObject({ agentId: "invoices", matchedBy: "binding.peer" });
      const baseSessionKey = "agent:invoices:telegram:staff:direct:456";
      const sessionKey = `${baseSessionKey}:thread:456:77`;
      expect(
        resolveTelegramTargetSession({
          ...chat,
          ...inbound,
          dmThreadId: 77,
          botHasTopicsEnabled: true,
        }),
      ).toBe(sessionKey);
      const outbound = { cfg, accountId: "staff", agentId: "invoices" };
      expect(await resolveRoute("456", { ...outbound, threadId: 77 })).toMatchObject({
        baseSessionKey,
        sessionKey,
        threadId: 77,
      });
      expect(await inspect("456:topic:77")).toEqual({ kind: "agent", agentId: "invoices" });
      for (const sibling of [78, 79]) {
        const parent = await resolveTelegramConversationRoute({
          ...chat,
          threadSpec: { scope: "dm", id: sibling },
        });
        expect(parent.route).toMatchObject({ agentId: "main", matchedBy: "binding.peer.parent" });
        expect(await inspect(`456:topic:${sibling}`)).toEqual(mainOwner);
      }
      const bare = await resolveTelegramConversationRoute({ ...chat, threadSpec: { scope: "dm" } });
      expect(bare.route).toMatchObject({ agentId: "main", matchedBy: "binding.peer" });
      const override = config(
        {
          accounts: {
            staff: {
              ...tokenConfig,
              direct: { "456": { topics: { "77": { agentId: "finance" } } } },
            },
          },
        },
        { agents: cfg.agents, bindings: cfg.bindings },
      );
      expect(
        await resolveRoute("456:topic:77", { ...outbound, cfg: override, agentId: "finance" }),
      ).toMatchObject({
        sessionKey: "agent:finance:telegram:staff:direct:456:thread:456:77",
      });
    },
  );

  it("matches the configured topic alias before the parent for inbound and saved routes", async () => {
    const binding = (agentId: string, id: string, accountId = "staff") => ({
      agentId,
      match: { channel: "telegram", accountId, peer: { kind: "group" as const, id } },
    });
    const cfg = config(
      { accounts: { staff: { ...tokenConfig } } },
      {
        agents: { ownership: "explicit", entries: { main: {}, ops: {} } },
        bindings: [
          binding("main", "-100123"),
          binding("ops", "tg:staff:group:-100123:7"),
          binding("ops", "tg:other:group:-100123:8"),
          binding("ops", "telegram:staff:channel:-100123:10"),
          binding("main", "-100123:topic:10"),
          binding("ops", "tg:other:channel:-100123:11"),
          binding("ops", "tg:staff:group:-100123:9", "*"),
        ],
      },
    );
    const route = (id: number) =>
      resolveTelegramConversationRoute({
        cfg,
        accountId: "staff",
        chatId: "-100123",
        isGroup: true,
        threadSpec: { scope: "forum", id },
      });
    const inspect = (target: string) =>
      inspectTelegramConversationRouteOwner({
        cfg,
        accountId: "staff",
        conversation: { kind: "group", peerId: "-100123", target },
      });
    expect
      .soft((await route(7)).route)
      .toMatchObject({ agentId: "ops", matchedBy: "binding.peer" });
    expect.soft(await inspect("-100123:topic:7")).toEqual({ kind: "agent", agentId: "ops" });
    expect(await inspect("-100123:direct-topic:7")).toEqual(mainOwner);
    expect(await inspect("-100123:topic:8")).toEqual(mainOwner);
    expect(await inspect("-100123:topic:9")).toEqual(mainOwner);
    expect
      .soft((await route(10)).route)
      .toMatchObject({ agentId: "ops", matchedBy: "binding.peer" });
    expect
      .soft(await inspect("channel:-100123:topic:10"))
      .toEqual({ kind: "agent", agentId: "ops" });
    expect
      .soft(await inspect("tg:staff:channel:-100123:10"))
      .toEqual({ kind: "agent", agentId: "ops" });
    expect(await inspect("tg:other:channel:-100123:10")).toBeNull();
    expect(await inspect("-100123:topic:11")).toEqual(mainOwner);
    expect(cfg.bindings?.[3]?.match.peer?.id).toBe("telegram:staff:channel:-100123:10");
    expect(cfg.bindings?.[1]?.match.peer?.id).toBe("tg:staff:group:-100123:7");
    cfg.bindings = [binding("main", "-100123")];
    expect((await route(7)).route.agentId).toBe("main");
  });

  it("uses the account-qualified Telegram topic for route ownership", async () => {
    const cfg = config(
      {
        accounts: { staff: { ...tokenConfig } },
        groups: { "-100123": { topics: { "7": { agentId: "invoices" } } } },
      },
      { agents: { entries: { main: {}, invoices: {} } } },
    );
    const inspect = (target: string) =>
      inspectTelegramConversationRouteOwner({
        cfg,
        accountId: "staff",
        conversation: { kind: "group", peerId: "-100123", threadId: "7", target },
      });
    expect
      .soft(await inspect("telegram:staff:-100123:topic:7"))
      .toEqual({ kind: "agent", agentId: "invoices" });
    expect
      .soft(await inspect("tg:staff:group:-100123:7"))
      .toEqual({ kind: "agent", agentId: "invoices" });
    expect(await inspect("telegram:other:-100123:topic:7")).toBeNull();
    const inbound = (threadId: number, topicAgentId?: string) =>
      resolveTelegramConversationRoute({
        cfg,
        accountId: "staff",
        chatId: "-100123",
        isGroup: true,
        threadSpec: { scope: "forum", id: threadId },
        topicAgentId,
      });
    expect((await inbound(7, "invoices")).route).toMatchObject({
      agentId: "invoices",
      sessionKey: "agent:invoices:telegram:group:-100123:topic:7",
    });
    await expect(inbound(8)).rejects.toThrow("no explicit owner");
  });

  const privateRoute = (cfg: OpenClawConfig) => ({
    cfg,
    accountId: "default",
    conversation: {
      kind: "direct" as const,
      peerId: "456",
      target: "456:topic:42",
      threadId: "42",
    },
  });

  it("preserves a saved private reply when a topic with the same ID is deleted", async () => {
    const route = privateRoute(config(tokenConfig));
    const row = (peerId: string) => ({
      ...route,
      conversation: { ...route.conversation, target: "456", peerId },
    });
    const rows = [row("456"), row("456:topic:42")];
    expect(await inspectTelegramConversationRouteOwners(rows)).toEqual([mainOwner, mainOwner]);
    await openTelegramTopicProgress().register(
      telegramTopicDeletionKey("default", "456", 42, 123456),
      true,
    );
    resetPluginStateStoreForTests();
    expect(await inspectTelegramConversationRouteOwners(rows)).toEqual([mainOwner, null]);
  });

  it.each(["file", "env"] as const)(
    "inspects saved private routes without resolving a blocked %s reference",
    async (source) => {
      const cfg = config({
        botToken: tokenConfig.botToken,
        accounts: {
          default: {
            botToken:
              source === "file"
                ? { source, provider: "vault", id: "/telegram/token" }
                : { source, provider: "restricted", id: "TG_ROUTE_TOKEN" },
            threadBindings: unbound,
          },
          staff: { ...tokenConfig },
        },
      });
      const unresolved = privateRoute(cfg);
      const healthy = { ...unresolved, accountId: "staff" };
      const inspect = () => inspectTelegramConversationRouteOwners([unresolved, healthy]);
      expect(await inspect()).toEqual([mainOwner, mainOwner]);

      // A configured but unresolved reference must not inherit the channel token.
      for (const id of ["default", "staff"]) {
        await openTelegramTopicProgress().register(
          telegramTopicDeletionKey(id, "456", 42, 123456),
          true,
        );
      }
      expect(await inspect()).toEqual([mainOwner, null]);
      expect(() => resolveTelegramAccount({ cfg, accountId: "default" })).toThrow(
        source === "file" ? /unresolved SecretRef/i : /not configured/i,
      );
    },
  );

  it("withholds ownerless private records from searches without blocking live routes", async () => {
    const input = privateRoute(config(tokenConfig));
    const saved = {
      ...input,
      conversation: { ...input.conversation, fromRegistry: true as const },
    };
    expect(
      await inspectTelegramConversationRouteOwners([
        input,
        saved,
        { ...saved, conversation: { ...saved.conversation, threadOwnerId: "123456" } },
      ]),
    ).toEqual([mainOwner, null, mainOwner]);
  });

  it("excludes a saved private thread owned by a different bot from general searches", async () => {
    const route = privateRoute(config(tokenConfig));
    const saved = (threadOwnerId: string) => ({
      ...route,
      conversation: { ...route.conversation, threadOwnerId },
    });
    expect(
      await inspectTelegramConversationRouteOwners([saved("123456"), saved("654321")]),
    ).toEqual([mainOwner, null]);
  });

  it("checks saved forum owners against the endpoint independently of bot identity", async () => {
    const first = "https://proxy.example/api";
    const owner = sha256Hex(first + "/").slice(0, 32);
    const saved = (apiRoot?: string, threadOwnerId?: string) => ({
      cfg: config({ ...tokenConfig, apiRoot }),
      accountId: "default",
      conversation: {
        kind: "group" as const,
        peerId: "-100123",
        target: "-100123:topic:42",
        threadId: "42",
        fromRegistry: true as const,
        threadOwnerId,
      },
    });
    expect(
      await inspectTelegramConversationRouteOwners([
        saved("https://PROXY.example:443/api/", owner),
        saved(first + "/test", owner),
        saved(first),
        saved(undefined, owner),
        saved(),
      ]),
    ).toEqual([mainOwner, null, null, null, mainOwner]);
  });

  it("separates saved private routes by API endpoint even when the bot ID matches", async () => {
    const owner = "123456." + sha256Hex("https://proxy.example/api/").slice(0, 32);
    const saved = (apiRoot: string) => {
      const route = privateRoute(
        config({ botToken: "123456:renewed", threadBindings: unbound, apiRoot }),
      );
      return {
        ...route,
        conversation: { ...route.conversation, fromRegistry: true as const, threadOwnerId: owner },
      };
    };
    expect(
      await inspectTelegramConversationRouteOwners([
        saved("https://PROXY.example:443/api/"),
        saved("https://proxy.example/test"),
        saved("https://proxy.example:8443/api"),
        saved("https://proxy.example/api"),
      ]),
    ).toEqual([mainOwner, null, null, mainOwner]);
  });

  it("distinguishes private topic receipts on different API paths for the same bot", async () => {
    const route = (apiRoot: string) =>
      privateRoute(config({ botToken: "123456:original", threadBindings: unbound, apiRoot }));
    await openTelegramTopicProgress().register(
      telegramTopicDeletionKey("default", "456", 42, 123456, "https://proxy.example/api"),
      true,
    );
    const paths = [
      "https://PROXY.example:443/api/",
      "https://proxy.example/test",
      "https://proxy.example:8443/api",
      "https://proxy.example/api",
    ];
    expect(await inspectTelegramConversationRouteOwners(paths.map(route))).toEqual([
      null,
      mainOwner,
      mainOwner,
      null,
    ]);
  });

  it("keeps private deletion identities separate across config snapshots in one batch", async () => {
    const account = (botToken: string) => config({ botToken, threadBindings: unbound });
    const original = account("123456:original");
    const rotated = account("123456:rotated");
    const replacement = account("654321:replacement");
    await openTelegramTopicProgress().register(
      telegramTopicDeletionKey("default", "456", 42, 123456),
      true,
    );
    const inputs = [original, rotated, replacement, original].map(privateRoute);
    expect(await inspectTelegramConversationRouteOwners(inputs)).toEqual([
      null,
      null,
      mainOwner,
      null,
    ]);
    expect(await inspectTelegramConversationRouteOwners([inputs[2]!, ...inputs])).toEqual([
      mainOwner,
      null,
      null,
      mainOwner,
      null,
    ]);
  });

  it("recovers a missing file identity on the next inspection of the same account", async () => {
    const cfg = config({ tokenFile: "fixture.bot", threadBindings: unbound });
    const read = tryReadSecretFileSyncMock.mockClear();
    const batch = () =>
      inspectTelegramConversationRouteOwners([privateRoute(cfg), privateRoute(cfg)]);
    const unavailable = () =>
      read.mockReturnValueOnce({
        status: "configured_unavailable",
        diagnostic: {
          code: "CREDENTIAL_FILE_UNAVAILABLE",
          path: "channels.telegram.tokenFile",
          reason: "symlink",
        },
      });
    try {
      await openTelegramTopicProgress().register(
        telegramTopicDeletionKey("default", "456", 42, 123456),
        true,
      );
      unavailable();
      expect(await batch()).toEqual([mainOwner, mainOwner]);
      expect(read).toHaveBeenCalledTimes(1);
      read.mockReturnValueOnce({ status: "available", value: "123456:restored" });
      expect(await batch()).toEqual([null, null]);
      expect(read).toHaveBeenCalledTimes(2);
      unavailable();
      resolveTelegramAccount({ cfg, accountId: "default" });
      read.mockReturnValueOnce({ status: "available", value: "654321:replacement" });
      expect(await batch()).toEqual([mainOwner, mainOwner]);
      expect(read).toHaveBeenCalledTimes(4);
    } finally {
      read.mockReset();
    }
  });

  it("refreshes a private bot file between batches without an account refresh", async () => {
    const cfg = config({ tokenFile: "fixture.bot", threadBindings: unbound });
    const read = tryReadSecretFileSyncMock.mockClear();
    const input = privateRoute(cfg);
    try {
      await openTelegramTopicProgress().register(
        telegramTopicDeletionKey("default", "456", 42, 123456),
        true,
      );
      for (const [value, owner] of [
        ["123456:original", null],
        ["123456:rotated", null],
        ["654321:replacement", mainOwner],
        ["123456:restored", null],
      ] as const) {
        read.mockClear().mockReturnValueOnce({ status: "available", value });
        expect(await inspectTelegramConversationRouteOwners([input, input])).toEqual([
          owner,
          owner,
        ]);
        expect(read).toHaveBeenCalledOnce();
      }
    } finally {
      read.mockReset();
    }
  });

  it("requires a numeric forum for a saved topic even when its username is known", async () => {
    const cfg = configured({ threadBindings: unbound });
    const inspect = (target: string, peerId = target) =>
      inspectTelegramConversationRouteOwner({
        accountId: "default",
        cfg,
        conversation: { kind: "group", peerId, target, threadId: "77" },
      });
    expect.soft(await inspect("builds:topic:77")).toBeNull();
    await openTelegramTopicProgress().register(
      telegramTopicDeletionKey("default", "-1001", 77),
      true,
    );
    resetPluginStateStoreForTests();
    expect.soft(await inspect("-1001:topic:77")).toBeNull();
    expect.soft(await inspect("telegram:@builds:topic:77")).toBeNull();
    expect.soft(await inspect("builds:77", "-1002")).toBeNull();
    expect.soft(await inspect("@builds")).toBeNull();
    expect.soft(await inspect("-1002:topic:77")).toEqual(mainOwner);
    expect.soft(await inspect("-1001:direct-topic:77")).toEqual(mainOwner);
  });

  it("keeps healthy saved routes when a sibling receipt is unreadable", async () => {
    const cfg = config({ ...tokenConfig, threadBindings: unbound });
    const route = (id: number, inbox = false) => ({
      cfg,
      accountId: "default",
      conversation: {
        kind: "group" as const,
        peerId: "-100123",
        target: "-100123:" + (inbox ? "direct-topic:" : "topic:") + id,
        threadId: String(id),
      },
    });
    const store = openTelegramTopicProgress();
    const bad = telegramTopicDeletionKey("default", "-100123", 42);
    await store.register(bad, { displayUntil: 1 });
    await store.register(telegramTopicDeletionKey("default", "-100123", 43), true);
    const batch = [route(42), route(44), route(43), route(42, true), route(42), route(44)];
    expect(await inspectTelegramConversationRouteOwners(batch)).toEqual([
      null,
      mainOwner,
      null,
      mainOwner,
      null,
      mainOwner,
    ]);
    expect(await store.lookup(bad)).toEqual({ displayUntil: 1 });
    await store.delete(bad);
    expect(await inspectTelegramConversationRouteOwners(batch)).toEqual([
      mainOwner,
      mainOwner,
      null,
      mainOwner,
      mainOwner,
      mainOwner,
    ]);
  });

  it("shares forum deletion across saved routes while preserving inboxes and private bots", async () => {
    const store = openTelegramTopicProgress();
    const inspect = (target: string, accountId = "default", botToken = tokenConfig.botToken) =>
      inspectTelegramConversationRouteOwner({
        accountId,
        cfg: config({ accounts: { [accountId]: { botToken, threadBindings: unbound } } }),
        conversation: {
          kind: target.startsWith("456") ? "direct" : "group",
          peerId: target.startsWith("456") ? "456" : "-100123",
          target,
          threadId: "42",
        },
      });
    const forum = "-100123:topic:42";
    expect(await inspect(forum)).toEqual(mainOwner);
    await store.register(telegramTopicDeletionKey("default", "-100123", 42), true);
    await store.register(telegramTopicDeletionKey("default", "456", 42, 123456), true);
    resetPluginStateStoreForTests();
    expect.soft(await inspect(forum)).toBeNull();
    expect.soft(await inspect("-100123")).toBeNull();
    expect.soft(await inspect("-100123:direct-topic:42")).toEqual(mainOwner);
    expect.soft(await inspect(forum, "other", "654321:other")).toBeNull();
    expect.soft(await inspect("456:topic:42", "other", "654321:other")).toEqual(mainOwner);
    expect.soft(await inspect("456:topic:42", "default", "123456:rotated")).toBeNull();
    expect.soft(await inspect("456:topic:42", "default", "654321:replacement")).toEqual(mainOwner);
  });

  const accountCases: [string, OpenClawConfig, Owner, string?, boolean?][] = [
    ["temporary adapter gap", configured(), { kind: "unavailable" }],
    ["disabled thread bindings", configured({ threadBindings: unbound }), mainOwner],
    ["removed account", configured(), null, "retired"],
    ["removed default account", config({ accounts: {} }), null],
    ["disabled account", configured({ accounts: { default: { enabled: false } } }), null],
    [
      "disabled channel",
      configured({ enabled: false, accounts: { default: { enabled: true } } }),
      null,
    ],
    [
      "binding-created account with inherited credentials",
      config(tokenConfig, {
        agents: { ownership: "explicit", entries: { main: {}, specialist: {} } },
        bindings: accountBindings("specialist"),
      }),
      { kind: "agent", agentId: "specialist" },
      "bot-main",
    ],
    ["removed account with remaining credentials", config(tokenConfig), null, "retired", false],
    [
      "binding-only account in explicit multi-account config",
      config({ ...tokenConfig, accounts: defaultAccounts }, { bindings: accountBindings("main") }),
      null,
      "bot-main",
    ],
    [
      "implicit default alongside named accounts",
      config({ ...tokenConfig, accounts: { secondary: { botToken: "654321:synthetic" } } }),
      mainOwner,
      undefined,
      false,
    ],
    [
      "unavailable token on an existing account",
      config({
        botToken: {
          source: "env",
          provider: "default",
          id: "OPENCLAW_TEST_MISSING_TELEGRAM_TOKEN",
        },
      }),
      { kind: "unavailable" },
      undefined,
      false,
    ],
  ];
  it.each(accountCases)(
    "resolves %s without a runtime adapter",
    async (_name, cfg, expected, accountId = "default", topic = true) => {
      vi.stubEnv("OPENCLAW_TEST_MISSING_TELEGRAM_TOKEN", undefined);
      expect(
        await inspectTelegramConversationRouteOwner({
          cfg,
          accountId,
          conversation: {
            kind: "group",
            peerId: topic ? "-100123:topic:42" : "-100123",
            ...(topic ? { threadId: "42" } : {}),
          },
        }),
      ).toEqual(expected);
    },
  );
});

describe("telegramPlugin reply threading", () => {
  it.each([
    ["first", { accounts: { sut: { tokenFile: "/tmp/must-not-read", replyToMode: "first" } } }],
    [
      "all",
      {
        replyToMode: "all",
        accounts: {
          sut: { botToken: { source: "file", provider: "telegram_token", id: "value" } },
        },
      },
    ],
    ["off", { replyToMode: "all", accounts: { sut: { replyToMode: "off" } } }],
  ] satisfies [string, NonNullable<OpenClawConfig["channels"]>["telegram"]][])(
    "resolves reply mode %s without reading credentials",
    (expected, telegram) => {
      tryReadSecretFileSyncMock.mockClear();
      const cfg = config(telegram);
      expect(telegramPlugin.threading?.resolveReplyToMode?.({ cfg, accountId: "sut" })).toBe(
        expected,
      );
      expect(tryReadSecretFileSyncMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["-100123", "telegram:-100123", true],
    ["telegram:-100123", "-100123", true],
    ["-100123:topic:77", "telegram:-100123:77", true],
    ["1234:topic:77", "telegram:1234:topic:77", true],
    ["1234:topic:77", "telegram:1234:topic:78", false],
    ["-100123:direct-topic:77", "telegram:-100123:direct-topic:77", true],
    ["-100123:direct-topic:77", "telegram:-100123:direct-topic:78", false],
    ["-100123:topic:77", "telegram:-100123:direct-topic:77", false],
    ["-100123:topic:77", "telegram:-100123:topic:78", false],
    ["-100456", "telegram:-100123", false],
    ["1234:topic:77", "telegram:1234", true, "77"],
    ["1234:topic:78", "telegram:1234", false, "77"],
    ["1234", "telegram:1234", true, "77"],
  ] as const)(
    "matches canonical target %s against current channel %s: %s (thread %s)",
    (target, currentChannelId, expected, currentThreadTs?: string) => {
      expect(
        telegramPlugin.threading?.matchesToolContextTarget?.({
          target,
          toolContext: { currentChannelId, currentThreadTs },
        }),
      ).toBe(expected);
    },
  );

  it("recovers missing thread metadata from the target only for the same chat", () => {
    const cfg: OpenClawConfig = {};
    const toolContext = telegramPlugin.threading?.buildToolContext?.({
      cfg,
      accountId: "default",
      context: { To: "telegram:-1001:topic:77", CurrentMessageId: "msg-1" },
    });
    expect(
      ["telegram:-1001", "telegram:-1002"].map((to) =>
        telegramPlugin.threading?.resolveAutoThreadId?.({ cfg, to, toolContext }),
      ),
    ).toEqual(["77", undefined]);
    expect(Object.hasOwn(toolContext ?? {}, "currentMessageId")).toBe(true);
    expect(toolContext?.currentMessageId).toBeUndefined();
    for (const currentMessageId of ["3f2b8c1e-9d4a-4f6b-8e2d-cronturn", "0", "-1", "", "456"]) {
      const projected = telegramPlugin.threading?.buildToolContext?.({
        cfg,
        accountId: "default",
        context: { To: "telegram:-1001:topic:77", CurrentMessageId: currentMessageId },
      });
      expect(projected?.currentMessageId).toBe(currentMessageId === "456" ? "456" : undefined);
    }
  });

  it.each([
    ["telegram:1234", "telegram:1234", "533274", "533274"],
    ["telegram:-1001:topic:99", "telegram:-1001:topic:77", "77", undefined],
    ["telegram:-1001:direct-topic:42", "telegram:-1001:topic:77", "77", undefined],
  ] as const)(
    "respects the registered thread selection for %s",
    (to, currentChannelId, currentThreadTs, expected) => {
      expect(
        telegramPlugin.threading?.resolveAutoThreadId?.({
          cfg: {},
          to,
          toolContext: { currentChannelId, currentThreadTs },
        }),
      ).toBe(expected);
    },
  );
});

describe("Telegram conversation bindings", () => {
  const fixture = useTelegramThreadBindingsFixture();
  it("keeps the admitted chat and topic owners after a Telegram binding moves", async () => {
    const cfg = config(
      {
        accounts: defaultAccounts,
        groups: {
          "-100123": { topics: { "42": { agentId: "beta" } } },
          "-100500": { topics: { "*": { agentId: "alpha" }, "1": { agentId: "beta" } } },
        },
      },
      {
        agents: { entries: { alpha: {}, beta: {} } },
        bindings: [
          { agentId: "beta", match: { channel: "telegram", accountId: "default" } },
          {
            agentId: "alpha",
            match: {
              channel: "telegram",
              accountId: "default",
              peer: { kind: "group", id: "-100123" },
            },
          },
        ],
      },
    );
    const manager = await fixture.createManager({ cfg, accountId: "default", persist: false });
    const scoped = {
      channel: "telegram",
      accountId: "default",
      conversationId: "-100123:topic:77",
    };
    await getSessionBindingService().bind({
      conversation: scoped,
      placement: "current",
      targetSessionKey: "agent:beta:bound",
      targetKind: "session",
    });
    await getSessionBindingService().bind({
      conversation: { ...scoped, conversationId: "-100123:topic:88" },
      placement: "current",
      targetSessionKey: "agent:beta:bound",
      targetKind: "session",
      metadata: { pluginBindingOwner: "plugin", pluginId: "fixture", pluginRoot: "/fixture" },
    });
    const capture = (claimActive: boolean) =>
      messaging.captureBoundConversationPermissions!({
        cfg,
        accountId: "default",
        agentId: "alpha",
        hasActivePluginClaimOwner: () => claimActive,
      });
    const original = await capture(true);
    await manager.unbindConversation({ conversationId: scoped.conversationId });
    const current = await capture(false);
    const mayPost = (
      permissions: Record<string, boolean>,
      to: string,
      params: Record<string, unknown> = {},
    ) =>
      messaging.prepareOutboundConversationPermissionKeys!({ to, params })
        .map((key) => permissions[key])
        .find((decision) => decision !== undefined) === true;
    expect(mayPost(original, "-100123")).toBe(true);
    expect(mayPost(original, "-100123:topic:5")).toBe(true);
    const native = { threadId: "5", messageThreadId: 42 };
    expect(mayPost(original, "-100123:topic:5", native)).toBe(false);
    expect(native.threadId).toBe("42");
    expect(mayPost(original, "-100123:topic:77")).toBe(false);
    expect(mayPost(current, "-100123:topic:77")).toBe(true);
    expect(mayPost(original, "-100123:topic:88")).toBe(false);
    expect(mayPost(current, "-100123:topic:88")).toBe(true);
    expect(mayPost(current, "-100456")).toBe(false);
    expect(mayPost(current, "-100500:topic:5")).toBe(true);
    expect(mayPost(current, "-100500")).toBe(false);
    expect(mayPost(current, "-100500:topic:1")).toBe(false);
  });
  it("preserves the private binding when bot identity is missing or changes during a bind", async () => {
    const accountId = "default";
    const cfg = config({ tokenFile: "fixture.bot", accounts: defaultAccounts });
    const read = tryReadSecretFileSyncMock.mockClear();
    const unavailable = () =>
      read.mockReturnValue({
        status: "configured_unavailable",
        diagnostic: {
          code: "CREDENTIAL_FILE_UNAVAILABLE",
          path: "channels.telegram.tokenFile",
          reason: "symlink",
        },
      });
    const useBot = (value: string) => read.mockReturnValue({ status: "available", value });
    const conversationId = "456:topic:77";
    const bind = (key: string) =>
      getSessionBindingService().bind({
        conversation: { channel: "telegram", accountId, conversationId },
        placement: "current",
        targetKind: "session",
        targetSessionKey: "agent:main:fork:" + key,
      });
    try {
      unavailable();
      const manager = await fixture.createManager({ cfg, accountId, enableSweeper: false });
      await expect(bind("missing")).rejects.toThrow(/bot unavailable or changed/);
      expect(await fixture.storedBindings()).toEqual([]);
      useBot("123456:original");
      await bind("original");
      const prior = await fixture.storedBindings();
      expect(prior).toMatchObject([{ botUserId: 123456 }]);
      unavailable();
      await expect(bind("inactive")).rejects.toThrow(/bot unavailable or changed/);
      expect(await fixture.storedBindings()).toEqual(prior);
      // Admission reads the original bot. The next read sees a replacement
      // at the same path, before the queued mutation can publish the binding.
      useBot("654321:replacement").mockReturnValueOnce({
        status: "available",
        value: "123456:rotated",
      });
      await expect(bind("changed")).rejects.toThrow(/bot unavailable or changed/);
      expect(await fixture.storedBindings()).toEqual(prior);
      expect(manager.getByConversationId(conversationId)).toBeUndefined();
      useBot("123456:restored");
      expect(manager.getByConversationId(conversationId)?.targetSessionKey).toBe(
        "agent:main:fork:original",
      );
      useBot("654321:replacement");
      await bind("replacement");
      const original = { botUserId: 123456, targetSessionKey: "agent:main:fork:original" };
      const replacement = { botUserId: 654321, targetSessionKey: "agent:main:fork:replacement" };
      const stored = await fixture.storedBindings();
      expect(stored.toSorted((a, b) => (a.botUserId ?? 0) - (b.botUserId ?? 0))).toMatchObject([
        original,
        replacement,
      ]);
      expect(manager.listBindings()).toMatchObject([replacement]);
      useBot("123456:rotated");
      expect(manager.getByConversationId(conversationId)).toMatchObject(original);
      expect(manager.listBindings()).toMatchObject([original]);
      expect(await manager.touchConversation(conversationId, 101)).toMatchObject({
        ...original,
        lastActivityAt: 101,
      });
      useBot("654321:replacement");
      expect(await manager.unbindConversation({ conversationId })).toMatchObject(replacement);
      expect(manager.getByConversationId(conversationId)).toBeUndefined();
      useBot("123456:original");
      expect(await fixture.storedBindings()).toMatchObject([{ ...original, lastActivityAt: 101 }]);
      expect(manager.getByConversationId(conversationId)).toMatchObject(original);
    } finally {
      read.mockReset();
    }
  });

  it("skips file reads for unbound private addresses before and after detach", async () => {
    const cfg = config({ tokenFile: "fixture.bot", accounts: defaultAccounts });
    const accountId = "default";
    const conversation = { channel: "telegram", accountId, conversationId: "456:topic:77" };
    const read = tryReadSecretFileSyncMock.mockReturnValue({
      status: "available",
      value: "123456:original",
    });
    try {
      const manager = await fixture.createManager({ cfg, accountId, enableSweeper: false });
      read.mockClear();
      expect(manager.getByConversationId(conversation.conversationId)).toBeUndefined();
      expect(read).not.toHaveBeenCalled();
      const bind = () =>
        getSessionBindingService().bind({
          conversation,
          placement: "current",
          targetKind: "session",
          targetSessionKey: "agent:main:fork:private-topic",
        });
      await bind();
      await manager.touchConversation(conversation.conversationId);
      read.mockClear();
      expect(manager.getByConversationId("456:topic:78")).toBeUndefined();
      expect(read).not.toHaveBeenCalled();
      read.mockReturnValue({ status: "available", value: "654321:replacement" });
      await bind();
      expect(await manager.unbindConversation(conversation)).toMatchObject({ botUserId: 654321 });
      read.mockReturnValue({ status: "available", value: "123456:restored" });
      expect(await manager.unbindConversation(conversation)).toMatchObject({ botUserId: 123456 });
      read.mockClear();
      expect(manager.getByConversationId(conversation.conversationId)).toBeUndefined();
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockReset();
    }
  });

  it("reads one private bot identity per selection and validation pass", async () => {
    const cfg = config({ tokenFile: "fixture.bot", accounts: defaultAccounts });
    const accountId = "default";
    const read = tryReadSecretFileSyncMock.mockReturnValue({
      status: "available",
      value: "123456:original",
    });
    const refs = ["456:topic:77", "456:topic:78"].map((conversationId) => ({
      channel: "telegram",
      accountId,
      conversationId,
    }));
    const targetSessionKey = "agent:main:fork:private-topic";
    try {
      await fixture.createManager({ cfg, accountId, enableSweeper: false });
      for (const conversation of refs) {
        await getSessionBindingService().bind({
          conversation,
          placement: "current",
          targetKind: "session",
          targetSessionKey,
        });
      }
      read.mockClear();
      const selected = await prepareConversationBindingInspections(refs);
      try {
        expect(read).toHaveBeenCalledOnce();
        read.mockClear().mockReturnValue({ status: "available", value: "123456:renewed" });
        expect(selected.inspect()).toMatchObject(
          refs.map(() => ({ binding: { targetSessionKey } })),
        );
        expect(read).toHaveBeenCalledOnce();
        read.mockClear().mockReturnValue({ status: "available", value: "654321:replacement" });
        expect(() => selected.inspect()).toThrow("Telegram thread binding selection changed");
        expect(read).toHaveBeenCalledOnce();
      } finally {
        selected.dispose();
      }
    } finally {
      read.mockReset();
    }
  });

  it("refreshes active binding ownership after replacing a bot file in place", async () => {
    const accountId = "default";
    const cfg = config({ tokenFile: "fixture.bot", accounts: defaultAccounts });
    const read = tryReadSecretFileSyncMock.mockReturnValue({
      status: "available",
      value: "123456:original",
    });
    try {
      const manager = await fixture.createManager({ cfg, accountId, enableSweeper: false });
      for (const conversationId of ["456:topic:77", "456:topic:78"]) {
        await getSessionBindingService().bind({
          conversation: { channel: "telegram", accountId, conversationId },
          placement: "current",
          targetKind: "session",
          targetSessionKey: "agent:main:fork:private-topic",
        });
      }
      for (const [value, count] of [
        ["123456:rotated", 2],
        ["654321:replacement", 0],
        ["123456:restored", 2],
      ] as const) {
        read.mockClear().mockReturnValue({ status: "available", value });
        expect(manager.listBindings()).toHaveLength(count);
        expect(read).toHaveBeenCalledOnce();
        expect(Boolean(manager.getByConversationId("456:topic:77"))).toBe(count > 0);
      }
    } finally {
      read.mockReset();
    }
  });

  it.each([
    ["private", "456:topic:77"],
    ["forum", "-1001:topic:77"],
  ])("preserves caller metadata on a %s binding", async (_, conversationId) => {
    const accountId = "default";
    const cfg = config({ botToken: "123456:active", accounts: defaultAccounts });
    const manager = await fixture.createManager({ cfg, accountId, enableSweeper: false });
    const metadata = { expectedBotUserId: 654321, threadName: "From plugin" };
    await getSessionBindingService().bind({
      conversation: { channel: "telegram", accountId, conversationId },
      targetSessionKey: "agent:main:session:plugin",
      targetKind: "session",
      placement: "current",
      metadata,
    });
    expect(manager.getByConversationId(conversationId)?.metadata).toMatchObject(metadata);
    expect(await fixture.storedBindings()).toMatchObject([{ conversationId, metadata }]);
  });

  it("keeps an attributed private route inactive across bot replacement and reactivates it on return", async () => {
    const accountId = "default";
    const conversation = { channel: "telegram", accountId, conversationId: "456:topic:77" };
    const targetSessionKey = "agent:invoices:fork:private-topic";
    const account = (botToken: string) =>
      config(
        { botToken, accounts: defaultAccounts },
        { agents: { ownership: "explicit", entries: { main: {}, invoices: {} } } },
      );
    const service = getSessionBindingService();
    const start = (cfg: OpenClawConfig) =>
      fixture.createManager({ cfg, accountId, enableSweeper: false });
    const initial = await start(account("123456:original"));
    await service.bind({
      conversation,
      placement: "current",
      targetKind: "session",
      targetSessionKey,
    });
    await initial.stop();
    const before = await fixture.storedBindings();
    expect(before).toMatchObject([{ botUserId: 123456, targetSessionKey }]);
    for (const botToken of ["654321:replacement", "123456:rotated"]) {
      const cfg = account(botToken);
      const manager = await start(cfg);
      const input = {
        cfg,
        accountId,
        chatId: 456,
        senderId: 456,
        isGroup: false,
        threadSpec: { scope: "dm" as const, id: 77 },
        isDmTopic: true,
      };
      if (botToken.startsWith("654321:")) {
        expect(service.resolveByConversation(conversation)).toBeNull();
        expect(await service.resolveByConversationAsync(conversation)).toBeNull();
        expect(manager.listBySessionKey(targetSessionKey)).toEqual([]);
        for (const resolve of [
          inspectTelegramConversationRouteAsync,
          resolveTelegramConversationRoute,
        ]) {
          await expect(resolve(input)).rejects.toMatchObject({ code: "AGENT_SELECTION_REQUIRED" });
        }
        expect(await manager.touchConversation(conversation.conversationId, 42)).toBeNull();
        expect(await fixture.storedBindings()).toEqual(before);
      } else {
        expect(manager.listBySessionKey(targetSessionKey)).toHaveLength(1);
        for (const resolve of [
          inspectTelegramConversationRouteAsync,
          resolveTelegramConversationRoute,
        ]) {
          await expect(resolve(input)).resolves.toMatchObject({
            bindingMode: { kind: "runtime-bound", sessionKey: targetSessionKey },
            route: { agentId: "invoices", sessionKey: targetSessionKey },
          });
        }
      }
      await manager.stop();
    }
  });

  it.each([false, true])(
    "uses an active private topic binding without a default agent for inspection=%s",
    async (inspect) => {
      await fixture.createManager({ accountId: "default", persist: false });
      const accountId = "default";
      const cfg = config(
        { accounts: defaultAccounts },
        {
          agents: { ownership: "explicit", entries: { main: {}, invoices: {} } },
        },
      );
      const targetSessionKey = "agent:invoices:acp:private-topic";
      await getSessionBindingService().bind({
        conversation: { channel: "telegram", accountId, conversationId: "456:topic:77" },
        placement: "current",
        targetKind: "session",
        targetSessionKey,
      });
      const resolve = inspect
        ? inspectTelegramConversationRouteAsync
        : resolveTelegramConversationRoute;
      const input = {
        cfg,
        accountId,
        chatId: 456,
        senderId: 456,
        isGroup: false,
        threadSpec: { scope: "dm" as const, id: 77 },
      };
      await expect(resolve({ ...input, isDmTopic: true })).resolves.toMatchObject({
        bindingMode: { kind: "runtime-bound", sessionKey: targetSessionKey },
        route: { agentId: "invoices", sessionKey: targetSessionKey },
      });
      await expect(resolve({ ...input, isDmTopic: false })).rejects.toMatchObject({
        code: "AGENT_SELECTION_REQUIRED",
      });
    },
  );
  it.each([false, true])(
    "keeps the bound ACP target for private-topic inspection=%s",
    async (inspect) => {
      await fixture.createManager({ accountId: "default", persist: false });
      const conversation = telegramPlugin.bindings!.resolveCommandConversation!({
        accountId: "default",
        originatingTo: "telegram:1234",
        threadId: "42",
      })!;
      expect(conversation.conversationId).toBe("1234:topic:42");
      const targetSessionKey = "agent:claude:acp:private-topic";
      await getSessionBindingService().bind({
        targetSessionKey,
        conversation: { channel: "telegram", accountId: "default", ...conversation },
        targetKind: "session",
        placement: "current",
      });
      const params = {
        cfg: {
          agents: { entries: { main: {}, claude: {} } },
          bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "default" } }],
        },
        accountId: "default",
        chatId: 1234,
        senderId: 1234,
        isGroup: false,
      };
      for (const topic of [42, 43, undefined]) {
        const threadSpec = resolveTelegramMessageThreadSpec({
          message_id: 1,
          date: 1,
          chat: { id: 1234, type: "private", first_name: "Alice" },
          message_thread_id: topic,
        });
        const resolve = inspect
          ? inspectTelegramConversationRouteAsync
          : resolveTelegramConversationRoute;
        if (topic === 42) {
          const reply = await resolve({ ...params, threadSpec, isDmTopic: false });
          expect(reply.bindingMode.kind).toBe("none");
          expect(reply.route.sessionKey).toBe("agent:main:main");
          expect(
            resolveTelegramTargetSession({
              ...params,
              ...reply,
              dmThreadId: topic,
              botHasTopicsEnabled: true,
            }),
          ).toBe("agent:main:main:thread:1234:42");
        }
        const resolved = await resolve({ ...params, threadSpec, isDmTopic: true });
        expect(
          resolveTelegramTargetSession({
            ...params,
            ...resolved,
            dmThreadId: topic,
            botHasTopicsEnabled: true,
          }),
        ).toBe(
          topic === 42
            ? targetSessionKey
            : topic === 43
              ? "agent:main:main:thread:1234:43"
              : "agent:main:main",
        );
      }
    },
  );
});
