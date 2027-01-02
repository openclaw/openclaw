import type {
  DiscordGuildChannelConfig,
  DiscordGuildEntry,
  OpenClawConfig,
} from "openclaw/plugin-sdk/config-contracts";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, expect, it, vi } from "vitest";
import { discordPlugin } from "../../channel-plugin-api.js";
import { setDiscordPolicyBindings } from "../channel-policy-state.js";
import { resolveDiscordGroupToolPolicy } from "../group-policy.js";
import { ChannelType } from "../internal/discord.js";
import { installDiscordIngressTestRuntime } from "../test-support/ingress-runtime.js";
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

type ProcessContext = NonNullable<Awaited<ReturnType<typeof buildDiscordMessageProcessContext>>>;

// Same order core uses when the turn starts: a prepared snapshot first, then current config.
function turnPolicy(cfg: OpenClawConfig, payload: ProcessContext["ctxPayload"], groupId: string) {
  return (
    payload.ConversationToolPolicy ??
    discordPlugin.groups?.resolveToolPolicy?.({
      cfg,
      accountId: payload.AccountId,
      groupId,
      groupParentId: payload.ThreadParentId,
      groupChannel: payload.GroupPolicyChannel ?? payload.GroupChannel,
      groupSpace: payload.GroupSpace,
      senderId: payload.SenderId,
    })
  );
}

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
          systemPrompt: "Parent rule",
          tools: denyExec,
          toolsBySender: { "id:111": { allow: ["read"] } },
          includeThreadStarter: false,
        },
        general: {
          systemPrompt: "Name rule",
          tools: allowExec,
          toolsBySender: { "id:111": { allow: ["write"] } },
        },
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
      ["222", isThread ? { deny: ["exec"] } : { allow: ["exec"], deny: ["exec"] }],
      ["111", isThread ? { allow: ["read"] } : { allow: ["write"], deny: ["exec"] }],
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
      expect(turnPolicy(cfg, payload, channelId)).toEqual(expected);
      expect(payload.GroupSystemPrompt).toBeUndefined();
      expect(
        discordPlugin.groups?.resolveSystemPrompt?.({
          cfg,
          chatType: "channel",
          recorded: false,
          accountId: payload.AccountId,
          groupId: channelId,
          groupParentId: payload.ThreadParentId,
          groupChannel: payload.GroupPolicyChannel,
          groupSpace: payload.GroupSpace,
        }),
      ).toBe(isThread ? "Parent rule" : "Name rule");
    }
  });
});

const serverDeny = { tools: { deny: ["exec"] } };
const granted = { ...serverDeny, toolsBySender: { "id:111": { allow: ["exec"] } } };

it.each<{
  name: string;
  parentId?: string;
  arrival: DiscordGuildEntry;
  own?: DiscordGuildChannelConfig;
  parentByName?: DiscordGuildChannelConfig;
  parentName?: string;
  parentKey?: string;
  current?: Record<string, DiscordGuildChannelConfig>;
  expected: ReturnType<typeof turnPolicy>;
}>([
  { name: "a known parent", parentId: "246", arrival: serverDeny, expected: { deny: ["exec"] } },
  { name: "an unknown parent", arrival: serverDeny, expected: { deny: ["exec"] } },
  {
    name: "a known parent and an unchanged sender permission",
    parentId: "246",
    arrival: granted,
    expected: { allow: ["exec"] },
  },
  {
    name: "an unknown parent and an unchanged sender permission",
    arrival: granted,
    expected: { allow: ["exec"] },
  },
  {
    name: "a parent entry matched by name",
    parentId: "246",
    arrival: serverDeny,
    parentByName: { tools: { allow: ["read"] } },
    expected: { allow: ["read"] },
  },
  {
    name: "a parent whose name has accents and spaces",
    parentId: "246",
    parentName: "Café Chat",
    parentKey: "café-chat",
    arrival: serverDeny,
    parentByName: { tools: { allow: ["read"] } },
    expected: { allow: ["read"] },
  },
  {
    name: "a parent entry matched by its full name",
    parentId: "246",
    parentName: "café",
    parentKey: "café",
    arrival: serverDeny,
    parentByName: { tools: { allow: ["read"] } },
    expected: { allow: ["read"] },
  },
  {
    name: "a parent entry matched by its short name",
    parentId: "246",
    parentName: "café",
    parentKey: "caf",
    arrival: serverDeny,
    parentByName: { tools: { allow: ["read"] } },
    expected: { allow: ["read"], deny: ["exec"] },
  },
  {
    name: "a parent entry matched by ID",
    parentId: "246",
    parentKey: "246",
    arrival: serverDeny,
    parentByName: { tools: { allow: ["read"] } },
    expected: { allow: ["read"] },
  },
  {
    name: "a parent named like another channel's ID",
    parentId: "246",
    parentName: "222222222222222222",
    parentKey: "222222222222222222",
    arrival: serverDeny,
    parentByName: { tools: { allow: ["read"] } },
    expected: { deny: ["exec"] },
  },
  {
    name: "a parent named like another channel's # ID",
    parentId: "246",
    parentName: "222222222222222222",
    parentKey: "#222222222222222222",
    arrival: serverDeny,
    parentByName: { tools: { allow: ["read"] } },
    expected: { deny: ["exec"] },
  },
  {
    name: "a # parent that lists the sender",
    parentId: "246",
    parentName: "café",
    parentKey: "#café",
    arrival: serverDeny,
    parentByName: { users: ["111"], tools: { allow: ["exec"] } },
    expected: { allow: ["exec"] },
  },
  {
    name: "a parent entry replaced while the turn waits",
    parentId: "246",
    parentName: "café",
    parentKey: "caf",
    arrival: serverDeny,
    parentByName: { tools: { allow: ["exec"] } },
    current: { café: { tools: { allow: ["read"] } } },
    expected: { allow: ["read"] },
  },
  {
    name: "its own entry and an unknown parent",
    arrival: serverDeny,
    own: { tools: { allow: ["read"] } },
    expected: { allow: ["read"] },
  },
])("uses the current tool rules in a thread with $name", async (row) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const arrivalEntry = row.parentByName
      ? { [row.parentKey ?? "general"]: row.parentByName }
      : undefined;
    const config = (server: DiscordGuildEntry, named = arrivalEntry): OpenClawConfig => ({
      session: { store: state.path("sessions.json") },
      channels: {
        discord: {
          guilds: {
            "*": {
              ...server,
              requireMention: false,
              channels: {
                "*": { includeThreadStarter: false },
                focus: { tools: { allow: ["*"] } },
                ...named,
                ...(row.own ? { "357": row.own } : {}),
              },
            },
          },
        },
      },
    });
    const cfg = config(row.arrival);
    const message = createDiscordMessage({
      id: "1001",
      channelId: "357",
      content: "Please run this.",
      author: { id: "111", username: "member", bot: false },
    });
    const preflight = await preflightDiscordMessage({
      ...createDiscordPreflightArgs({
        cfg,
        discordConfig: cfg.channels?.discord,
        client: createThreadClient({
          threadId: "357",
          parentId: row.parentId,
          parentName: row.parentName,
        }),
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
    const result = await buildDiscordMessageProcessContext({
      ctx: preflight!,
      text: preflight!.messageText,
      mediaList: [],
    });
    const payload = result!.ctxPayload;
    expect(payload).toMatchObject({ GroupChannel: "#focus", GroupSubject: "#focus" });
    expect(turnPolicy(config(row.arrival, row.current), payload, "357")).toEqual(row.expected);
    if (row.arrival === granted) {
      expect(turnPolicy(config(serverDeny), payload, "357")).toEqual({ deny: ["exec"] });
    }
  });
});

it.each(["ops_room", "🔥"])("uses the tool rules of a channel named %s", async (name) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = {
      session: { store: state.path("sessions.json") },
      channels: {
        discord: {
          guilds: {
            "*": { requireMention: false, channels: { "*": {}, [`#${name}`]: serverDeny } },
          },
        },
      },
    };
    const client = createGuildTextClient("246");
    const fetchChannel = client.fetchChannel.bind(client);
    vi.spyOn(client, "fetchChannel").mockImplementation(async (id) => {
      const channel = await fetchChannel(id);
      return channel && Object.assign(channel, { name });
    });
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
    const result = await buildDiscordMessageProcessContext({
      ctx: preflight!,
      text: preflight!.messageText,
      mediaList: [],
    });
    expect(turnPolicy(cfg, result!.ctxPayload, "246")).toEqual(serverDeny.tools);
  });
});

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
    name: "an unresolved name key",
    arrival: { general: { autoThread: true, tools: { deny: ["exec"] } } },
    guildTools: { allow: ["*"] },
    bindings: [],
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
    const current = row.current ? config(row.current) : cfg;
    expect(turnPolicy(current, payload, "777")).toEqual(row.expected);
  });
});
