// Discord tests cover delegated edit/delete of the bot's own messages.
import { ChannelType } from "discord-api-types/v10";
import type { DiscordActionConfig, OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleDiscordAction } from "./runtime.js";
import type { DiscordChannelInfoTest } from "./runtime.test-support.js";

// A realistic Discord bot token whose leading segment base64-decodes to the bot
// user id, so `parseApplicationIdFromToken` resolves without any network.
const DISCORD_OWN_BOT_ID = "123456789012345678";
const DISCORD_OWN_BOT_TOKEN = "MTIzNDU2Nzg5MDEyMzQ1Njc4.discord.bot";

const { discordSendMocks } = vi.hoisted(() => ({
  discordSendMocks: {
    deleteMessageDiscord: vi.fn(async () => ({})),
    editMessageDiscord: vi.fn(async () => ({})),
    fetchChannelInfoDiscord: vi.fn(async (channelId: string): Promise<DiscordChannelInfoTest> => ({
      id: channelId,
      type: ChannelType.DM,
    })),
    fetchMessageDiscord: vi.fn(async () => ({})),
  },
}));

vi.mock("../send.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../send.js")>()),
  ...discordSendMocks,
}));

function discordCfg(
  discord: NonNullable<NonNullable<OpenClawConfig["channels"]>["discord"]>,
): OpenClawConfig {
  return { channels: { discord } };
}

function guildChannel(
  id: string,
  fields: Partial<Omit<DiscordChannelInfoTest, "id">> = {},
): DiscordChannelInfoTest {
  return { id, guild_id: "111", type: ChannelType.GuildText, ...fields };
}

function handleMessagingAction(
  action: string,
  params: Record<string, unknown>,
  actions: DiscordActionConfig = {},
  cfg: OpenClawConfig = discordCfg({ token: DISCORD_OWN_BOT_TOKEN, groupPolicy: "open" }),
) {
  const config =
    Object.keys(actions).length === 0
      ? cfg
      : {
          ...cfg,
          channels: {
            ...cfg.channels,
            discord: {
              ...cfg.channels?.discord,
              actions: { ...cfg.channels?.discord?.actions, ...actions },
            },
          },
        };
  return handleDiscordAction({ ...params, action }, config);
}

beforeEach(() => {
  discordSendMocks.fetchChannelInfoDiscord
    .mockReset()
    .mockImplementation(async (channelId: string) => ({ id: channelId, type: ChannelType.DM }));
  discordSendMocks.fetchMessageDiscord.mockReset().mockImplementation(async () => ({}));
  discordSendMocks.editMessageDiscord.mockReset().mockImplementation(async () => ({}));
  discordSendMocks.deleteMessageDiscord.mockReset().mockImplementation(async () => ({}));
});

describe("Discord delegated own-message mutations", () => {
  it.each([
    {
      name: "edit of the bot's own DM message",
      action: "editMessage",
      params: { content: "updated" },
      providerCall: discordSendMocks.editMessageDiscord,
    },
    {
      name: "delete of the bot's own DM message",
      action: "deleteMessage",
      params: {},
      providerCall: discordSendMocks.deleteMessageDiscord,
    },
  ])("allows a delegated $name", async ({ action, params, providerCall }) => {
    discordSendMocks.fetchChannelInfoDiscord.mockResolvedValueOnce({
      id: "DM1",
      type: ChannelType.DM,
    });
    discordSendMocks.fetchMessageDiscord.mockResolvedValueOnce({
      id: "M1",
      author: { id: DISCORD_OWN_BOT_ID },
    });
    const cfg = discordCfg({ token: DISCORD_OWN_BOT_TOKEN, groupPolicy: "open" });

    const result = await handleMessagingAction(
      action,
      { channelId: "DM1", messageId: "M1", ...params },
      {},
      cfg,
    );

    expect(result.details).toMatchObject({ ok: true });
    const call = providerCall.mock.calls[0];
    expect(call?.[0]).toBe("DM1");
    expect(call?.[1]).toBe("M1");
    expect(discordSendMocks.fetchMessageDiscord).toHaveBeenCalledWith(
      "DM1",
      "M1",
      expect.objectContaining({ cfg }),
    );
  });

  it("allows a delegated edit of the bot's own message in an allowed guild channel", async () => {
    discordSendMocks.fetchChannelInfoDiscord.mockResolvedValueOnce(
      guildChannel("444", { name: "allowed" }),
    );
    discordSendMocks.fetchMessageDiscord.mockResolvedValueOnce({
      id: "M1",
      author: { id: DISCORD_OWN_BOT_ID },
    });
    const cfg = discordCfg({
      token: DISCORD_OWN_BOT_TOKEN,
      groupPolicy: "allowlist",
      guilds: { "111": { channels: { "444": { enabled: true } } } },
    });

    await handleMessagingAction(
      "editMessage",
      { channelId: "444", messageId: "M1", content: "updated" },
      {},
      cfg,
    );

    expect(discordSendMocks.editMessageDiscord).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "another author", author: { id: "999999999999999999" } },
    { name: "a message without an author", author: undefined },
  ])("rejects a delegated DM mutation from $name", async ({ author }) => {
    discordSendMocks.fetchChannelInfoDiscord.mockResolvedValueOnce({
      id: "DM1",
      type: ChannelType.DM,
    });
    discordSendMocks.fetchMessageDiscord.mockResolvedValueOnce({
      id: "M1",
      ...(author ? { author } : {}),
    });
    const cfg = discordCfg({ token: DISCORD_OWN_BOT_TOKEN, groupPolicy: "open" });

    await expect(
      handleMessagingAction("deleteMessage", { channelId: "DM1", messageId: "M1" }, {}, cfg),
    ).rejects.toThrow("Discord message edit/delete is only allowed for the bot's own messages.");
    expect(discordSendMocks.deleteMessageDiscord).not.toHaveBeenCalled();
  });

  it("rejects a delegated edit of another author's message in an allowed guild channel", async () => {
    discordSendMocks.fetchChannelInfoDiscord.mockResolvedValueOnce(
      guildChannel("444", { name: "allowed" }),
    );
    discordSendMocks.fetchMessageDiscord.mockResolvedValueOnce({
      id: "M1",
      author: { id: "999999999999999999" },
    });
    const cfg = discordCfg({
      token: DISCORD_OWN_BOT_TOKEN,
      groupPolicy: "allowlist",
      guilds: { "111": { channels: { "444": { enabled: true } } } },
    });

    await expect(
      handleMessagingAction(
        "editMessage",
        { channelId: "444", messageId: "M1", content: "updated" },
        {},
        cfg,
      ),
    ).rejects.toThrow("Discord message edit/delete is only allowed for the bot's own messages.");
    expect(discordSendMocks.editMessageDiscord).not.toHaveBeenCalled();
  });

  it("fails blocked guild channels before a delegated mutation reads the message", async () => {
    discordSendMocks.fetchChannelInfoDiscord.mockResolvedValueOnce(
      guildChannel("444", { name: "blocked" }),
    );
    const cfg = discordCfg({
      token: DISCORD_OWN_BOT_TOKEN,
      groupPolicy: "allowlist",
      guilds: { "111": { channels: { "222": { enabled: true } } } },
    });

    await expect(
      handleMessagingAction("deleteMessage", { channelId: "444", messageId: "M1" }, {}, cfg),
    ).rejects.toThrow("Discord read target channel is not allowed.");
    expect(discordSendMocks.fetchMessageDiscord).not.toHaveBeenCalled();
    expect(discordSendMocks.deleteMessageDiscord).not.toHaveBeenCalled();
  });

  it("reports an unresolvable bot id before a delegated DM mutation", async () => {
    discordSendMocks.fetchChannelInfoDiscord.mockResolvedValueOnce({
      id: "DM1",
      type: ChannelType.DM,
    });
    const cfg = discordCfg({ token: "token", groupPolicy: "open" });

    await expect(
      handleMessagingAction("deleteMessage", { channelId: "DM1", messageId: "M1" }, {}, cfg),
    ).rejects.toThrow("the bot's own user id could not be resolved");
    expect(discordSendMocks.deleteMessageDiscord).not.toHaveBeenCalled();
  });

  it("reports an unreadable target before a delegated DM mutation", async () => {
    discordSendMocks.fetchChannelInfoDiscord.mockResolvedValueOnce({
      id: "DM1",
      type: ChannelType.DM,
    });
    discordSendMocks.fetchMessageDiscord.mockRejectedValueOnce(new Error("Unknown Message"));
    const cfg = discordCfg({ token: DISCORD_OWN_BOT_TOKEN, groupPolicy: "open" });

    await expect(
      handleMessagingAction("deleteMessage", { channelId: "DM1", messageId: "M1" }, {}, cfg),
    ).rejects.toThrow("the target message could not be read");
    expect(discordSendMocks.deleteMessageDiscord).not.toHaveBeenCalled();
  });
});
