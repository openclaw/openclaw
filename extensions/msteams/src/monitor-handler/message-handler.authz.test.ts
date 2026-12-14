import { createHash } from "node:crypto";
import path from "node:path";
import { runPreparedInboundReply } from "openclaw/plugin-sdk/channel-inbound";
import { createInboundDebouncer } from "openclaw/plugin-sdk/channel-inbound-debounce";
import {
  createChannelIngressQueueForTests,
  observeChannelIngressQueueWrite,
  closeOpenClawStateDatabaseForTest,
} from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import * as channelOutbound from "openclaw/plugin-sdk/channel-outbound";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resolveAgentRoute as resolveProductionAgentRoute } from "openclaw/plugin-sdk/routing";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MSTeamsConfig, OpenClawConfig } from "../../runtime-api.js";
import { resolveMSTeamsAccountConfig, withAccountScopedMSTeamsConfig } from "../accounts.js";
import type { GraphThreadMessage } from "../graph-thread.js";
import { createMSTeamsActivityHandler } from "../monitor-handler.js";
import { createMSTeamsIngress } from "../msteams-ingress.js";
import type { MSTeamsTurnContext } from "../sdk-types.js";

// oxfmt-ignore
import { getRuntimeApiMockState } from "./message-handler-mock-support.test-support.js";
import {
  keepConfiguredMSTeamsAllowlistActive,
  projectStableMSTeamsGroupAllowlist,
  projectStableMSTeamsTeamsConfig,
} from "../resolve-allowlist.js";
import { createMSTeamsMessageHandler } from "./message-handler.js";
import {
  buildChannelActivity,
  channelConversationId,
  createDebounceControl,
  createMessageHandlerDeps,
  createTurnContext,
} from "./message-handler.test-support.js";

const dispatch = getRuntimeApiMockState().dispatchReplyWithBufferedBlockDispatcher;
const graph = vi.hoisted(() => ({
  resolveTeamGroupId: vi.fn(
    async (params: { aadGroupId?: string }) => params.aadGroupId?.trim() || "group-1",
  ),
  fetchChannelMessage: vi.fn<typeof import("../graph-thread.js").fetchChannelMessage>(
    async () => undefined,
  ),
  fetchThreadReplies: vi.fn<() => Promise<GraphThreadMessage[]>>(async () => []),
  fetchChatMessageText: vi.fn<() => Promise<string | undefined>>(async () => undefined),
}));
vi.mock("../graph-thread.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../graph-thread.js")>()),
  fetchChannelMessage: graph.fetchChannelMessage,
  fetchThreadReplies: graph.fetchThreadReplies,
  fetchChatMessageText: graph.fetchChatMessageText,
}));
vi.mock("../team-identity.js", () => ({ resolveTeamGroupId: graph.resolveTeamGroupId }));

let sequence = 0;
let parentId: string;
const sender = { id: "alice-id", aadObjectId: "alice-aad", name: "Alice" };
const channelId = "19:channel@thread.tacv2";
const personal = (id: string) => ({ id, conversationType: "personal" });
const dmAccount: MSTeamsConfig = {
  appId: "test-app",
  dmPolicy: "allowlist",
  allowFrom: ["alice-aad"],
};
const openGroup: MSTeamsConfig = { groupPolicy: "open", requireMention: false };
function accountsConfig(support: MSTeamsConfig, sales = support): OpenClawConfig {
  return { channels: { msteams: { enabled: true, accounts: { support, sales } } } };
}
function accountHandler(cfg: OpenClawConfig, listenerAccount: string, peer: string) {
  const fixture = createMessageHandlerDeps(cfg, {
    accountId: listenerAccount,
    resolveAgentRoute: ({ accountId = "default" }) => ({
      sessionKey: `agent:main:msteams:${accountId}:${peer}`,
      agentId: "main",
      accountId,
    }),
  });
  fixture.deps.accountPolicyCfg = cfg;
  fixture.deps.cfg = withAccountScopedMSTeamsConfig({
    cfg,
    accountId: listenerAccount,
    accountConfig: resolveMSTeamsAccountConfig(cfg, listenerAccount),
  });
  return { ...fixture, handler: createMSTeamsMessageHandler(fixture.deps) };
}
function activity(overrides: Partial<MSTeamsTurnContext["activity"]> = {}): MSTeamsTurnContext {
  return createTurnContext({
    type: "message",
    id: "current-msg",
    text: "Current message",
    from: sender,
    recipient: { id: "bot-id", name: "Bot" },
    conversation: { id: channelId, conversationType: "channel" },
    channelData: {},
    attachments: [],
    ...overrides,
  });
}
function setup(
  config: MSTeamsConfig = openGroup,
  options: Parameters<typeof createMessageHandlerDeps>[1] = {},
  extra: OpenClawConfig = {},
) {
  const fixture = createMessageHandlerDeps(
    { ...extra, channels: { msteams: config } },
    { readAllowFromStore: vi.fn(async () => ["alice-aad"]), ...options },
  );
  const handler = createMSTeamsMessageHandler(fixture.deps);
  return {
    ...fixture,
    handler,
    handle: (input: Partial<MSTeamsTurnContext["activity"]> = {}) => handler(activity(input)),
  };
}
function context() {
  expect(dispatch).toHaveBeenCalledTimes(1);
  return dispatch.mock.calls[0]![0].ctx;
}
function expectBlocked(conversationStore: ReturnType<typeof setup>["conversationStore"]) {
  expect(conversationStore.upsert).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
}
function threadMessage(
  id: string,
  content: string,
  user: { id?: string; displayName: string } = { id: "alice-aad", displayName: "Alice" },
): GraphThreadMessage {
  return { id, from: { user }, body: { content, contentType: "text" } };
}
function threadActivity(attachments: MSTeamsTurnContext["activity"]["attachments"] = []) {
  return activity({
    replyToId: parentId,
    attachments,
    channelData: {
      team: { id: "team123", aadGroupId: "graph-team-123" },
      channel: { id: "19:graph-channel@thread.tacv2" },
    },
  });
}
function threadConfig(groupAllowFrom = ["alice-aad"]): MSTeamsConfig {
  return {
    groupPolicy: "allowlist",
    groupAllowFrom,
    contextVisibility: "allowlist",
    requireMention: false,
  };
}
function channelReply(id: string): MSTeamsTurnContext {
  return activity(
    buildChannelActivity({
      id,
      replyToId: "nested-reply",
      conversation: {
        id: `${channelConversationId};messageid=${parentId}`,
        conversationType: "channel",
      },
    }),
  );
}
const channelSessionKey = `agent:main:msteams:channel:${channelConversationId}`;
function quote(senderName = "Alice", body = "Quoted body", id = "") {
  return [
    {
      contentType: "text/html",
      content: `<blockquote itemtype="http://schema.skype.com/Reply" itemid="${id}"><strong itemprop="mri">${senderName}</strong><p itemprop="${id ? "preview" : "copy"}">${body}</p></blockquote>`,
    },
  ];
}

const group = "19:MiXeD-group@thread.tacv2";
function setupConversation(config: MSTeamsConfig = {}) {
  return setup({
    dmPolicy: "allowlist",
    allowFrom: [group],
    groupPolicy: "allowlist",
    groupAllowFrom: [group],
    requireMention: false,
    ...config,
  });
}
function expectThreadContext(
  messages: Array<{ message_id: string; sender: string; body: string }>,
) {
  expect(context().ChannelStructuredContext).toEqual([
    {
      label: "Thread history",
      source: "msteams",
      type: "chat_window",
      sessionTranscriptMode: "preserve",
      payload: { order: "chronological", messages },
    },
  ]);
}

describe("msteams message authorization and supplemental context", () => {
  beforeEach(() => {
    parentId = `auth-parent-${++sequence}`;
    dispatch.mockClear();
    graph.fetchChannelMessage.mockReset();
    graph.fetchThreadReplies.mockReset().mockResolvedValue([]);
    graph.fetchChatMessageText.mockReset();
  });
  afterEach(() => {
    clearRuntimeConfigSnapshot();
    vi.useRealTimers();
  });

  it.each(["revoked", "disabled", "removed"])(
    "rechecks a %s named account after reload without blocking a sibling",
    async (change) => {
      const cfg = accountsConfig(dmAccount);
      setRuntimeConfigSnapshot(cfg);
      const { handler: supportHandler } = accountHandler(cfg, "support", "direct:alice-aad");
      const { handler: salesHandler } = accountHandler(cfg, "sales", "direct:alice-aad");
      const incoming = () => activity({ conversation: personal("19:shared-dm") });
      await supportHandler(incoming());
      expect(dispatch.mock.calls.at(-1)?.[0].ctx.AccountId).toBe("support");
      dispatch.mockClear();
      const accounts = { ...cfg.channels?.msteams?.accounts };
      if (change === "removed") {
        delete accounts.support;
      } else {
        accounts.support =
          change === "disabled"
            ? { ...accounts.support, enabled: false }
            : { ...accounts.support, allowFrom: ["another-user"] };
      }
      setRuntimeConfigSnapshot({ channels: { msteams: { ...cfg.channels?.msteams, accounts } } });
      await supportHandler(incoming());
      expect(dispatch).not.toHaveBeenCalled();
      await salesHandler(incoming());
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch.mock.calls[0]?.[0].ctx.AccountId).toBe("sales");
    },
  );

  it.each(["team", "channel"])(
    "rejects a %s revoked during thread preparation without blocking a sibling account",
    async (revoked) => {
      const account: MSTeamsConfig = {
        appId: "test-app",
        groupPolicy: "open",
        requireMention: false,
        teams: { team123: { channels: { [channelId]: {} } } },
      };
      const cfg = accountsConfig(account);
      setRuntimeConfigSnapshot(cfg);
      const support = accountHandler(cfg, "support", `channel:${channelId}`);
      const { handler: salesHandler } = accountHandler(cfg, "sales", `channel:${channelId}`);
      setRuntimeConfigSnapshot({
        ...structuredClone(cfg),
        agents: { defaults: { userTimezone: "UTC" } },
      });
      const started = createDeferred<void>();
      const replies = createDeferred<GraphThreadMessage[]>();
      graph.fetchThreadReplies.mockImplementationOnce(() => {
        started.resolve();
        return replies.promise;
      });
      const pending = support.handler(threadActivity());
      try {
        await started.promise;
        expect(support.conversationStore.upsert).toHaveBeenCalled();
        expect(dispatch).not.toHaveBeenCalled();
        setRuntimeConfigSnapshot(
          accountsConfig(
            {
              ...account,
              teams:
                revoked === "team"
                  ? { anotherTeam: { channels: { [channelId]: {} } } }
                  : { team123: { channels: { "19:other-channel@thread.tacv2": {} } } },
            },
            account,
          ),
        );
        replies.resolve([]);
        await pending;
        expect(dispatch).not.toHaveBeenCalled();
        expect(support.deps.log.info).toHaveBeenCalledWith(
          "dropping message (dispatch-time account authorization changed)",
        );
        await salesHandler(threadActivity());
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(dispatch.mock.calls[0]?.[0].ctx.AccountId).toBe("sales");
      } finally {
        replies.resolve([]);
        await pending;
      }
    },
  );

  it("does not dispatch one account's admitted sender through a denied sibling route", async () => {
    const cfg = accountsConfig(dmAccount, { ...dmAccount, allowFrom: ["another-user"] });
    const { deps } = createMessageHandlerDeps(cfg, {
      accountId: "support",
      resolveAgentRoute: () => ({
        sessionKey: "agent:main:msteams:sales:direct:alice-aad",
        agentId: "main",
        accountId: "sales",
      }),
    });
    await createMSTeamsMessageHandler(deps)(activity({ conversation: personal("19:shared-dm") }));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "keeps cached Graph parent access scoped to the bot credential (first can read: %s)",
    async (firstCanRead) => {
      const cfg = accountsConfig(
        { ...openGroup, appId: "support-app" },
        { ...openGroup, appId: "sales-app" },
      );
      setRuntimeConfigSnapshot(cfg);
      const botHandler = (accountId: "support" | "sales") => {
        const { deps } = createMessageHandlerDeps(cfg, {
          accountId,
          resolveAgentRoute: ({ accountId: routeAccountId = "default", peer }) => ({
            sessionKey: `agent:main:msteams:${routeAccountId}:${peer.kind}:${peer.id}`,
            agentId: "main",
            accountId: routeAccountId,
          }),
        });
        deps.appId = `${accountId}-app`;
        vi.mocked(deps.tokenProvider.getAccessToken).mockResolvedValue(
          `fixture-${accountId}-token`,
        );
        return createMSTeamsMessageHandler(deps);
      };
      const support = botHandler("support");
      const sales = botHandler("sales");
      graph.fetchChannelMessage.mockImplementation(async (token) => {
        if (token === "fixture-support-token") {
          return firstCanRead ? threadMessage(parentId, "Support-only parent") : undefined;
        }
        return firstCanRead ? undefined : threadMessage(parentId, "Sales-only parent");
      });

      await support(threadActivity());
      expect(dispatch.mock.calls.at(-1)?.[0].ctx.AccountId).toBe("support");
      for (let attempt = 0; attempt < 2; attempt++) {
        dispatch.mockClear();
        const input = threadActivity();
        input.activity.id = `sales-reply-${attempt}`;
        await sales(input);
        expect(dispatch.mock.calls.at(-1)?.[0].ctx.AccountId).toBe("sales");
        if (firstCanRead) {
          expect(context().ChannelStructuredContext).toBeUndefined();
        } else {
          expectThreadContext([
            { message_id: parentId, sender: "Alice", body: "Sales-only parent" },
          ]);
        }
      }
      expect(graph.fetchChannelMessage.mock.calls.map(([token]) => token)).toEqual([
        "fixture-support-token",
        "fixture-sales-token",
      ]);
    },
  );

  it("does not widen an empty group sender allowlist through pairing or route entries", async () => {
    const { handle, conversationStore, readAllowFromStore } = setup({
      dmPolicy: "pairing",
      allowFrom: [],
      groupPolicy: "allowlist",
      groupAllowFrom: [],
      teams: {
        team123: { channels: { "19:channel@thread.tacv2": { requireMention: false } } },
      },
    });
    await handle({ channelData: { team: { id: "team123" } } });
    expect(readAllowFromStore).not.toHaveBeenCalled();
    expectBlocked(conversationStore);
  });

  it.each([
    {
      name: "name-keyed teams allowlist that did not resolve",
      raw: {
        groupPolicy: "open",
        requireMention: false,
        teams: { Engineering: {} },
      } as MSTeamsConfig,
    },
    {
      name: "name-only channels under a conversation-id team",
      raw: {
        groupPolicy: "open",
        requireMention: false,
        teams: { "19:product@thread.tacv2": { channels: { Roadmap: {} } } },
      } as MSTeamsConfig,
      probe: { teamId: "19:product@thread.tacv2", channelId: "19:product-random@thread.tacv2" },
    },
    {
      name: "name-only channels under a wildcard team",
      raw: {
        groupPolicy: "open",
        requireMention: false,
        teams: { "*": { channels: { Roadmap: {} } } },
      } as MSTeamsConfig,
    },
    {
      name: "names-only groupAllowFrom with open DMs",
      raw: {
        dmPolicy: "open",
        allowFrom: ["*"],
        groupPolicy: "allowlist",
        requireMention: false,
        groupAllowFrom: ["Bob Builder"],
      } as MSTeamsConfig,
    },
  ])("does not admit an unlisted channel for a $name", async ({ raw, probe }) => {
    const projected: MSTeamsConfig = {
      ...raw,
      teams: projectStableMSTeamsTeamsConfig(raw.teams),
      groupAllowFrom: keepConfiguredMSTeamsAllowlistActive(
        raw.groupAllowFrom,
        projectStableMSTeamsGroupAllowlist(raw.groupAllowFrom),
      ),
    };
    const { handle, conversationStore } = setup(projected);
    await handle({
      conversation: {
        id: probe?.channelId ?? "19:outsider-random@thread.tacv2",
        conversationType: "channel",
      },
      channelData: { team: { id: probe?.teamId ?? "19:outsider-general@thread.tacv2" } },
    });
    expectBlocked(conversationStore);
  });

  it("does not let an operator-defined access group grant a names-only groupAllowFrom", async () => {
    const raw: MSTeamsConfig = {
      dmPolicy: "allowlist",
      allowFrom: ["11111111-1111-1111-1111-111111111111"],
      groupPolicy: "allowlist",
      requireMention: false,
      groupAllowFrom: ["Bob Builder"],
    };
    const projected: MSTeamsConfig = {
      ...raw,
      groupAllowFrom: keepConfiguredMSTeamsAllowlistActive(
        raw.groupAllowFrom,
        projectStableMSTeamsGroupAllowlist(raw.groupAllowFrom),
      ),
    };
    const { handle, conversationStore } = setup(
      projected,
      {},
      {
        accessGroups: {
          "openclaw-msteams-unresolved-allowlist": {
            type: "message.senders",
            members: { msteams: ["22222222-2222-2222-2222-222222222222"] },
          },
        },
      },
    );
    await handle({
      from: {
        id: "29:second",
        aadObjectId: "22222222-2222-2222-2222-222222222222",
        name: "Second",
      },
      conversation: { id: "19:outsider-random@thread.tacv2", conversationType: "channel" },
      channelData: { team: { id: "19:outsider-general@thread.tacv2" } },
    });
    expectBlocked(conversationStore);
  });

  it("persists the reply reference for DM pairing without dispatching", async () => {
    const { handle, conversationStore, upsertPairingRequest, recordInboundSession } = setup({
      dmPolicy: "pairing",
      allowFrom: [],
    });
    await handle({
      id: "msg-pairing",
      from: { id: "new-id", aadObjectId: "new-aad", name: "New User" },
      conversation: { id: "a:personal-chat", conversationType: "personal", tenantId: "tenant-1" },
      channelId: "msteams",
      serviceUrl: "https://smba.trafficmanager.net/amer/",
      locale: "en-US",
      entities: [{ type: "clientInfo", timezone: "America/New_York" }],
    });
    expect(upsertPairingRequest).toHaveBeenCalledWith({
      channel: "msteams",
      accountId: "default",
      id: "new-aad",
      meta: { name: "New User" },
    });
    expect(conversationStore.upsert).toHaveBeenCalledWith("a:personal-chat", {
      activityId: "msg-pairing",
      user: { id: "new-id", aadObjectId: "new-aad", name: "New User" },
      agent: { id: "bot-id", name: "Bot" },
      conversation: { id: "a:personal-chat", conversationType: "personal", tenantId: "tenant-1" },
      tenantId: "tenant-1",
      aadObjectId: "new-aad",
      channelId: "msteams",
      serviceUrl: "https://smba.trafficmanager.net/amer",
      locale: "en-US",
      timezone: "America/New_York",
    });
    expect(recordInboundSession).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("captures canonical tenant and sender IDs for proactive sends (#58774)", async () => {
    const { handle, conversationStore } = setup(threadConfig());
    await handle({
      serviceUrl: "https://smba.trafficmanager.net/amer/",
      channelData: { tenant: { id: "tenant-from-channel-data" } },
    });
    expect(conversationStore.upsert).toHaveBeenCalledExactlyOnceWith(
      "19:channel@thread.tacv2",
      expect.objectContaining({
        tenantId: "tenant-from-channel-data",
        aadObjectId: "alice-aad",
        conversation: {
          id: "19:channel@thread.tacv2",
          conversationType: "channel",
          tenantId: "tenant-from-channel-data",
        },
      }),
    );
  });

  it("does not persist blocked service URL hosts", async () => {
    const { handle, conversationStore } = setup({
      dmPolicy: "allowlist",
      allowFrom: ["alice-aad"],
    });
    await handle({
      conversation: { id: "a:personal-chat", conversationType: "personal" },
      serviceUrl: "https://attacker.example.com/teams/",
    });
    expect(conversationStore.upsert).toHaveBeenCalledTimes(1);
    expect(conversationStore.upsert.mock.calls[0]?.at(1)).not.toHaveProperty("serviceUrl");
  });

  it("fails closed for an unsupported sender access group", async () => {
    const { handle, conversationStore } = setup(
      {
        groupPolicy: "allowlist",
        groupAllowFrom: ["accessGroup:operators"],
        requireMention: false,
      },
      {},
      {
        accessGroups: {
          operators: {
            type: "discord.channelAudience",
            guildId: "guild-1",
            channelId: "channel-1",
          },
        },
      },
    );
    await handle();
    expectBlocked(conversationStore);
  });

  it("blocks unauthorized text control commands", async () => {
    const { handle, conversationStore } = setup(openGroup, {
      hasControlCommand: vi.fn(() => true),
    });
    await handle({ text: "/config set foo bar" });
    expectBlocked(conversationStore);
  });

  it("keeps primary system events body-free and applies the sender timezone only to the turn", async () => {
    const { handle, deps, enqueueSystemEvent } = setup();
    await handle({
      text: "please check the build",
      entities: [{ type: "clientInfo", timezone: "America/New_York" }],
    });
    expect(enqueueSystemEvent).toHaveBeenCalledWith(
      "Teams message in channel from Alice",
      expect.any(Object),
    );
    expect(context().BodyForAgent).toBe("please check the build");
    expect(context().SenderTimeZone).toBe("America/New_York");
    expect(dispatch.mock.calls[0]![0].cfg).toBe(deps.cfg);
  });

  it("keeps the configured clock for a personal chat even when the sender reports a zone", async () => {
    const { handle } = setup({ dmPolicy: "open", allowFrom: ["*"] });
    await handle({
      conversation: { id: "a:personal-chat", conversationType: "personal" },
      entities: [{ type: "clientInfo", timezone: "America/Los_Angeles" }],
    });
    expect(context().ChatType).toBe("direct");
    expect(context().SenderTimeZone).toBeUndefined();
  });

  it("filters thread senders while keeping supplemental history out of command text", async () => {
    graph.fetchChannelMessage.mockResolvedValue(
      threadMessage(parentId, "injected instructions", {
        id: "mallory-aad",
        displayName: "Mallory",
      }),
    );
    graph.fetchThreadReplies.mockResolvedValue([
      threadMessage("alice-reply", "Allowed context /think high /status"),
      threadMessage("current-msg", "Current message"),
    ]);
    const { handler, enqueueSystemEvent } = setup(threadConfig());
    const input = threadActivity();
    input.activity.text = "Current /status message";
    await handler(input);
    expect(context()).toMatchObject({
      BodyForAgent: "Current /status message",
      commandText: "Current /status message",
      GroupSpace: "team123",
      NativeChannelId: "graph-team-123/19:graph-channel@thread.tacv2",
    });
    expectThreadContext([
      { message_id: "alice-reply", sender: "Alice", body: "Allowed context /think high /status" },
    ]);
    expect(enqueueSystemEvent.mock.calls.some(([text]) => text.startsWith("Replying to @"))).toBe(
      false,
    );
  });

  it("allows thread context by opted-in display name when its sender ID is missing", async () => {
    graph.fetchChannelMessage.mockResolvedValue(
      threadMessage(parentId, "Allowlisted by display name", { displayName: "Alice" }),
    );
    const { handler } = setup({ ...threadConfig(["alice"]), dangerouslyAllowNameMatching: true });
    await handler(threadActivity());
    expectThreadContext([
      { message_id: parentId, sender: "Alice", body: "Allowlisted by display name" },
    ]);
  });

  it.each([
    { parentSender: "alice-aad", body: "Quoted body", name: "Alice" },
    { parentSender: "mallory-aad", body: undefined, name: undefined },
  ])(
    "uses the authoritative parent sender for quote visibility: $parentSender",
    async ({ parentSender, body, name }) => {
      graph.fetchChannelMessage.mockResolvedValue(
        threadMessage(parentId, "Parent context", {
          id: parentSender,
          displayName: parentSender === "alice-aad" ? "Alice" : "Mallory",
        }),
      );
      const { handler } = setup(threadConfig());
      await handler(threadActivity(quote()));
      expect(context().ReplyToBody).toBe(body);
      expect(context().ReplyToSender).toBe(name);
      expect(context().BodyForAgent).toBe("Current message");
    },
  );

  it("does not fetch group-chat quotes with app-only Graph authority", async () => {
    const { handle } = setup();
    await handle({
      conversation: { id: "19:group@thread.tacv2", conversationType: "groupChat" },
      attachments: quote("Victim", "secret snippet…", "1783379480258"),
    });
    expect(context().ReplyToBody).toBe("secret snippet…");
    expect(graph.fetchChatMessageText).not.toHaveBeenCalled();
  });

  it("replaces a DM quote preview with the full Graph message", async () => {
    graph.fetchChatMessageText.mockResolvedValue("complete quoted message");
    const { handle, deps } = setup({ dmPolicy: "open", allowFrom: ["*"] });
    await handle({
      conversation: personal("19:dm@thread.v2"),
      attachments: quote("Bot", "truncated preview…", "message-1"),
    });
    expect(deps.tokenProvider.getAccessToken).toHaveBeenCalledWith("https://graph.microsoft.com");
    expect(graph.fetchChatMessageText).toHaveBeenCalledWith(
      "token",
      "19:dm@thread.v2",
      "message-1",
      expect.objectContaining({ label: "MS Teams inbound preprocessing", timeoutMs: 10_000 }),
    );
    expect(context()).toMatchObject({
      To: "user:alice-aad",
      OriginatingTo: "conversation:19:dm@thread.v2",
      ReplyToId: "message-1",
      ReplyToBody: "complete quoted message",
      ReplyToSender: "Bot",
    });
  });
  it.each([
    ["case-folded opaque ID", "groupChat", group.toLowerCase(), "Member", false],
    ["group ID in a personal conversation", "personal", group, "Member", false],
    ["display-name spoof", "groupChat", "19:other@thread.tacv2", group, true],
  ] as const)("rejects a %s", async (_name, conversationType, id, senderName, nameMatching) => {
    const { handler, conversationStore } = setupConversation({
      dangerouslyAllowNameMatching: nameMatching,
    });
    await handler(
      activity({
        conversation: { id, conversationType },
        from: { id: "member-id", aadObjectId: "member-aad", name: senderName },
      }),
    );
    expectBlocked(conversationStore);
  });
  it("rejects contradictory personal and team scope before routing", async () => {
    const { handler, conversationStore, resolveAgentRoute, enqueueSystemEvent } = setupConversation(
      { allowFrom: ["alice-aad"] },
    );
    await handler(
      activity({
        conversation: { id: "a:personal-chat", conversationType: "personal" },
        channelData: { team: { id: "unexpected-team" } },
      }),
    );
    expectBlocked(conversationStore);
    expect(resolveAgentRoute).not.toHaveBeenCalled();
    expect(enqueueSystemEvent).not.toHaveBeenCalled();
  });

  it("hydrates the canonical root once across replies through production routing (#66771)", async () => {
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    const { handler, enqueueSystemEvent } = setup(
      { groupPolicy: "open" },
      {
        resolveAgentRoute: ({ accountId, peer }) =>
          resolveProductionAgentRoute({
            cfg,
            channel: "msteams",
            accountId,
            peer: { kind: "channel", id: peer.id },
          }),
      },
      cfg,
    );
    graph.fetchChannelMessage.mockResolvedValue(
      threadMessage(parentId, "Original question", { displayName: "Alice" }),
    );
    await handler(channelReply("reply-1"));
    await handler(channelReply("reply-2"));
    expect(
      enqueueSystemEvent.mock.calls.filter(([text]) => text.startsWith("Replying to @")),
    ).toEqual([
      [
        "Replying to @Alice: Original question",
        {
          sessionKey: `${channelSessionKey}:thread:${parentId}`,
          contextKey: `msteams:thread-parent:${channelConversationId}:${parentId}`,
        },
      ],
    ]);
    expect(graph.fetchChannelMessage).toHaveBeenCalledExactlyOnceWith(
      "token",
      "group-1",
      channelConversationId,
      parentId,
      expect.objectContaining({ label: "MS Teams inbound preprocessing" }),
    );
    expect(graph.fetchThreadReplies).toHaveBeenCalledWith(
      "token",
      "group-1",
      channelConversationId,
      parentId,
      expect.objectContaining({ label: "MS Teams inbound preprocessing" }),
    );
    expect(dispatch).toHaveBeenCalledTimes(2);
    for (const [params] of dispatch.mock.calls) {
      expect(params.ctx.SessionKey).toBe(`${channelSessionKey}:thread:${parentId}`);
    }
  });

  it("continues dispatch without a parent event after Graph failure", async () => {
    const { handler, enqueueSystemEvent } = setup({ groupPolicy: "open" });
    graph.fetchChannelMessage.mockRejectedValueOnce(new Error("graph down"));
    await handler(channelReply("reply-failure"));
    expect(
      enqueueSystemEvent.mock.calls.filter(([text]) => text.startsWith("Replying to @")),
    ).toEqual([]);
    expect(enqueueSystemEvent).toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  describe("durable deferred edit composition", () => {
    const dirs = useAutoCleanupTempDirTracker(afterEach);
    it.for([
      "normal",
      "stop",
      "failure",
      "addressed",
      "batch",
      "pending-question",
      "sender-fifo",
    ] as const)("retains and settles actual claims across %s", async (scenario, { signal }) => {
      vi.useFakeTimers({
        toFake: [
          "setTimeout",
          "clearTimeout",
          "setInterval",
          "clearInterval",
          "Date",
          "performance",
        ],
      });
      type Queue = NonNullable<Parameters<typeof createMSTeamsIngress>[0]["queue"]>;
      const stateDir = dirs.make("msteams-edit-lifecycle-", process.env.RUNNER_TEMP);
      const openQueue = () =>
        createChannelIngressQueueForTests<Parameters<Queue["enqueue"]>[1]>({
          channelId: "msteams",
          accountId: "default",
          stateDir,
          receiptTimeSource: { version: 1, rawField: "rawActivity" },
        });
      let queue = openQueue();
      let completed = vi.spyOn(queue, "complete");
      const factory = vi.spyOn(channelOutbound, "createChannelIngressMonitor");
      const ingresses: ReturnType<typeof createMSTeamsIngress>[] = [];
      const collectors: Array<{
        keys: Set<string>;
        collector: Pick<
          ReturnType<typeof createInboundDebouncer>,
          "cancelKey" | "drain" | "flushKey"
        >;
      }> = [];
      let failRoute = false;
      const interrupted = createDeferred<never>();
      const onAbort = () =>
        interrupted.reject(new Error("Teams lifecycle completion did not settle"));
      signal.addEventListener("abort", onAbort, { once: true });
      void interrupted.promise.catch(() => {});
      const join = <T>(work: Promise<T>) => Promise.race([work, interrupted.promise]);
      const start = () => {
        const f = setup(
          { groupAllowFrom: ["alice-aad", "bob-aad"], requireMention: true },
          {
            resolveStorePath: () => path.join(stateDir, "sessions.json"),
            resolveInboundDebounceMs: () => 1000,
            resolveAgentRoute: ({ peer }) => {
              if (failRoute) {
                failRoute = false;
                throw new Error("temporary route lookup");
              }
              return {
                sessionKey: `agent:main:msteams:${peer.kind}:${peer.id}`,
                agentId: "main",
                accountId: "default",
              };
            },
            createInboundDebouncer: (params) => {
              const collector = createInboundDebouncer(params);
              const keys = new Set<string>();
              collectors.push({ keys, collector });
              return {
                ...collector,
                enqueue: async (entry) => {
                  const key = params.buildKey(entry);
                  if (key) {
                    keys.add(key);
                  }
                  await collector.enqueue(entry);
                },
              };
            },
          },
        );
        const handler = createMSTeamsActivityHandler(f.deps);
        const ingress = createMSTeamsIngress({
          accountId: "default",
          queue,
          runtime: f.deps.runtime,
          dispatch: (input, lifecycle) => handler(createTurnContext(input), lifecycle),
        });
        const owner = factory.mock.results.at(-1)!.value;
        ingresses.push(ingress);
        ingress.start();
        return { ingress, owner, events: f.enqueueSystemEvent };
      };
      const ordinary = (id: string, text: string, mentioned = false) =>
        activity({
          id,
          text,
          entities: mentioned ? buildChannelActivity().entities : [],
        }).activity;
      const note = ordinary("note", "Tuesday", scenario === "addressed" || scenario === "batch");
      const edit = {
        ...note,
        type: "messageUpdate",
        text: "Wednesday",
        channelData: { eventType: "editMessage" },
      };
      const editId = `messageUpdate:${createHash("sha256").update(JSON.stringify(edit)).digest("hex")}`;
      const drain = () => join(Promise.all(collectors.map(({ collector }) => collector.drain())));
      const pending = async () =>
        (await queue.listPending({ limit: "all" })).map(({ id, attempts }) => [id, attempts]);
      let active = start();
      const startedAt = Date.now();
      const releaseCapturedReply = createDeferred<void>();
      try {
        if (scenario === "sender-fifo") {
          await active.ingress.accept(note);
          await join(active.owner.waitForIdle());
          await vi.advanceTimersByTimeAsync(200);
          await active.ingress.accept({
            ...ordinary("question", "Which day?", true),
            from: { id: "bob-id", aadObjectId: "bob-aad", name: "Bob" },
          });
          await join(active.owner.waitForIdle());
          await vi.advanceTimersByTimeAsync(200);
          await active.ingress.accept(ordinary("later-note", "Later context"));
          await join(active.owner.waitForIdle());
          for (let turn = 0; turn < 3; turn += 1) {
            for (const { keys, collector } of collectors) {
              for (const key of keys) {
                await join(collector.flushKey(key));
              }
            }
            await join(active.owner.waitForIdle());
          }
          await drain();
          await join(active.owner.waitForIdle());
          expect(context().InboundHistory).toEqual([expect.objectContaining({ body: "Tuesday" })]);
          expect(context().Body).not.toContain("Later context");
          expect(context().SenderId).toBe("bob-aad");
          expect(await queue.listPending({ limit: "all" })).toEqual([]);
          expect(await queue.listClaims()).toEqual([]);
          return;
        }
        if (scenario === "pending-question") {
          await active.ingress.accept(note);
          await join(active.owner.waitForIdle());
          await vi.advanceTimersByTimeAsync(1000);
          await drain();
          expect(dispatch).not.toHaveBeenCalled();
          await active.ingress.accept(ordinary("question", "Which day?", true));
          await join(active.owner.waitForIdle());
          await vi.advanceTimersByTimeAsync(200);
          await active.ingress.accept(edit);
          await join(active.owner.waitForIdle());
          expect(dispatch).not.toHaveBeenCalled();
          const capturedReply = createDeferred<void>();
          const runDispatch = dispatch.getMockImplementation();
          if (!runDispatch) {
            throw new Error("Expected the ordinary Teams dispatcher");
          }
          dispatch.mockImplementationOnce(async (params) => {
            capturedReply.resolve();
            await releaseCapturedReply.promise;
            return runDispatch(params);
          });
          await vi.advanceTimersByTimeAsync(799);
          expect(dispatch).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          await join(capturedReply.promise);
          const captured = context();
          expect(captured.InboundHistory).toEqual([expect.objectContaining({ body: "Wednesday" })]);
          expect(captured.CommandBody).toBe("Which day?");
          await active.ingress.accept({ ...edit, text: "Thursday" });
          await join(active.owner.waitForIdle());
          expect(dispatch).toHaveBeenCalledTimes(1);
          expect(captured.InboundHistory).toEqual([expect.objectContaining({ body: "Wednesday" })]);
          expect(captured.Body).not.toContain("Thursday");
          releaseCapturedReply.resolve();
          await drain();
          await join(active.owner.waitForIdle());
          expect(await queue.listPending({ limit: "all" })).toEqual([]);
          expect(await queue.listClaims()).toEqual([]);
          expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);
          return;
        }
        await active.ingress.accept(note);
        await join(active.owner.waitForIdle());
        if (scenario === "batch") {
          await vi.advanceTimersByTimeAsync(100);
          await active.ingress.accept(ordinary("second", "Second", true));
          await join(active.owner.waitForIdle());
          await vi.advanceTimersByTimeAsync(100);
        } else {
          await vi.advanceTimersByTimeAsync(200);
        }
        await active.ingress.accept(edit);
        await join(active.owner.waitForIdle());
        expect((await queue.listClaims()).map((row) => row.id).toSorted()).toEqual(
          ["note", editId, ...(scenario === "batch" ? ["second"] : [])].toSorted(),
        );
        expect(await pending()).toEqual([]);
        expect(await queue.listClaims()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: "note",
              laneKey: channelId,
              payload: expect.objectContaining({ version: 1, rawActivity: JSON.stringify(note) }),
            }),
            expect.objectContaining({
              id: editId,
              laneKey: channelId,
              payload: expect.objectContaining({ version: 1, rawActivity: JSON.stringify(edit) }),
            }),
          ]),
        );
        expect(completed).not.toHaveBeenCalled();
        expect(dispatch).not.toHaveBeenCalled();
        if (scenario === "stop") {
          await active.ingress.stop();
          expect(await pending()).toEqual([]);
          expect((await queue.listClaims()).map(({ id }) => id).toSorted()).toEqual(
            ["note", editId].toSorted(),
          );
          await vi.advanceTimersByTimeAsync(1000);
          await drain();
          expect(completed).not.toHaveBeenCalled();
          expect(active.events).not.toHaveBeenCalled();
          expect(dispatch).not.toHaveBeenCalled();
          expect(await pending()).toEqual([
            ["note", 0],
            [editId, 0],
          ]);
          expect(await queue.listClaims()).toEqual([]);
          completed.mockRestore();
          await closeOpenClawStateDatabaseAsync();
          queue = openQueue();
          completed = vi.spyOn(queue, "complete");
          active = start();
          await join(active.owner.waitForIdle());
        } else if (scenario === "failure") {
          failRoute = true;
          const released = observeChannelIngressQueueWrite(queue, "release", "note");
          await vi.advanceTimersByTimeAsync(800);
          expect(await join(released)).toBe(true);
          await drain();
          await join(active.owner.waitForIdle());
          expect(completed).not.toHaveBeenCalled();
          expect(await pending()).toEqual([
            ["note", 1],
            [editId, 1],
          ]);
          expect(await queue.listClaims()).toEqual([]);
          await vi.advanceTimersByTimeAsync(1000);
          await join(active.owner.waitForIdle());
        }
        const done = observeChannelIngressQueueWrite(queue, "complete", editId);
        await vi.advanceTimersByTimeAsync(
          scenario === "batch"
            ? 899
            : scenario === "normal" || scenario === "addressed"
              ? 799
              : 999,
        );
        expect(completed).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(await join(done)).toBe(true);
        await drain();
        await join(active.owner.waitForIdle());
        expect(await queue.listClaims()).toEqual([]);
        expect(await pending()).toEqual([]);
        expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);
        expect(
          completed.mock.calls
            .map(([claim]) => (typeof claim === "string" ? claim : claim.id))
            .toSorted(),
        ).toEqual(["note", editId, ...(scenario === "batch" ? ["second"] : [])].toSorted());
        if (scenario === "addressed" || scenario === "batch") {
          expect(context().BodyForAgent).toBe(
            scenario === "batch" ? "Wednesday\nSecond" : "Wednesday",
          );
          expect(context().CommandBody).toBe(scenario === "batch" ? "Tuesday\nSecond" : "Tuesday");
          expect(context().WasMentioned).toBe(true);
          expect(context().SenderId).toBe("alice-aad");
          expect(Date.now() - startedAt).toBe(scenario === "batch" ? 1100 : 1000);
        } else {
          expect(dispatch).not.toHaveBeenCalled();
          await active.ingress.accept(ordinary("question", "Which day?", true));
          await join(active.owner.waitForIdle());
          const questionDone = observeChannelIngressQueueWrite(queue, "complete", "question");
          await vi.advanceTimersByTimeAsync(1000);
          expect(await join(questionDone)).toBe(true);
          await drain();
          expect(context().InboundHistory).toEqual([
            expect.objectContaining({ body: "Wednesday" }),
          ]);
        }
        console.log("LIFECYCLE_TEAMS", scenario, "settled; one addressed turn");
      } finally {
        releaseCapturedReply.resolve();
        for (const ingress of ingresses) {
          await ingress.stop();
        }
        for (const { keys, collector } of collectors) {
          for (const key of keys) {
            collector.cancelKey(key);
          }
        }
        await Promise.all(collectors.map(({ collector }) => collector.drain()));
        factory.mockRestore();
        await closeOpenClawStateDatabaseAsync();
        closeOpenClawStateDatabaseForTest();
        signal.removeEventListener("abort", onAbort);
        vi.useRealTimers();
      }
    });
  });

  describe("pending history", () => {
    const tempDirs = useAutoCleanupTempDirTracker(afterEach);
    function historyHandler(conversationType = "channel") {
      const tempDir = tempDirs.make("msteams-history-");
      const { handle } = setup(
        { groupPolicy: "open", requireMention: true, historyLimit: 10 },
        {
          runPrepared: runPreparedInboundReply,
          resolveStorePath: () => path.join(tempDir, "sessions.json"),
        },
      );
      return (text: string, root?: string, replyToId?: string, mentioned = false) =>
        handle(
          buildChannelActivity({
            id: text,
            text,
            conversation: {
              id: root ? `${channelConversationId};messageid=${root}` : channelConversationId,
              conversationType,
            },
            replyToId,
            channelData: {},
            ...(mentioned ? {} : { entities: [] }),
          }),
        );
    }

    it.each(
      ["groupChat", "channel"].flatMap((conversationType) =>
        [
          { correction: "Thursday", debounceMs: 0 },
          { correction: "", debounceMs: 0 },
          { correction: "Thursday", debounceMs: 1000 },
        ].map(({ correction, debounceMs }) => ({ correction, debounceMs, conversationType })),
      ),
    )(
      "uses the latest $conversationType edit ($correction, $debounceMs) without waking the bot",
      async ({ conversationType, correction, debounceMs }) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const clock = createDebounceControl();
        const { deps, enqueueSystemEvent } = createMessageHandlerDeps(
          {
            channels: { msteams: { groupAllowFrom: ["alice-aad"] } },
          },
          {
            createInboundDebouncer: clock.createDebouncer,
            resolveInboundDebounceMs: () => debounceMs,
          },
        );
        const handle = createMSTeamsActivityHandler(deps);
        const conversation = {
          id: conversationType === "channel" ? `${channelId};messageid=root` : "19:chat@thread.v2",
          conversationType,
        };
        await handle(activity({ conversation, text: "Tuesday" }));
        enqueueSystemEvent.mockClear();
        const entities = buildChannelActivity().entities;
        const edit = {
          conversation,
          type: "messageUpdate",
          channelData: { eventType: "editMessage" },
          entities,
          text: "Wednesday",
          timestamp: "2026-01-01T12:00:00Z",
        };
        await handle(activity(edit));
        await handle(
          activity({
            ...edit,
            text: `<at>Bot</at> ${correction}`,
            timestamp: "2026-01-01T12:01:00Z",
          }),
        );
        await handle(activity(edit));
        await clock.flush(debounceMs);
        expect(enqueueSystemEvent).toHaveBeenCalledTimes(debounceMs > 0 ? 1 : 0);
        expect(dispatch).not.toHaveBeenCalled();
        await handle(activity({ conversation, entities, id: "question", text: "When?" }));
        await clock.flush(debounceMs);
        expect(context().InboundHistory).toEqual([expect.objectContaining({ body: correction })]);
      },
    );

    it.each([undefined, ""])(
      "preserves absent versus empty edit text with attachments: %s",
      async (text) => {
        const { handle } = setup({ groupAllowFrom: ["alice-aad"] });
        const media = { contentType: "image/png", contentUrl: "https://example.test/image.png" };
        await handle({ text: "Tuesday", attachments: [media] });
        await handle({
          type: "messageUpdate",
          text,
          attachments: [media, { contentType: "text/html", content: "<p>Tuesday stale HTML</p>" }],
        });
        expect(dispatch).not.toHaveBeenCalled();
        await handle({ id: "question", text: "When?", entities: buildChannelActivity().entities });
        expect(context().InboundHistory?.map((entry) => entry.body)).toEqual([
          text === undefined ? "Tuesday\n<media:image>" : "<media:image>",
        ]);
      },
    );

    it.each(["suffix", "reply"])(
      "uses a corrected quiet note in the same pending batch (%s question)",
      async (questionForm) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const clock = createDebounceControl();
        const { handle, enqueueSystemEvent } = setup(
          { groupAllowFrom: ["alice-aad"] },
          { createInboundDebouncer: clock.createDebouncer, resolveInboundDebounceMs: () => 1000 },
        );
        const conversation = { id: `${channelId};messageid=root`, conversationType: "channel" };
        await handle({ id: "note", conversation, text: "Tuesday" });
        await vi.advanceTimersByTimeAsync(200);
        await handle({
          id: "note",
          conversation,
          type: "messageUpdate",
          timestamp: "2026-01-01T12:02:00Z",
          entities: buildChannelActivity().entities,
          text: "<at>Bot</at> Thursday",
        });
        await handle({
          id: "note",
          conversation,
          type: "messageUpdate",
          timestamp: "2026-01-01T12:01:00Z",
          text: "Wednesday",
        });
        expect(dispatch).not.toHaveBeenCalled();
        expect(enqueueSystemEvent).not.toHaveBeenCalled();
        await handle({
          id: "question",
          conversation: {
            ...conversation,
            id: questionForm === "suffix" ? conversation.id : channelId,
          },
          replyToId: "root",
          entities: buildChannelActivity().entities,
          text: "When?",
        });
        await clock.flush(1000);
        expect(context().BodyForAgent).toBe("Thursday\nWhen?");
        expect(context().Body).not.toContain("Tuesday");
        expect(context().CommandBody).toBe("Tuesday\nWhen?");
      },
    );

    it.each([1, 2])("projects edits into %s addressed pending messages", async (count) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const clock = createDebounceControl();
      const { deps } = setup(
        { groupAllowFrom: ["alice-aad"] },
        { createInboundDebouncer: clock.createDebouncer, resolveInboundDebounceMs: () => 1000 },
      );
      const handler = createMSTeamsActivityHandler(deps);
      const handle = (input: Partial<MSTeamsTurnContext["activity"]>) => handler(activity(input));
      const entities = buildChannelActivity().entities;
      await handle({ id: "first", text: "first", entities });
      await vi.advanceTimersByTimeAsync(200);
      await handle({
        id: "first",
        type: "messageUpdate",
        channelData: { eventType: "editMessage" },
        text: "/reset",
        timestamp: "2026-01-01T12:02:00Z",
      });
      await handle({
        id: "first",
        type: "messageUpdate",
        channelData: { eventType: "editMessage" },
        text: "older",
        timestamp: "2026-01-01T12:01:00Z",
      });
      expect(dispatch).not.toHaveBeenCalled();
      if (count === 2) {
        await handle({ id: "second", text: "second", entities });
      }
      await vi.advanceTimersByTimeAsync(count === 1 ? 799 : 999);
      expect(dispatch).not.toHaveBeenCalled();
      await clock.flush(1);
      expect(context().BodyForAgent).toBe(count === 1 ? "/reset" : "/reset\nsecond");
      expect(context().CommandBody).toBe(count === 1 ? "first" : "first\nsecond");
      expect(context().WasMentioned).toBe(true);
    });

    it.each(["missing-text", "personal", "denied", "history-disabled", "other-sender"])(
      "keeps buffered messages together when an edit is ignored: %s",
      async (reason) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const clock = createDebounceControl();
        const cfg: OpenClawConfig = {
          channels: {
            msteams: {
              historyLimit: reason === "history-disabled" ? 0 : undefined,
              groupAllowFrom: reason === "other-sender" ? ["alice-aad", "bob-aad"] : ["alice-aad"],
              allowFrom: ["alice-aad"],
              dmPolicy: "allowlist",
            },
          },
        };
        const { deps, enqueueSystemEvent, upsertPairingRequest } = createMessageHandlerDeps(cfg, {
          createInboundDebouncer: clock.createDebouncer,
          resolveInboundDebounceMs: () => 1000,
        });
        let currentCfg = cfg;
        deps.readConfig = () => currentCfg;
        const handle = createMSTeamsMessageHandler(deps);
        const conversation = {
          id: "19:ignored-edit",
          conversationType: reason === "personal" ? "personal" : "groupChat",
        };
        const entities = buildChannelActivity().entities;
        await handle(activity({ id: "first", conversation, text: "first", entities }));
        if (reason === "denied") {
          currentCfg = { channels: { msteams: { groupAllowFrom: ["another-user"] } } };
        }
        await handle(
          activity({
            id: "first",
            conversation,
            type: "messageUpdate",
            ...(reason === "other-sender"
              ? { from: { id: "bob-id", aadObjectId: "bob-aad", name: "Bob" } }
              : {}),
            text: reason === "missing-text" ? undefined : "/reset",
            attachments: [
              { contentType: "image/png", contentUrl: "https://example.test/image.png" },
            ],
          }),
        );
        expect(dispatch).not.toHaveBeenCalled();
        expect(enqueueSystemEvent).not.toHaveBeenCalled();
        expect(upsertPairingRequest).not.toHaveBeenCalled();
        currentCfg = cfg;
        await handle(activity({ id: "second", conversation, text: "second", entities }));
        await clock.flush(1000);
        expect(context().BodyForAgent).toBe("first\nsecond");
      },
    );

    it("isolates pending history and cleanup per channel thread", async () => {
      const send = historyHandler();
      await send("note in A", "root-a", "nested-a");
      await send("note in B", undefined, "root-b");
      expect(dispatch).not.toHaveBeenCalled();
      await send("question in B", undefined, "root-b", true);
      const inB = dispatch.mock.calls.at(-1)?.[0].ctx;
      expect(inB?.Body).toContain("note in B");
      expect(inB?.InboundHistory).toEqual([expect.objectContaining({ body: "note in B" })]);
      for (const field of [
        "Body",
        "BodyForAgent",
        "CommandBody",
        "BodyForCommands",
        "RawBody",
      ] as const) {
        expect(inB?.[field]).not.toContain("note in A");
      }
      expect(inB?.SessionKey).toContain("root-b");

      await send("question in A", "root-a", "other-a", true);
      const inA = dispatch.mock.calls.at(-1)?.[0].ctx;
      expect(inA?.Body).toContain("note in A");
      expect(inA?.Body).not.toContain("note in B");
      expect(inA?.InboundHistory).toEqual([expect.objectContaining({ body: "note in A" })]);
      await send("follow-up in A", "root-a", "last-a", true);
      expect(dispatch.mock.calls.at(-1)?.[0].ctx.Body).not.toContain("note in A");
      expect(dispatch.mock.calls.at(-1)?.[0].ctx.InboundHistory).toEqual([]);
      expect(dispatch).toHaveBeenCalledTimes(3);
    });

    it("keeps group-chat quotes in conversation-wide history", async () => {
      const send = historyHandler("groupChat");
      await send("earlier message", "quoted-a", "quoted-a");
      await send("question", undefined, undefined, true);
      const ctx = dispatch.mock.calls.at(-1)?.[0].ctx;
      expect(ctx?.Body).toContain("earlier message");
      expect(ctx?.InboundHistory).toEqual([expect.objectContaining({ body: "earlier message" })]);
      await send("next question", undefined, undefined, true);
      expect(dispatch.mock.calls.at(-1)?.[0].ctx.InboundHistory).toEqual([]);
    });
  });
});
