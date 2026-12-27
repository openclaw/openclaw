import { GatewayDispatchEvents } from "discord-api-types/v10";
import type {
  DiscordGuildChannelConfig,
  DiscordGuildEntry,
  OpenClawConfig,
} from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, expect, it, vi } from "vitest";
import { setDiscordPolicyBindings } from "../channel-policy-state.js";
import { resolveDiscordGroupToolPolicy } from "../group-policy.js";
import { ChannelType } from "../internal/discord.js";
import {
  attachRestMock,
  createInternalTestClient,
} from "../internal/test-builders.test-support.js";
import { installDiscordIngressTestRuntime } from "../test-support/ingress-runtime.js";
import { resolveDiscordChannelInfo } from "./message-channel-info.js";
import { clearDiscordChannelInfoCacheForTest } from "./message-channel-info.test-support.js";
import { buildDiscordMessageProcessContext } from "./message-handler.context.js";
import { preflightDiscordMessage } from "./message-handler.preflight.js";
import {
  createDiscordMessage,
  createDiscordPreflightArgs,
  createGuildEvent,
  createGuildTextClient,
  createThreadClient,
} from "./message-handler.preflight.test-helpers.js";

installDiscordIngressTestRuntime();

afterEach(() => {
  setDiscordPolicyBindings("default", []);
  clearDiscordChannelInfoCacheForTest();
});

it.each([
  { name: "text-channel thread", parentType: ChannelType.GuildText },
  { name: "forum post", parentType: ChannelType.GuildForum },
  { name: "renamed channel", parentType: undefined },
])("preserves tool policy for a $name", async ({ parentType }) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const isThread = parentType !== undefined;
    const channelId = isThread ? "357" : "999";
    const allowExec = { allow: ["exec"] };
    const denyExec = { deny: ["exec"] };
    const guild = {
      requireMention: false,
      tools: isThread ? allowExec : denyExec,
      channels: {
        "246": {
          tools: denyExec,
          toolsBySender: { "id:111": { allow: ["read"] } },
          includeThreadStarter: false,
        },
        general: { tools: allowExec, toolsBySender: { "id:111": { allow: ["write"] } } },
      },
    };
    const guildEntries = {
      "145": {
        requireMention: false,
        channels: { "246": { includeThreadStarter: false }, general: {} },
      },
    };
    const cfg: OpenClawConfig = {
      session: { store: state.path("sessions.json") },
      channels: { discord: { guilds: { "145": guild } } },
    };
    setDiscordPolicyBindings("default", [
      { guildKey: "145", channelKey: "general", channelId: "444" },
    ]);
    const client = isThread
      ? createThreadClient({ threadId: channelId, parentId: "246" })
      : createGuildTextClient(channelId);
    const fetchChannel = client.fetchChannel.bind(client);
    vi.spyOn(client, "fetchChannel").mockImplementation(async (id) => {
      const channel = await fetchChannel(id);
      if (id === "246" && channel && parentType !== undefined) {
        Object.assign(channel, { type: parentType });
      }
      return channel;
    });

    for (const [senderId, expected] of [
      ["222", { deny: ["exec"] }],
      ["111", isThread ? { allow: ["read"] } : { deny: ["exec"] }],
    ] as const) {
      const message = createDiscordMessage({
        id: `100${senderId}`,
        channelId,
        content: "Please inspect this thread.",
        author: { id: senderId, username: "member", bot: false },
      });
      const preflight = await preflightDiscordMessage({
        ...createDiscordPreflightArgs({
          cfg,
          discordConfig: cfg.channels?.discord,
          client,
          data: createGuildEvent({ channelId, guildId: "145", author: message.author, message }),
        }),
        guildEntries,
        groupPolicy: "allowlist",
      });
      expect(preflight).not.toBeNull();
      const result = await buildDiscordMessageProcessContext({
        ctx: preflight!,
        text: preflight!.messageText,
        mediaList: [],
      });
      expect(result).not.toBeNull();
      const payload = result!.ctxPayload;
      const policy =
        payload.ConversationToolPolicy ??
        resolveDiscordGroupToolPolicy({
          cfg,
          accountId: payload.AccountId,
          groupId: payload.NativeChannelId,
          groupSpace: payload.GroupSpace,
          groupChannel: payload.GroupChannel,
          senderId: payload.SenderId,
        });
      expect(policy).toEqual(expected);
    }
  });
});

// A background completion resolves the thread from its recorded facts, without the snapshot.
it.each([
  // Each case has its own parent, so it depends only on what its own events reported.
  { name: "with the parent's info cached", parentId: "2461", denied: "exec" },
  {
    name: "after the parent's info left the cache",
    parentId: "2462",
    evict: true,
    denied: "exec",
  },
  { name: "after the parent is renamed", parentId: "2463", rename: "renamed", denied: "write" },
  {
    name: "after the parent is renamed while disconnected",
    parentId: "2464",
    rename: "renamed",
    reconnect: true,
    denied: "write",
  },
])("applies an unresolved parent name entry to a thread's later turns: $name", async (row) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const channels = {
      general: { tools: { deny: ["exec"] } },
      renamed: { tools: { deny: ["write"] } },
      // Named like the thread's title, which any member can choose.
      focus: { tools: { allow: ["exec"] } },
    };
    const cfg: OpenClawConfig = {
      session: { store: state.path("sessions.json") },
      channels: { discord: { guilds: { "145": { requireMention: false, channels } } } },
    };
    const message = createDiscordMessage({
      id: "1002",
      channelId: "357",
      content: "Please run this.",
      author: { id: "111", username: "member", bot: false },
    });
    const preflight = await preflightDiscordMessage({
      ...createDiscordPreflightArgs({
        cfg,
        discordConfig: cfg.channels?.discord,
        client: createThreadClient({ threadId: "357", parentId: row.parentId }),
        data: createGuildEvent({
          channelId: "357",
          guildId: "145",
          author: message.author,
          message,
        }),
      }),
      guildEntries: cfg.channels?.discord?.guilds,
      groupPolicy: "allowlist",
    });
    expect(preflight).not.toBeNull();
    const result = await buildDiscordMessageProcessContext({
      ctx: preflight!,
      text: preflight!.messageText,
      mediaList: [],
    });
    const payload = result!.ctxPayload;
    expect(payload).toMatchObject({ ThreadParentId: row.parentId, GroupChannel: "#focus" });
    if (row.evict) {
      clearDiscordChannelInfoCacheForTest();
    }
    if (row.rename) {
      const parent = { id: row.parentId, type: ChannelType.GuildText, name: row.rename };
      await createInternalTestClient().dispatchGatewayEvent(
        row.reconnect ? GatewayDispatchEvents.GuildCreate : GatewayDispatchEvents.ChannelUpdate,
        row.reconnect ? { id: "145", channels: [parent] } : parent,
      );
    }
    expect(
      resolveDiscordGroupToolPolicy({
        cfg,
        accountId: payload.AccountId,
        groupId: "357",
        groupParentId: payload.ThreadParentId,
        groupChannel: payload.GroupChannel,
        groupSpace: payload.GroupSpace,
        senderId: payload.SenderId,
      }),
    ).toEqual({ deny: [row.denied] });
  });
});

it.each([
  { subject: "a channel", event: "rename", lookup: "later", channelId: "2465" },
  { subject: "a channel", event: "reconnect", lookup: "pending", channelId: "2466" },
  { subject: "a thread's parent", event: "rename", lookup: "pending", channelId: "2467" },
  { subject: "a thread's parent", event: "reconnect", lookup: "later", channelId: "2468" },
])(
  "keeps the new name of $subject after a $event with a $lookup channel lookup",
  async ({ subject, event, lookup, channelId }) => {
    const isParent = subject !== "a channel";
    const original = { id: channelId, type: ChannelType.GuildText, name: "general" };
    const renamed = { ...original, name: "renamed" };
    const client = createInternalTestClient();
    const response = createDeferred<typeof original>();
    const get = vi.fn(() => response.promise);
    attachRestMock(client, { get });
    const channels = {
      general: { tools: { allow: ["exec"] } },
      renamed: { tools: { deny: ["exec"] } },
    };
    const policy = () =>
      resolveDiscordGroupToolPolicy({
        cfg: { channels: { discord: { guilds: { "145": { channels } } } } },
        groupSpace: "145",
        groupId: isParent ? "358" : channelId,
        groupParentId: isParent ? channelId : undefined,
        groupChannel: isParent ? "#title" : "#general",
      });

    const first = resolveDiscordChannelInfo(client, channelId);
    if (lookup === "later") {
      response.resolve(original);
      await first;
      expect(policy()).toEqual({ allow: ["exec"] });
    }
    await client.dispatchGatewayEvent(
      event === "reconnect"
        ? GatewayDispatchEvents.GuildCreate
        : GatewayDispatchEvents.ChannelUpdate,
      event === "reconnect" ? { id: "145", channels: [renamed] } : renamed,
    );
    if (lookup === "later") {
      clearDiscordChannelInfoCacheForTest();
      get.mockResolvedValue(renamed);
      await expect(resolveDiscordChannelInfo(client, channelId)).resolves.toMatchObject({
        name: "renamed",
      });
    } else {
      response.resolve(original);
      await first;
    }
    expect(policy()).toEqual({ deny: ["exec"] });
  },
);

type ThreadOpenerCase = {
  name: string;
  arrival: Record<string, DiscordGuildChannelConfig>;
  current?: Record<string, DiscordGuildChannelConfig>;
  guildTools?: DiscordGuildEntry["tools"];
  bindings: Parameters<typeof setDiscordPolicyBindings>[1];
  expected: ReturnType<typeof resolveDiscordGroupToolPolicy>;
};

it.each<ThreadOpenerCase>([
  {
    name: "a grant removed before the turn starts",
    arrival: { "246": { autoThread: true, toolsBySender: { "id:111": { allow: ["write"] } } } },
    current: { "246": { autoThread: true, tools: { deny: ["write"] } } },
    bindings: [],
    expected: { deny: ["write"] },
  },
  {
    name: "a resolved name key",
    arrival: { general: { autoThread: true, tools: { deny: ["exec"] } } },
    bindings: [{ guildKey: "145", channelKey: "general", channelId: "246" }],
    expected: { deny: ["exec"] },
  },
  {
    name: "an explicit thread entry",
    arrival: {
      "246": { autoThread: true, tools: { deny: ["exec"] } },
      "777": { tools: { allow: ["write"] } },
    },
    bindings: [],
    expected: { allow: ["write"] },
  },
  {
    name: "a parent id entry next to a name entry",
    arrival: {
      "246": { autoThread: true, tools: { deny: ["exec"] } },
      general: { tools: { allow: ["write"] } },
    },
    bindings: [],
    expected: { deny: ["exec"] },
  },
  {
    name: "a guild tools setting",
    arrival: { "246": { autoThread: true, tools: { deny: ["exec"] } } },
    guildTools: { allow: ["*"] },
    bindings: [],
    expected: { deny: ["exec"] },
  },
])("applies the posting channel policy to a message that opens a thread: $name", async (row) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const config = (channels: Record<string, DiscordGuildChannelConfig>): OpenClawConfig => ({
      session: { store: state.path("sessions.json") },
      channels: {
        discord: {
          guilds: { "145": { requireMention: false, tools: row.guildTools, channels } },
        },
      },
    });
    const cfg = config(row.arrival);
    setDiscordPolicyBindings("default", row.bindings);
    const client = createGuildTextClient("246");
    Object.assign(client, { rest: { post: vi.fn().mockResolvedValue({ id: "777" }) } });
    const message = createDiscordMessage({
      id: "1001",
      channelId: "246",
      content: "Please run this.",
      author: { id: "111", username: "member", bot: false },
    });
    const preflight = await preflightDiscordMessage({
      ...createDiscordPreflightArgs({
        cfg,
        discordConfig: cfg.channels?.discord,
        client,
        data: createGuildEvent({
          channelId: "246",
          guildId: "145",
          author: message.author,
          message,
        }),
      }),
      guildEntries: cfg.channels?.discord?.guilds,
      groupPolicy: "allowlist",
    });
    expect(preflight).not.toBeNull();
    const result = await buildDiscordMessageProcessContext({
      ctx: preflight!,
      text: preflight!.messageText,
      mediaList: [],
    });
    const payload = result!.ctxPayload;
    expect(payload.From).toBe("discord:channel:777");
    // Same order core uses when the turn starts: a prepared snapshot first, then current config.
    const policy =
      payload.ConversationToolPolicy ??
      resolveDiscordGroupToolPolicy({
        cfg: row.current ? config(row.current) : cfg,
        accountId: payload.AccountId,
        groupId: "777",
        groupParentId: payload.ThreadParentId,
        groupChannel: payload.GroupChannel,
        groupSpace: payload.GroupSpace,
        senderId: payload.SenderId,
      });
    expect(policy).toEqual(row.expected);
  });
});
