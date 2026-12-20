import { ChannelType, PermissionFlagsBits, Routes } from "discord-api-types/v10";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as discordRest from "../internal/rest.js";
import { createDiscordLoopbackRest } from "../send.test-harness.js";
import { handleDiscordMessageAction } from "./handle-action.js";

const cfg = { channels: { discord: { token: "token", groupPolicy: "open" } } } as OpenClawConfig;
const { ViewChannel, SendMessages, SendMessagesInThreads, ManageThreads } = PermissionFlagsBits;

const defaultScenario = {
  denyView: false,
  guildPermissions: ViewChannel | SendMessagesInThreads,
  locked: false,
  memberStatus: 200,
  membership: { id: "1701", user_id: "sender-1" },
  parentGuild: "G1",
  parentId: "P1",
  privateParent: "P1",
  missingCode: 10007,
  type: ChannelType.GuildPublicThread as ChannelType,
};
const scenario = { ...defaultScenario };

let loopback: Awaited<ReturnType<typeof createDiscordLoopbackRest>>;

function runReopen(params: Record<string, unknown> = {}) {
  return handleDiscordMessageAction({
    action: "channel-edit",
    params: { channelId: "T1", archived: false, ...params },
    cfg,
    requesterSenderId: "sender-1",
    toolContext: { currentChannelProvider: "discord" },
  });
}

function patchRequests() {
  return loopback.requests.filter((request) => request.method === "PATCH");
}

function control(
  action: "thread-archive" | "thread-reopen",
  params: Record<string, unknown> = {},
  config = cfg,
) {
  return handleDiscordMessageAction({
    action,
    params: { to: "channel:1701", ...params },
    cfg: config,
    requesterSenderId: "sender-1",
    toolContext: { currentChannelProvider: "discord" },
  });
}

beforeAll(async () => {
  loopback = await createDiscordLoopbackRest({
    queueRequests: true,
    respond: (request) => {
      const isGet = request.method === "GET";
      if (isGet && request.path?.endsWith(Routes.guildActiveThreads("G1"))) {
        const threads = [
          { id: "1701", type: ChannelType.PrivateThread },
          { id: "1700", type: ChannelType.PublicThread },
        ].map(({ id, type }) => ({ id, type, guild_id: "G1", parent_id: "P1" }));
        return { threads, members: threads.map(({ id }) => ({ id })) };
      }
      if (isGet && request.path?.endsWith(Routes.threadMembers("1701", "sender-1"))) {
        if (scenario.memberStatus === 404) {
          return { code: scenario.missingCode, message: "Lookup failed" };
        }
        return scenario.memberStatus === 200 ? scenario.membership : { message: "Lookup failed" };
      }
      if (isGet && request.path?.endsWith(Routes.channel("P1"))) {
        return {
          id: scenario.parentId,
          type: ChannelType.GuildText,
          guild_id: scenario.parentGuild,
          permission_overwrites: scenario.denyView
            ? [{ id: "sender-1", type: 1, deny: ViewChannel.toString() }]
            : [],
        };
      }
      if (isGet && request.path?.endsWith(Routes.guild("G1"))) {
        return {
          id: "G1",
          owner_id: "owner-1",
          roles: [{ id: "G1", permissions: scenario.guildPermissions.toString() }],
        };
      }
      if (isGet && request.path?.endsWith(Routes.guildMember("G1", "sender-1"))) {
        return { user: { id: "sender-1" }, roles: [] };
      }
      return {
        id: request.path?.endsWith(Routes.channel("1701")) ? "1701" : "T1",
        type: scenario.type,
        guild_id: "G1",
        parent_id: scenario.privateParent,
        thread_metadata: {
          archived: isGet || JSON.parse(request.body ?? "{}").archived,
          locked: scenario.locked,
        },
      };
    },
    status: (request) =>
      request.method === "GET" &&
      ["T1", "1701"].some((id) => request.path?.endsWith(Routes.threadMembers(id, "sender-1")))
        ? scenario.memberStatus
        : 200,
  });
  vi.spyOn(discordRest, "RequestClient").mockImplementation(function () {
    return loopback.rest;
  });
});

afterAll(async () => {
  vi.restoreAllMocks();
  await loopback.close();
});

beforeEach(() => {
  loopback.requests.length = 0;
  Object.assign(scenario, defaultScenario);
});

describe("registered Discord thread-list visibility", () => {
  function listThreads() {
    return handleDiscordMessageAction({
      action: "thread-list",
      params: { guildId: "G1" },
      cfg,
      conversationReadOrigin: "delegated",
      requesterAccountId: "default",
      requesterSenderId: "sender-1",
      toolContext: { currentChannelProvider: "discord", currentChannelId: "P1" },
    });
  }

  function membershipLookups() {
    return loopback.requests.filter(({ path }) =>
      path?.endsWith(Routes.threadMembers("1701", "sender-1")),
    );
  }

  it.each([
    ["empty membership", { membership: {} }, 1],
    ["wrong member", { membership: { id: "1701", user_id: "other" } }, 1],
    ["wrong thread", { membership: { id: "1702", user_id: "sender-1" } }, 1],
    ["missing guild", { parentGuild: undefined }, 0],
    ["different guild", { parentGuild: "G2" }, 0],
    ["different parent", { parentId: "P2" }, 0],
    ["changed ancestry", { privateParent: "P2" }, 0],
    ["non-private lookup", { type: ChannelType.PublicThread }, 0],
  ] as const)(
    "rejects inconsistent private visibility for %s",
    async (_name, overrides, lookups) => {
      Object.assign(scenario, { type: ChannelType.PrivateThread }, overrides);
      await expect(listThreads()).rejects.toThrow("retry this listing");
      expect(membershipLookups()).toHaveLength(lookups);
      expect(loopback.requests.every(({ method }) => method === "GET")).toBe(true);
    },
  );

  it("rejects an unrelated 404 during membership lookup", async () => {
    scenario.type = ChannelType.PrivateThread;
    scenario.memberStatus = 404;
    scenario.missingCode = 10003;
    await expect(listThreads()).rejects.toThrow("retry this listing");
    expect(membershipLookups()).toHaveLength(1);
  });

  it.each([true, false])(
    "uses verified manager visibility without membership when hidden is %s",
    async (hidden) => {
      scenario.type = ChannelType.PrivateThread;
      scenario.guildPermissions = ViewChannel | ManageThreads;
      scenario.denyView = hidden;
      const ids = (hidden ? ["1700"] : ["1701", "1700"]).map((id) => ({ id }));
      expect((await listThreads()).details).toMatchObject({
        complete: true,
        hasMore: false,
        returnedCount: ids.length,
        threads: { threads: ids, members: ids },
      });
      expect(membershipLookups()).toHaveLength(0);
    },
  );
  it.each([200, 404, 403, 503])(
    "checks private thread membership before reporting a complete listing on HTTP %s",
    async (status) => {
      scenario.type = ChannelType.PrivateThread;
      scenario.memberStatus = status;
      const result = listThreads();
      if (status === 200 || status === 404) {
        const ids = (status === 200 ? ["1701", "1700"] : ["1700"]).map((id) => ({ id }));
        expect((await result).details).toMatchObject({
          complete: true,
          hasMore: false,
          returnedCount: ids.length,
          threads: { threads: ids, members: ids },
        });
      } else {
        await expect(result).rejects.toThrow("retry this listing");
      }
      expect(loopback.requests.every((request) => request.method === "GET")).toBe(true);
      expect(membershipLookups().length).toBeGreaterThan(0);
    },
  );
});

describe("registered Discord channel-edit thread permissions", () => {
  it.each(["thread-archive", "thread-reopen"] as const)(
    "performs only the selected %s operation",
    async (action) => {
      if (action === "thread-archive") {
        scenario.guildPermissions = ViewChannel | ManageThreads;
      }
      const archived = action === "thread-archive";
      const result = await control(action, { locked: true, name: "ignored", archived: !archived });
      expect(result.details).toMatchObject({
        ok: true,
        channel: { id: "1701", thread_metadata: { archived } },
      });
      expect(patchRequests()).toHaveLength(1);
      expect(JSON.parse(patchRequests()[0]?.body ?? "{}")).toEqual({ archived });
    },
  );

  it.each(["thread-archive", "thread-reopen"] as const)(
    "blocks %s when a parent overwrite hides the thread from a manager",
    async (action) => {
      scenario.guildPermissions = ViewChannel | ManageThreads;
      scenario.locked = action === "thread-reopen";
      scenario.denyView = true;
      await expect(control(action)).rejects.toThrow(/required permissions/);
      expect(patchRequests()).toHaveLength(0);
    },
  );

  it.each(["threads", "channels"])(
    "respects the %s switch for the selected account",
    async (key) => {
      const config = { channels: { discord: { token: "token", actions: { [key]: false } } } };
      await expect(control("thread-reopen", {}, config)).rejects.toThrow(/disabled/);
      expect(loopback.requests).toHaveLength(0);
    },
  );

  it("requires one explicit, accessible native thread", async () => {
    await expect(control("thread-reopen", { threadId: "1702" })).rejects.toThrow(/one explicit/);
    await expect(control("thread-reopen", { to: undefined })).rejects.toThrow(/one explicit/);
    await expect(control("thread-archive")).rejects.toThrow(/permissions/);
    scenario.type = ChannelType.GuildPrivateThread;
    scenario.memberStatus = 404;
    await expect(control("thread-reopen")).rejects.toThrow(/permissions/);
    scenario.type = ChannelType.GuildText;
    await expect(control("thread-reopen")).rejects.toThrow(/parent channel/);
    await expect(
      handleDiscordMessageAction({
        action: "thread-reopen",
        params: { to: "channel:1701" },
        cfg,
        senderIsOwner: true,
      }),
    ).rejects.toThrow(/parent channel/);
    expect(patchRequests()).toHaveLength(0);
  });

  it("reopens an accessible unlocked thread through the Discord PATCH owner", async () => {
    await expect(runReopen()).resolves.toMatchObject({ details: { ok: true } });
    expect(
      loopback.requests.filter(({ path }) => path?.endsWith(Routes.guildMember("G1", "sender-1"))),
    ).toHaveLength(1);

    expect(patchRequests()).toHaveLength(1);
    expect(JSON.parse(patchRequests()[0]?.body ?? "{}")).toEqual({ archived: false });
  });

  it.each([
    [
      "SendMessages without SendMessagesInThreads",
      { guildPermissions: ViewChannel | SendMessages },
      {},
    ],
    ["private-thread nonmember", { type: ChannelType.GuildPrivateThread, memberStatus: 404 }, {}],
    ["revoked target visibility", { denyView: true }, {}],
    ["explicit parent clear without ManageThreads", {}, { clearParent: true }],
    ["locked thread without ManageThreads", { locked: true }, {}],
  ] as const)("rejects %s before PATCH", async (_name, overrides, params) => {
    Object.assign(scenario, overrides);
    await expect(runReopen(params)).rejects.toThrow(/required permissions/);
    expect(patchRequests()).toHaveLength(0);
  });
});
