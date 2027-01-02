import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelType, type Client, type Message } from "../internal/discord.js";
import { clearDiscordChannelInfoCacheForTest } from "./message-channel-info.test-support.js";

let resolveDiscordChannelInfo: typeof import("./message-channel-info.js").resolveDiscordChannelInfo;
let resolveDiscordMessageChannelId: typeof import("./message-channel-info.js").resolveDiscordMessageChannelId;

beforeAll(async () => {
  ({ resolveDiscordChannelInfo, resolveDiscordMessageChannelId } =
    await import("./message-channel-info.js"));
});

function asMessage(payload: Record<string, unknown>): Message {
  return payload as unknown as Message;
}

describe("resolveDiscordMessageChannelId", () => {
  it.each([
    {
      name: "uses message.channelId when present",
      params: { message: asMessage({ channelId: " 123 " }) },
      expected: "123",
    },
    {
      name: "falls back to eventChannelId and coerces numeric values",
      params: { message: asMessage({}), eventChannelId: 789 },
      expected: "789",
    },
  ] as const)("$name", ({ params, expected }) => {
    expect(resolveDiscordMessageChannelId(params)).toBe(expected);
  });
});

describe("resolveDiscordChannelInfo", () => {
  beforeEach(() => {
    clearDiscordChannelInfoCacheForTest();
  });

  it("caches channel lookups between calls", async () => {
    const fetchChannel = vi.fn().mockResolvedValue({ type: ChannelType.DM, name: "dm" });
    const client = { fetchChannel } as unknown as Client;

    const first = await resolveDiscordChannelInfo(client, "cache-channel-1");
    const second = await resolveDiscordChannelInfo(client, "cache-channel-1");

    expect(first).toEqual({
      type: ChannelType.DM,
      name: "dm",
      topic: undefined,
      parentId: undefined,
      ownerId: undefined,
    });
    expect(second).toEqual(first);
    expect(fetchChannel).toHaveBeenCalledTimes(1);
  });

  it("caps cached channel info entries", async () => {
    const cacheEntryLimit = 1000;
    const fetchChannel = vi.fn(async (channelId: string) => ({
      type: ChannelType.GuildText,
      name: `name-${channelId}`,
    }));
    const client = { fetchChannel } as unknown as Client;

    for (let index = 0; index <= cacheEntryLimit; index += 1) {
      await resolveDiscordChannelInfo(client, `channel-${index}`);
    }
    await resolveDiscordChannelInfo(client, "channel-0");
    await resolveDiscordChannelInfo(client, `channel-${cacheEntryLimit}`);

    expect(fetchChannel).toHaveBeenCalledTimes(cacheEntryLimit + 2);
    expect(fetchChannel).toHaveBeenNthCalledWith(cacheEntryLimit + 2, "channel-0");
  });

  it("looks a channel up again after a failed request", async () => {
    const fetchChannel = vi
      .fn()
      .mockRejectedValueOnce(new Error("temporary network failure"))
      .mockResolvedValue({ type: ChannelType.GuildText, name: "lobby" });
    const client = { fetchChannel } as unknown as Client;

    expect(await resolveDiscordChannelInfo(client, "flaky-channel")).toBeNull();
    expect(await resolveDiscordChannelInfo(client, "flaky-channel")).toMatchObject({
      name: "lobby",
    });
  });

  it("negative-caches missing channels", async () => {
    const fetchChannel = vi.fn().mockResolvedValue(null);
    const client = { fetchChannel } as unknown as Client;

    const first = await resolveDiscordChannelInfo(client, "missing-channel");
    const second = await resolveDiscordChannelInfo(client, "missing-channel");

    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(fetchChannel).toHaveBeenCalledTimes(1);
  });
});
