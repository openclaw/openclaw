import { expectDefined } from "@openclaw/normalization-core";
import {
  ChannelType,
  ComponentType,
  MessageFlags,
  PermissionFlagsBits,
  type RESTGetAPIGuildEmojisResult,
} from "discord-api-types/v10";
import type { OpenClawConfig, DiscordActionConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withDiscordReactionTracking } from "../internal/reaction-tracking.js";
import { clearPresences, setPresence } from "../monitor/presence-cache.js";
import { DiscordThreadInitialMessageError } from "../send.js";
import * as discordGuildActionRuntime from "../send.js";
import { resolveDiscordTargetChannelId } from "../send.shared.js";
import { createDiscordLoopbackRest } from "../send.test-harness.js";
import { handleDiscordMessageAction } from "./handle-action.js";
import { handleDiscordGuildAction } from "./runtime.guild.js";
import { handleDiscordAction } from "./runtime.js";
import type { DiscordChannelInfoTest, DiscordSearchResult } from "./runtime.test-support.js";

const {
  discordSendMocks,
  defaultFetchChannelInfoDiscord,
  defaultFetchMemberInfoDiscord,
  defaultSendDiscordComponentMessage,
} = vi.hoisted(() => {
  const channelInfoDefault = async (channelId: string): Promise<DiscordChannelInfoTest> => ({
    id: channelId,
    type: ChannelType.GuildText,
    guild_id: "G1",
  });

  const memberInfoDefault = async () => ({ user: { id: "U1" } });
  const componentMessageDefault = async (
    ..._args: Parameters<typeof import("../send.components.js").sendDiscordComponentMessage>
  ) => ({});

  const canViewListedThread = vi.fn(async () => false);
  const sendMocks = {
    addRoleDiscord: vi.fn(async () => ({ ok: true })),
    banMemberDiscord: vi.fn(async () => ({})),
    canManageGuildRoleDiscord: vi.fn(async () => true),
    canManageGuildMemberRoleDiscord: vi.fn(async () => true),
    canViewListedThread,
    createDiscordPrivateThreadVisibility: vi.fn(() => canViewListedThread),
    createChannelDiscord: vi.fn(async () => ({ id: "new-channel", name: "test", type: 0 })),
    createScheduledEventDiscord: vi.fn(async () => ({ id: "event-1" })),
    createThreadDiscord: vi.fn(async () => ({})),
    deleteChannelDiscord: vi.fn(async () => ({ ok: true, channelId: "C1" })),
    deleteMessageDiscord: vi.fn(async () => ({})),
    editChannelDiscord: vi.fn(async () => ({ id: "C1", name: "edited" })),
    editMessageDiscord: vi.fn(async () => ({})),
    fetchChannelInfoDiscord: vi.fn(channelInfoDefault),
    fetchChannelPermissionsDiscord: vi.fn(async () => ({})),
    fetchGuildInfoDiscord: vi.fn(async (guildId: string) => ({ id: guildId, name: "Guild" })),
    fetchMemberInfoDiscord: vi.fn(memberInfoDefault),
    hasAnyChannelPermissionDiscord: vi.fn(async () => true),
    hasAnyGuildPermissionDiscord: vi.fn(async () => true),
    fetchMessageDiscord: vi.fn(async () => ({})),
    fetchReactionsDiscord: vi.fn(async () => ({})),
    fetchRoleInfoDiscord: vi.fn(async () => []),
    fetchVoiceStatusDiscord: vi.fn(async () => ({})),
    kickMemberDiscord: vi.fn(async () => ({})),
    listGuildChannelsDiscord: vi.fn(async (): Promise<DiscordChannelInfoTest[]> => []),
    listGuildEmojisDiscord: vi.fn(async (): Promise<RESTGetAPIGuildEmojisResult> => []),
    listPinsDiscord: vi.fn(async () => ({})),
    listScheduledEventsDiscord: vi.fn(async () => []),
    listThreadsDiscord: vi.fn(async () => ({})),
    moveChannelDiscord: vi.fn(async () => ({ ok: true })),
    pinMessageDiscord: vi.fn(async () => ({})),
    reactMessageDiscord: vi.fn(async () => ({})),
    readMessagesDiscord: vi.fn(async () => []),
    removeChannelPermissionDiscord: vi.fn(async () => ({ ok: true })),
    removeOwnReactionsDiscord: vi.fn(async () => ({ removed: ["👍"] })),
    removeReactionDiscord: vi.fn(async () => ({})),
    removeRoleDiscord: vi.fn(async () => ({ ok: true })),
    searchMessagesDiscord: vi.fn(async (): Promise<DiscordSearchResult> => ({ messages: [] })),
    sendDiscordComponentMessage: vi.fn(componentMessageDefault),
    sendMessageDiscord: vi.fn(async () => ({})),
    sendStickerDiscord: vi.fn(async () => ({})),
    sendVoiceMessageDiscord: vi.fn(async () => ({})),
    setChannelPermissionDiscord: vi.fn(async () => ({ ok: true })),
    timeoutMemberDiscord: vi.fn(async () => ({})),
    unpinMessageDiscord: vi.fn(async () => ({})),
  };
  return {
    discordSendMocks: sendMocks,
    defaultFetchChannelInfoDiscord: channelInfoDefault,
    defaultFetchMemberInfoDiscord: memberInfoDefault,
    defaultSendDiscordComponentMessage: componentMessageDefault,
  };
});

vi.mock("../send.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../send.js")>();
  return { ...actual, ...discordSendMocks };
});

vi.mock("../send.components.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../send.components.js")>();
  return { ...actual, sendDiscordComponentMessage: discordSendMocks.sendDiscordComponentMessage };
});

vi.mock("../send.shared.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../send.shared.js")>();
  return { ...actual, resolveDiscordTargetChannelId: vi.fn(actual.resolveDiscordTargetChannelId) };
});

const {
  addRoleDiscord,
  canManageGuildRoleDiscord,
  canManageGuildMemberRoleDiscord,
  canViewListedThread,
  createDiscordPrivateThreadVisibility,
  createChannelDiscord,
  createScheduledEventDiscord,
  createThreadDiscord,
  deleteChannelDiscord,
  editChannelDiscord,
  fetchChannelInfoDiscord,
  fetchChannelPermissionsDiscord,
  fetchGuildInfoDiscord,
  fetchMemberInfoDiscord,
  fetchReactionsDiscord,
  fetchMessageDiscord,
  fetchRoleInfoDiscord,
  fetchVoiceStatusDiscord,
  hasAnyChannelPermissionDiscord,
  hasAnyGuildPermissionDiscord,
  listGuildChannelsDiscord,
  listGuildEmojisDiscord,
  listPinsDiscord,
  listScheduledEventsDiscord,
  listThreadsDiscord,
  moveChannelDiscord,
  reactMessageDiscord,
  readMessagesDiscord,
  removeChannelPermissionDiscord,
  removeOwnReactionsDiscord,
  removeReactionDiscord,
  searchMessagesDiscord,
  sendDiscordComponentMessage,
  sendMessageDiscord,
  sendVoiceMessageDiscord,
  setChannelPermissionDiscord,
  timeoutMemberDiscord,
} = discordSendMocks;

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
const enableAllActions = () => true;
const DISCORD_TEST_CFG = discordCfg({ token: "token", groupPolicy: "open" });

function discordGuildChannelsCfg(
  channels: Record<string, { enabled: boolean }>,
  guildId = "111",
): OpenClawConfig {
  return discordCfg({
    token: "token",
    groupPolicy: "allowlist",
    guilds: { [guildId]: { channels } },
  });
}

type MockCallSource = { mock: { calls: Array<Array<unknown>> } };
function expectProviderCall(
  source: MockCallSource,
  args: unknown[],
  options: Record<string, unknown> = { cfg: DISCORD_TEST_CFG },
) {
  expect(source).toHaveBeenCalledWith(...args, options);
}

function mockCall(source: MockCallSource, label: string, callIndex = 0): Array<unknown> {
  const call = source.mock.calls[callIndex];
  if (!call) {
    throw new Error(`expected ${label} call ${callIndex}`);
  }
  return call;
}

function mockObjectArg(
  source: MockCallSource,
  label: string,
  callIndex: number,
  argIndex: number,
): Record<string, unknown> {
  const value = mockCall(source, label, callIndex)[argIndex];
  if (!value || typeof value !== "object") {
    throw new Error(`expected ${label} call ${callIndex} argument ${argIndex} to be an object`);
  }
  return value as Record<string, unknown>;
}

function handleMessagingAction(
  action: string,
  params: Record<string, unknown>,
  actions: DiscordActionConfig = {},
  cfg: OpenClawConfig = DISCORD_TEST_CFG,
  options?: Parameters<typeof handleDiscordAction>[2],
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
  return handleDiscordAction({ ...params, action }, config, options);
}

function handleGuildAction(
  action: string,
  params: Record<string, unknown>,
  isActionEnabled: (key: keyof DiscordActionConfig) => boolean = enableAllActions,
  cfg: OpenClawConfig = DISCORD_TEST_CFG,
  options?: Parameters<typeof handleDiscordGuildAction>[4],
) {
  return handleDiscordGuildAction(action, params, isActionEnabled, cfg, options);
}

async function expectBlockedRead(
  provider: MockCallSource,
  ...args: Parameters<typeof handleMessagingAction>
) {
  await expect(handleMessagingAction(...args)).rejects.toThrow(
    "Discord read target channel is not allowed.",
  );
  expect(provider).not.toHaveBeenCalled();
}
const channelInfoEnabled = (key: keyof DiscordActionConfig) => key === "channelInfo";
const rolesEnabled = (key: keyof DiscordActionConfig) => key === "roles";

beforeEach(() => {
  vi.clearAllMocks();
  fetchChannelInfoDiscord.mockImplementation(defaultFetchChannelInfoDiscord);
  clearPresences();
  vi.mocked(resolveDiscordTargetChannelId).mockReset();
  sendDiscordComponentMessage.mockImplementation(defaultSendDiscordComponentMessage);
  fetchMemberInfoDiscord.mockImplementation(defaultFetchMemberInfoDiscord);
});

describe("handleDiscordAction messaging", () => {
  it.each([
    {
      name: "archived page with a cursor",
      params: {
        guildId: "G1",
        channelId: "C1",
        includeArchived: true,
        before: "2026-05-26T17:00:00.000Z",
        limit: 1,
      },
      page: {
        threads: [
          {
            id: "331",
            name: "Old project",
            type: ChannelType.PublicThread,
            parent_id: "C1",
            guild_id: "G1",
            thread_metadata: { archive_timestamp: "2026-05-25T17:00:00.000Z" },
          },
        ],
        members: [],
        has_more: true,
      },
      cfg: DISCORD_TEST_CFG,
      expected: {
        complete: false,
        hasMore: true,
        source: "discord.threadList.archived",
        nextBefore: "2026-05-25T17:00:00.000Z",
      },
    },
    {
      name: "archived page without archive timestamps",
      params: { guildId: "G1", channelId: "C1", includeArchived: true, limit: 1 },
      page: {
        threads: [
          {
            id: "332",
            name: "Legacy project",
            type: ChannelType.PublicThread,
            parent_id: "C1",
          },
        ],
        members: [],
        has_more: true,
      },
      cfg: DISCORD_TEST_CFG,
      expected: { complete: false, hasMore: true, source: "discord.threadList.archived" },
    },
    {
      name: "complete active page",
      params: { guildId: "111" },
      page: {
        threads: [
          {
            id: "333",
            name: "Current project",
            type: ChannelType.PublicThread,
            parent_id: "222",
            guild_id: "111",
          },
        ],
        members: [{ id: "333" }],
      },
      cfg: discordGuildChannelsCfg({ "*": { enabled: true } }),
      expected: { complete: true, hasMore: false, source: "discord.threadList.active" },
    },
  ])("reports thread pagination for $name", async ({ params, page, cfg, expected }) => {
    listThreadsDiscord.mockResolvedValueOnce(page);
    const result = await handleMessagingAction("threadList", params, {}, cfg);
    expect(mockCall(listThreadsDiscord, "listThreadsDiscord")).toEqual([
      {
        channelId: undefined,
        includeArchived: undefined,
        before: undefined,
        limit: undefined,
        ...params,
      },
      { cfg },
    ]);
    expect(result.details).toEqual({
      ok: true,
      threads: page,
      returnedCount: 1,
      query: { includeArchived: false, ...params },
      ...expected,
    });
    if (!expected.nextBefore) {
      expect(result.details).not.toHaveProperty("nextBefore");
    }
  });

  it.each([
    { invalid: { parent_id: undefined }, more: false },
    { invalid: { parent_id: undefined }, more: true },
    { invalid: { id: undefined }, more: false },
    { invalid: { type: ChannelType.GuildText }, more: false },
    { invalid: { id: "not-an-id" }, more: true },
    { invalid: { id: "18446744073709551616" }, more: false },
  ])("rejects an unresolved public archive row for %o (case %#)", async ({ invalid, more }) => {
    fetchChannelInfoDiscord.mockResolvedValueOnce(guildChannel("222"));
    const row = { parent_id: "222", type: ChannelType.PublicThread };
    listThreadsDiscord.mockResolvedValueOnce({
      threads: [
        { ...row, id: "331" },
        {
          ...row,
          id: "332",
          thread_metadata: { archive_timestamp: "2026-05-25T17:00:00.000Z" },
          ...invalid,
        },
      ],
      members: [],
      has_more: more,
    });
    await expect(
      handleMessagingAction(
        "threadList",
        { guildId: "111", channelId: "222", includeArchived: true },
        {},
        discordGuildChannelsCfg({ "222": { enabled: true } }),
      ),
    ).rejects.toThrow("incomplete thread page");
    expect(canViewListedThread).not.toHaveBeenCalled();
  });

  it("preserves a public archive cursor after filtering hidden threads and memberships", async () => {
    const cfg = discordGuildChannelsCfg({ "222": { enabled: true }, "335": { enabled: false } });
    fetchChannelInfoDiscord.mockResolvedValueOnce(guildChannel("222"));
    const start = { parent_id: "222", guild_id: "111", type: ChannelType.PublicThread };
    const cursor = "2026-05-25T17:00:00.000Z";
    const threads = [
      { ...start, id: "331" },
      { ...start, id: "332", parent_id: "other" },
      { ...start, id: "333", guild_id: "other" },
      { ...start, id: "334", type: ChannelType.PrivateThread },
      { ...start, id: "3350", type: ChannelType.PrivateThread, parent_id: undefined },
      { ...start, id: "unresolved", parent_id: "other" },
      { ...start, id: "foreign", guild_id: "other" },
      { ...start, id: "335", thread_metadata: { archive_timestamp: cursor } },
    ];
    listThreadsDiscord.mockResolvedValueOnce({
      threads,
      members: threads.map(({ id }) => ({ id })),
      has_more: true,
    });
    const result = await handleMessagingAction(
      "threadList",
      { guildId: "111", channelId: "222", includeArchived: true },
      {},
      cfg,
    );
    expect(result.details).toMatchObject({
      threads: { threads: [threads[0]], members: [{ id: "331" }] },
      nextBefore: cursor,
      complete: false,
      returnedCount: 1,
    });
    expect(fetchChannelInfoDiscord).toHaveBeenCalledTimes(1);
    expect(canViewListedThread).not.toHaveBeenCalled();
  });

  it.each([
    ["delegated", "default", false, false],
    ["delegated", "default", true, true],
    ["delegated", "other", true, false],
    ["direct-operator", "default", false, true],
  ] as const)(
    "pages active threads after checking private visibility for %s on %s (%s)",
    async (conversationReadOrigin, requesterAccountId, member, visible) => {
      const cfg = discordGuildChannelsCfg({ "*": { enabled: true } });
      const threads = [
        { id: "55", type: ChannelType.PrivateThread },
        { id: "44", type: ChannelType.PublicThread },
        { id: "33", type: ChannelType.AnnouncementThread },
      ].map(({ id, type }) => ({ id, type, guild_id: "111", parent_id: "222" }));
      const value = { threads, members: threads.map(({ id }) => ({ id })) };
      canViewListedThread.mockResolvedValue(member);
      const page = (before?: string) => {
        listThreadsDiscord.mockResolvedValueOnce(value);
        return handleMessagingAction("threadList", { guildId: "111", limit: 1, before }, {}, cfg, {
          conversationReadOrigin,
          readContext: {
            currentChannelProvider: "discord",
            currentChannelId: "222",
            requesterAccountId,
            requesterSenderId: "sender-1",
          },
        });
      };
      const first = visible ? "55" : "44";
      expect((await page()).details).toMatchObject({
        threads: { threads: [{ id: first }], members: [{ id: first }] },
        hasMore: true,
        nextBefore: first,
        returnedCount: 1,
      });
      if (conversationReadOrigin === "delegated" && requesterAccountId === "default") {
        expect(createDiscordPrivateThreadVisibility).toHaveBeenCalledExactlyOnceWith(
          "111",
          "sender-1",
          { cfg },
        );
        expect(canViewListedThread).toHaveBeenCalledExactlyOnceWith("55", "222");
      } else {
        expect(canViewListedThread).not.toHaveBeenCalled();
      }
      expect((await page(first)).details).toMatchObject({
        threads: { threads: [{ id: visible ? "44" : "33" }] },
        hasMore: visible,
      });
    },
  );

  it.each([
    ["direct-operator", undefined, undefined, 102],
    ["direct-operator", undefined, 101, 101],
    ["direct-operator", "500", undefined, 100],
    ["delegated", undefined, undefined, 100],
    ["delegated", undefined, 101, 100],
  ] as const)(
    "keeps active listings scoped for %s before %s with limit %s",
    async (conversationReadOrigin, before, limit, count) => {
      const threads = Array.from({ length: 102 }, (_, index) => ({
        id: String(499 - index),
        guild_id: "111",
        parent_id: "222",
        type: ChannelType.PublicThread,
      }));
      listThreadsDiscord.mockResolvedValueOnce({
        threads,
        members: [...threads.map(({ id }) => ({ id })), { id: "999" }],
      });
      const cfg = discordGuildChannelsCfg({ "*": { enabled: true } });
      const result = await handleMessagingAction(
        "threadList",
        { guildId: "111", limit, before },
        {},
        cfg,
        { conversationReadOrigin },
      );
      const visible = threads.slice(0, count);
      expect(result.details).toMatchObject({
        threads: { threads: visible, members: visible.map(({ id }) => ({ id })) },
        returnedCount: count,
        complete: count === threads.length,
        hasMore: count < threads.length,
        ...(count < threads.length ? { nextBefore: visible.at(-1)?.id } : {}),
      });
      if (count === threads.length) {
        expect(result.details).not.toHaveProperty("nextBefore");
      }
      expect(canViewListedThread).not.toHaveBeenCalled();
    },
  );

  it.each([
    { parent_id: undefined },
    { guild_id: undefined },
    { type: ChannelType.GuildText },
    { id: undefined },
    { id: "not-a-cursor" },
    { id: "123456789012345678901" },
    { id: "18446744073709551616" },
  ])("rejects an incomplete active guild inventory for %o", async (invalid) => {
    const row = { id: "444", guild_id: "111", parent_id: "222", type: ChannelType.PublicThread };
    listThreadsDiscord.mockResolvedValueOnce({
      threads: [
        { ...row, ...invalid },
        { ...row, id: "333" },
      ],
      members: [],
    });
    const cfg = discordGuildChannelsCfg({ "*": { enabled: true } });
    await expect(
      handleMessagingAction("threadList", { guildId: "111", limit: 1 }, {}, cfg),
    ).rejects.toThrow("Discord returned an incomplete thread page. Retry this listing.");
  });

  it("validates the active inventory past the page without more membership reads", async () => {
    const row = { guild_id: "111", parent_id: "222", type: ChannelType.PublicThread };
    listThreadsDiscord.mockResolvedValueOnce({
      threads: [
        { ...row, id: "444" },
        { ...row, id: "333" },
        { ...row, id: "222", type: ChannelType.PrivateThread },
        { ...row, id: "111", parent_id: undefined },
      ],
      members: [],
    });
    const cfg = discordGuildChannelsCfg({ "*": { enabled: true } });
    await expect(
      handleMessagingAction("threadList", { guildId: "111", limit: 1 }, {}, cfg, {
        conversationReadOrigin: "delegated",
        readContext: {
          currentChannelProvider: "discord",
          currentChannelId: "222",
          requesterAccountId: "default",
          requesterSenderId: "sender-1",
        },
      }),
    ).rejects.toThrow("incomplete thread page");
    expect(canViewListedThread).not.toHaveBeenCalled();
    expect(fetchChannelInfoDiscord).not.toHaveBeenCalled();
  });

  it("rejects an overflowing active cursor before fetching the guild", async () => {
    await expect(
      handleMessagingAction("threadList", { guildId: "111", before: "18446744073709551616" }),
    ).rejects.toThrow("active list cursor");
    expect(listThreadsDiscord).not.toHaveBeenCalled();
  });

  it("preserves adjacent active cursors at the unsigned 64-bit limit", async () => {
    const ids = ["18446744073709551615", "18446744073709551614"];
    const threads = ids.map((id) => ({
      id,
      guild_id: "111",
      parent_id: "222",
      type: ChannelType.PublicThread,
    }));
    const cfg = discordGuildChannelsCfg({ "*": { enabled: true } });
    for (const [index, before] of [undefined, ids[0]].entries()) {
      listThreadsDiscord.mockResolvedValueOnce({ threads, members: [] });
      const page = await handleMessagingAction(
        "threadList",
        { guildId: "111", before, limit: 1 },
        {},
        cfg,
      );
      expect(page.details).toMatchObject({
        threads: { threads: [threads[index]] },
        hasMore: index === 0,
        ...(index === 0 ? { nextBefore: ids[0] } : {}),
      });
    }
  });

  it("refuses incomplete parent proof and malformed listings", async () => {
    await expect(
      handleMessagingAction("threadList", {
        guildId: "other",
        channelId: "C1",
        includeArchived: true,
      }),
    ).rejects.toThrow(/parent metadata/);
    await expect(
      handleMessagingAction("threadList", { guildId: "G1", before: "yesterday" }),
    ).rejects.toThrow(/cursor/);
    expect(listThreadsDiscord).not.toHaveBeenCalled();
    listThreadsDiscord.mockResolvedValueOnce({ threads: [] });
    await expect(
      handleMessagingAction("threadList", { guildId: "G1", channelId: "C1" }),
    ).rejects.toThrow(/incomplete thread page/);
  });

  it("does not resolve a DM or track when reactions are disabled", async () => {
    const bind = vi.fn();
    await expect(
      withDiscordReactionTracking(bind, () =>
        handleMessagingAction(
          "react",
          { to: "user:U1", messageId: "M1", emoji: "✅", trackToolCalls: true },
          { reactions: false },
          discordCfg({ groupPolicy: "open" }),
        ),
      ),
    ).rejects.toThrow(/reactions are disabled/);
    expect(resolveDiscordTargetChannelId).not.toHaveBeenCalled();
    expect(bind).not.toHaveBeenCalled();
  });

  it("does not track a failed reaction add", async () => {
    const bind = vi.fn();
    vi.mocked(reactMessageDiscord).mockRejectedValueOnce(new Error("provider failed"));
    await expect(
      withDiscordReactionTracking(bind, () =>
        handleMessagingAction(
          "react",
          { channelId: "C1", messageId: "M1", emoji: "✅", trackToolCalls: true },
          {},
          discordCfg({ groupPolicy: "open" }),
        ),
      ),
    ).rejects.toThrow("provider failed");
    expect(bind).not.toHaveBeenCalled();
  });

  it("resolves Discord DM targets for reaction adds", async () => {
    const cfg: OpenClawConfig = discordCfg({
      groupPolicy: "open",
      defaultAccount: "work",
      accounts: { work: { token: "token" } },
    });
    const resolveReactionTarget = vi.fn(async () => ({ channelId: "DM1" }));
    vi.mocked(resolveDiscordTargetChannelId).mockImplementation(resolveReactionTarget);

    const bind = vi.fn();
    await withDiscordReactionTracking(bind, () =>
      handleMessagingAction(
        "react",
        { to: "user:U1", messageId: "M1", emoji: "✅", trackToolCalls: true },
        {},
        cfg,
      ),
    );
    expect(bind).toHaveBeenCalledWith({
      accountId: "work",
      channelId: "DM1",
      messageId: "M1",
      emoji: "✅",
    });

    expectProviderCall(resolveReactionTarget, ["user:U1"], { cfg, accountId: "work" });
    expectProviderCall(reactMessageDiscord, ["DM1", "M1", "✅"], { cfg, accountId: "work" });
  });

  it.each([
    { name: "DM", type: ChannelType.DM },
    { name: "GroupDM", type: ChannelType.GroupDM },
  ])("blocks delegated reads of arbitrary Discord $name targets", async ({ type }) => {
    fetchChannelInfoDiscord.mockResolvedValueOnce({ id: "DM1", type });

    await expect(
      handleMessagingAction("reactions", { to: "channel:DM1", messageId: "M1" }),
    ).rejects.toThrow("Discord read target channel is not allowed.");

    expect(fetchReactionsDiscord).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "reaction add",
      action: "react",
      params: { emoji: "✅" },
      providerCall: discordSendMocks.reactMessageDiscord,
    },
    {
      name: "message edit",
      action: "editMessage",
      params: { content: "updated" },
      providerCall: discordSendMocks.editMessageDiscord,
    },
    {
      name: "message deletion",
      action: "deleteMessage",
      params: {},
      providerCall: discordSendMocks.deleteMessageDiscord,
    },
    {
      name: "pin",
      action: "pinMessage",
      params: {},
      providerCall: discordSendMocks.pinMessageDiscord,
    },
  ])("rejects blocked Discord $name before mutation", async ({ action, params, providerCall }) => {
    fetchChannelInfoDiscord.mockResolvedValueOnce(guildChannel("444", { name: "blocked" }));
    const cfg = discordGuildChannelsCfg({ "222": { enabled: true } });

    await expect(
      handleMessagingAction(action, { channelId: "444", messageId: "M1", ...params }, {}, cfg),
    ).rejects.toThrow("Discord read target channel is not allowed.");

    expect(providerCall).not.toHaveBeenCalled();
  });

  it.each([
    { name: "exact current account/channel", requester: "DEFAULT", disabled: false, allowed: true },
    { name: "another account", requester: "other", disabled: false, allowed: false },
    {
      name: "explicitly disabled current channel",
      requester: "default",
      disabled: true,
      allowed: false,
    },
  ])("enforces delegated visibility for $name", async ({ requester, disabled, allowed }) => {
    fetchChannelInfoDiscord.mockResolvedValueOnce(guildChannel("444", { name: "current-target" }));
    const cfg = discordGuildChannelsCfg(
      disabled ? { "444": { enabled: false } } : { "222": { enabled: true } },
    );
    const options = {
      readContext: {
        requesterAccountId: requester,
        currentChannelProvider: "Discord",
        currentChannelId: "channel:444",
      },
    };
    if (!allowed) {
      await expectBlockedRead(
        fetchReactionsDiscord,
        "reactions",
        { channelId: "444", messageId: "M1" },
        {},
        cfg,
        options,
      );
      return;
    }
    await handleMessagingAction(
      "reactions",
      { channelId: "444", messageId: "M1" },
      {},
      cfg,
      options,
    );
    expectProviderCall(fetchReactionsDiscord, ["444", "M1"], {
      cfg,
      accountId: "default",
      limit: undefined,
    });
  });

  it.each([
    {
      name: "disabled group scope",
      cfg: discordCfg({ token: "token", groupPolicy: "disabled" }),
      channel: guildChannel("444", { name: "blocked" }),
    },
    {
      name: "explicitly disabled channel",
      cfg: discordGuildChannelsCfg({ "444": { enabled: false } }),
      channel: guildChannel("444", { name: "blocked" }),
    },
    {
      name: "disabled direct-message scope",
      cfg: discordCfg({
        defaultAccount: "qa",
        accounts: {
          qa: {
            token: "token",
            groupPolicy: "open",
            dm: { enabled: false },
            dmPolicy: "disabled",
            guilds: { "111": { channels: { "*": { enabled: true } } } },
          },
        },
      }),
      channel: { id: "444", type: ChannelType.DM },
    },
    {
      name: "disabled group direct-message scope",
      cfg: discordCfg({
        token: "token",
        groupPolicy: "open",
        dm: { enabled: true, groupEnabled: false },
        dmPolicy: "pairing",
      }),
      channel: { id: "444", name: "qa-group", type: ChannelType.GroupDM },
    },
    {
      name: "group direct-message target outside its allowlist",
      cfg: discordCfg({
        token: "token",
        groupPolicy: "open",
        dmPolicy: "pairing",
        dm: { enabled: true, groupEnabled: true, groupChannels: ["allowed-group"] },
      }),
      channel: { id: "444", name: "blocked-group", type: ChannelType.GroupDM },
    },
  ])("keeps $name blocked for direct operators", async ({ cfg, channel }) => {
    fetchChannelInfoDiscord.mockResolvedValueOnce(channel);
    const accountId = cfg.channels?.discord?.defaultAccount;

    await expectBlockedRead(
      fetchReactionsDiscord,
      "reactions",
      { channelId: "444", messageId: "M1", accountId },
      {},
      cfg,
      { conversationReadOrigin: "direct-operator" },
    );
  });

  it.each([
    {
      name: "unconfigured guild channel",
      channel: guildChannel("444", { name: "operator-target" }),
      cfg: discordGuildChannelsCfg({ "222": { enabled: true } }),
    },
    {
      name: "enabled allowlisted group DM",
      channel: { id: "444", name: "allowed-group", type: ChannelType.GroupDM },
      cfg: discordCfg({
        token: "token",
        groupPolicy: "disabled",
        dmPolicy: "disabled",
        dm: { enabled: false, groupEnabled: true, groupChannels: ["allowed-group"] },
      }),
    },
  ])("allows direct-operator reads of $name", async ({ channel, cfg }) => {
    fetchChannelInfoDiscord.mockResolvedValueOnce(channel);
    await handleMessagingAction("reactions", { channelId: "444", messageId: "M1" }, {}, cfg, {
      conversationReadOrigin: "direct-operator",
    });
    expectProviderCall(fetchReactionsDiscord, ["444", "M1"], {
      cfg,
      accountId: "default",
      limit: undefined,
    });
  });

  it.each([
    {
      name: "empty emoji",
      params: { emoji: "" },
      call: removeOwnReactionsDiscord,
      args: ["C1", "M1"],
      accountId: "default",
    },
    {
      name: "explicit remove flag",
      params: { emoji: "✅", remove: true, accountId: "ops" },
      call: removeReactionDiscord,
      args: ["C1", "M1", "✅"],
      accountId: "ops",
    },
  ])("removes reactions for $name", async ({ params, call, args, accountId }) => {
    await handleMessagingAction("react", { channelId: "C1", messageId: "M1", ...params });
    expectProviderCall(call, [...args], { cfg: DISCORD_TEST_CFG, accountId });
  });

  it("respects reaction gating", async () => {
    await expect(
      handleMessagingAction(
        "react",
        { channelId: "C1", messageId: "M1", emoji: "✅" },
        { reactions: false },
      ),
    ).rejects.toThrow(/Discord reactions are disabled/);
  });

  it("returns the exact normalized message through the Discord read action", async () => {
    fetchMessageDiscord.mockResolvedValueOnce({
      id: "1542546825066577940",
      content: "exact",
      timestamp: "2026-01-15T10:00:00.000Z",
    });

    const result = await handleDiscordMessageAction({
      action: "read",
      params: { channelId: "C1", messageId: "1542546825066577940" },
      cfg: DISCORD_TEST_CFG,
    });

    expect(fetchMessageDiscord).toHaveBeenCalledWith(
      "C1",
      "1542546825066577940",
      expect.objectContaining({}),
    );
    expect(readMessagesDiscord).not.toHaveBeenCalled();
    expect(result.details).toEqual({
      ok: true,
      channelId: "C1",
      messages: [
        {
          id: "1542546825066577940",
          content: "exact",
          timestamp: "2026-01-15T10:00:00.000Z",
          timestampMs: Date.parse("2026-01-15T10:00:00.000Z"),
          timestampUtc: "2026-01-15T10:00:00.000Z",
        },
      ],
    });
  });

  it.each([
    { name: "delegated", options: undefined },
    { name: "direct operator", options: { conversationReadOrigin: "direct-operator" as const } },
  ])("rejects $name reads beneath an explicitly disabled category", async ({ options }) => {
    fetchChannelInfoDiscord.mockImplementation(async (channelId: string) => {
      if (channelId === "333") {
        return guildChannel(channelId, { name: "enabled-child", parent_id: "222" });
      }
      return guildChannel("222", { name: "private", type: ChannelType.GuildCategory });
    });
    const cfg = discordGuildChannelsCfg({ private: { enabled: false }, "333": { enabled: true } });
    const cases = [
      {
        action: "permissions",
        params: { channelId: "333" },
        runtime: fetchChannelPermissionsDiscord,
      },
      { action: "readMessages", params: { channelId: "333" }, runtime: readMessagesDiscord },
      { action: "listPins", params: { channelId: "333" }, runtime: listPinsDiscord },
      {
        action: "reactions",
        params: { channelId: "333", messageId: "message-1" },
        runtime: fetchReactionsDiscord,
      },
    ];

    for (const testCase of cases) {
      await expect(
        handleMessagingAction(testCase.action, testCase.params, {}, cfg, options),
      ).rejects.toThrow("Discord read target channel is not allowed.");
      expect(testCase.runtime).not.toHaveBeenCalled();
    }
  });

  it("rejects thread reads when the thread's category ancestor is disabled", async () => {
    fetchChannelInfoDiscord.mockImplementation(async (channelId: string) => {
      if (channelId === "444") {
        return guildChannel(channelId, {
          name: "project-thread",
          parent_id: "333",
          type: ChannelType.GuildPublicThread,
        });
      }
      if (channelId === "333") {
        return guildChannel(channelId, { name: "enabled-child", parent_id: "222" });
      }
      return guildChannel("222", { name: "private", type: ChannelType.GuildCategory });
    });
    const cfg = discordGuildChannelsCfg({
      private: { enabled: false },
      "333": { enabled: true },
      "444": { enabled: true },
    });

    await expect(
      handleMessagingAction("readMessages", { channelId: "444" }, {}, cfg),
    ).rejects.toThrow("Discord read target channel is not allowed.");
    expect(fetchChannelInfoDiscord.mock.calls.map((call) => call[0])).toEqual([
      "444",
      "333",
      "222",
    ]);
    expect(readMessagesDiscord).not.toHaveBeenCalled();
  });

  it("fails closed when disabled-channel policy exists and ancestry metadata is incomplete", async () => {
    fetchChannelInfoDiscord.mockImplementation(async (channelId: string) => {
      if (channelId === "333") {
        return guildChannel(channelId, { name: "enabled-child", parent_id: "222" });
      }
      throw new Error("metadata unavailable");
    });
    const cfg = discordGuildChannelsCfg({ private: { enabled: false }, "333": { enabled: true } });

    await expect(
      handleMessagingAction("readMessages", { channelId: "333" }, {}, cfg),
    ).rejects.toThrow("Discord read target channel is not allowed.");
    expect(readMessagesDiscord).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "caller-supplied guild",
      action: "fetchMessage",
      params: { guildId: "G1", channelId: "C1", messageId: "M1" },
      runtime: fetchMessageDiscord,
      cfg: DISCORD_TEST_CFG,
      options: undefined,
    },
    {
      name: "unknown direct-operator target with disabled group DMs",
      action: "reactions",
      params: { channelId: "444", messageId: "M1" },
      runtime: fetchReactionsDiscord,
      cfg: discordCfg({
        token: "token",
        groupPolicy: "open",
        dmPolicy: "pairing",
        dm: { enabled: true, groupEnabled: false },
      }),
      options: { conversationReadOrigin: "direct-operator" as const },
    },
    {
      name: "implicit guild with disabled ancestry",
      action: "readMessages",
      params: { channelId: "333" },
      runtime: readMessagesDiscord,
      cfg: discordGuildChannelsCfg({ "222": { enabled: false }, "333": { enabled: true } }),
      options: undefined,
    },
    {
      name: "explicit guild with disabled ancestry",
      action: "fetchMessage",
      params: { guildId: "111", channelId: "333", messageId: "message-1" },
      runtime: fetchMessageDiscord,
      cfg: discordGuildChannelsCfg({ "222": { enabled: false }, "333": { enabled: true } }),
      options: undefined,
    },
  ])(
    "fails closed for $name when channel metadata is unavailable",
    async ({ action, params, runtime, cfg, options }) => {
      fetchChannelInfoDiscord.mockRejectedValueOnce(new Error("metadata unavailable"));
      await expectBlockedRead(runtime, action, params, {}, cfg, options);
    },
  );

  it.each([
    {
      action: "readMessages",
      params: { channelId: "222" },
      timestamp: "2026-01-15T10:00:00.000Z",
      expected: {
        channelId: "222",
        messages: [{ timestampMs: 1768471200000, timestampUtc: "2026-01-15T10:00:00.000Z" }],
      },
    },
    {
      action: "fetchMessage",
      params: { messageLink: "https://discord.com/channels/111/222/333" },
      timestamp: "2026-01-15T11:00:00.000Z",
      expected: {
        message: { timestampMs: 1768474800000, timestampUtc: "2026-01-15T11:00:00.000Z" },
      },
    },
  ])(
    "authorizes $action through a guild slug and normalizes timestamps",
    async ({ action, params, timestamp, expected }) => {
      fetchChannelInfoDiscord.mockResolvedValueOnce(guildChannel("222"));
      fetchGuildInfoDiscord.mockResolvedValueOnce({ id: "111", name: "Friends of OpenClaw" });
      const cfg = discordGuildChannelsCfg({ "222": { enabled: true } }, "friends-of-openclaw");
      if (action === "readMessages") {
        readMessagesDiscord.mockResolvedValueOnce([{ id: "1", timestamp }] as never);
      } else {
        fetchMessageDiscord.mockResolvedValueOnce({ id: "333", timestamp });
      }
      const result = await handleMessagingAction(action, params, {}, cfg);
      expectProviderCall(fetchGuildInfoDiscord, ["111"], { cfg });
      if (action === "readMessages") {
        expectProviderCall(
          readMessagesDiscord,
          ["222", { limit: undefined, before: undefined, after: undefined, around: undefined }],
          { cfg },
        );
      } else {
        expectProviderCall(fetchMessageDiscord, ["222", "333"], { cfg });
      }
      expect(result.details).toMatchObject(expected);
    },
  );

  it("fails closed for Discord message reads when provider config is missing", async () => {
    const cfg = {} as OpenClawConfig;

    await expect(
      handleMessagingAction("readMessages", { channelId: "C1" }, {}, cfg),
    ).rejects.toThrow("Discord read target channel is not allowed.");
    expect(readMessagesDiscord).not.toHaveBeenCalled();

    await expectBlockedRead(
      fetchMessageDiscord,
      "fetchMessage",
      { messageLink: "https://discord.com/channels/111/222/333" },
      {},
      cfg,
    );
  });

  it("allows Discord message links in threads under allowlisted parent channels", async () => {
    fetchChannelInfoDiscord.mockImplementation(async (channelId: string) => {
      if (channelId === "333") {
        return guildChannel("333", {
          name: "incident-thread",
          parent_id: "222",
          type: ChannelType.PublicThread,
        });
      }
      if (channelId === "222") {
        return guildChannel("222", { name: "team-updates" });
      }
      return guildChannel(channelId);
    });
    const cfg = discordGuildChannelsCfg({ "222": { enabled: true } });

    await handleMessagingAction(
      "fetchMessage",
      { messageLink: "https://discord.com/channels/111/333/444" },
      {},
      cfg,
    );

    expectProviderCall(fetchMessageDiscord, ["333", "444"], { cfg });
  });

  it.each([
    {
      name: "DM paired with caller-supplied guild",
      action: "fetchMessage",
      params: { guildId: "G1", channelId: "DM1", messageId: "M1" },
      channel: { id: "DM1", type: ChannelType.DM },
      cfg: DISCORD_TEST_CFG,
      runtime: fetchMessageDiscord,
    },
    {
      name: "message link to a different guild",
      action: "fetchMessage",
      params: { messageLink: "https://discord.com/channels/111/333/444" },
      channel: guildChannel("333", { guild_id: "222", name: "allowed-channel" }),
      cfg: discordGuildChannelsCfg({ "allowed-channel": { enabled: true } }),
      runtime: fetchMessageDiscord,
    },
    {
      name: "matching channel name in a non-allowlisted guild",
      action: "readMessages",
      params: { channelId: "333" },
      channel: guildChannel("333", { guild_id: "222", name: "allowed-channel" }),
      cfg: discordGuildChannelsCfg({ "allowed-channel": { enabled: true } }),
      runtime: readMessagesDiscord,
    },
  ])("rejects Discord reads for $name", async ({ action, params, channel, cfg, runtime }) => {
    fetchChannelInfoDiscord.mockResolvedValueOnce(channel);
    await expectBlockedRead(runtime, action, params, {}, cfg);
  });

  it("adds normalized timestamps to listPins payloads", async () => {
    listPinsDiscord.mockResolvedValueOnce([{ id: "1", timestamp: "2026-01-15T12:00:00.000Z" }]);

    const result = await handleMessagingAction("listPins", { channelId: "C1" });
    const payload = result.details as {
      pins: Array<{ timestampMs?: number; timestampUtc?: string }>;
    };

    const expectedMs = Date.parse("2026-01-15T12:00:00.000Z");
    const pin = expectDefined(payload.pins[0], "Discord pin result");
    expect(pin.timestampMs).toBe(expectedMs);
    expect(pin.timestampUtc).toBe(new Date(expectedMs).toISOString());
  });

  it.each([
    {
      name: "delegated allowlist",
      cfg: discordGuildChannelsCfg({ "222": { enabled: true } }),
      content: "canary",
      options: undefined,
    },
    {
      name: "direct operator with disabled channels",
      cfg: discordGuildChannelsCfg({ blocked: { enabled: false } }),
      content: "hello",
      options: { conversationReadOrigin: "direct-operator" as const },
    },
  ])("requires explicit search targets for $name", async ({ cfg, content, options }) => {
    await expect(
      handleMessagingAction("searchMessages", { guildId: "111", content }, {}, cfg, options),
    ).rejects.toThrow(
      "Discord message search requires channelId or channelIds so each read target can be authorized.",
    );
    expect(searchMessagesDiscord).not.toHaveBeenCalled();
  });

  it("allows guild-wide Discord searches when the guild has a wildcard channel allowlist", async () => {
    const cfg = discordGuildChannelsCfg({ "*": { enabled: true } });

    await handleDiscordMessageAction({
      action: "search",
      params: { guildId: "111", query: "canary" },
      cfg,
      toolContext: { currentChannelProvider: "discord", currentChannelId: "session-ch" },
    });

    expectProviderCall(
      searchMessagesDiscord,
      [
        {
          guildId: "111",
          content: "canary",
          channelIds: undefined,
          authorIds: undefined,
          limit: undefined,
        },
      ],
      { cfg },
    );
  });

  it("normalizes channel: prefixed channelId before resolving guildId in searchMessages", async () => {
    fetchChannelInfoDiscord
      .mockResolvedValueOnce(guildChannel("C1", { guild_id: "resolved-guild" }))
      .mockResolvedValueOnce(guildChannel("C1", { guild_id: "resolved-guild" }));
    searchMessagesDiscord.mockResolvedValueOnce({
      total_results: 1,
      messages: [[{ id: "1", timestamp: "2026-01-15T13:00:00.000Z" }]],
    });

    const result = await handleMessagingAction("searchMessages", {
      channelId: "channel:C1",
      query: "hello",
    });

    expect(fetchChannelInfoDiscord).toHaveBeenCalledWith("C1", expect.anything());
    expect(searchMessagesDiscord).toHaveBeenCalledWith(
      expect.objectContaining({ guildId: "resolved-guild", content: "hello", channelIds: ["C1"] }),
      expect.anything(),
    );
    expect(result.details).toMatchObject({
      results: {
        messages: [[{ timestampMs: 1768482000000, timestampUtc: "2026-01-15T13:00:00.000Z" }]],
      },
    });
  });

  it("throws descriptive error when guildId cannot be resolved in searchMessages", async () => {
    await expect(handleMessagingAction("searchMessages", { content: "hello" })).rejects.toThrow(
      "Discord search requires guildId. Provide guildId explicitly, or provide channelId so the guild can be resolved from the channel.",
    );
    expect(searchMessagesDiscord).not.toHaveBeenCalled();
  });

  it("sends workspace-relative voice files with trusted host authority instead of forged action data", async () => {
    const mediaReadFile = vi.fn(async () => Buffer.from("trusted voice"));
    const mediaAccess = {
      localRoots: ["/tmp/agent-workspace"],
      readFile: mediaReadFile,
      workspaceDir: "/tmp/agent-workspace",
    };
    const forgedMediaAccess = {
      localRoots: ["/tmp/forged-root"],
      readFile: vi.fn(async () => Buffer.from("forged voice")),
      workspaceDir: "/tmp/forged-root",
    };

    await handleMessagingAction(
      "sendMessage",
      {
        to: "channel:123",
        path: "./voice.mp3",
        asVoice: true,
        silent: true,
        mediaAccess: forgedMediaAccess,
      },
      {},
      DISCORD_TEST_CFG,
      { mediaAccess, mediaLocalRoots: mediaAccess.localRoots, mediaReadFile },
    );

    expectProviderCall(sendVoiceMessageDiscord, ["channel:123", "./voice.mp3"], {
      cfg: DISCORD_TEST_CFG,
      reply: undefined,
      silent: true,
      mediaAccess,
      mediaLocalRoots: mediaAccess.localRoots,
      mediaReadFile,
    });
    const voiceOptions = mockObjectArg(sendVoiceMessageDiscord, "sendVoiceMessageDiscord", 0, 2);
    expect(voiceOptions.mediaAccess).toBe(mediaAccess);
    expect(voiceOptions.mediaLocalRoots).toBe(mediaAccess.localRoots);
    expect(voiceOptions.mediaReadFile).toBe(mediaReadFile);
    expect(forgedMediaAccess.readFile).not.toHaveBeenCalled();
    expect(sendMessageDiscord).not.toHaveBeenCalled();
  });

  it.each([
    {
      action: "sticker" as const,
      params: { to: "channel:123", stickerId: ["sticker-1"] },
      sender: () => discordSendMocks.sendStickerDiscord,
      label: "sendStickerDiscord",
    },
    {
      action: "thread-reply" as const,
      params: { threadId: "thread-123", message: "quiet thread update" },
      sender: () => sendMessageDiscord,
      label: "sendMessageDiscord",
    },
  ])(
    "preserves delivery receipts, silent delivery, and default options for the $action message action",
    async ({ action, params, sender, label }) => {
      for (const silent of [true, false, undefined]) {
        const send = sender();
        send.mockClear();
        const delivery = {
          messageId: "discord-message-123",
          channelId: "123",
          receipt: { primaryPlatformMessageId: "discord-message-123" },
        };
        send.mockResolvedValueOnce(delivery);
        const result = await handleDiscordMessageAction({
          action,
          params: { ...params, ...(silent === undefined ? {} : { silent }) },
          cfg: DISCORD_TEST_CFG,
        });

        expect(result.details).toEqual({ ok: true, result: delivery });
        const sendOptions = mockObjectArg(send, label, 0, 2);
        if (silent === true) {
          expect(sendOptions.silent).toBe(true);
        } else {
          expect(sendOptions).not.toHaveProperty("silent");
        }
      }
    },
  );

  it.each([false, true])(
    "preserves thread-reply workspace authority (reader: %s)",
    async (withReader) => {
      const mediaReadFile = vi.fn(async () => Buffer.from("trusted report"));
      const mediaAccess = {
        localRoots: ["/tmp/agent-workspace"],
        workspaceDir: "/tmp/agent-workspace",
        ...(withReader ? { readFile: mediaReadFile } : {}),
      };
      const forgedMediaAccess = {
        localRoots: ["/tmp/forged-root"],
        readFile: vi.fn(async () => Buffer.from("forged report")),
        workspaceDir: "/tmp/forged-root",
      };

      const cfg = discordCfg({ ...DISCORD_TEST_CFG.channels?.discord, actions: { threads: true } });
      await handleDiscordMessageAction({
        action: "thread-reply",
        params: {
          threadId: "thread-123",
          message: "thread update",
          filePath: "./report.md",
          mediaAccess: forgedMediaAccess,
        },
        cfg,
        mediaAccess,
        mediaLocalRoots: mediaAccess.localRoots,
        ...(withReader ? { mediaReadFile } : {}),
      });

      const call = mockCall(sendMessageDiscord, "sendMessageDiscord");
      const sendOptions = mockObjectArg(sendMessageDiscord, "sendMessageDiscord", 0, 2);
      expect(call[0]).toBe("channel:thread-123");
      expect(call[1]).toBe("thread update");
      expect(sendOptions.cfg).toBe(cfg);
      expect(sendOptions.mediaUrl).toBe("./report.md");
      expect(sendOptions.mediaAccess).toBe(mediaAccess);
      expect(sendOptions.mediaLocalRoots).toBe(mediaAccess.localRoots);
      expect(sendOptions.mediaReadFile).toBe(withReader ? mediaReadFile : undefined);
      if (!withReader) {
        expect(sendOptions.mediaAccess).not.toHaveProperty("readFile");
      }
      expect(forgedMediaAccess.readFile).not.toHaveBeenCalled();
    },
  );

  it("sends media-only messages with trusted access and explicit delivery options", async () => {
    const mediaReadFile = vi.fn(async () => Buffer.from("image"));
    const mediaAccess = { localRoots: ["/tmp/agent-root"], readFile: mediaReadFile };
    await handleMessagingAction(
      "sendMessage",
      {
        to: "channel:123",
        components: {},
        filename: "image.png",
        suppressEmbeds: false,
        replyTo: "custom-1",
        mediaUrl: "/tmp/image.png",
      },
      {},
      DISCORD_TEST_CFG,
      { mediaAccess, mediaLocalRoots: ["/tmp/agent-root"], mediaReadFile },
    );
    expect(sendMessageDiscord).toHaveBeenCalledTimes(1);
    const call = mockCall(sendMessageDiscord, "sendMessageDiscord");
    const sendOptions = mockObjectArg(sendMessageDiscord, "sendMessageDiscord", 0, 2);
    expect(call[0]).toBe("channel:123");
    expect(call[1]).toBe("");
    expect(sendOptions.mediaAccess).toBe(mediaAccess);
    expect(sendOptions.mediaUrl).toBe("/tmp/image.png");
    expect(sendOptions.mediaLocalRoots).toEqual(["/tmp/agent-root"]);
    expect(sendOptions.mediaReadFile).toBe(mediaReadFile);
    expect(sendDiscordComponentMessage).not.toHaveBeenCalled();
    expect(sendOptions).toMatchObject({
      filename: "image.png",
      suppressEmbeds: false,
      reply: { messageId: "custom-1", scope: "all" },
    });
  });

  it("delivers stringified components through the full messaging action to REST", async () => {
    const { sendDiscordComponentMessage: realSendDiscordComponentMessage } =
      await vi.importActual<typeof import("../send.components.js")>("../send.components.js");
    const loopback = await createDiscordLoopbackRest();
    sendDiscordComponentMessage.mockImplementation((recipient, spec, options) =>
      realSendDiscordComponentMessage(recipient, spec, { ...options, rest: loopback.rest }),
    );
    try {
      await handleDiscordMessageAction({
        action: "send",
        cfg: DISCORD_TEST_CFG,
        toolContext: { currentChannelProvider: "discord", currentChannelId: "channel:123" },
        params: {
          message: "fallback text",
          components: JSON.stringify({
            blocks: [
              { type: "text", text: "Gateway proof" },
              {
                type: "actions",
                select: { type: "string", options: [{ label: "One", value: "one" }] },
              },
              { type: "actions", select: { type: "user" } },
              { type: "actions", select: { type: "role" } },
              { type: "actions", select: { type: "mentionable" } },
              { type: "actions", select: { type: "channel" } },
            ],
          }),
        },
      });

      const post = loopback.requests.find((request) => request.method === "POST");
      expect(post).toBeDefined();
      const body = JSON.parse(post?.body ?? "{}") as Record<string, unknown>;
      expect(body.flags).toBe(MessageFlags.IsComponentsV2);
      const container = (body.components as Array<{ components?: unknown[] }>)[0];
      expect(container?.components?.slice(0, 2)).toEqual([
        { type: ComponentType.TextDisplay, content: "fallback text" },
        { type: ComponentType.TextDisplay, content: "Gateway proof" },
      ]);
      expect(
        container?.components
          ?.slice(2)
          .map((row) => (row as { components?: Array<{ type?: number }> }).components?.[0]?.type),
      ).toEqual([
        ComponentType.StringSelect,
        ComponentType.UserSelect,
        ComponentType.RoleSelect,
        ComponentType.MentionableSelect,
        ComponentType.ChannelSelect,
      ]);
    } finally {
      await loopback.close();
    }
  });

  it.each([
    {
      label: "implicit first reply",
      reply: { source: "implicit", replyToId: "source-1", mode: "first" } as const,
      replyToId: "source-1",
      expected: { messageId: "source-1", scope: "first" },
    },
    {
      label: "explicit reply while configured replies are off",
      reply: { source: "explicit", replyToId: "explicit-1" } as const,
      replyToId: "explicit-1",
      expected: { messageId: "explicit-1", scope: "all" },
    },
  ])(
    "preserves the host-owned or custom $label for component sends",
    async ({ reply, replyToId, expected }) => {
      await handleMessagingAction(
        "sendMessage",
        {
          to: "channel:123",
          content: "hello",
          components: { blocks: [{ type: "text", text: "Pick one" }] },
          replyTo: replyToId,
        },
        {},
        DISCORD_TEST_CFG,
        reply ? { reply } : undefined,
      );

      expect(
        mockObjectArg(sendDiscordComponentMessage, "sendDiscordComponentMessage", 0, 2),
      ).toMatchObject({ reply: expected });
    },
  );

  it.each([
    { label: "forum message", parentType: ChannelType.GuildForum, components: false },
    { label: "media component media", parentType: ChannelType.GuildMedia, components: true },
  ])("renames the newly created $label thread", async ({ parentType, components }) => {
    const sender = components ? sendDiscordComponentMessage : sendMessageDiscord;
    sender.mockResolvedValueOnce({ messageId: "M1", channelId: "T1", receipt: { threadId: "T1" } });
    fetchChannelInfoDiscord.mockImplementation(async (channelId) => ({
      id: channelId,
      type: channelId === "P1" ? parentType : ChannelType.PublicThread,
    }));
    editChannelDiscord.mockResolvedValueOnce({ id: "T1", name: "chosen-thread" });

    const result = await handleDiscordMessageAction({
      action: "send",
      cfg: DISCORD_TEST_CFG,
      params: {
        target: "channel:P1",
        message: "A generated thread title",
        threadName: "chosen-thread",
        ...(components
          ? {
              components: { blocks: [{ type: "text", text: "A generated thread title" }] },
              media: "/tmp/image.png",
            }
          : {}),
      },
    });

    expectProviderCall(fetchChannelInfoDiscord, ["T1"]);
    expectProviderCall(editChannelDiscord, [{ channelId: "T1", name: "chosen-thread" }]);
    expect(result.details).toMatchObject({
      ok: true,
      result: { channelId: "T1", receipt: { threadId: "T1" } },
      threadRename: { ok: true, channelId: "T1", name: "chosen-thread" },
    });
  });

  it.each([
    {
      name: "channel management is disabled",
      channelId: "T1",
      type: undefined,
      enabled: false,
      renameFails: false,
      warning: "Discord threadName was ignored because Discord channel management is disabled.",
    },
    {
      name: "send target is not a thread",
      channelId: "C1",
      type: 0,
      enabled: true,
      renameFails: false,
      warning: "Discord threadName was ignored because the send target is not a thread.",
    },
    {
      name: "thread rename fails",
      channelId: "T1",
      type: 11,
      enabled: true,
      renameFails: true,
      warning: "Discord message was sent, but thread rename failed: missing permissions",
    },
  ])(
    "preserves delivery and warns when $name",
    async ({ channelId, type, enabled, renameFails, warning }) => {
      const delivery = { messageId: "M1", channelId };
      sendMessageDiscord.mockResolvedValueOnce(delivery);
      if (type !== undefined) {
        fetchChannelInfoDiscord.mockResolvedValueOnce({ id: channelId, type });
      }
      if (renameFails) {
        editChannelDiscord.mockRejectedValueOnce(new Error("missing permissions"));
      }
      const result = await handleMessagingAction(
        "sendMessage",
        { to: `channel:${channelId}`, content: "hello", threadName: "new-thread" },
        enabled ? {} : { channels: false },
      );
      expect(sendMessageDiscord).toHaveBeenCalledTimes(1);
      if (enabled) {
        expectProviderCall(fetchChannelInfoDiscord, [channelId]);
      } else {
        expect(fetchChannelInfoDiscord).not.toHaveBeenCalled();
      }
      if (renameFails) {
        expectProviderCall(editChannelDiscord, [{ channelId, name: "new-thread" }]);
      } else {
        expect(editChannelDiscord).not.toHaveBeenCalled();
      }
      expect(result.details).toEqual({ ok: true, result: delivery, warning });
    },
  );

  it("rejects voice messages that include content", async () => {
    await expect(
      handleMessagingAction("sendMessage", {
        to: "channel:123",
        mediaUrl: "/tmp/voice.mp3",
        asVoice: true,
        content: "hello",
      }),
    ).rejects.toThrow(/Voice messages cannot include text content/);
  });

  it("forwards optional thread content", async () => {
    await handleMessagingAction("threadCreate", {
      channelId: "C1",
      name: "Forum thread",
      content: "Initial forum post body",
      autoArchiveMinutes: 4320,
    });
    expectProviderCall(createThreadDiscord, [
      "C1",
      {
        name: "Forum thread",
        messageId: undefined,
        autoArchiveMinutes: 4320,
        content: "Initial forum post body",
        appliedTags: undefined,
      },
    ]);
  });

  it.each([
    {
      name: "initial send failure",
      error: "missing access",
      delivery: undefined,
      warning: "Discord thread was created, but sending the initial message failed.",
    },
    {
      name: "partially delivered content",
      error: "missing access",
      delivery: {
        starterMessageDelivered: true,
        deliveredChunkCount: 1,
        deliveredMessageIds: ["starter1"],
        failedChunkDelivery: "unknown" as const,
        failedChunkIndex: 1,
        totalChunkCount: 2,
      },
      warning:
        "Discord thread was created, but delivery of the remaining initial content could not be confirmed.",
    },
    {
      name: "ambiguous first chunk",
      error: "response lost",
      delivery: {
        starterMessageDelivered: false,
        deliveredChunkCount: 0,
        deliveredMessageIds: [],
        failedChunkDelivery: "unknown" as const,
        failedChunkIndex: 0,
        totalChunkCount: 1,
      },
      warning: "Discord thread was created, but initial message delivery could not be confirmed.",
    },
  ])("reports thread creation with $name", async ({ error, delivery, warning }) => {
    const thread = { id: "T1", name: "thread", type: 11 };
    createThreadDiscord.mockRejectedValueOnce(
      new DiscordThreadInitialMessageError(
        thread as ConstructorParameters<typeof DiscordThreadInitialMessageError>[0],
        new Error(error),
        delivery,
      ),
    );
    const result = await handleMessagingAction("threadCreate", {
      channelId: "C1",
      name: "thread",
      content: "Initial post",
    });
    expect(result.details).toEqual({
      ok: true,
      partial: true,
      thread,
      warning,
      initialMessageError: error,
      ...(delivery ? { initialMessageDelivery: delivery } : {}),
    });
  });
});

describe("handleDiscordGuildAction", () => {
  it("uses configured defaultAccount for omitted memberInfo presence lookup", async () => {
    setPresence("work", "U1", {
      user: { id: "U1" },
      guild_id: "G1",
      status: "online",
      activities: [],
      client_status: {},
    } as never);

    fetchMemberInfoDiscord.mockImplementation(async () => ({ user: { id: "U1" } }));

    const cfg = discordCfg({ defaultAccount: "work", accounts: { work: { token: "token-work" } } });
    const result = await handleGuildAction(
      "memberInfo",
      { guildId: "G1", userId: "U1" },
      enableAllActions,
      cfg,
    );

    expectProviderCall(vi.mocked(discordGuildActionRuntime.fetchMemberInfoDiscord), ["G1", "U1"], {
      cfg,
      accountId: "work",
    });
    const details = result.details as Record<string, unknown>;
    expect(details.ok).toBe(true);
    expect(details.status).toBe("online");
    expect(details.activities).toEqual([]);
  });

  it.each([
    {
      label: "resolves the guild from the current channel",
      params: {},
      expectedGuildId: "current-guild",
      resolvesChannel: true,
    },
    {
      label: "prefers an explicit guild over the current channel",
      params: { guildId: "explicit-guild" },
      expectedGuildId: "explicit-guild",
      resolvesChannel: false,
    },
  ])("$label for emoji-list", async ({ params, expectedGuildId, resolvesChannel }) => {
    if (resolvesChannel) {
      fetchChannelInfoDiscord.mockResolvedValueOnce(
        guildChannel("123", { guild_id: "current-guild" }),
      );
    }

    const result = await handleDiscordMessageAction({
      action: "emoji-list",
      params,
      cfg: DISCORD_TEST_CFG,
      toolContext: { currentChannelProvider: "discord", currentChannelId: "channel:123" },
    });

    expect(result.details).toEqual({ ok: true, emojis: [] });
    expectProviderCall(listGuildEmojisDiscord, [expectedGuildId]);
    expect(fetchChannelInfoDiscord).toHaveBeenCalledTimes(resolvesChannel ? 1 : 0);
  });

  it.each([
    {
      action: "memberInfo",
      params: { guildId: "333", userId: "U1" },
      runtimeCall: fetchMemberInfoDiscord,
    },
    {
      action: "voiceStatus",
      params: { guildId: "333", userId: "U1" },
      runtimeCall: fetchVoiceStatusDiscord,
    },
    { action: "eventList", params: { guildId: "333" }, runtimeCall: listScheduledEventsDiscord },
    {
      action: "memberInfo",
      params: { guildId: "111", userId: "U1" },
      runtimeCall: fetchMemberInfoDiscord,
      cfg: discordGuildChannelsCfg({ "222": { enabled: true } }),
      error: "Discord guild metadata reads require a wildcard channel allowlist for this guild.",
    },
  ])(
    "rejects unauthorized Discord guild metadata action $action ($params.guildId)",
    async ({
      action,
      params,
      runtimeCall,
      cfg = discordGuildChannelsCfg({ "*": { enabled: true } }),
      error = "Discord read target channel is not allowed.",
    }) => {
      await expect(handleGuildAction(action, params, enableAllActions, cfg)).rejects.toThrow(error);
      expect(runtimeCall).not.toHaveBeenCalled();
    },
  );

  it("lets a direct operator read metadata for an unconfigured Discord guild", async () => {
    const cfg = discordGuildChannelsCfg({ "*": { enabled: true } });

    await handleGuildAction("roleInfo", { guildId: "333" }, enableAllActions, cfg, {
      conversationReadOrigin: "direct-operator",
    });

    expectProviderCall(fetchRoleInfoDiscord, ["333"], { cfg });
  });

  it("omits descendants of disabled parents from a direct operator channel list", async () => {
    const channels = [
      { id: "222", name: "private", type: ChannelType.GuildCategory },
      { id: "333", name: "private-child", parent_id: "222", type: ChannelType.GuildText },
      { id: "555", name: "private-thread", parent_id: "333", type: ChannelType.GuildPublicThread },
      { id: "444", name: "public", type: ChannelType.GuildText },
    ];
    listGuildChannelsDiscord.mockResolvedValueOnce(channels);
    const cfg = discordGuildChannelsCfg({ private: { enabled: false } });

    const result = await handleGuildAction(
      "channelList",
      { guildId: "111" },
      enableAllActions,
      cfg,
      { conversationReadOrigin: "direct-operator" },
    );

    expect(result.details).toEqual({ ok: true, channels: [channels[3]] });
  });

  it("allows Discord channel info reads for allowlisted target channels", async () => {
    fetchChannelInfoDiscord.mockResolvedValue(guildChannel("222", { name: "allowed" }));
    const cfg = discordGuildChannelsCfg({ "222": { enabled: true } });

    await handleGuildAction("channelInfo", { channelId: "222" }, channelInfoEnabled, cfg);

    expect(fetchChannelInfoDiscord).toHaveBeenCalledTimes(2);
    expect(mockCall(fetchChannelInfoDiscord, "fetchChannelInfoDiscord", 1)).toEqual([
      "222",
      { cfg },
    ]);
  });
});

const channelsEnabled = (key: keyof DiscordActionConfig) => key === "channels";

describe("handleDiscordGuildAction - channel management", () => {
  it.each([
    {
      action: "channelDelete",
      params: { channelId: "C1" },
      gate: channelsEnabled,
      call: deleteChannelDiscord,
      expected: ["C1"],
    },
    {
      action: "roleAdd",
      params: { guildId: "G1", userId: "U1", roleId: "R1" },
      gate: rolesEnabled,
      call: addRoleDiscord,
      expected: [{ guildId: "G1", userId: "U1", roleId: "R1" }],
    },
  ])(
    "preserves trusted owner/manual $action without sender IDs",
    async ({ action, params, gate, call, expected }) => {
      await handleGuildAction(action, params, gate);
      expect(hasAnyChannelPermissionDiscord).not.toHaveBeenCalled();
      expect(hasAnyGuildPermissionDiscord).not.toHaveBeenCalled();
      expect(canManageGuildMemberRoleDiscord).not.toHaveBeenCalled();
      expectProviderCall(call, [...expected]);
    },
  );

  it("rejects Discord sender channel actions when sender lacks MANAGE_CHANNELS", async () => {
    fetchChannelInfoDiscord.mockResolvedValueOnce(guildChannel("C1", { guild_id: "G1" }));
    hasAnyChannelPermissionDiscord.mockResolvedValueOnce(false);

    await expect(
      handleGuildAction(
        "channelDelete",
        { channelId: "C1", senderUserId: "sender-1", accountId: "ops" },
        channelsEnabled,
      ),
    ).rejects.toThrow(/required permissions/);

    expectProviderCall(fetchChannelInfoDiscord, ["C1"], {
      cfg: DISCORD_TEST_CFG,
      accountId: "ops",
    });
    expectProviderCall(
      hasAnyChannelPermissionDiscord,
      ["G1", "C1", "sender-1", [PermissionFlagsBits.ManageChannels]],
      { cfg: DISCORD_TEST_CFG, accountId: "ops" },
    );
    expect(hasAnyGuildPermissionDiscord).not.toHaveBeenCalled();
    expect(deleteChannelDiscord).not.toHaveBeenCalled();
  });

  it("creates a channel with sender authorization and account gate override", async () => {
    const cfg = discordCfg({
      actions: { channels: false },
      accounts: { ops: { token: "tok-ops", actions: { moderation: true, channels: true } } },
    });
    await handleDiscordAction(
      {
        action: "channelCreate",
        guildId: "G1",
        name: "test",
        channelType: 11,
        type: 0,
        topic: "Test topic",
        senderUserId: "sender-1",
        accountId: "ops",
      },
      cfg,
    );
    expectProviderCall(
      hasAnyGuildPermissionDiscord,
      ["G1", "sender-1", [PermissionFlagsBits.ManageChannels]],
      { cfg, accountId: "ops" },
    );
    expect(hasAnyChannelPermissionDiscord).not.toHaveBeenCalled();
    expectProviderCall(
      createChannelDiscord,
      [expect.objectContaining({ guildId: "G1", name: "test", type: 11, topic: "Test topic" })],
      { cfg, accountId: "ops" },
    );
  });

  it.each<{
    name: string;
    params: { archived?: boolean; locked?: boolean };
    previouslyLocked?: boolean;
    permissions: bigint[];
  }>([
    {
      name: "uses thread permissions for Discord sender thread edits",
      params: { archived: true },
      permissions: [PermissionFlagsBits.ManageThreads],
    },
    {
      name: "requires ManageThreads to reopen locked Discord sender threads",
      params: { archived: false },
      previouslyLocked: true,
      permissions: [PermissionFlagsBits.ManageThreads],
    },
  ])("$name", async ({ params, previouslyLocked, permissions }) => {
    const threadChannel = {
      id: "T1",
      type: ChannelType.GuildPublicThread,
      guild_id: "G1",
      ...(previouslyLocked === undefined ? {} : { thread_metadata: { locked: previouslyLocked } }),
    };
    fetchChannelInfoDiscord.mockResolvedValueOnce(threadChannel);

    await handleGuildAction(
      "channelEdit",
      { channelId: "T1", senderUserId: "sender-1", ...params },
      channelsEnabled,
    );

    expectProviderCall(hasAnyChannelPermissionDiscord, ["G1", "T1", "sender-1", permissions]);
    expect(fetchChannelInfoDiscord).toHaveBeenCalledTimes(1);
    expect(editChannelDiscord).toHaveBeenCalled();
  });

  it("uses channel event permissions for Discord sender channel events", async () => {
    await handleGuildAction(
      "eventCreate",
      {
        guildId: "G1",
        channelId: "C1",
        name: "standup",
        startTime: "2026-05-27T12:00:00.000Z",
        senderUserId: "sender-1",
      },
      (key) => key === "events",
    );

    expectProviderCall(hasAnyChannelPermissionDiscord, [
      "G1",
      "C1",
      "sender-1",
      [PermissionFlagsBits.ManageEvents, PermissionFlagsBits.CreateEvents],
    ]);
    expect(hasAnyGuildPermissionDiscord).not.toHaveBeenCalled();
    expect(createScheduledEventDiscord).toHaveBeenCalled();
  });

  it("inherits a disabled channel gate before permission lookups", async () => {
    const cfg = discordCfg({
      actions: { channels: false },
      accounts: { ops: { token: "tok-ops", actions: { moderation: true } } },
    });
    await expect(
      handleDiscordAction(
        { action: "channelDelete", channelId: "C1", senderUserId: "sender-1", accountId: "ops" },
        cfg,
      ),
    ).rejects.toThrow(/Discord channel management is disabled/);
    expect(fetchChannelInfoDiscord).not.toHaveBeenCalled();
    expect(hasAnyChannelPermissionDiscord).not.toHaveBeenCalled();
    expect(hasAnyGuildPermissionDiscord).not.toHaveBeenCalled();
    expect(deleteChannelDiscord).not.toHaveBeenCalled();
  });

  it("rejects Discord sender role actions when sender cannot manage the role hierarchy", async () => {
    canManageGuildMemberRoleDiscord.mockResolvedValueOnce(false);

    await expect(
      handleGuildAction(
        "roleAdd",
        { guildId: "G1", userId: "U1", roleId: "R1", senderUserId: "sender-1" },
        rolesEnabled,
      ),
    ).rejects.toThrow(/cannot manage/);

    expectProviderCall(hasAnyGuildPermissionDiscord, [
      "G1",
      "sender-1",
      [PermissionFlagsBits.ManageRoles],
    ]);
    expect(canManageGuildMemberRoleDiscord).toHaveBeenCalledWith(
      "G1",
      "sender-1",
      "U1",
      "R1",
      { cfg: DISCORD_TEST_CFG },
      { assignablePermissionCeiling: true },
    );
    expect(addRoleDiscord).not.toHaveBeenCalled();
  });

  const editPayload = (overrides: Record<string, unknown>) => ({
    channelId: "C1",
    name: undefined,
    topic: undefined,
    position: undefined,
    parentId: undefined,
    nsfw: undefined,
    rateLimitPerUser: undefined,
    archived: undefined,
    locked: undefined,
    autoArchiveDuration: undefined,
    ...overrides,
  });
  const edit = { channelId: "C1", archived: true, locked: false, autoArchiveDuration: 1440 };
  const move = { guildId: "G1", channelId: "C1", parentId: "P1", position: 5 };
  it.each([
    ["channelEdit", edit, editChannelDiscord, [editPayload(edit)]],
    ["channelMove", move, moveChannelDiscord, [move]],
    [
      "categoryCreate",
      { guildId: "G1", name: "My Category" },
      createChannelDiscord,
      [{ guildId: "G1", name: "My Category", type: 4, position: undefined }],
    ],
    [
      "categoryEdit",
      { categoryId: "CAT1", name: "Renamed Category" },
      editChannelDiscord,
      [{ channelId: "CAT1", name: "Renamed Category", position: undefined }],
    ],
    ["categoryDelete", { categoryId: "CAT1" }, deleteChannelDiscord, ["CAT1"]],
    [
      "channelEdit",
      { channelId: "C1", clearParent: true, appliedTags: [] },
      editChannelDiscord,
      [editPayload({ parentId: null, appliedTags: [] })],
    ],
    [
      "channelMove",
      { guildId: "G1", channelId: "C1", parentId: null },
      moveChannelDiscord,
      [{ guildId: "G1", channelId: "C1", parentId: null, position: undefined }],
    ],
    [
      "channelPermissionSet",
      { channelId: "C1", targetId: "U1", targetType: "member", allow: "1024" },
      setChannelPermissionDiscord,
      [{ channelId: "C1", targetId: "U1", targetType: 1, allow: "1024", deny: undefined }],
    ],
    [
      "channelPermissionRemove",
      { channelId: "C1", targetId: "R1" },
      removeChannelPermissionDiscord,
      ["C1", "R1"],
    ],
  ] as const)("dispatches %s", async (action, params, call, expected) => {
    await handleGuildAction(action, params, channelsEnabled);
    expectProviderCall(call, [...expected]);
  });

  it("uses channel-scoped ManageRoles for Discord sender channel permission edits", async () => {
    fetchChannelInfoDiscord.mockResolvedValueOnce(guildChannel("C1", { guild_id: "G1" }));

    await handleGuildAction(
      "channelPermissionSet",
      {
        channelId: "C1",
        targetId: "R1",
        targetType: "role",
        allow: "1024",
        deny: "2048",
        senderUserId: "sender-1",
      },
      channelsEnabled,
    );

    expectProviderCall(hasAnyChannelPermissionDiscord, [
      "G1",
      "C1",
      "sender-1",
      [PermissionFlagsBits.ManageRoles],
    ]);
    expectProviderCall(setChannelPermissionDiscord, [
      { channelId: "C1", targetId: "R1", targetType: 0, allow: "1024", deny: "2048" },
    ]);
  });

  it("rejects Discord sender role overwrites above the sender role hierarchy", async () => {
    fetchChannelInfoDiscord.mockResolvedValueOnce(guildChannel("C1", { guild_id: "G1" }));
    canManageGuildRoleDiscord.mockResolvedValueOnce(false);

    await expect(
      handleGuildAction(
        "channelPermissionSet",
        {
          channelId: "C1",
          targetId: "R1",
          targetType: "role",
          allow: "1024",
          senderUserId: "sender-1",
        },
        channelsEnabled,
      ),
    ).rejects.toThrow(/role overwrite/);

    expectProviderCall(canManageGuildRoleDiscord, ["G1", "sender-1", "R1"]);
    expect(setChannelPermissionDiscord).not.toHaveBeenCalled();
  });
});

describe("Discord action numeric validation", () => {
  it.each([
    [
      "reactions",
      { channelId: "C1", messageId: "M1", limit: 2.5 },
      fetchReactionsDiscord,
      "limit must be a positive integer",
    ],
    [
      "readMessages",
      { channelId: "C1", limit: "3.5" },
      readMessagesDiscord,
      "limit must be a positive integer",
    ],
    [
      "channelEdit",
      { channelId: "C1", position: 1.5 },
      editChannelDiscord,
      "position must be a non-negative integer",
    ],
    [
      "channelMove",
      { guildId: "G1", channelId: "C1", position: "5.5" },
      moveChannelDiscord,
      "position must be a non-negative integer",
    ],
    [
      "timeout",
      { guildId: "G1", userId: "U1", durationMinutes: 5.5 },
      timeoutMemberDiscord,
      "durationMinutes must be a non-negative integer",
    ],
    [
      "threadCreate",
      { channelId: "C1", name: "thread", autoArchiveMinutes: 999 },
      createThreadDiscord,
      "autoArchiveMinutes must be one of 60, 1440, 4320, or 10080 minutes",
    ],
  ] as const)(
    "rejects invalid %s integers before provider calls",
    async (action, params, call, error) => {
      const cfg = discordCfg({
        token: "token",
        groupPolicy: "open",
        actions: { moderation: true },
      });
      await expect(handleDiscordAction({ action, ...params }, cfg)).rejects.toThrow(error);
      expect(call).not.toHaveBeenCalled();
    },
  );
});

describe("handleDiscordAction per-account gating", () => {
  it.each([
    { accountId: "ops", token: "tok-ops", enabled: true, durationMinutes: 0 },
    { accountId: "chat", token: "tok-chat", enabled: false, durationMinutes: 5 },
  ])(
    "enforces moderation enablement for $accountId",
    async ({ accountId, token, enabled, durationMinutes }) => {
      const cfg = discordCfg({
        accounts: { [accountId]: { token, ...(enabled ? { actions: { moderation: true } } : {}) } },
      });
      const result = handleDiscordAction(
        { action: "timeout", guildId: "G1", userId: "U1", durationMinutes, accountId },
        cfg,
      );
      if (!enabled) {
        await expect(result).rejects.toThrow(/Discord moderation is disabled/);
        expect(timeoutMemberDiscord).not.toHaveBeenCalled();
        return;
      }
      await result;
      expect(timeoutMemberDiscord).toHaveBeenCalledTimes(1);
      const params = mockObjectArg(timeoutMemberDiscord, "timeoutMemberDiscord", 0, 0);
      expect(params.guildId).toBe("G1");
      expect(params.userId).toBe("U1");
      expect(params.durationMinutes).toBe(0);
      expect(hasAnyGuildPermissionDiscord).not.toHaveBeenCalled();
      expect(mockCall(timeoutMemberDiscord, "timeoutMemberDiscord")[1]).toEqual({ cfg, accountId });
    },
  );
});
