import { ChannelType } from "discord-api-types/v10";
import { describe, expect, it, vi } from "vitest";
import { resolveVerifiedDiscordSource } from "./verified-discord-source.js";

describe("resolveVerifiedDiscordSource", () => {
  const identity = { senderId: "owner", guildId: "guild", channelId: "new-channel" };
  const channel = {
    id: identity.channelId,
    guild_id: identity.guildId,
    type: ChannelType.GuildText,
  };

  function resolve(fetchChannel: (id: string) => Promise<unknown>, senderId = identity.senderId) {
    return resolveVerifiedDiscordSource({
      ...identity,
      senderId,
      identity,
      accountId: "account",
      client: { fetchChannel },
    });
  }

  it("reports the exact native channel type without consulting enrollment", async () => {
    const fetchChannel = vi.fn(async () => channel);
    await expect(resolve(fetchChannel)).resolves.toEqual({
      ...identity,
      provider: "discord",
      accountId: "account",
      version: 1,
      channelType: ChannelType.GuildText,
    });
    expect(fetchChannel).toHaveBeenCalledExactlyOnceWith(identity.channelId);
  });

  it.each([
    { ...channel, id: "another-channel" },
    { ...channel, guild_id: "another-guild" },
    { ...channel, type: ChannelType.DM },
    { ...channel, type: 999 },
    { ...channel, type: undefined },
    null,
  ])("returns no fact for inconsistent or unavailable channel metadata (%j)", async (result) => {
    await expect(resolve(async () => result)).resolves.toBeUndefined();
  });

  it("returns no fact when the authenticated sender and preflight sender differ", async () => {
    const fetchChannel = vi.fn(async () => channel);
    await expect(resolve(fetchChannel, "another-sender")).resolves.toBeUndefined();
    expect(fetchChannel).not.toHaveBeenCalled();
  });

  it("returns no fact when the account client fails", async () => {
    await expect(
      resolve(vi.fn().mockRejectedValue(new Error("not available"))),
    ).resolves.toBeUndefined();
  });
});
