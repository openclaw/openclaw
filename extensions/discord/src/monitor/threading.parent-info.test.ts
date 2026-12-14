import { beforeEach, expect, it, vi } from "vitest";
import { ChannelType } from "../internal/discord.js";
import { clearDiscordChannelInfoCacheForTest } from "./message-channel-info.test-support.js";
import { resolveDiscordThreadParentInfo } from "./threading.js";

const parent = { id: "parent-1", type: ChannelType.GuildText, name: "parent-name" };

const thread = { id: "thread-1", type: ChannelType.PublicThread, name: "thread-name" };

beforeEach(clearDiscordChannelInfoCacheForTest);

it.each([
  {
    name: "fetches the missing parent ID",
    parentId: undefined,
    fetched: parent.id,
    calls: [thread.id, parent.id],
    expected: parent,
  },
  {
    name: "skips thread lookup for a supplied parent",
    parentId: parent.id,
    fetched: undefined,
    calls: [parent.id],
    expected: parent,
  },
  {
    name: "stops when the fetched thread has no parent",
    parentId: undefined,
    fetched: undefined,
    calls: [thread.id],
    expected: {},
  },
])("resolveDiscordThreadParentInfo: $name", async ({ parentId, fetched, calls, expected }) => {
  const channels = new Map<string, unknown>([
    [thread.id, { ...thread, parentId: fetched }],
    [parent.id, parent],
  ]);
  const fetchChannel = vi.fn(async (id: string) => channels.get(id));
  const result = await resolveDiscordThreadParentInfo({
    client: { fetchChannel },
    threadChannel: { id: thread.id, parentId },
    channelInfo: null,
  });
  expect(fetchChannel.mock.calls.map(([id]) => id)).toEqual(calls);
  expect(result).toStrictEqual(expected);
});
