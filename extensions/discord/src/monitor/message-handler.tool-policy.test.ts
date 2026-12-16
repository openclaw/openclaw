import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, expect, it, vi } from "vitest";
import { setDiscordPolicyBindings } from "../channel-policy-state.js";
import { resolveDiscordGroupToolPolicy } from "../group-policy.js";
import { ChannelType } from "../internal/discord.js";
import { installDiscordIngressTestRuntime } from "../test-support/ingress-runtime.js";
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

afterEach(() => setDiscordPolicyBindings("default", []));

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

it.each([
  { name: "id", channelKey: "246", bindings: [] },
  {
    name: "resolved name",
    channelKey: "general",
    bindings: [{ guildKey: "145", channelKey: "general", channelId: "246" }],
  },
  { name: "thread entry", channelKey: "246", bindings: [], threadEntry: true },
])("keeps the channel tool policy for a message that opens a thread ($name key)", async (row) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const channelEntry = {
      autoThread: true,
      tools: { deny: ["exec"] },
      toolsBySender: { "id:111": { allow: ["read"] } },
    };
    const cfg: OpenClawConfig = {
      session: { store: state.path("sessions.json") },
      channels: {
        discord: {
          guilds: {
            "145": {
              requireMention: false,
              channels: {
                [row.channelKey]: channelEntry,
                ...(row.threadEntry ? { "777": { tools: { allow: ["write"] } } } : {}),
              },
            },
          },
        },
      },
    };
    setDiscordPolicyBindings("default", row.bindings);
    const client = createGuildTextClient("246");
    Object.assign(client, { rest: { post: vi.fn().mockResolvedValue({ id: "777" }) } });

    for (const [senderId, expected] of [
      ["222", { deny: ["exec"] }],
      ["111", { allow: ["read"] }],
    ] as const) {
      const message = createDiscordMessage({
        id: `100${senderId}`,
        channelId: "246",
        content: "Please run this.",
        author: { id: senderId, username: "member", bot: false },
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
        guildEntries: {
          "145": {
            requireMention: false,
            channels: {
              [row.channelKey]: { autoThread: true },
              ...(row.threadEntry ? { "777": {} } : {}),
            },
          },
        },
        groupPolicy: "allowlist",
      });
      expect(preflight).not.toBeNull();
      const result = await buildDiscordMessageProcessContext({
        ctx: preflight!,
        text: preflight!.messageText,
        mediaList: [],
      });
      expect(result?.ctxPayload.From).toBe("discord:channel:777");
      // An explicit thread entry is left to the regular lookup by thread id.
      expect(result?.ctxPayload.ConversationToolPolicy).toEqual(
        row.threadEntry ? undefined : expected,
      );
    }
  });
});
